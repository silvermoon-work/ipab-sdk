# Embedded Session：每个 View 只对上游代表自己和自己的子树

第 1–3 节为 Layer 1 契约（破坏性变更），范围为 `packages/mcp-apps-sdk/src/` 的
`view.ts`、`embedded-session-host.ts`、`embedded-session-types.ts`，以
[MCP Apps 稳定版 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)
为准。不改变 `ipab.embed/v1`、HTTP iframe 沙箱或废弃的 `srcdoc`
链路。新增桥类型随现有桥从根和 `/view`
导出；浏览器代码不引入 Node 运行时。第 4 节补充 Open SDK 接入设计（待 RED）。

统一入口
`createEmbeddedSessionHostBridge(options)`：一个实例只绑定一个 handle 和一代 iframe。选项创建时固定，回调闭包代表该嵌入，不从子参数取身份。只接收当前
`iframe.contentWindow` 的 JSON-RPC
2.0；校验 id、方向、参数再执行。`ui/initialize`
成功回复即 ready、`ui/notifications/initialized` 幂等；业务请求未就绪回
`-32000`，通知丢弃。请求须带字符串或数字 id；无 id 的请求型方法直接忽略，无副作用。响应沿用子 id，通知永不回复；未知方法
`-32601`，参数错误 `-32602`，策略拒绝 `-32000`，意外失败
`-32603`。不记录 frameUrl 或消息正文。

## 1. 外层 Agent：一个客户端，一条有序写入链

`CreateEmbeddedSessionHostBridgeOptions`
改为按 handle 类型区分的联合，不能用一组可空字段互相猜测：

- `handle: EmbedMcpAppSessionHandle`：必填
  `iframe: EmbeddedSessionIframeLike`、`transport: EmbeddedSessionTransport`、`parentView: McpAppViewClient`。`parentView`
  是 `connectMcpAppView`
  返回的活实例，客户端类型带模块私有唯一符号品牌，内部按实例注册协调器；不接受仅实现同名方法的对象。缺失、伪造、已关闭均在挂载、监听及轮询前同步抛
  `TypeError`。绑定即授权贡献上下文，聊天另须 `allowMessages?: boolean`
  显式为 true（默认 false）。
- `handle: EmbedWebAppSessionHandle | EmbedHeadlessSessionHandle`：`parentView?: never`、`allowMessages?: never`，只传 handle 即可。无需 iframe、transport 或浏览器环境，返回对应 degraded 桥；工具通知返回 false，teardown 直接完成，dispose 无操作。
- **无回退。** 子 `ui/update-model-context` 和 `ui/message`
  只走该外层连接，永不调用 `transport.rpc`。稳定版无这两个能力键，不据空
  `hostCapabilities` 推断不可用。上游不支持时转回真实
  `-32601`，拒绝或超时同下；外层关闭则同步释放绑定桥。不存在“仅写子缓存成功”、兼容开关或模拟上游。

**Tower 迁移示例（不假设 Tower 现状）：** 拿到 handle 后先按 `uiKind`
收窄；创建 MCP 编辑器桥时必须传 Tower 自身更新上下文用的同一个 view，允许发聊天的桥再开
`allowMessages`。没有连接就不能创建 MCP 桥。无需改写 Tower 自身 update/schedule 或子应用调用。仅保留当前挂载的内存槽，供 Tower 下次更新时合成；不双写子会话缓存，不读回或删除历史 Daemon 缓存，也不跨重挂恢复。

- **来源与线格式。** 客户端持有自身槽和按桥注册顺序排列的子槽。键为客户端内的
  `embedId`，所有权用每次挂载唯一令牌，不以 `childSessionId` 或默认
  `generation=1`
  判重。同键重挂先使旧桥失效并移除旧槽，新代从空开始；异步完成和清理均核对令牌。重挂使用新 iframe，复用同一 WindowProxy 无法辨认迟到的旧文档消息。不同客户端完全隔离。
- `ui/update-model-context` 接收 `McpAppModelContextParams`
  的 JSON 子集：文本块数组、对象 `structuredContent`。每来源先按现有
  `normalizeModelContext`
  独立快照化（保留空白、动态 JSON 围栏），然后自身在前拼接所有非空块，仅发
  `{content:[...]}`，不加标题、不按内容跨来源去重。非文本或非法 JSON 整次拒绝，不丢块、不改槽。`{}`、空数组或仅空文本且无结构数据只清本槽；本地
  `null` 同义。全部空也发
  `{content:[]}`。孙层由子客户端先合成，父只替换对应子槽，不解析文本、不信任子声明的来源。
