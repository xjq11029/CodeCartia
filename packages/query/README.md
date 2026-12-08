# 开发预览阅读查询

`impact.mjs` 对一份 `codecartia-preview/1` 报告建立只读索引，`snapshot-diff.mjs` 对照两份报告的捕获文件并汇总两侧潜在影响，`source-diff.mjs` 计算选定文件的逐行差异，`impact-export.mjs` 导出固定两侧的汇总与依据，供浏览器和独立测试共用。没有读取磁盘、执行目标代码或重跑分析。

- `createImpactIndex(report)`：按同一快照建立事实、步骤成员、反向关系和文件导入索引。
- `queryImpact(index, { snapshotId, target })`：起点为 `{ kind: 'node', nodeId }`、`{ kind: 'file', fileId }`、`{ kind: 'line', fileId, line }` 或 `{ kind: 'lines', fileId, lines }`。无效起点和快照不匹配报错，不扩大查询。
- 事实反向追踪 calls、context-call、函数 contains、handles、http-match、triggers、registers、dispatches。模块/页面的词法包含不作为整文件依赖；源码行保留覆盖该行的函数和具体事实，不自动选中整个模块。
- 同一路径的非空上下文必须相同，只匹配相应步骤；候选状态沿路径保留。节点/上下文/候选状态组成去重键，循环可终止。每个步骤保留命中事实集合，并为直接成员、普通依赖、候选依赖各保留一条最短代表路径和该步骤中的条件/参数记录；不枚举所有路径，也不证明条件相容或实际行为改变。
- 文件查询另沿已解析的 import 与 Vue component 文件引用反查直接/间接导入者，保留代表引用链。导入关系不扩张成导入者所有步骤受影响。
- 每次查询默认最多 6000 个遍历状态、24000 次关系检查、20000 次步骤匹配、32 层依赖；节点和文件查询共用计数。触限返回部分结果及 `queryExecution.stoppedBy`，与分析阶段 `step.truncated`、界面分页分别表达。

单快照影响结果固定 `snapshotId`，只表示 `potentially-affected`。显示筛选在完整查询后执行，不剪断跨工程路径。`coverage.complete` 始终为 false：尚无失败查询、目录/注册集合、未捕获的新消费者与完整配置依赖；空结果不能作“没有影响”的结论。这不是详细设计中的完整 `impact.query` 或公共 schema 0.3 实现。

## 捕获文件对照

- `compareSnapshots(before, after)`：要求不同快照、相同静态预览 schema 与登记工程身份/根目录。两份报告都有 `comparisonScope` 时须一致；旧报告缺失时仅做文件对照并明确范围未知。按工程 ID 与相对路径遍历两侧文件并比较完整捕获文本，不将 hash 或重建的事实 ID 当作内容差异。重复身份被拒绝。
- 输出包含变化文件的 `before/after { snapshotId, fileId }`，不存在的一侧为 null。新增/删除只指捕获集合变化，重命名拆成两项；文件配对不扩张为符号/步骤身份映射。
- `querySnapshotFileImpact(beforeIndex, afterIndex, comparison, key)`：选定变化文件后，分别调用两侧既有文件影响查询，校验两侧快照；各侧各自使用既有预算并保留截断。新增文件和新侧已捕获的调用方可进入新侧结果，不填入旧图；不将步骤的潜在影响描述为已发生的业务变化。
- `sourceChangePreview(beforeFile, afterFile)`：线性扫描公共前后缀，返回差异跨度及上下文的各侧原始行号，最多 40 行。现仅作逐行计算超限后的范围片段，不表示精确逐行补丁。完整源码可通过对应快照阅读。

文件枚举与影响查询分别执行，全部变化文件可分批查看，不因文件筛选遗漏新增文件；单文件详情与全部变更汇总分别查询。尚无所有事实差异、独立支持变化或业务重验。没有文件差异也不能声称语义或运行行为相同。

## 逐行源码差异

