# Halo Browser Relay (Chrome Extension)

Lightweight Manifest V3 Chrome extension that connects isolated per-session Tab Groups (`Halo`, `Halo 2`, ...) to the Halo host so agents can reuse your real browser login state without stealing tab focus.

## Load Unpacked

1. Open `chrome://extensions` in Chrome (or Chromium / Edge).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `packages/chrome-extension`.
4. Pin **Halo Browser Relay** from the extensions toolbar menu.

## Connect to Halo

1. Start the Halo `ChromeRelayBridge` host service (it writes the local endpoint config to `~/.halo/chrome-relay.json` with `0600` permissions).
2. Click the **Halo Browser Relay** extension icon.
3. Enter the `port` and `token` values from `chrome-relay.json`.
4. Click **使用此浏览器 / 重连**.

## Capabilities

- **Per-session Tab Group isolation**: Each `scopeId` gets its own color-coded Tab Group (`Halo`, `Halo 2`, ...).
- **Non-intrusive background operation**: Tabs are created with `active: false` and never steal focus from your current tab.
- **Auto-grouping**: Tabs opened from links inside a Halo-managed tab are automatically grouped into the same session Tab Group.
- **Supported commands**: `open`, `snapshot` (interactive tree with short refs `e1`, `e2`, ...), `click`, `type`, `screenshot`, `listTabs`, `closeGroup`.

## Security Notes

- **Loopback only**: The host bridge binds exclusively to `127.0.0.1`.
- **High-entropy token**: Connections require a 256-bit random token verified using SHA-256 + `timingSafeEqual`.
- **Origin validation**: Only `chrome-extension://` origins are accepted; regular web pages are rejected with HTTP `403`.
- **Minimal permissions**: Requests only `tabs`, `tabGroups`, `debugger`, `activeTab`, `storage`, and `alarms`.
- **Config protection**: The local config file is written atomically with `0600` permissions.
- **Token rotation**: Regenerating the token immediately disconnects existing sessions (close code `4001`).