- **顺序。** 自身
  `updateModelContext`、`scheduleModelContext`、子更新、撤槽、`sendMessage`
  与子消息共用 FIFO。仅自身 schedule（含带 debounceMs 的 update）合并末值、共享等待者；立即自身更新替代待发自身值。子更新遇待发自身值则取消定时器、一起提交；消息先封存此前待发值，后到更新不得越过消息。无效输入不动待发值。仅空闲且合成值与最近确认相同的非清空 schedule 可跳过。出队才按已确认槽和本次变更合成，逐笔等上游响应；只有成功才提交。失败拒绝该批全部等待者，不污染后续队列，不重放被拒内容。
- **消息屏障。** 以现有
  `McpAppViewClient.sendMessage(text: string, options?: {timeoutMs?: number}): Promise<void>`
  为上限。子请求与上行均为
  `{role:"user",content:[{type:"text",text}]}`，text 是字符串。只接受单元素数组，不另做对象转换；多块、图片、资源和其他角色回
  `-32602`，不拼接、不改角色。未授权回
  `-32000`。等待前序更新和待发刷新成功，再发消息并等待真实回复；干净时不重复写。刷新失败后标记未同步，已排队及后续消息均失败，直至一次显式成功更新；不可自动重发消息。上游 RPC 错误保留 code/message/data；`result.isError:true`
  为失败（`McpAppRpcError(-32000, …)`，现有 sendMessage 尚未检查此字段），超时或无效响应
  `-32603`，不得回假成功；成功才回 `{}`。
- 撤槽立即失效，丢弃旧代未发任务；若可能已上行，紧跟在途请求补发剩余快照，失败经
  `onError(BRIDGE_RPC_ERROR)`
  报告并保留未同步标记。迟到回复不得覆盖确认值、回应新代或复活旧槽。客户端关闭拒绝待发及排队任务、清定时器和注册；不再向关闭的客户端写入。SDK 只能保证本地顺序，不能撤回已被外层执行的请求。

**验收**：用真实 view 客户端和可控 postMessage 父端，验证自身 H、同 session 不同 embed 的 A/B、A 内孙 G 得到
`[H,A,G,B]`；清 H、撤 A 后依次为
`[A,G,B]`、`[B]`。覆盖同键同 generation 重挂、迟到 ack、定时器跨消息、拒绝/超时后无消息、恢复后只发一次、MCP 缺连接的类型及运行时失败、非 MCP 仅传 handle 成功。

## 2. 本地宿主：能力只描述实际处理器

新增下列桥选项；`MaybePromise<T>`
表示同步或 Promise，非新增依赖。默认握手仍只返回
`serverTools:{}`、`serverResources:{}`。不复制外层 capabilities；该稳定版不为 ping、消息、模型上下文或显示模式捏造能力键。

- `ping`：本地回
  `{}`，允许握手期间探活，不推进握手。view 端也应答来自 parent 的 ping。
- `notifications/message`：`onLog?: (params: {level: LoggingLevel; logger?: string; data: unknown}) => MaybePromise<void>`，level 取 MCP 八级。仅配置时声明
  `logging:{}`。无处理器丢弃；异常报
  `onError(BRIDGE_RPC_ERROR)`，不进入聊天、控制台或 Daemon。
- `ui/open-link`：`openLink?: (url: string) => MaybePromise<boolean>`，仅配置时声明
  `openLinks:{}`。只接受绝对 HTTP(S) URL，交宿主逐次决定；true 回
  `{}`，拒绝或禁用 `-32000`，非法 URL `-32602`。SDK 不自行开窗。
- `ui/request-display-mode`：`availableDisplayModes?: readonly EmbedDisplayMode[]`
  与
  `requestDisplayMode?: (mode: EmbedDisplayMode) => MaybePromise<EmbedDisplayMode>`
  成对提供，列表须含当前模式。只在 `hostContext.availableDisplayModes`
  公布可用模式，与子
  `appCapabilities.availableDisplayModes`（若有）取交集。非法枚举
  `-32602`；禁用、不支持、拒绝均回 `{mode: 当前值}`。回调返回实际模式，合法才走
  `updateControlParams` 并回 `{mode}`，不直接操作全屏。