`diffSourceLines(beforeFile, afterFile, options?)` 接收两侧捕获文件（缺席侧为 null），保持输入不变。先提取含行尾的行身份并剪去公共前后缀，再用有界 Myers 搜索最短增删序列。按完整字符串匹配，不依赖 hash、空白归一化或名称；重复行按确定性路径选择。连续增删按各侧行序并排展示，不能据此推断符号对应或业务变化。

- 行数据为 `{ line, text, ending: 'lf' | 'crlf' | 'none' }`，文本保留完整内容；空文件为 0 行，尾部换行不生成虚假空行。只按 LF/CRLF 分行，与阅读器源码行号一致；单独 CR 保留在文本内。
- 返回 `summary`（新增/删除/未变化行数）、`hunks`、`collapsedEqualLines` 与 `queryExecution`；类型见 `SourceLineDiff`。块默认前后各 3 行上下文，重叠上下文合并；块保留准确两侧范围及空侧。`options.contextLines` 可为 0–10。
- `SOURCE_DIFF_BUDGET` 两侧共享：2097152 个 UTF-16 字符、40000 行、1000000 次行比较/搜索状态、250000 个已分配回溯单元。`options.budget` 可调低但不能超过默认值。字符数在扫描前检查，行计数在提取时检查，搜索与回溯各自有界；字符 usage 记录实际输入长度，其余记录已执行数量。
- 任一触限返回 `queryExecution.complete=false` 及 `stoppedBy`，`summary/collapsedEqualLines=null`、`hunks=[]`，不发布猜测或半份增删列表。Web 对搜索/回溯超限显示范围片段，对文本大小/行数超限仅保留完整源码阅读入口。
- Web 只计算当前选定文件，缓存到更换文件或快照对。每块每页最多显示 80 行对照、每行 1000 字符；显示截短与计算超限分别说明。行号导航携带原快照和原文件引用，窄屏显示侧别。未实现字符级高亮、移动识别、补丁导出、忽略空白或 worker 异步计算。

独立最小编辑预期、坐标还原、预算反例、浏览器和真实输入结果见[逐行差异验证](../../docs/progress/逐行源码差异-开发预览验证.md)。

## 变化行影响查询

`queryImpact` 的 `lines` 起点接收同一捕获文件的非空行号数组，最多 `IMPACT_LINE_LIMIT=40000` 项。每项须为实际捕获行的正整数；空文件和文件末尾换行不补造可选空行。返回的 `target.lines` 排序并去重，不修改或共享调用方数组。该起点是精确行集合，不用最小/最大行号包含中间未选行。

每个文件事实通过二分查找判断其源码范围是否覆盖所选行；module/page 词法容器排除，具体事实及外层函数保留。全部起点一次进入既有反向遍历，同侧步骤去重，每类依据仍只保留一条最短代表路径；候选状态、调用上下文、条件/参数、原分析截断及查询预算沿用原规则。整个行集合共享一次 `IMPACT_BUDGET`，不会按行累加上限，也不执行整文件导入链查询。

Web 从已接受快照对及已完成的 `SourceLineDiff` 中提取当前块 `kind=change` 的实际侧别行号；单行查询只选指定侧。变化块包括所有差异页，排除 equal 行。没有改动行或没有文件的侧不调用查询，区别于执行后零起点/零步骤；差异计算超限时不提供变化行入口。文件、块或快照对改变会清除结果，并拒收旧控件动作；分页、显示筛选及快照目录刷新不改变已选行。原文件汇总、导出继续使用各自独立结果。

行关联仍为潜在影响；外层函数可能关联其他路径，没有完整语义切片、跨快照身份连续性或业务重验。独立预期、预算与上下文反例、真实分析器和浏览器结果见[变化行查询验证](../../docs/progress/变化行影响查询-开发预览验证.md)。

## 变更影响汇总

`await querySnapshotImpactSummary(beforeIndex, afterIndex, comparison, options?)` 接收完整文件对照，不接收界面筛选。先校验两侧快照与全部文件引用，再按稳定文件顺序分别查询；同侧按场景 ID、步骤 ID 去重，`contributions` 逐文件保留命中事实、候选路径、上下文、条件和参数记录。不同快照独立分组，即使步骤 ID 相同，也不建立跨快照身份对应。返回类型见 `packages/model/contract.d.ts` 的 `SnapshotImpactSummary`。

