# 可配置数据存储目录

## 概述

应用数据默认存储在 `~/.zcode/v2/`（`~` 即 `os.homedir()`）。用户可在「设置 → 通用 → 数据存储路径」中更改 `~` 对应的根目录，`.zcode/v2` 后缀不可更改。

## 目录结构

```
<dataBaseDir>/.zcode/v2/          ← 可配置的数据目录
  ├── logs/
  ├── perf/
  ├── sessions/
  ├── tasks-index.sqlite
  ├── telemetry-state.json
  └── ...

<dataBaseDir>/.zcode/workspace/default/  ← 非项目对话共享的真实工作目录

~/.zcode/v2/setting.json          ← Bootstrap 指针（永远在默认 homedir 下）
```

## Bootstrap 机制

`setting.json` 始终且只存在于默认 `homedir()/.zcode/v2/setting.json`，不跟随自定义目录迁移。它是整个路径切换的引导入口：

1. 主进程启动 → 从 `homedir()/.zcode/v2/setting.json` 读取 `dataBaseDir`
2. 如果有值 → 调用 `setDataBaseDir(dir)` 切换后续所有数据路径
3. 启动 host process 时通过环境变量 `ZCODE_DATA_BASE_DIR` 传递给子进程

路径解析优先级（`getDataBaseDir()`）：
1. `setDataBaseDir()` 设置的值（主进程 bootstrap）
2. `process.env.ZCODE_DATA_BASE_DIR`（host process 通过环境变量接收）
3. `os.homedir()`（兜底默认值）

## 复制行为

当用户更改数据目录时，会将旧目录的数据复制到新目录：

| 规则 | 说明 |
|------|------|
| **setting.json 及其瞬时文件不复制** | `setting.json` 是 bootstrap 指针，`setting.json.lock` 与 `setting.json.*.tmp` 是原子写入中间态，均只存在于默认 homedir 下；复制它们会导致迁移竞态或新旧目录冲突 |
| **已有文件不覆盖** | `force: false` — 如果目标目录已存在同名文件，保留目标版本。防止还原回旧目录时，新产生的数据被旧副本覆盖 |
| **新文件正常复制** | 源目录有、目标没有的文件会被复制过去 |
| **conversation workspace 暂未迁移** | 当前 `copyDataDirectory()` 只复制 `.zcode/v2`；`.zcode/workspace` 的非覆盖复制属于目标语义，待 CDD02/后续实现后再纳入数据目录迁移 |

### 场景示例

**正向迁移**（`/Users/a` → `/Users/a/test`）：
- `/Users/a/.zcode/v2/` 下的所有文件（除 setting.json）复制到 `/Users/a/test/.zcode/v2/`
- 目标目录如果不存在会自动创建

**还原**（`/Users/a/test` → `/Users/a`）：
- `/Users/a/test/.zcode/v2/` 下的文件复制到 `/Users/a/.zcode/v2/`
- 但 `/Users/a/.zcode/v2/` 里这段时间新产生的文件不会被覆盖
- `setting.json` 始终不受影响

## Windows 安装目录保护

Windows 上禁止把数据根目录设置到 ZCode 的安装目录或其子目录。原因是安装目录会被安装器和自动更新流程管理，若把 `<dataBaseDir>/.zcode/v2/` 放进去，后续更新可能覆盖或清理用户数据。

拦截规则：

| 来源 | 示例 |
|------|------|
| 当前桌面应用安装目录 | `process.resourcesPath` 的上级目录，例如 `C:\Users\{UserName}\AppData\Local\Programs\ZCode` |
| Program Files 安装目录 | `%ProgramFiles%\ZCode`、`%ProgramFiles(x86)%\ZCode`、`%ProgramW6432%\ZCode` |
| 用户 LocalAppData 安装目录 | `%LOCALAPPDATA%\Programs\ZCode` |

`packages/desktop/src/main/desktopRuntimeEnv.ts` 会在 Windows 打包态把当前安装目录通过 `ZCODE_WINDOWS_APP_INSTALL_DIR` 传给 host process。`packages/services/src/paths.ts` 在服务层按 Windows 路径规则做大小写不敏感的“等于或位于其下”判断，`packages/services/src/setting/settingService.ts` 在复制数据前执行该校验。UI 只展示错误提示，不作为唯一安全边界。

### 安装器阻断保护

