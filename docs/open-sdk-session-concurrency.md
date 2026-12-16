# Open SDK：查询取快照，写操作串行

适用于 `packages/open-sdk`
的 Viewer 和 Editor。**只让查询的快照捕获参与 FIFO，不让查询的异步执行占用 FIFO。**
不按工具名特判，不引入并发模式开关，不改变 MCP 线格式或 Daemon 协议。

## 1. 问题与保护边界

- `src/mcp-apps/view.ts` 的 `runtime.query` 直接调用
  `client.callTool`；浏览器操作队列只串行化编辑、保存、关闭和状态刷新。Layer 1
  `server.ts` 把请求的 `extra.signal` 传给工具。`src/mcp-apps/index.ts`
  中，两种宿主均将声明的 Query 注册为 `readOnlyHint: true` 工具，调用
  `session.query`。`session_state` 直接读
  `session.state()`，不排队；旧 EmbeddedView 资源工具也不经该查询队列。`embed_events`、`embed_open`
  等是应用声明的名字，不是 Open SDK 内置接口。
- `src/session.ts` 的 `enqueue`
  用 Promise 尾链等上一个任务完成，失败不会毒化后续任务。目前查询连
  `await queryDef.execute(...)`
  和返回值校验都在队内。一次默认 20 秒的事件轮询能让后面的 Query 和写操作等 20 秒，两个连续超时可达 40 秒。Layer
  1 客户端默认请求超时为 30 秒。阻塞的是打开、转发等依赖此队列的路径，并非本地握手或所有
  `session_state` 都持同一把锁。延长超时不能消除阻塞。
- `createOpenSession`
  返回前已完成输入 Bundle、精确类型、codec.load、初始 target 和草稿加载，没有另一个待等的初始化锁。输入
  `bundle`、`originalModel` 是基线；`model`
  是当前内存文档，`confirmedModel/confirmedCid` 是最后确认点。`dirty`
  由两份模型深比较得到。当前 `state()` 和 `model`
  getter 已返回副本，不承诺等待尚未提交的写。
- 必须串行的是**完整写事务**：`apply` 校验并提交有变化的模型才增 revision；成功
  `restoreDraft` 增 revision，即使内容相同；`save`
  的派生、回读验证、CAS 和确认点推进不能交错，冲突不推进；`discardDraft`
  不增 revision。保留 pending/staged draft、target
  base、订阅发布和报告顺序。Query 不能提交、改 dirty、作废 staged
  draft、发布或产生报告。`reportQueue` 与写队列独立。
- `close` / `suspendAndClose` 立即设为
  `closing`，排在已受理写之后，只提交届时的 confirmedCid，不隐式保存脏模型。`prepareOpenSessionShutdown`
  可暂存草稿但未关闭；`negotiateShutdown`
  在队内复查脏状态、决定拒绝或进入 closing。`abort`
  立即中止 lifetime 并将终态收尾排队；不能因为查询取消而中止已受理写。保留
  `run.ts` 的 shutdown finalize、报告、响应 flush、channel
  drain 与异常断连语义。

## 2. 方案取舍

1. **普通读写锁不解决问题。**
   即使两个读者能同时轮询，写锁仍要等最后一个读者释放。错峰续订可能让写者饥饿；写者优先则会让后来的读也排在写之后。`apply/save/close`
   仍可等一个完整轮询周期。
2. **A：直接读取最近已提交模型。**
   在同一个同步片段中复制模型与 revision，释放后执行 handler，读不等写。但
   `apply(); query()`
   在尚未 await 写时会读到旧版，打破当前前序写可见性，也改变既有
   `authoritative query context` 用例。没有必要为了消除读阻塞而改掉这个保证。
3. **B：读写锁 + 独立长轮询通道。**
   需要调用方识别并声明特殊读、维护两套取消和退出行为；漏标任一慢查询仍能堵住写。按
   `embed_events`
   字符串分流不可泛化。若将来需要不复制模型的事件流，可独立设计；本次不做。