- `tools/call`、`resources/read`：仍只经
  `transport.rpc({embedId,payload}, {signal})`
  到对应子会话，保留原 result/error 和只读策略；核对响应 embedId、id、当前代，不调用 parentView 的工具或资源。

显示模式初值若与子声明冲突，初始化拒绝
`-32000`；后续控制更新不能切到子未声明模式。异步模式决策过期时返回最新实际值，不覆盖更新。保留本地主题、容器测量、尺寸防抖、`ipab.embedded/readOnly`
和 size-changed 两种现有拼法。外层宿主变化由容器在现有 `onHostContextChanged`
中选择映射到各桥
`updateControlParams`，不透传外层尺寸、权限或私有字段。握手取最新快照，之后仅有效变化发
`ui/notifications/host-context-changed`，view 继续浅合并。

**边界及验收**：默认握手逐字段不变；逐项启用、拒绝、回调抛错、模式交集与异步竞争均检验回复和真实通知，断言本地方法零 transport 调用。`tools/list`、`resources/list`、订阅、list_changed、App 暴露工具、文件下载、实验能力、sandbox-proxy 消息不做通用转发或宣称支持。`ui/notifications/session-state-changed`
仍是 IPAB 扩展，不是工具流。

## 3. 向下生命周期：按桥投递，先请求再释放

桥新增
`notifyToolInputPartial({arguments})`、`notifyToolInput({arguments})`、`notifyToolResult(result)`、`notifyToolCancelled({reason?})`，均返回 boolean。arguments 为 JSON 对象，result 为
`McpAppToolCallResult`（含原生 content，保留 `_meta`），reason 为字符串。对应
`ui/notifications/tool-input-partial`、`tool-input`、`tool-result`、`tool-cancelled`，params 原样、无 id。view 新增
`onToolInputPartial?: (params: Record<string, unknown>) => void`，其余沿用现有回调。

每代只描述触发该子 View 的一次工具执行：ready 后 partial 零到多次 → 完整 input 一次 →
result 一次；取消可在 result 前任意阶段终结。仅实际 post 成功返回 true；无窗口、未 ready、终结、参数或次序错误返回 false，不缓存。**调用方持有执行到桥的映射**；外层工具事件、子自行
`tools/call` 的响应和 events 快照均不能推断归属。现有 `EmbedControlEvent`
只有状态、视图变化和撤销；自动投递须 Daemon 提供归属、顺序及去重信息，非本期要求。

**以 Tower 关闭一个编辑器页签为例：** 卸载的是该页签 iframe 中的 MCP App
View 和对应桥，不是关闭 Tower、兄弟页签或杀掉编辑器/Daemon 进程。Tower 应在移除 DOM
**之前**发起 teardown。等待期间保留可收发的原 iframe、响应监听和超时计时器；停止该桥轮询、业务 RPC、尺寸和主题监听，撤下该槽。确认只表示 View 已应答，不保证保存。超时则拒绝并释放残留监听，Tower 可报告“未确认”，仍须执行下述 finally；子会话去留由原 detach 策略决定。

- 新增 `bridge.teardown(reason?: string): Promise<void>`、选项
  `teardownTimeoutMs?: number`（默认 1000，正有限整数）。首次调用立即停止业务和撤槽；已初始化且窗口可达则发一次
  `ui/resource-teardown` 请求，params 为 `{reason}` 或
  `{}`，使用跨代唯一字符串 id。保留仅收响应的监听，只匹配原窗口、版本、无 method、相同 id、result/error 二选一。`{}`
  成功 resolve，RPC error 拒绝
  `McpAppRpcError`，发送失败或超时拒绝 Error；无可通知对象直接 resolve。并发或重复调用共享同一结局，所有出口 finally 清理；不等待外层上下文网络完成。
- **正常移除只调用
  `await bridge.teardown(reason)`**。调用方在 finally 中移除 iframe 并由原渠道执行
  `detach`；即使超时仍 detach。teardown 自身完成桥释放，**不再调用 dispose**。桥不拥有 detach，不改 dirtyPolicy，不暗示已保存或关闭子进程。
