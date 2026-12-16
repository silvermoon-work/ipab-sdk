# Embedded Session 桥验收

依据[最终契约](./embedded-session-bridge.md)。自动化使用真实
`connectMcpAppView`、可控的窗口消息、内存 transport 和假时钟；不读取真实会话、拨号到固定端口或启动 Daemon。断言以两端线上消息、调用次序、响应和资源释放为准，不以内部缓存作为成功依据。

## 定向验证

在仓库根、已备齐工作区依赖时执行：

```sh
mkdir -p .test-work
export TMPDIR="$PWD/.test-work"
node_modules/.bin/tsc -p packages/app-sdk/tsconfig.build.json
cd packages/mcp-apps-sdk
node_modules/.bin/vitest run --root . --config ../../vitest.config.ts \
  --tags-filter '(unit or mock) and !release-e2e' \
  test/embedded-session-host.test.ts test/view.test.ts --reporter=dot
```

RED 基线（实现前）：两文件均实际执行，65 项中 39 失败、26 通过。TC-E23 子 RPC 实为 7 次而非 5 次；子上下文未出现在外层 wire；自身待发上下文未先于消息刷新；错配响应被透传；终态及降级仍有监听；工具通知与 teardown 接口尚缺。包类型检查及类型感知 lint 同样因新接口未实现而未通过。此记录不是 GREEN、根检查或实机验收结论。

## 手工场景

首次 GREEN 已用构建后的
`/view`、内存窗口和合成数据手动检查 1、3–7 的 SDK 部分：同会话多挂载与撤槽、消息顺序及授权、链接拒绝及主题、工具定向、确认后模拟 detach、超时和紧急释放。另发现复用选项后授权与路由可变、缺少工具名或资源 URI 仍被转发，已加入四个回归用例。第 2 项竞态仅自动化覆盖；真实 Tower、浏览器 DOM、Daemon 轮询与 detach、只读工具策略及验收会话均未手工执行。

实机部分只在另行授权的独立测试环境、一次性会话和合成数据上执行。准备可观察请求顺序、手动延迟或拒绝回复的外层宿主，及可独立观察子 RPC、轮询和 detach 的测试容器。记录方法、匿名来源、顺序、状态码及次数；不得留存 frameUrl、令牌、消息正文。

1. **来源与清理**：H 挂同一会话的 A、B，A 内挂 G。先写 H、B，再写 A、G。确认外层依次合成至
   `[H,A,G,B]`，清 H 后 `[A,G,B]`，撤 A 后 `[B]`，清 B 后
   `[]`。第二外层复用同名 embed，互不影响。子工具和资源只走其对应 transport；只读写入被拒，聊天及上下文不走该 transport。
2. **重挂与竞态**：延迟 A 的更新确认，追加旧代消息；新 iframe 用同键同代重挂，随后释放旧确认。确认上游先补偿移除旧槽，后写新槽；旧请求不回复新窗口，旧消息不发。让撤槽失败，检查错误回调及消息阻塞，显式更新成功后方能发新消息。
3. **授权与顺序**：先排自身防抖更新，再由子请求单条用户文本，紧接新更新。授权时上行顺序为更新、消息、更新，逐笔等确认；未授权、错误角色或多块拒绝。分别注入不支持、超时、错误结果；不回假成功、不重放，恢复后一次点击只发一次。
4. **宿主交互**：检查默认能力与单独启用日志、打开链接的差异；验证恶意或相对 URL 不触发开窗、拒绝时不导航。核对显示模式交集、拒绝及迟到决策；切换主题和宽度，确认仅实际变化下发，外层私有字段不透传。
5. **工具定向**：两个页签使用同名工具，仅向 A 投递 partial、完整 input、原生 result，B 不收到；另一次执行先取消，再投结果应无效。外层工具通知、普通子工具调用和状态变化不得触发自动广播。
6. **正常关闭**：同一页签连续关闭，确认只发一次 teardown；等待期间保留原 iframe，停止业务、轮询和尺寸监听。分别返回正确确认、错来源、错 id、错误及沉默。只有正确确认算成功；错误或超时报告未确认，均在 finally 移除 iframe 并按原策略 detach 一次，不额外 dispose，不推断已保存。
7. **紧急关闭**：模拟页面销毁、权限撤销、崩溃及初始化降级。检查同步清理、无重复 teardown、无监听或定时器残留，迟到事件无效。上游卸载应并行等待子桥至确认或超时；单页签关闭不影响兄弟。结束后清理测试环境自建资源。

## Open SDK runtime 增量验收

在仓库根、已构建 Layer 0 和 MCP Apps SDK 时执行：

```sh
mkdir -p .test-work
export TMPDIR="$PWD/.test-work"
cd packages/open-sdk
node_modules/.bin/vitest run --root . --config ../../vitest.config.ts \
  --tags-filter '(unit or mock) and !release-e2e' \
  test/mcp-apps-view.test.ts test/viewer-view.test.ts --reporter=dot
```

自动化在真实 `bootViewerView`、`bootEditorView` 和子 `connectMcpAppView`
间使用可控内存窗口与 transport。类型边界另用仓内
`tsc --noEmit -p packages/open-sdk/tsconfig.json`
从根验证；Vitest 通过不代表类型通过。

以下 Tower 端到端场景在 Viewer 与 Editor 各跑一遍，当前未执行，沿用前述实机隔离及记录约束：

1. **绑定与权限**：在 mount 中解构工厂，按 `uiKind`
   创建桥。仅一次外层握手，boot 句柄仅有 dispose；两个 runtime 均无
   `viewClient`。Viewer 的当前与订阅 meta 仅含 status、bundle，不能取得 apply/save。分别挂只读和可写子 attachment，确认授权由打开子应用时的权限决定，切换展示用 readOnly 不改变授权。非 MCP 仅传 handle 即降级。强传另一活连接须在设置 iframe 地址或请求 events 之前同步失败。
2. **真实 Selection**：Tower 防抖提交 H，计时到期前在子编辑器选择 A。外层只见一次
   `[H,A]`，延迟确认时两方均未成功；外层拒绝时两方均收到错误，不写子缓存。验证子工具仅投原 attachment，复用配置对象不改变目标和授权；聊天默认拒绝，逐桥显式启用后才可发。
3. **页签与页面**：卸载一桥，确认 ack 后由宿主移除 iframe、detach，兄弟及父继续工作。单独调用 runtime.close 观察 Open
   close 工具，不得等价于销毁页面。主动 dispose、mount 建桥后抛错、unmount 抛错均检查同步释放和旧工厂拒绝再建，unmount 最多一次。
4. **上游退出**：同时打开两个子页签，保持订阅轮询。上游 teardown 开始即禁止新桥、停止 Open 订阅和轮询，原 iframe 保持可回复；让一子先确认，另一子分别确认或超时。上游不得提前收到回复；最终由 boot 句柄 dispose 才卸载 DOM。另试等待中主动 dispose，确认立即释放、无重复请求、迟到事件不复活。