4. **推荐 A′：FIFO 快照 + 队外执行。** 复用现有
   `enqueue`，队内只做同步检查和快照。保留写前后可见性，不新增锁、调度配置或第二套工具。代价是查询仍等排在前面的慢写，且并发长查询会同时持有多份模型副本；不解决同步 CPU 密集任务、外部通道串行或作者在写回调里等待同一 session 队列的自锁。

## 3. 可执行契约

### 调用、快照与返回

- 保留
  `session.query(name: string, input: unknown, signal?: AbortSignal): Promise<CallToolResult>`
  和
  `ViewerQuery/EditorQuery.execute(model: Readonly<Model>, input, ctx)`。`OpenQueryContext`
  固定为只读
  `{ signal: AbortSignal; sessionId: string | null; revision: number }`。**将已有的 signal 从可选改为必有**，不新增第二个取消参数。实际调用已始终传 signal；直接构造 context 的作者和测试需补齐。`sessionId`
  只取可信宿主标识或 null。
- 调用时按原顺序检查
  `open`、名称、`cloneToolArguments`、作者输入 parser 和副本、取消状态；不可把原输入留到排队后再读取。立即登记一次快照任务。进队执行时再检查取消与
  `open`，在同一个不含 await 的片段内按现有
  `structuredClone → editor.model.parse → structuredClone`
  得到独立模型，与同一时点的 revision、sessionId、组合 signal 形成冻结 context。`enqueue`
  可以要求异步签名，但返回的只是快照，**不能返回 execute 的 Promise 或等待它**。
- 快照任务完成后，在队列外再次检查取消，调用一次 `execute`，等待后再次检查，再用
  `cloneToolResult`
  校验并隔离结果。维护原生多模态结果、`isError`、保留元数据规则及参数/结果各 768
  KiB 限制。查询失败只拒绝自身；MCP 仍走
  `formatErrorResult`，不改成成功空结果、不重试。队列尾只依赖快照完成；实现不能改成等待整个 query
  Promise。
- **顺序以取快照为准，不以响应为准。** 例如
  `W1 → Q1 → W2 → Q2`，即使调用方未逐个 await，Q1 见 W1 提交版，Q2 见 W2 提交版；W1 失败时 Q1 见上一个有效版。Q1 可以最后返回，不因当前 revision 变化被取消、重算或打上新 revision。多个查询可并发且各有自己的模型副本；`Readonly`
  是类型约束，不等于深冻结作者副本。返回值不自动加字段，需判旧的应用自行携带捕获的身份与 revision。
- 回调只获得副本、解析后的输入和 context，没有实时 `session`、`storage`
  或写事务。作者仍可能通过闭包访问共享 Map、嵌入通道或外部服务；SDK 不为这些副作用排序或回滚。Tower 应按 attachment 管理请求相关性、重复打开/释放及迟到响应，显式 await 必须有先后顺序的操作，不在同一个外部锁内等待
  `events` 与转发 `rpc`。修改父文档必须走 Operator。

### 取消、关闭和回包

- 每次查询用 `AbortSignal.any` 组合调用者信号（若有）、现有 session
  lifetime 和**仅供该轮开放期查询使用**的取消信号。调用者取消只影响该次请求；已有外部 abort 原因保持不变。绑定到每个查询的组合信号必须独立，不能清掉其他查询的取消能力。应用长轮询应把
  `ctx.signal` 传给实际等待的 I/O，在 finally 移除监听与定时器。
- **取消必须让公开 Promise 及时拒绝**，包括排在慢写之后和 handler 忽略 signal 的情况。用一次性取消监听与整个快照/执行任务竞速，预先检查已取消；第一项结算生效，取消时拒绝
  `signal.reason`，所有路径释放监听。队内未启动任务到点只检查取消，不调用作者；已启动任务即使迟到成功或失败也必须被观察并丢弃，不得出现第二个回包、未处理拒绝或状态变更。不要只在
  `await execute`
  后检查。SDK 无法强停不合作的 JS 或撤销已发生的外部副作用；不保证进程中第三方持有的句柄自动释放。