Windows 安装包不会禁止用户选择任意安装目录。为覆盖历史版本已把数据放进安装目录的用户，NSIS assisted installer 会在用户选完安装目录、真正写入文件前检查最终安装目录及其子目录是否存在 `.zcode`：

1. 按 electron-builder assisted installer 的目录补齐规则计算最终安装目录
2. 若用户选择的是父目录，electron-builder 会安装到 `$INSTDIR\ZCode`，因此检查 `$INSTDIR\ZCode` 及其子目录
3. 命中后展示阻断页，提示安装目录或其子目录包含 `.zcode` 数据，继续安装或更新会让安装器清理历史会话和配置
4. 阻断页禁用“下一步”，并把“上一步”按钮加宽、文案改为“重选目录”
5. 用户点击“重选目录”后回到目录选择页，必须选择其他安装目录才能继续安装
6. 用户仍可取消安装器退出；不提供“忽略并继续”入口
7. 静默安装命中 `.zcode` 时直接退出失败，避免自动化安装绕过数据保护

该阻断保护只面向安装包流程，不替代设置页的数据迁移校验。

## UI 交互流程

1. 只读路径框默认显示当前生效路径（已配置的路径或 homedir）
2. 点击「选择文件夹」，通过系统目录弹窗选择新的根目录
3. 确认无误后点击「保存」
4. 按钮显示加载动画，选择按钮禁用，提示"正在复制数据，请勿关闭应用…"
5. 复制完成 → 提示"数据已保存，重启应用后生效。"
6. 复制失败 → 提示"数据复制失败，路径未更改。"（红色），可重新选择后重试
7. Windows 上若选择了 ZCode 安装目录或其子目录 → 提示"不能选择 ZCode 安装目录作为数据存储路径"，路径不写入配置
8. 用户重启应用后新路径生效

## 迁移中断与正常退出（本次交付契约）

正常迁移仍保留源目录和目标已有的同名文件。按实际缺失项补齐数据，不覆盖、不合并旧库。

```text
设置保存 → Desktop Main 登记迁移 → Host 写入迁移标记 → 独占复制缺失文件并校验
  → 完成凭据和系统密钥登记 → 原子写入下次启动路径 → 清理标记
```

- 关闭迁移所在 Host 或退出应用前，复用已有退出确认，增加迁移原因；默认不退出。只隐藏到托盘不打断迁移。
- 启动路径是唯一的切换提交点。迁移记录按目标保存，含迁移 ID、源/目标、既有文件和本次产物的完成证据。未提交继续用源；提交后核对实际目标和完成证据，不能因为旧标记残留就回滚。
- 仅目标缺任务库时，用 SQLite 在线快照生成唯一一份目标库；不额外备份，不单独复制活动 WAL/SHM。普通文件复制、凭据登记、快照和完整性检查不持源写锁；目标已有健康库时也不持源写锁、不合并。只有新快照的最后一次原子路径提交才短暂且无等待地拿源写锁，并在原连接验证版本和主库身份；源库在快照期间发生提交、竞争写锁或替换时保留原路径，未生效快照可重做。启动路径与提交身份一起保存，不能用当前路径碰巧相同推断旧快照未生效。本次不改变成功后待重启期间的写入规则。
- 如果新旧路径解析到同一物理目录，不复制文件也不加任务库写锁，仍须按用户选择的目标路径登记凭据密钥；登记通过后才提交路径。
- 不同物理目录之间复制前，检查源 `.zcode/v2` 中属于迁移范围的条目。遇到文件符号链接、目录链接（含 Windows junction）或悬空链接时，提示处理源目录里的链接再重试；不解析链接目标、不写目标数据、不提交启动路径。复制遍历也拒绝这类链接，不把其当作跳过文件。启动设置、运行时临时文件等约定不迁移项不受此规则影响；同一物理目录换路径别名不复制，仍走凭据登记。
- 内置模型配置的写入锁与原子写临时文件不属于迁移数据；正式缓存文件仍按同名不覆盖规则迁移。
- 中断不等于损坏。已有库要用匹配的主库和 WAL 进行检查；锁、权限、打开失败或 I/O 异常表示暂不能核验。产物归属不明或数据不可核验时保留两侧，不自动删、覆盖或重建，也不把可疑文件当作普通的已有目标文件跳过。
- 重试时，只有确知从未生效且归属本次迁移的半成品才自动清理；清理后同一次保存继续。指针又指回源不能证明某个已完成目标从未被用过，旧记录无法证明时不自动删。
- 只有目标原有的任务库确认损坏才弹窗「移开坏库并继续 / 取消」（默认取消）。锁、权限和 I/O 异常不是损坏。确认期间不持数据库及设置锁；继续时重新核对归属及同一组主库和配套文件。变化导致旧确认失效。
- 继续前确认源库完整可用，并先记录移动意图。把目标坏库与对应的 `-wal`、`-shm`、`-journal` 移到同盘恢复目录，只移动，不另做整库备份；重试先对账再续做。其他目标文件不动。一次保存继续迁入正常库，校验后再切路径；不自动合并坏库独有状态。失败或取消后的首次重选目录应立即保留。
- 运行中断后先由 SQLite 恢复 WAL。残留非空 WAL、已核验归属的选中迁移记录或 SQLite 启动损坏错误才触发完整性检查。仅发现已知二级索引不一致时，启动 Worker 在同一事务内修复且复查，不改变业务表记录；成功直接进入工作区，不弹窗。确认表或文件损坏、无法核验或修复失败时保留原件，不建空库，走已有启动诊断。断电、系统崩溃和磁盘故障不在本次范围。

