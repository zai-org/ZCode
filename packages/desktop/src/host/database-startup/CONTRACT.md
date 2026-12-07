# Host database startup

Host Worker 是 app 库启动准备的唯一执行者。宿主验证 progress/done/failed 帧后更新启动状态；输入只携带数据库路径。

启动准备先核对当前生效目录的迁移记录，再读取旧 settings、迁移并维护索引。迁移标记和非空 WAL 是核验线索，不是数据库损坏证据；目标归属不明时不尝试修复。当前任务库仅在证据触发时检查；可以无损重建的已知二级索引在同一 SQLite 事务内重建、复核后提交。其他损坏、无法核验或修复失败均保留原文件，不另建库。成功后发送 done，失败保留结构化错误及已经提交的迁移事实。所有退出路径关闭 MessagePort。此顺序避免把中断的目标库当作新库写入，也避免空设置先记账、之后无法再恢复旧项目种子。

构建产物仍为 host/tasksStorageWorker.js，取消、超时及进程代际仍由宿主原有管理器负责；不改变历史 SQL、checksum 或 attachment。
