# CLI 开发预览

`index.mjs` 提供 `analyze` 和 `serve`。命令在仓库根目录执行，见[根 README](../../README.md)。

支持重复 `--project`，可选 `--entry 工程名:Vue页面路径` 限定页面动作分析；不指定 entry 时分析未作为局部组件引用的 views/pages 页面。`--connect 前端工程名=后端工程名` 与 `--api-prefix /api` 显式登记服务连接，不从名称猜测部署。

结果写入 `.codecartia/report.json`，工程设置写入 `.codecartia/workspace.json`，均被 Git 忽略。`--out` 可指定报告路径，`--workspace` 可读取 JSON 配置；后续无参数 `pnpm analyze` / `pnpm start` 重用本地设置。报告包含捕获源码，应按源码本身管理。

新报告保存前将原报告归档到 `<报告路径>.snapshots/`，默认 `.codecartia/report.json.snapshots/`；历史随报告路径隔离，重启后仍可在 Web“快照对照”中选择。只保留从本功能启用后被替换的报告，不恢复此前已覆盖的历史；不自动清理。保存失败保留原报告，排他写入锁拒绝同时保存同一路径。存储边界见 [snapshots](../../packages/snapshots/README.md)。

`serve` 启动时分析一次，默认仅监听 `127.0.0.1:4173`。`--port` 改端口；`--help` 查看命令概览。不会启动被分析服务或连接业务数据库。
