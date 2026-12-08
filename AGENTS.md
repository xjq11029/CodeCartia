# CodeCartia（源图）

通过 CLI＋本地 Web 提供跨语言代码理解与架构探索，业务场景与代码实现可以双向定位。

## 当前状态

- 已有独立开发预览：Vue/JS/TS/Express 有限分析、CLI、本地服务、双线阅读、固定快照影响查询，以及历史报告的文件差异与两侧影响对照。
- 指定机器狗任务链已通过独立检查；完整分析器、worker、增量/完整历史协议、跨语言深度和产品验收尚未完成。
- M1-01 文档完成；M1-02/03 与双线详细设计仍为草案。M1 基线未冻结、G1 未通过；开发预览不替代原阶段门槛。
- 历史局部语义、双语加载/映射、受控 worker/SQLite、采购示例及模拟 HTML 原型保留各自验证范围。

## 关键目录

- apps/：cli 命令、本地 server、四类阅读视图、影响查询与快照对照。
- packages/：analyzer 有限分析、model 交换格式、query 影响/文件对照、snapshots 历史保存；先读对应 README。
- tests/、scripts/：独立输入/服务测试、语法检查、真实工程指定断言；捕获源码报告与配置放在被忽略的 .codecartia/。
- docs/：设计/契约/验收与推进；design/ 为双线详细设计，progress/ 为实测与复核，diagrams/ 为图解，prototype/ 为模拟体验。
- examples/：purchase-demo 可运行采购示例、prototypes 局部实验；先读对应 README，不外推为产品验收。

## 工程边界

- 保持跨项目通用，不将采购、机器狗或其他样例的名称、流程、角色、权限及数值固化为核心规则；项目语义来自源码、元数据或显式配置。
- 规划、局部实现与通过验收分别表达。初版只验证 JS/TS 与 Python；Java、C#、C、C++ 按 D13 延后。
- 核心验收采用自动静态分析，AI/人工/运行观察单独报告；静态关系不证明用户实际操作或设备已完成动作。

## 已验证命令（仓库根目录）

- `pnpm analyze --project <目录>`；跨工程显式使用 `--connect 前端名=后端名 --api-prefix /api`。`pnpm start` 重用配置，监听 127.0.0.1。完整参数见 README。
- `pnpm test`、`pnpm check`；已有指定真实报告后 `pnpm verify:robot-dog` 检查任务切片和源码新鲜度。
- `node docs/prototype/build.mjs`、`node docs/prototype/verify.mjs` 仅验证模拟原型；其他示例/实验命令见各目录 README。

## 阅读入口

- [README.md](README.md)、[docs/README.md](docs/README.md)：运行方法、当前状态、完整阅读路线。
- [详细设计](docs/design/README.md)、[M1 任务](docs/progress/M1-任务清单.md)：完整目标与未完成门槛。
- [开发预览验证](docs/progress/双线阅读-真实工程开发预览验证.md)：本批实际输入、测试与限制。
- [影响查询验证](docs/progress/代码影响查询-开发预览验证.md)：上下文隔离、反向依赖、文件导入与快照切换；不代表完整变更影响分析。
- [快照对照验证](docs/progress/快照对照-开发预览验证.md)：历史保存、文件变化与两侧步骤依据；尚无完整语义差异或业务重验。
- [G1 记录](docs/progress/G1-工程加载与进程恢复验证.md)、[D13](docs/decisions/D13-初版语言验证范围.md)：历史验证与初版语言边界。
- 外部参考工程 SeeCode：`D:\ProjectCode\SeeCode`；真实机器狗工程仅作只读验证输入，路径与连接由工作区配置提供。