- 每侧共享 `SNAPSHOT_IMPACT_BUDGET`：最多查询 100 个捕获变更文件、24000 个状态、96000 次关系检查、80000 次步骤匹配、32 层依赖；每个文件还受原单次查询上限约束。上限属于开发预览防护，尚未作为产品预算冻结。
- `files[].status` 区分 `absent`（此侧未捕获）、`not-queried`（未取得查询结果）、`complete`（已遍历当前声明范围）、`partial`（单文件查询截断）。前两者 `stepCount` 为 null；已查询但无关联步骤为 0，不是“无影响”。单文件截断和未查询文件都会使该侧 `queryExecution.complete=false`。
- `summary` 分别记录已找到的场景/步骤、已查询/截断/未查询/未捕获文件及原分析截断步骤；查询计数不表示业务完整性，`coverage.complete` 始终为 false。文件导入不会扩张为导入者所有步骤。
- `options` 可包含 `budget`、`signal`、`onProgress` 与 `yieldControl`。默认在单文件查询之间让出浏览器事件循环；取消抛出 `AbortError`，不将取消的运行发布为完整结果。每次调用独立计数，不缓存另一对快照的结果。
- Web 按场景、步骤与文件依据分别分页；工程筛选仅隐藏结果场景，不移除跨工程证据。单文件详情可独立查询未完成的文件，不会默默补进既有汇总。

实测、预算反例和保留边界见[变更影响汇总验证](../../docs/progress/变更影响汇总-开发预览验证.md)。

## 变更影响报告导出

- `createSnapshotImpactExport(before, after, comparison, summary, { generatedAt }?)`：生成独立的 `codecartia-impact-export/1` 记录。重新核对两份报告的全部捕获文件对照，校验快照、文件状态、场景/步骤/事实/关系引用、路径连接及汇总计数；过滤后的文件对照、错侧或不完整引用会被拒绝。复用已接受汇总，不再执行影响查询。
- `comparison` 保存完整捕获文件变化；`impact` 完整保留两侧汇总及预算、使用量、候选路径、条件、参数、未查询/截断状态；`snapshots.before/after` 分别补充工程、分析范围/覆盖/诊断、场景步骤文字，以及被引用的文件/事实/关系和源码片段。各侧独立保存，即使 ID 相同也不推断身份连续。返回对象与原始输入无共享可变引用。
- 源码片段按原始行号保留 LF/CRLF/无行尾换行。`IMPACT_EXPORT_LIMITS`：每处最多 12 行，每行 1000 个 UTF-16 字符，两侧共享 2097152 个片段字符。`limitedBy` 区分坐标不可取得、行数、单行字符及共享字符超限；触限只减少附带片段，不删减汇总、依据引用或原始范围。没有附带完整捕获源码或逐行差异。
- `serializeSnapshotImpactExport(data, 'html' | 'json', { maxCharacters }?)`：返回 `{ filename, mimeType, text }`。HTML 为单文件静态文档，包含页内目录/事实链接、预算与诊断明细；无脚本和外部资源，动态值全部转义，并设置限制性 CSP。JSON 保留结构化数据。`maxCharacters` 可调低但不得超过默认 16777216 个 UTF-16 字符；超限抛出 `IMPACT_EXPORT_TOO_LARGE`，不发布截断文件。
- 输出文件名含两份快照的清理后 ID，实际完整 ID 保留于正文。新导出格式不改变原报告 schema；只消费本模块生成的数据，无导入接口、自动脱敏、后台写盘、worker 或流式生成。大小限制针对输出文件，尚无完整大规模主线程/内存基准。导出失败不修改阅读状态或原汇总。

独立引用/完整性检查、转义反例、片段上限与界面行为见[导出验证](../../docs/progress/变更影响报告导出-开发预览验证.md)。

仓库根目录 `pnpm test` 验证独立关系输入及真实分析器到查询的连接；`pnpm check` 检查语法。Web 入口与使用方式见 [阅读器说明](../../apps/web/README.md)。
