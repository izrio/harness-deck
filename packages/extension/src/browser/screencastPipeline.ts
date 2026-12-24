/**
 * Screencast 画面推流、背压双缓冲、帧去重与按需补帧管线。
 * 全程采用无损 PNG 推流，避免 JPEG 4:2:0 与补帧 PNG 交替切换导致页面文字/字体持续闪烁。
 */
import type { CdpClient } from './CdpClient.ts';

const FRAME_MIN_INTERVAL_MS = 16;
const FRAME_ACK_TIMEOUT_MS = 180;
const FRAME_ACK_MAX_CONSECUTIVE_TIMEOUTS = 3;
const CRISP_JPEG_QUALITY = 92;
const WSL_BRIDGE_MAX_STREAM_SCALE = 2;

export interface BrowserFramePayload {
  readonly data: string;
  readonly format?: 'png' | 'jpeg';
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
}

export interface ScreencastHost {
  readonly getClient: () => CdpClient | undefined;
  readonly isRunning: () => boolean;
  readonly isDisposed: () => boolean;
  readonly isDisabled?: () => boolean;
  readonly isUsingWslBridge: () => boolean;
  readonly getViewport: () => {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
  };
  readonly applyViewportMetrics: (client: CdpClient) => Promise<void>;
  readonly onFrame: (frame: BrowserFramePayload) => void;
}

export class ScreencastPipeline {
  private lastFrame?: BrowserFramePayload;
  private lastFrameDigest?: string;
  private lastScreencastDigest?: string;
  private pendingFrame?: BrowserFramePayload;
  private pendingCdpAckSessionId?: number;
  private lastFrameSentAt = 0;
  private frameSeq = 0;
  private frameClientAware = false;
  private frameInFlight = false;
  private frameAckTimeouts = 0;
  private frameInFlightTimer?: ReturnType<typeof setTimeout>;
  private frameFlushTimer?: ReturnType<typeof setTimeout>;
  private crispFrameTimer?: ReturnType<typeof setTimeout>;
  private crispFrameInFlight = false;

  constructor(private readonly host: ScreencastHost) {}

  getLastFrame(): BrowserFramePayload | undefined {
    return this.lastFrame;
  }

  clearLastFrame(): void {
    this.lastFrame = undefined;
  }

  /** Webview 完成一帧渲染后的背压回执：立即释放下一帧并通知 Chromium 继续推流。 */
  ackFrame(_timestamp?: number): void {
    if (this.host.isDisposed()) return;
    this.frameClientAware = true;
    this.frameAckTimeouts = 0;
    if (this.frameInFlightTimer) {
      clearTimeout(this.frameInFlightTimer);
      this.frameInFlightTimer = undefined;
    }
    this.frameInFlight = false;
    if (this.pendingFrame) {
      this.flushPendingFrame();
    } else {
      this.flushPendingCdpAck();
    }
  }

  async startScreencast(client: CdpClient): Promise<void> {
    if (this.host.isDisabled?.()) return;
    const { width, height, deviceScaleFactor } = this.host.getViewport();
    const streamScale = this.host.isUsingWslBridge()
      ? Math.min(deviceScaleFactor, WSL_BRIDGE_MAX_STREAM_SCALE)
      : deviceScaleFactor;
    // 直接使用无损 PNG 推流：UI 文字锐利无色度抽样发虚，且彻底消除 JPEG↔PNG 交替补帧引起的字体闪烁
    await client.send('Page.startScreencast', {
      format: 'png',
      maxWidth: Math.round(width * streamScale),
      maxHeight: Math.round(height * streamScale),
      everyNthFrame: 1,
    });
  }

  async restartScreencast(client: CdpClient): Promise<void> {
    if (!client.connected) return;
    if (this.host.isDisabled?.()) return;
    this.lastScreencastDigest = undefined;
    await this.host.applyViewportMetrics(client).catch(() => undefined);
    await client.send('Page.stopScreencast', undefined, 1_500).catch(() => undefined);
    await this.startScreencast(client).catch(() => undefined);
  }

