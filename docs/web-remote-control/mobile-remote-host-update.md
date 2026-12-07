# 手机一键更新远端 ZCode Server

状态：桌面服务端已实现（2026-11-12）；手机端按钮和确认框在独立的手机 App 仓库实现，不在本仓库。范围只限 SSH / WSL / Docker 线路上远端 ZCode Server 过旧（`upgradeTarget: "server"`）。

## 背景

手机远控的项目列表已经用 `remote-projects.readDirectory` 的 Host 投影显示「需要更新」等等待点，但只能提示用户去电脑上处理。远控的目标是控制电脑，所以手机应能直接让桌面更新远端服务。

## 合同

`IRemoteProjectService.updateHost({ id, force?, expectedTarget? })`，频道 `remote-projects`（窗口目录 `window-remote-projects` 复用同一服务对象）。

| 字段 / 结果                                                  | 含义                                                                                                                                                                          |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                         | remote-project Host ID（与 `readDirectory().hosts[].id` 相同）                                                                                                                |
| `force`                                                      | 缺省 `false`。只有用户在手机上确认中断运行中任务后才传 `true`                                                                                                                 |
| `expectedTarget`                                             | `force: true` 时必填，原样带回 `running-tasks` 结果里的 `expectedTarget`；缺少时抛 `remote-project.update-confirmation-required`                                              |
| `{ status: "updated", host }`                                | 更新完成并重新连接；`host` 为更新后的目录投影。首次握手后 Host 可能从地址身份合并为稳定身份，此时 `host.id` 与请求的 `id` 不同                                                |
| `{ status: "running-tasks", expectedTarget, runningTasks? }` | 远端有运行中任务，更新被守卫拒绝；`expectedTarget` 是本次执行目标（不含凭据）；`runningTasks` 原样透传共享协议的运行中任务清单（`SourceServerRunningTask[]`，含会话项与 worktree 操作项），缺省表示远端没有提供清单。确认后带 `force: true` 和同一个 `expectedTarget` 重试 |
| 抛错 `code: remote-project.update-unavailable`               | 该 Host 不是“远端过旧”（例如桌面端过旧、直连 Server、没有设备管理服务）；手机保持“去电脑上处理”                                                                               |
| 抛错 `code: remote-project.host-not-found`                   | Host 已不在目录中                                                                                                                                                             |
| 抛错 `code: remote-target-changed`                           | 确认期间线路已原位改址或换账户，旧确认失效；手机重新发不带 `force` 的更新                                                                                                     |
| 抛错 `code: remote-project.host-removed`                     | 更新期间在桌面移除并重加了该连接，旧请求不返回新成员实例                                                                                                                      |
| 其他抛错                                                     | 原样透传设备管理的错误码与消息，如 `source-server-update-in-progress`、`credentials-required`、`remote-install-failed` 等                                                     |

能力声明：`readDirectory().hosts[]` 新增 `canUpdateServer: true`（仅当该 Host 的 SSH / WSL / Docker 线路状态带 `upgradeTarget: "server"`，即远端版本低于桌面，必需或可选更新都算）与 `errorCode`（连接管理器当前公开错误码）。旧桌面没有这两个字段。手机只在等待点为“需要更新远端”且带 `canUpdateServer` 时显示更新按钮；手机调用时收到 `Method not found: updateHost` 也按不支持处理。

## 行为

```text
手机「更新」 → remote-projects.updateHost({id})
  → Host 按 hostId 选线路（优先 upgradeTarget=server 的线路，其次首选线路）
  → ISourceServerManagementService.updateSource({profileId, expectedTarget, force})   ← 与设置页「更新远端」同一条链
       ├─ setState(updating) ─┐
       ├─ 守卫拒绝（running-tasks）→ 返回 {status:"running-tasks", expectedTarget} → 手机确认 → force=true + 同一 expectedTarget 重试
       ├─ 失败 → 恢复更新前状态 + error/errorCode
       └─ 成功 → 重新连接（bindHost 可能把地址身份合并为 remote:server:<id>）→ online
  成功后按更新后线路解析的 Host ID 回读目录，返回 {status:"updated", host}
  每次 setState → onDidChangeState → broadcast state:projects → 手机重读 readDirectory
```

- 更新复用 `updateSource`：同一 Profile 只允许一个更新、操作日志、目标核验与运行中任务守卫都不变。手机只能在用户确认后发送 `force: true`，不能绕过守卫。
- 确认绑定目标：与桌面更新确认相同，force 重试传递首次被拒绝时的非敏感 `expectedTarget`，由 `updateSource` 在执行入口核验。Profile ID 可原位改址，确认期间改成另一地址、用户名或 WSL 用户后，旧确认报 `remote-target-changed`，不会把强制更新发到用户没有确认过的设备。
- 成功回读按解析身份：首次握手前被判为需要更新的 Host 使用地址身份（如 `remote:ssh:...`）。更新成功后的握手把成员合并到 `remote:server:<id>` 并删除地址行，所以端口返回更新后线路的 Host ID，服务按它回读。ID 未变时仍校验 `membershipId`，防止返回移除后重加的新成员实例。
- 桌面端过旧（`upgradeTarget: "controller"`）时拒绝，避免把较旧的桌面版本装到远端。
- 需要安装（needs-install）不走此入口：安装走连接链的安装确认（版本、大小、安装路径预览），不是同一条更新链。
- 进度与结果没有新增推送：连接管理器每次状态变化已经广播 `state:projects`，手机按既有目录变化订阅重读，能看到 updating → online 或失败后的错误。

## 验证

App 业务单测已退役（见[测试规格](../testing/unit-test-quality.md)），本改动不新增仓库内单测。已执行 typecheck、lint、`architecture:check --changed`；另用一次性运行时脚本（内存 SQLite + 假设备管理服务，不入库）验证：running-tasks 返回清单、确认后 force=true 成功并回读 online 投影、桌面端过旧报 `update-unavailable`、更新进行中错误码透传、Host 不存在报 `host-not-found`。真实远端更新与手机联动未实跑，端到端验证待桌面发布后补。
