# 完整性记录也损坏的 release 无法通过重装修复

Status: done

所属：[03 已安装 release 损坏后无法自愈](03-corrupted-release-recovery.md) 的后续（4.0.0 工单）。

## 现象

ZCT-2125034051092520960（Windows → SSH，虚拟机断电后 fsck 修复过文件系统）与 ZCT-2125011590045523968（Windows → WSL），
客户端 4.0.0（`3bc8a247`）：

- 连接时 `serve --daemon` 失败：SSH 为 exit 139 `Segmentation fault`，WSL 无输出，显示 `Source Server daemon failed to start`。
- 用户点「重新安装远端服务」，每次都报 `Existing immutable release conflict`（两票共 5 次），设备一直无法恢复。

## 根因（2026-11-24 确认）

03 的修复只处理“记录完好、内容偏离记录”。记录自身缺失或无法解析时，`inspectExistingRelease`
（`packages/zcode-server-cli/src/runtime/immutableRelease.ts`）仍按规格判为冲突。断电、fsck 这类损坏不会只放过
`.release-integrity.json`，所以同一 archive 重装必然失败，只能 SSH 上去删除 `releases/<id>`。

```text
release 损坏（含 .release-integrity.json 丢失或不可解析）
  → serve --daemon 失败
  → 「重新安装远端服务」→ bootstrap 正常解压 → promote
  → inspectExistingRelease 读取记录失败 → conflict          ← 首次出错
  → 每次重装都失败
```

- 两票重装时，archive 自带的 bootstrap 都运行到 promote（exit 1，不是 139），说明远端系统库与新 archive 正常，坏的是已装 release。
- 日志里 `[redacted-path]` 吞掉了冲突原因，区分不出“记录丢失”还是“记录为空”；两者走同一分支。release id 含 archive SHA
  前缀，“identity mismatch” 可以排除。
- `releaseManager.pruneReleases` 的注释已知“缺少完整性记录的半目录会让重装冲突”，只在回收这一个来源上做了规避。
- 损坏来源：SSH 票推断为断电后 fsck；WSL 票未知。daemon 失败由 release 损坏导致：SSH 票高概率，WSL 票证据不足。

复现：本机 Docker `debian:13-slim` linux/amd64，3.19.0 linux-x64 官方包（`immutableRelease.ts`、`releaseInstaller.ts`、
`updateCommand.ts` 与 4.0.0 一致）。首装后删除记录并把 `runtime/node` 截为 0 字节，同 archive `update --from-archive --force`
两次都返回 `Existing immutable release conflict … ENOENT … .release-integrity.json`；只损坏 node、保留记录时重装成功。

## 决定与修复（2026-11-24）

- 记录缺失、读取失败或不是可解析的 JSON 对象时判为损坏副本，复用既有的隔离替换；记录能解析但身份不同、目标不是目录仍冲突。
  依据：记录在 rename 前写入 incoming，正常 promote 出的目录从出现起就带记录；目录名声明了 version、target 和 archive SHA 前缀，
  incoming 已按完整 archive SHA 校验。规格见 [R2 immutable promote](../../architecture/r2-server-cli-and-daemon.md)。
- 不补 fsync，不在 probe 中做完整性校验（与 03 相同）。
- 修复随 archive 内的 bootstrap CLI 生效。两位用户升级桌面端后 releaseId 变化，本来就能恢复；本修复让之后同版本的损坏可以自救。

## 验证（2026-11-24）

- 真实 CLI：同上 Docker 环境，把 3.19.0 包内 `runtime/server-cli.js` 换成修复后的构建。记录丢失或清零、同时 node 清零时，
  同 archive 重装返回 `applied:true`，node 恢复、记录重写、`releases/` 无隐藏残留；之后 `serve --daemon --prepare-credentials`
  进入 ready。记录可解析但 archive SHA 不同仍报 `identity mismatch`。
- E2E：R3A-BLD-12 第二轮损坏同时删除 `.release-integrity.json`，从向导失败页重装后 releaseId 不变、文件与记录恢复。
  本机 Docker runner（macOS → Linux arm64）PASS，run `local-docker-20261124091641-b47145`。该次运行临时让 onPrepare
  同时写 `process.env` 才拿到 remote release 目录（未提交）：自 `d31d79f19cc` 起本机 runner 的 worker 收不到
  `ZCODE_E2E_REMOTE_RELEASE_DIR`，同一 spec 未打补丁时在用例开始前失败（run `local-docker-20261124091023-a74c5a`），属 harness 存量问题。
- 未验证：Windows / WSL / Docker transport 的实际重装；x64 远端只经真实 CLI 验证，未跑 E2E。
