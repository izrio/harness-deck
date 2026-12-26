/**
 * TypeScript contract mirroring `crates/halo-protocol`.
 */

export interface PlatformCapabilities {
  readonly os: string;
  readonly arch: string;
  readonly userMountNs: boolean;
  readonly landlock: boolean;
  readonly seatbelt: boolean;
  readonly jobObject: boolean;
  readonly processGroupKill: boolean;
}

export interface PingResult {
  readonly version: string;
  readonly protocolVersion: number;
  readonly pid: number;
  readonly gatewayOrigin: string;
  readonly capabilities: PlatformCapabilities;
}

export type IsolationLevel = 'off' | 'workspace' | 'strict';

export interface BindMountSpec {
  readonly source: string;
  readonly target: string;
  readonly readOnly?: boolean;
}

export interface SessionGatewayBinding {
  readonly secretId: string;
  readonly upstreamBaseUrl: string;
  readonly authHeader: string;
  readonly authPrefix?: string;
  readonly urlEnvKey: string;
  readonly tokenEnvKey?: string;
}

export interface SessionIsolationSpec {
  readonly level?: IsolationLevel;
  readonly backendId?: string;
  readonly accountId?: string;
  readonly workspaceDir?: string;
  readonly configDir?: string;
  readonly tempDir?: string;
  readonly writablePaths?: readonly string[];
  readonly denyReadPaths?: readonly string[];
  readonly bindMounts?: readonly BindMountSpec[];
  readonly stripEnvKeys?: readonly string[];
  readonly gatewayBindings?: readonly SessionGatewayBinding[];
}

export interface SpawnSessionParams {
  readonly sessionId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly isolation?: SessionIsolationSpec;
  readonly windowsVerbatimArguments?: boolean;
  readonly replayCapacityBytes?: number;
}

export type SessionStatus = 'running' | 'exited' | 'killed';

export interface IsolationReport {
  readonly level: IsolationLevel;
  readonly mountNsApplied: boolean;
  readonly landlockApplied: boolean;
  readonly seatbeltApplied: boolean;
  readonly jobObjectApplied: boolean;
  readonly bindMountCount: number;
  readonly maskedPathCount: number;
  readonly gatewayRouteCount: number;
}

export interface SessionInfo {
  readonly sessionId: string;
  readonly pid: number;
  readonly status: SessionStatus;
  readonly exitCode?: number;
  readonly startedAtMs: number;
  readonly exitedAtMs?: number;
  readonly backendId?: string;
  readonly accountId?: string;
  readonly isolation: IsolationReport;
  readonly lastSeq: number;
}

export type OutputStream = 'stdout' | 'stderr';

export interface OutputChunk {
  readonly sessionId: string;
  readonly seq: number;
  readonly stream: OutputStream;
  readonly dataBase64: string;
  readonly timestampMs: number;
}

export interface SessionExitEvent {
  readonly sessionId: string;
  readonly status: SessionStatus;
  readonly exitCode?: number;
  readonly exitedAtMs: number;
}

export interface AttachSessionResult {
  readonly session: SessionInfo;
  readonly replayed: readonly OutputChunk[];
}

export interface SpawnPtyParams {
  readonly ptyId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly cols?: number;
  readonly rows?: number;
  readonly replayCapacityBytes?: number;
}

export interface PtyInfo {
  readonly ptyId: string;
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly status: SessionStatus;
  readonly exitCode?: number;
  readonly startedAtMs: number;
  readonly exitedAtMs?: number;
  readonly lastSeq: number;
}

export interface PtyOutputChunk {
  readonly ptyId: string;
  readonly seq: number;
  readonly dataBase64: string;
  readonly timestampMs: number;
}

export interface PtyExitEvent {
  readonly ptyId: string;
  readonly status: SessionStatus;
  readonly exitCode?: number;
  readonly exitedAtMs: number;
}

export interface AttachPtyResult {
  readonly pty: PtyInfo;
  readonly replayed: readonly PtyOutputChunk[];
}
