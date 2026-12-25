// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { HostToWebview } from '@harness-deck/shared';
import { makeSnapshot } from './setup.ts';

const posted: unknown[] = [];
let ModelPicker: typeof import('../src/components/ModelPicker.tsx').ModelPicker;
let store: typeof import('../src/store.ts');

beforeAll(async () => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  store = await import('../src/store.ts');
  ({ ModelPicker } = await import('../src/components/ModelPicker.tsx'));
});

afterEach(() => {
  cleanup();
  posted.length = 0;
  store.resetStoreForTests();
});

const efforts = ['off', 'low', 'medium', 'high'].map((id) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) }));

function setModels() {
  store.applyHostMessage({ type: 'connection', payload: 'connected' } as HostToWebview);
  store.applyHostMessage({
    type: 'models',
    payload: {
      options: [
        { provider: 'p', model: 'flash', name: 'V4.1-Flash', group: 'custom', multiplier: 0.11, efforts, defaultEffort: 'high' },
        { provider: 'p', model: 'old', name: 'V4-Flash-0731', group: 'custom', efforts: [] },
      ],
      current: { provider: 'p', model: 'flash', reasoningEffort: 'medium' },
    },
  } as HostToWebview);
}

describe('模型选择', () => {
  it('上面选择模型，下面同步展示当前模型的思考等级滑块', () => {
    setModels();
    render(createElement(ModelPicker, { disabled: false }));
    fireEvent.click(screen.getByTestId('model-picker'));

    const items = document.querySelectorAll('[data-testid="model-list"] .model-item');
    expect([...items].map((el) => el.querySelector('.menu-item__label')?.textContent)).toEqual(['V4.1-Flash', 'V4-Flash-0731']);
    const active = document.querySelector('[data-testid="model-list"] .menu-item--active');
    expect(active?.textContent).toContain('V4.1-Flash');
    expect(active?.querySelector('.model-item__check svg')).not.toBeNull();
    expect(active?.querySelector('.menu-item__hint')).toBeNull();
    expect(active?.querySelector('[data-testid="model-rate"]')?.textContent).toBe('0.11x');
    expect(items[1]?.querySelector('[data-testid="model-rate"]')).toBeNull();
    expect(screen.getByTestId('model-picker-rate').textContent).toBe('0.11x');

    const level = screen.getByTestId('effort-menu');
    expect(screen.getByTestId('effort-active-label').textContent).toBe('Medium');
    expect([...level.querySelectorAll('.model-effort-option .menu-item__label')].map((el) => el.textContent)).toEqual([
      'Off',
      'Low',
      'Medium',
      'High',
    ]);
    expect(level.querySelector('.menu-item--active')?.textContent).toBe('Medium');
  });

  it('在下方思考等级区域点选等级直接发送模型和思考等级', () => {
    setModels();
    render(createElement(ModelPicker, { disabled: false }));
    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'High' }));
    expect(posted).toEqual([{ type: 'selectModel', payload: { provider: 'p', model: 'flash', reasoningEffort: 'high' } }]);
  });

  it('只有一种或没有思考等级的模型点一下即选中并关闭浮层', () => {
    setModels();
    render(createElement(ModelPicker, { disabled: false }));
    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByText('V4-Flash-0731'));
    expect(posted).toEqual([{ type: 'selectModel', payload: { provider: 'p', model: 'old' } }]);
    expect(screen.queryByTestId('model-list')).toBeNull();
  });

  it('根据当前模型与选项识别并展示对应的模型厂商图标', () => {
    store.applyHostMessage({ type: 'connection', payload: 'connected' } as HostToWebview);
    store.applyHostMessage({
      type: 'models',
      payload: {
        options: [
          { provider: 'acp', model: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Antigravity', efforts, defaultEffort: 'high' },
          { provider: 'acp', model: 'claude-sonnet-4', name: 'Claude Sonnet 4', group: 'Antigravity', efforts: [] },
          { provider: 'openai', model: 'gpt-5', name: 'GPT-5', group: 'OpenAI', efforts: [] },
          { provider: 'deepseek', model: 'deepseek-reasoner', name: 'DeepSeek R1', group: 'DeepSeek', efforts: [] },
          { provider: 'bailian', model: 'qwen3-coder-plus', name: 'Qwen3-Coder-Plus', group: 'Bailian', efforts: [] },
          { provider: 'zhipu', model: 'glm-5', name: 'GLM-5', group: 'Zhipu', efforts: [] },
        ],
        current: { provider: 'acp', model: 'gemini-4-neon', reasoningEffort: 'high' },
      },
    } as HostToWebview);

    render(createElement(ModelPicker, { disabled: false }));
    const trigger = screen.getByTestId('model-picker');
    expect(trigger.querySelector('[data-vendor="gemini"]')).not.toBeNull();

    fireEvent.click(trigger);
    const vendors = [...document.querySelectorAll('[data-testid="model-list"] .model-item [data-vendor]')].map((el) =>
      el.getAttribute('data-vendor'),
    );
    expect(vendors).toEqual(['gemini', 'claude', 'openai', 'deepseek', 'qwen', 'zhipu']);
  });

  it('思考等级滑块支持无极连续拖动并在松手后吸附提交，同时按等级切换独立样式与动效档位', () => {
    const fiveEfforts = [
      { id: 'off', name: 'Off' },
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Max' },
    ];
    store.applyHostMessage({ type: 'connection', payload: 'connected' } as HostToWebview);
    store.applyHostMessage({
      type: 'models',
      payload: {
        options: [{ provider: 'p', model: 'm1', name: 'M1', group: 'g', efforts: fiveEfforts, defaultEffort: 'medium' }],
        current: { provider: 'p', model: 'm1', reasoningEffort: 'low' },
      },
    } as HostToWebview);

    render(createElement(ModelPicker, { disabled: false }));
    fireEvent.click(screen.getByTestId('model-picker'));

    const menu = screen.getByTestId('effort-menu');
    const track = screen.getByTestId('effort-slider-track');
    const thumb = screen.getByTestId('effort-slider-thumb');

    // 初始为 low 档，且头部不重复渲染右侧 tag
    expect(menu.getAttribute('data-effort-tier')).toBe('low');
    expect(menu.getAttribute('data-dragging')).toBe('false');
    expect(screen.queryByTestId('effort-tier-badge')).toBeNull();
    expect(screen.getByTestId('effort-active-label').textContent).toBe('Low');

    // Mock 轨道宽度 216px（减去左右各 8px pad 后有效拖动宽度为 200px）
    track.getBoundingClientRect = () =>
      ({ left: 0, right: 216, width: 216, top: 0, bottom: 24, height: 24, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    // 按下并拖动到非整数档位位置（x = 8 + 200 * 0.62 = 132 -> ratio = 0.62，位于 medium=0.5 与 high=0.75 之间）
    fireEvent(track, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 58 }));
    expect(menu.getAttribute('data-dragging')).toBe('true');

    fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 132 }));
    // 无极连续定位：thumb 停在连续比例 0.62，而非跳到 0.5 或 0.75
    expect(thumb.style.left).toContain('0.62');
    // 0.62 * 4 = 2.48 -> 四舍五入为 index 2 (medium)
    expect(menu.getAttribute('data-effort-tier')).toBe('medium');

    // 继续拖到末尾附近（x = 8 + 200 * 0.94 = 196 -> ratio = 0.94 -> max 档）
    fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 196 }));
    expect(thumb.style.left).toContain('0.94');
    expect(menu.getAttribute('data-effort-tier')).toBe('max');
    expect(screen.getByTestId('effort-active-label').textContent).toBe('Max');

    // 松手后磁吸并提交 xhigh
    fireEvent(window, new MouseEvent('pointerup', { bubbles: true, clientX: 196 }));
    expect(menu.getAttribute('data-dragging')).toBe('false');
    expect(posted).toEqual([{ type: 'selectModel', payload: { provider: 'p', model: 'm1', reasoningEffort: 'xhigh' } }]);

    // 键盘方向键切换
    posted.length = 0;
    fireEvent.keyDown(track, { key: 'ArrowLeft' });
    expect(posted).toEqual([{ type: 'selectModel', payload: { provider: 'p', model: 'm1', reasoningEffort: 'off' } }]);
  });

  it('浮层与模型滚动区提供充足视口高度，展开渠道列表时独立限高滚动不挤压模型区', () => {
    store.applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        models: {
          options: [
            { provider: 'p', model: 'flash', name: 'V4.1-Flash', group: 'custom', multiplier: 0.11, efforts, defaultEffort: 'high' },
            { provider: 'p', model: 'old', name: 'V4-Flash-0731', group: 'custom', efforts: [] },
          ],
          current: { provider: 'p', model: 'flash', reasoningEffort: 'medium' },
        },
        backends: {
          active: 'claude',
          items: [
            {
              id: 'claude',
              kind: 'claude',
              name: 'Claude',
              available: true,
              capabilities: {
                protocols: { kind: 'supported', values: ['anthropic'] },
              },
            },
          ],
        },
        accounts: {
          items: [{ id: 'system:claude', backendId: 'claude', label: 'A省省侠', isSystemDefault: true }],
          channels: { claude: { mode: 'official', accountId: 'system:claude' } },
        },
        providers: {
          items: [
            { id: 'p1', name: 'xingchiapi', protocol: 'anthropic', baseUrl: 'https://a.example', hasApiKey: true, models: ['m'] },
            { id: 'p2', name: 'any', protocol: 'anthropic', baseUrl: 'https://b.example', hasApiKey: true, models: ['m'] },
          ],
          routingGroups: [],
        },
      } as unknown as Parameters<typeof makeSnapshot>[0]),
    });

    render(createElement(ModelPicker, { disabled: false }));
    fireEvent.click(screen.getByTestId('model-picker'));

    const menu = document.querySelector('.model-menu');
    expect(menu?.className).toContain('max-h-[min(34rem');
    const modelScroll = screen.getByTestId('model-list-scroll');
    expect(modelScroll.className).toContain('flex-1');
    expect(modelScroll.className).toContain('max-h-[min(22rem,52dvh)]');
    expect(screen.getByTestId('effort-menu').className).toContain('shrink-0');

    fireEvent.click(screen.getByTestId('model-channel-toggle'));
    const channelScroll = screen.getByTestId('model-channel-scroll');
    expect(channelScroll.className).toContain('max-h-[min(9rem,24dvh)]');
  });
});