- **紧急释放 `bridge.dispose(): void`**
  用于页面销毁、框架只允许同步清理、权限撤销等不能保留监听等待的场合。可达时尽力发一次 teardown，同步释放全部资源；若打断已有等待则以 Error 拒绝该等待，不重复发送。重复 dispose 无操作；先 dispose 再 teardown 无新请求，未曾开始等待则直接完成。两入口共享同一释放状态机，不是别名。
- 收到上游 teardown 时，view 先冻结新业务，并行通知其已绑定的各子桥（生命周期归属，不广播工具数据），有界等待后回复上游并 close；`onTeardown`
  同步抛错仍回复 `{}`。直接 `close()` 则同步 dispose 已绑定桥。终态
  `finished/interrupted/crashed`、撤销、`EMBED_FORBIDDEN/EMBED_REVOKED`、CSP/挂载/初始化超时降级走强制释放，已初始化尽力通知；保留原状态、错误和
  `onClosed` 一次语义。非 MCP 降级不挂监听；普通轮询失败仍重试，`detached`
  快照不等同于本 attachment 已撤销。
- 释放停止轮询和 RPC、abort、唤醒 retry、清理全部计时器、observer、媒体/DOM 监听、待响应及槽；所有异步续体再查存活性。已关闭桥即使最后公开 phase 仍是 ready 也不再响应请求、发通知或因迟到 initialize 复活。

**验收**：两桥同工具名只投指定窗口；覆盖乱序、重复、取消、错误来源/错 id、超时、错误回复、重复释放、卸载中重挂、终态与降级后零残留，验证 teardown
→ ack/超时 → detach 及 dispose 当场清零。

**RED 与迁移范围**：扩展
`packages/mcp-apps-sdk/test/{view,embedded-session-host}.test.ts`，使用假时钟、真实客户端和模拟窗口/transport，不依赖在线 Daemon。所有 MCP 桥夹具补 parentView；改写 TC-E23 的旧缓存断言：原七次 rpc 中只剩五次工具/资源请求，带 id 上下文只等外层回应，无 id 不写任何一端。保留其余回归场景。实现阶段同步包 README、类型和入口导出；本仓无其他实际业务调用点，Tower 等外部宿主需自行迁移。不改 Daemon、依赖或线协议版本；根检查依赖阻塞按 CONTRIBUTING 如实记录。

## 4. Open SDK：在 runtime 上绑定当前连接（待 RED）

**只增加 `runtime.createEmbeddedSessionHostBridge(options)`。** `bootEditorView`
已建立唯一连接，`bootViewerView` 复用它并显式挑选只读成员。直接暴露 `viewClient`
会同时交出任意 `callTool`、`sendMessage`、连接级 `close`
等权限；返回裁剪或复制的 client 又通不过 Layer
1 的实例校验。绑定工厂用闭包持有原实例，Viewer 显式委托同一方法，Editor 继承它。不开第二条连接，不增加 client
getter、独立工厂、boot 注入参数或兼容入口。

### 公共 TypeScript 契约

以下为现有接口的增量。类型取自
`@ipab/mcp-apps-sdk/view`，只对 MCP 分支去掉必填连接，保留非 MCP 分支的限制。不能对整个联合直接
`Omit`，否则丢失 iframe、transport 等分支字段。

```ts
type McpOptions = Extract<
  CreateEmbeddedSessionHostBridgeOptions,
  { handle: EmbedMcpAppSessionHandle }
>;
export type OpenEmbeddedSessionHostBridgeOptions =
  | (Omit<McpOptions, "parentView"> & { readonly parentView?: never })
  | Exclude<CreateEmbeddedSessionHostBridgeOptions, McpOptions>;

export interface ViewerViewRuntime<Model, State = ViewerViewState<Model>> {
  createEmbeddedSessionHostBridge(
    options: OpenEmbeddedSessionHostBridgeOptions,
  ): EmbeddedSessionHostBridge;
}
```

- `/mcp-apps/view`、`/viewer/view`、`/editor/view` 三个浏览器入口统一导出
  `OpenEmbeddedSessionHostBridgeOptions` 及 Layer 1 的
  `EmbeddedSessionHostBridge`、`EmbeddedSessionTransport`、`EmbedSessionHandle`
  类型。保持 boot 返回值 `{ dispose(): void }`；Node 入口不变。实现时同步 Open
  README 的 runtime 成员表与 Tower 用法。
