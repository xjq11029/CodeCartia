# 开发预览阅读查询

`impact.mjs` 对一份 `codecartia-preview/1` 报告建立只读索引，`snapshot-diff.mjs` 对照两份报告的捕获文件，供浏览器和独立测试共用。没有读取磁盘、执行目标代码或重跑分析。

- `createImpactIndex(report)`：按同一快照建立事实、步骤成员、反向关系和文件导入索引。
- `queryImpact(index, { snapshotId, target })`：起点为 `{ kind: 'node', nodeId }`、`{ kind: 'file', fileId }` 或 `{ kind: 'line', fileId, line }`。无效起点和快照不匹配报错，不扩大查询。
- 事实反向追踪 calls、context-call、函数 contains、handles、http-match、triggers、registers、dispatches。模块/页面的词法包含不作为整文件依赖；源码行保留覆盖该行的函数和具体事实，不自动选中整个模块。
- 同一路径的非空上下文必须相同，只匹配相应步骤；候选状态沿路径保留。节点/上下文/候选状态组成去重键，循环可终止。每个步骤保留命中事实集合，并为直接成员、普通依赖、候选依赖各保留一条最短代表路径和该步骤中的条件/参数记录；不枚举所有路径，也不证明条件相容或实际行为改变。
- 文件查询另沿已解析的 import 与 Vue component 文件引用反查直接/间接导入者，保留代表引用链。导入关系不扩张成导入者所有步骤受影响。
- 每次查询默认最多 6000 个遍历状态、24000 次关系检查、20000 次步骤匹配、32 层依赖；节点和文件查询共用计数。触限返回部分结果及 `queryExecution.stoppedBy`，与分析阶段 `step.truncated`、界面分页分别表达。

单快照影响结果固定 `snapshotId`，只表示 `potentially-affected`。显示筛选在完整查询后执行，不剪断跨工程路径。`coverage.complete` 始终为 false：尚无失败查询、目录/注册集合、未捕获的新消费者与完整配置依赖；空结果不能作“没有影响”的结论。这不是详细设计中的完整 `impact.query` 或公共 schema 0.3 实现。

## 捕获文件对照

- `compareSnapshots(before, after)`：要求不同快照、相同静态预览 schema 与登记工程身份/根目录。两份报告都有 `comparisonScope` 时须一致；旧报告缺失时仅做文件对照并明确范围未知。按工程 ID 与相对路径遍历两侧文件并比较完整捕获文本，不将 hash 或重建的事实 ID 当作内容差异。重复身份被拒绝。
- 输出包含变化文件的 `before/after { snapshotId, fileId }`，不存在的一侧为 null。新增/删除只指捕获集合变化，重命名拆成两项；文件配对不扩张为符号/步骤身份映射。
- `querySnapshotFileImpact(beforeIndex, afterIndex, comparison, key)`：选定变化文件后，分别调用两侧既有文件影响查询，校验两侧快照；各侧各自使用既有预算并保留截断。新增文件和新侧已捕获的调用方可进入新侧结果，不填入旧图；不将步骤的潜在影响描述为已发生的业务变化。
- `sourceChangePreview(beforeFile, afterFile)`：线性扫描公共前后缀，返回差异跨度及上下文的各侧原始行号，最多 40 行。不使用二次复杂度的最小编辑算法；不是精确逐行补丁。完整源码可通过对应快照阅读。

文件枚举与影响查询分别执行，全部变化文件可分批查看，不因文件筛选遗漏新增文件；步骤查询按单个选定文件进行，尚无全体变更的合并影响汇总、所有事实差异、独立支持变化或业务重验。没有文件差异也不能声称语义或运行行为相同。

仓库根目录 `pnpm test` 验证独立关系输入及真实分析器到查询的连接；`pnpm check` 检查语法。Web 入口与使用方式见 [阅读器说明](../../apps/web/README.md)。
