# Open SDK 查询并发验收

依据[会话并发设计](./open-sdk-session-concurrency.md)。验收以**未释放慢查询时其他操作已实际结算**为准，不以函数已经返回 Promise 或调用开始作为成功。`OpenQueryContext.signal`
必有；作者应将其传入实际 I/O，但即使作者不合作，公开查询、关闭和 runner 也不能无限等待它。

## 自动化

在依赖已就绪且工作区依赖包已构建的仓库根执行：

```sh
mkdir -p .test-work
export TMPDIR="$PWD/.test-work"
node_modules/.bin/tsc --noEmit -p packages/open-sdk/tsconfig.json
cd packages/open-sdk
node_modules/.bin/vitest run --root . --config ../../vitest.config.ts \
  --tags-filter '(unit or mock) and !release-e2e' \
  test/session.test.ts test/mcp-apps-server.test.ts test/drain.test.ts \
  test/run-lifecycle.test.ts test/save-target.test.ts test/report-session.test.ts \
  test/run.test.ts test/viewer.test.ts
```

`session.test.ts`
用显式 gate 和事件循环轮次确认快照、写入和取消的顺序；类型检查验证 signal 不可省略。`mcp-apps-server.test.ts`
走真实 MCP Client 和内存 transport。`drain.test.ts` 每次发送延迟 25
ms，假时钟只推进到 50
ms 时就要求关闭与查询按各自 id 完成并退出，不允许靠耗尽 5 秒 drain 上限通过。`run-lifecycle.test.ts`
覆盖注册到宿主的关闭回调、veto、prepare、finalize 和迟到作者异常。

## 手工与端到端场景

以下场景未实机执行。仅在另行授权的独立测试环境使用一次性 Viewer、Editor 和合成数据；不得连接现有 Daemon、验收会话或共享文档。记录匿名请求 id、进入与完成顺序、revision、状态、提交及响应次数，不记录内容或敏感标识。每次演练在 finally 释放全部测试 gate、卸载监听并关闭自建资源。

1. **并发读取**：Viewer 和 Editor 各发两个不同 id 的轮询，等双方进入且保持未返回。发第三次快速查询；要求立即获得快照。另发一次抛错查询，确认仅该 id 收到原生
   `isError`。Viewer 不新增写工具。Editor 在慢读挂起时编辑、保存；成功后再释放轮询，两者仍返回初始模型和 revision。
2. **写后读**：暂停 W1，在不逐个 await 的情况下提交 Q1、save、W2、Q2。W1 完成前所有后序操作等待；放行后保持 Q1 挂起，并暂停 save，确认 W2 未进入。保存确认后 W2、Q2 完成，Q1 最后返回且只见 W1。另试写失败、CAS 冲突，确认查询不见未提交状态，确认点不错误推进。
3. **独立取消**：分别在调用前、慢写后排队时、读取中取消一个请求。检查公开查询及时按原原因拒绝，未取快照者不执行，其他请求不受影响。分别让已取消的作者迟到成功和抛错，确认无二次响应、未处理拒绝、订阅或报告。调用者主动取消的 MCP 请求可能由上游抑制回包。
4. **主动关闭**：保留忽略 signal 的查询和已受理的慢写，调用 close 或 suspendAndClose。进入 closing 立即触发查询取消，拒绝新查询；已受理写仍执行。只释放写，确认仅提交最后确认 CID 一次，未保存修改不隐式保存；挂起模式按策略保留草稿。同步重入 close 不得重复提交。
5. **宿主协商**：保持不合作查询不返回。依次试 veto、脏文档不支持草稿的拒绝、prepare 成功和 finalize。拒绝或仅 prepare 时旧查询不被中止，实际进入 closing 时立即中止。此时不要放行作者；确认协商、查询错误、关闭回应和 runner 全部完成，响应按 id
   flush 后才断开。不要要求两个响应之间固定先后。
6. **恢复与中断**：注入提交失败、草稿失败或协商中途取消，恢复 open 后新查询获得新 signal，旧查询不复活且不重试。重试关闭成功。另试外部 abort、断连和提交失败交错；不恢复终态或额外提交。断连不要求响应送达。
