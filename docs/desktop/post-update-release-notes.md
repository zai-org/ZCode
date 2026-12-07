# Post-Update Release Notes

发布日志由 infra 通过 API 直接编辑 runner 共享目录中的 `latest.yml`，并保留 electron-updater 兼容的 `releaseName` / `releaseNotes`。z-code CI 不再生成单版本 `changelogs/vX.Y.Z*.md`、不读取根目录 `CHANGELOG.md` 注入日志，也不生成独立的 `latest-en.yml`；approve 放行后先校验共享目录中的清单，校验通过后才上传。

自动更新下载完成后，main 进程会把当前版本说明持久化到 `pendingPostUpdateReleaseNotes`，并把同一份 payload 随 `update-downloaded` 状态广播给 renderer。左上角更新按钮 hover 时按当前 UI 语言选择 `releaseNotesByLocale` 中的 Markdown 展示；若旧 feed 没有多语言字段，则回退到默认 `releaseNotes`。如果用户尚未安装就重启应用，且 pending 版本仍高于当前应用版本，main 会用这份 payload 恢复待安装状态，但不会提前把它作为安装后的说明发给 renderer 确认。

## Pending 的安装与失效

pending 只证明「曾经下载完成」，安装所需的更新器上下文（包路径、校验信息）是进程内存态，重启即丢失。因此 manifest 是 pending 生命周期的唯一事实源，安装前必须先向它确认：

- **远端仍提供该版本**：启动检查会清掉恢复出的待安装状态并重新下载；已下载的包命中缓存，不会再次下载，随后可直接安装。
- **远端已回滚到不高于当前的版本**（灰度撤回、manifest 回滚）：启动检查与用户点「安装」触发的那次确认都会判定 pending 失效，撤掉待安装提示并清除持久化的 pending，更新入口回到「已是最新」。已回滚的包不再安装。
- **检查尚未完成时用户点「安装」**：不跳过确认直接下载，否则更新器因缺少版本信息拒绝安装，pending 也无从失效，每次启动都会重复提示。此时安装入口向 renderer 明确 reject，由在途的（或由此触发的）那次 manifest 检查按上面两条裁决；裁决完成后按钮恢复，远端仍提供时用户再点即装。

本进程内真实下载完成（非恢复）的待安装状态不因远端回滚清除：包完整可装，仍按既有规则等待显式安装。

回滚场景的运行时验证：`pnpm --filter @zcode/desktop test:auto-update-rollback-pending-smoke`。它打包真实 `autoUpdater.ts` 与 `AppImageUpdater`，用本机 HTTP 服务作为更新源，分两个进程模拟「下载完成后重启」，安装走 renderer 使用的同一 IPC 入口。四个场景 = {远端仍提供, 远端已回滚} × {启动检查收口后点安装, 检查在途时点安装}，并断言重启后不会重新下载安装包。它不等于真实 Linux AppImage 文件替换验收。

若用户未通过本次自动更新链路安装（例如官网安装包跳级升级），磁盘里可能仍残留**更低版本**的待展示说明；启动时若 semver 判定该版本低于当前 `app.getVersion()`，会丢弃该 pending，避免弹出旧版更新日志。「低于当前版本」与「远端已回滚」是两种不同的失效：前者只看本地版本号，后者必须由 manifest 确认。

当前 Root 收到安装后待展示说明时会静默 ack，避免弹窗打断用户。Markdown 渲染沿用现有消息渲染能力。