- 普通 `close` / `suspendAndClose` 进入 `closing`
  即拒绝新查询，并取消所有未完成查询（含等待快照的），原因
  `Error("Open session is closing")`。先建立关闭状态和共享 closing
  Promise，再触发取消监听，避免同步重入重复提交。已受理写照原 FIFO 排完；不能 abort 写使用的 lifetime。成功后新查询按现有
  `assertOpen` 拒绝 `Open session is closed`，重复 close 共享结局。
- `prepare`、自定义 veto、排队中的协商或进入 closing 前拒绝，不中断仍然开放的查询。`negotiateShutdown`
  **实际进入 closing**
  时执行同样的查询取消。若关闭提交失败、协商中途取消或草稿失败而恢复
  `open`，为后续查询创建新一轮信号，旧查询不复活、不自动重试。恢复不得覆盖终态或已中止的 lifetime。保留前序写、CAS、草稿、可重试 close 及终态仅提交一次的保证。
- `session.abort()`、外部 signal、异常断连沿已有 lifetime 立即取消查询，拒绝理由沿用原 abort 原因；不等查询、不产生新提交，仍由写队列完成终态。无论如何退出，都不能在
  `complete`、`session.closed` 或 runner 里 `await` 所有作者 handler。
- `close`、`suspendAndClose` 和 `onShutdownRequest` 的 prepare / finalize（含
  `negotiateShutdown`）均不等待在途 Query 的作者 Promise。进入 closing 后，MCP
  只等查询取消产生的工具错误回包，不等实际轮询结束。应用自定义退出钩子也不应自行等待长轮询，否则 SDK 无法替它解除等待。
- `run.ts` 的 `createDrainingChannel` 记录请求 id 和 pending
  sends，正常退出仍等已受理响应发送完（默认最多 5 秒，独立于报告 drain）。**仅让 close 越过长查询，而不及时结算该查询的 MCP
  handler，仍可能白等 5 秒。**
  保持原回包顺序约束：不强制两个工具响应的相对先后，正常可写通道上各自按 id 完成后再关通道。调用方已取消的 MCP 请求可能由上游 SDK 抑制回包；断连或中断不承诺送达，不以删除 drain 或假回包解决。

## 4. RED 验收与迁移

使用现有 mock、deferred
gate 和假时钟；不依赖真实 20 秒延时、Daemon、Tower 或特定工具名。每个阻塞用例在 finally 释放 gate，**在释放前**断言被测操作已结算；仅比较发起调用当下的同步状态不能证明并发。

1. `test/session.test.ts`：让两个独立 query 均进入并挂起，再让第三个快读、`apply`、`save`
   依次完成；第一批读仍未结束且各自返回原版。反向用慢写夹住 Q1、W2、Q2，检验前序写可见、后续写不等 Q1、模型隔离、冻结 context 与 revision 一致。保留已有
   `authoritative query context`
   两个用例的实质断言，补充非可选 signal 的类型断言与慢写后取消。
2. 同文件覆盖预取消、排队取消、运行中合作/不合作取消、迟到 resolve/reject、调用者取消不连坐、输入/结果无效与同步抛错。`close`、`suspendAndClose`、协商成功、`abort`
   各自能越过未释放查询；close 仍等待先前慢写并只提交正确 CID。覆盖 prepare 不取消、协商拒绝、提交失败恢复后新信号、重试关闭、终态查询拒绝及无额外订阅/报告。
3. `test/mcp-apps-server.test.ts`：真实 MCP
   Client 与内存 transport 并发调用多个查询，挂起期间 Viewer 快读和 Editor
   Operator、save 可完成，错误仍为原生
   `isError`，Viewer 不新增写工具。`test/drain.test.ts`：不合作查询保持挂起时调用 close，确认查询错误与关闭成功响应按各自 id
   flush，runner 在未推进到 drain 上限前完成，终态后迟到结果不再发包。
4. 回归 `session`
   的 TC-04/10、TC-07–11、`save-target`、`report-session`、`run`、`run-lifecycle`
   与
   `viewer`；确认取消写不提交、CAS 冲突、草稿、退出协商及发送顺序不退化。实现时同步
   `src/session.ts`、`src/declarations.ts`
   的注释和包 README 的 Query 顺序、signal 与迁移说明。预期无需修改浏览器桥、工具注册、通道协议或依赖。