  handleScreencastFrame(params: Record<string, unknown>): void {
    const data = typeof params.data === 'string' ? params.data : '';
    const sessionId = typeof params.sessionId === 'number' ? params.sessionId : undefined;
    if (this.host.isDisabled?.()) {
      this.ackCdpScreencast(sessionId);
      return;
    }
    if (!data) {
      this.ackCdpScreencast(sessionId);
      return;
    }
    const { width, height } = this.host.getViewport();
    const frame: BrowserFramePayload = {
      data,
      format: 'png',
      width,
      height,
      timestamp: Date.now(),
    };
    const screencastDigest = this.computeFrameDigest(frame);
    if (screencastDigest === this.lastScreencastDigest) {
      this.ackCdpScreencast(sessionId);
      return;
    }
    this.lastScreencastDigest = screencastDigest;
    this.enqueueFrame(frame, sessionId);
  }

  scheduleCrispFrame(delayMs: number): void {
    if (this.host.isDisposed() || this.host.isDisabled?.()) return;
    if (this.crispFrameTimer) clearTimeout(this.crispFrameTimer);
    this.crispFrameTimer = setTimeout(() => {
      this.crispFrameTimer = undefined;
      if (
        this.host.isDisposed() ||
        this.host.isDisabled?.() ||
        !this.host.isRunning() ||
        !this.host.getClient()?.connected ||
        this.crispFrameInFlight
      ) {
        return;
      }
      // 画面静止后补发无损 PNG（配合 optimizeForSpeed 兼顾编码速度与像素级文字锐度，消除 JPEG 4:2:0 发虚）
      void this.captureQuickFrame('png', CRISP_JPEG_QUALITY, true);
    }, delayMs);
  }

  async captureQuickFrame(
    format: 'png' | 'jpeg' = 'png',
    quality = CRISP_JPEG_QUALITY,
    skipIfSuperseded = false,
  ): Promise<void> {
    if (this.host.isDisabled?.()) return;
    const client = this.host.getClient();
    if (!client?.connected) return;
    const seqBefore = this.frameSeq;
    if (skipIfSuperseded) {
      if (this.crispFrameInFlight) return;
      this.crispFrameInFlight = true;
    }
    try {
      const res = await client.send<{ data?: string }>(
        'Page.captureScreenshot',
        format === 'png' ? { format: 'png', optimizeForSpeed: true } : { format: 'jpeg', quality },
        5_000,
      );
      if (skipIfSuperseded && this.frameSeq !== seqBefore) {
        return;
      }
      if (res.data) {
        const { width, height } = this.host.getViewport();
        this.enqueueFrame({
          data: res.data,
          format,
          width,
          height,
          timestamp: Date.now(),
        });
      }
    } catch {
      // ignore
    } finally {
      if (skipIfSuperseded) {
        this.crispFrameInFlight = false;
      }
    }
  }

  reset(): void {
    if (this.frameFlushTimer) {
      clearTimeout(this.frameFlushTimer);
      this.frameFlushTimer = undefined;
    }
    if (this.frameInFlightTimer) {
      clearTimeout(this.frameInFlightTimer);
      this.frameInFlightTimer = undefined;
    }
    if (this.crispFrameTimer) {
      clearTimeout(this.crispFrameTimer);
      this.crispFrameTimer = undefined;
    }
    this.pendingFrame = undefined;
    this.pendingCdpAckSessionId = undefined;
    this.lastFrameDigest = undefined;
    this.lastScreencastDigest = undefined;
    this.frameInFlight = false;
    this.frameAckTimeouts = 0;
    this.crispFrameInFlight = false;
  }

  private computeFrameDigest(frame: BrowserFramePayload): string {
    const data = frame.data;
    const head = data.length <= 96 ? data : data.slice(0, 48);
    const tail = data.length <= 96 ? '' : data.slice(-48);
    return `${frame.format ?? 'jpeg'}:${data.length}:${head}:${tail}`;
  }

