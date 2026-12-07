# chrome-extension-bridge

让 Browser Use 控制用户自己的 Chrome：Main 监听 127.0.0.1，用户 Chrome 里的「ZCode 浏览器连接器」扩展连进来，
成为 `type: "extension"` 的 backend。完整语义见
[spec](../../../../../../docs/browser-use/2026-11-18-chrome-extension-backend-spec.md)。

仅 `index.ts` / `contract.ts` 供外部消费；`resources/chrome-extension` 是随包发布的扩展本体。

不变量：

- 会话与 tab 归属只记在 `ChromeExtensionBrowserBackend`；扩展 service worker 无业务状态，Host 只缓存 descriptor 快照。
- 页面命令复用内置浏览器 `executeBrowserCommandOnView`，不在本模块重写页面语义；同一 tab 的页面命令串行。
- 同一扩展实例重连时 generation 递增，旧代次命令一律 `backend_unavailable`；会话归属保留到重连。
- 用户在 Chrome 调试提示栏点「取消」后，该 tab 不再自动 attach，必须由用户重新同意。
- WebSocket 升级只接受 `Host: 127.0.0.1:<port>` 与白名单扩展 Origin；入站消息全部经 zod 校验。
- `tabs.finalize` 与内置浏览器同语义：只标记状态，遗漏的 tab 不关闭。