- Tower 在 mount 拿到 runtime，收窄 `handle.uiKind` 后，MCP 调
  `runtime.createEmbeddedSessionHostBridge({ handle, iframe, transport })`，其他分支只传
  `{ handle }`。`transport`、DOM、授权回调及可选桥环境由调用方提供，原样遵循 Layer
  1；不要把 boot 的 `McpAppWindowLike` 强转成桥窗口。绑定方法可解构调用，不依赖
  `this`。
- 任何传入 `parentView` 的尝试（含绕过类型检查）同步抛
  `TypeError`，不挂载、不轮询。MCP 分支内部注入当前原 client，非 MCP 不注入。创建后调用方修改 options、handle 不得改变绑定。复用 Layer
  1 的按 `embedId` 重挂、授权、路由、错误和上下文队列，不重新实现协议。
- **Viewer 只读指当前 Open 文档。**
  runtime 只多这一个方法，不暴露原 client、Editor runtime、`apply`、`save`
  或写状态；`current` 与订阅的 meta 仍只有
  `status/bundle`。子桥不把子工具映射到父
  `runtime.query/apply`。子 attachment 权限由其自身授权和 Daemon 强制，不能把
  `controlParams.readOnly` 当作授权手段；如需只读子应用，在 `open`
  时申请只读。父 Viewer 不因此自动取得写权，也不擅改子 attachment。聊天仍须逐桥
  `allowMessages: true`，与编辑父文档无关。

### 生命周期与归属

1. `runtime.close()` 仍是 Open 会话的 `close`
   工具，不是销毁视图。正常移除某个嵌入，调用方先
   `await bridge.teardown(reason)`，finally 移除 iframe、按原通道
   `detach`，不关父连接或兄弟桥。若整页主动优雅退出，先完成各自卸载再调用 boot
   handle 的 `dispose()`；不新增 `destroy()`。
2. 同步 `dispose()`
   或 mount 抛错走强制路径：先禁止新建桥、取消 Open 订阅/定时器和监听，再
   `client.close()`
   同步释放绑定桥，最后调用已取得的 unmount（最多一次）。即使 unmount 抛错也不得残留桥。被捕获的 runtime 在 dispose、mount 失败或
   `client.closed` 后创建任何桥都同步抛 `TypeError`，无副作用。
3. 外层 `ui/resource-teardown` 由 Layer
   1 冻结连接、并行等待子桥应答或超时、回包并关闭。其 `onTeardown`
   **在等待开始时**同步触发：Open 此时只停订阅、清监听并拒绝新桥，不调用
   `client.close()`、`bridge.dispose()` 或会移除 iframe 的 unmount。保留 boot
   handle 的独立、幂等 dispose 供挂载方最终清理 DOM；若等待中主动 dispose 即强制打断。Open 不另建桥注册表、监听第二次 teardown 或代发 detach。

### RED 验收

- `packages/open-sdk/test/viewer-view.test.ts`：精确更新 `keyof`
  和实际键集合，只增加该方法；保留 Viewer
  meta、无写 API 及浏览器入口隔离断言。三个入口的类型一致，缺 MCP
  iframe/transport、任一分支传 parentView、非 MCP 开聊天均编译失败。
- `packages/open-sdk/test/mcp-apps-view.test.ts`
  与 Viewer 用例使用真实 boot、模拟父窗口、iframe 和 transport。两个 runtime 均验证仅一次外层
  `ui/initialize`；父 `scheduleModelContext(H)` 待发时子更新 A，外层收到一次
  `[H,A]`，子等外层真实响应，transport 不收上下文；子工具只发本 attachment，默认聊天拒绝。非 MCP 仅 handle 可降级；强传另一活 client 也在挂载前拒绝。
- 验证单桥优雅移除不关父；整页 dispose、mount 中建桥后抛错均同步释放并拒绝再建；上游 teardown 在子 ack/超时前不回包、不提前卸载，Open 订阅停止、无遗留轮询，最终 dispose 只 unmount 一次。无需在线 Daemon、真实 Tower 或重复 Layer
  1 全部协议用例。