  private ackCdpScreencast(sessionId?: number): void {
    if (sessionId === undefined) return;
    const client = this.host.getClient();
    if (!client?.connected) return;
    void client.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  }

  private flushPendingCdpAck(): void {
    if (this.pendingCdpAckSessionId === undefined) return;
    const sid = this.pendingCdpAckSessionId;
    this.pendingCdpAckSessionId = undefined;
    this.ackCdpScreencast(sid);
  }

  private armFrameAckTimeout(): void {
    if (this.frameInFlightTimer) {
      clearTimeout(this.frameInFlightTimer);
    }
    this.frameInFlightTimer = setTimeout(() => {
      this.frameInFlightTimer = undefined;
      if (this.host.isDisposed()) return;
      this.frameInFlight = false;
      this.frameAckTimeouts += 1;
      if (this.frameAckTimeouts >= FRAME_ACK_MAX_CONSECUTIVE_TIMEOUTS) {
        this.frameClientAware = false;
      }
      if (this.pendingFrame) {
        this.flushPendingFrame();
      } else {
        this.flushPendingCdpAck();
      }
    }, FRAME_ACK_TIMEOUT_MS);
  }

  private deliverFrame(frame: BrowserFramePayload): void {
    this.lastFrameSentAt = Date.now();
    this.lastFrameDigest = this.computeFrameDigest(frame);
    if (this.frameClientAware) {
      this.frameInFlight = true;
      this.armFrameAckTimeout();
    }
    // 发出当前帧时立即 ack CDP，实现 1 帧双缓冲流水线（Chromium 编码与 Webview 解码并行）
    this.flushPendingCdpAck();
    this.host.onFrame(frame);
  }

  private flushPendingFrame(): void {
    if (this.host.isDisposed() || this.frameInFlight) return;
    const latest = this.pendingFrame;
    if (!latest) {
      this.flushPendingCdpAck();
      return;
    }
    const elapsed = Date.now() - this.lastFrameSentAt;
    if (elapsed < FRAME_MIN_INTERVAL_MS) {
      if (!this.frameFlushTimer) {
        this.frameFlushTimer = setTimeout(() => {
          this.frameFlushTimer = undefined;
          this.flushPendingFrame();
        }, FRAME_MIN_INTERVAL_MS - elapsed);
      }
      return;
    }
    this.pendingFrame = undefined;
    this.deliverFrame(latest);
  }

  private enqueueFrame(frame: BrowserFramePayload, cdpSessionId?: number): void {
    this.frameSeq += 1;
    this.lastFrame = frame;
    const digest = this.computeFrameDigest(frame);
    if (digest === this.lastFrameDigest) {
      this.ackCdpScreencast(cdpSessionId);
      return;
    }

    if (cdpSessionId !== undefined) {
      if (this.pendingCdpAckSessionId !== undefined && this.pendingCdpAckSessionId !== cdpSessionId) {
        this.ackCdpScreencast(this.pendingCdpAckSessionId);
      }
      this.pendingCdpAckSessionId = cdpSessionId;
    }

    if (this.frameInFlight) {
      // 上一帧尚未被 Webview 消费，覆盖为最新帧并暂缓 CDP ack，防止慢通道下编码堆积
      this.pendingFrame = frame;
      return;
    }

    const now = Date.now();
    const elapsed = now - this.lastFrameSentAt;
    if (elapsed >= FRAME_MIN_INTERVAL_MS) {
      this.pendingFrame = undefined;
      if (this.frameFlushTimer) {
        clearTimeout(this.frameFlushTimer);
        this.frameFlushTimer = undefined;
      }
      this.deliverFrame(frame);
      return;
    }

    this.pendingFrame = frame;
    if (!this.frameFlushTimer) {
      this.frameFlushTimer = setTimeout(() => {
        this.frameFlushTimer = undefined;
        this.flushPendingFrame();
      }, FRAME_MIN_INTERVAL_MS - elapsed);
    }
  }
}