## 已确认的迁移边界

用户于 2026-08-10 确认以下目标语义：

1. App `.zcode/v2` 与非项目对话 `.zcode/workspace` 一并迁移。
2. 只允许在当前 conversation 已空闲时发起迁移。
3. 保存成功后进入待重启状态；目标产品态应阻止继续向旧 App 数据目录写入。
4. 目标目录已有 ZCode 数据时拒绝迁移，不做逐文件或 SQLite 合并。
5. 完整冷重启后，迁移前任务历史仍可见，并且可以在同一任务中继续对话。
6. `dataBaseDir` 只改变 App 数据目录；CLI 用户资源仍使用 `<HOME>/.zcode/cli`，项目内
   `.zcode/*` 也保持原路径。

首个自动化 case `CDD01` 暂不修改上述产品行为，只验证当前可安全执行的代表路径：Desktop
本地 `desktop-continuous`、任务已空闲、目标目录为空、保存后不再执行任何业务操作并立即完整
重启 Electron、Host 与 Agent。

```text
old App root + idle task
          |
          | choose empty target + save
          v
restart-required UI
          |
          | no more writes in the old process
          | immediate full cold restart
          v
new App root
          +--> old task history is visible
          +--> same task accepts a follow-up
          +--> App task-index writes stay under the new root
          +--> CLI stays under <HOME>/.zcode/cli
```

`CDD01` 的 idle 与立即重启是测试前置/时序约束，不代表当前产品已经机械阻止 busy 迁移或保存后的
继续写入；非空目标拒绝也不由该 case 证明。当前 `copyDataDirectory()` 只复制 `.zcode/v2`，尚未
实现本 spec 要求的 `.zcode/workspace` 迁移，因此 workspace 断言单独记录为 bug candidate，不能
把 `CDD01` 的通过解释为完整满足第 1 条。

## 相关代码

| 文件 | 职责 |
|------|------|
| `packages/services/src/paths.ts` | `setDataBaseDir` / `getDataBaseDir` / `getAppConfigDir` / `copyDataDirectory` / Windows 安装目录校验 |
| `packages/services/src/setting/settingService.ts` | `updateDataBaseDir()` — 校验 + 复制 + 持久化 |
| `packages/services/src/setting/setting.ts` | `ISettingService` 接口定义 |
| `packages/shared/src/protocol.ts` | `AppSettings.dataBaseDir` 类型 |
| `packages/shared/src/validation.ts` | zod schema |
| `packages/desktop/build/installer.nsh` | Windows 安装器在写入文件前阻断安装目录内已有 `.zcode` 的安装 |
| `packages/desktop/src/main/index.ts` | 主进程 bootstrap 读取 |
| `packages/desktop/src/main/desktopRuntimeEnv.ts` | `buildHostProcessEnv` 传递环境变量 |
| `packages/ui/src/settingsPageHelpers.tsx` | UI 输入框 + 保存状态管理 |
| `packages/ui/src/SettingsPage.tsx` | 页面级状态 + 服务调用 |
