import { IMPACT_BUDGET, queryImpact } from './impact.mjs';

// Per side, shared across files; each individual query retains its smaller cap.
export const SNAPSHOT_IMPACT_BUDGET = Object.freeze({ files: 100, states: 24000, edges: 96000, matches: 80000, depth: 32 });

const fail = (code, message) => { const error = new Error(message); error.code = code; throw error; };
const canonical = value => JSON.stringify(value, (_, item) => item && !Array.isArray(item) && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);

function fileMap(report) {
  const result = new Map(), ids = new Set(), projects = new Set(report.projects.map(p => p.id));
  for (const file of report.files) {
    const key = JSON.stringify([file.projectId, file.path]);
    if (result.has(key) || ids.has(file.id) || !projects.has(file.projectId) || typeof file.text !== 'string') fail('INVALID_SNAPSHOT', '快照文件身份重复或捕获文本无效。');
    result.set(key, file); ids.add(file.id);
  }
  return result;
}

export function compareSnapshots(before, after) {
  for (const report of [before, after]) {
    if (!report?.snapshotId || report.schemaVersion !== 'codecartia-preview/1' || report.origin !== 'static' || !Array.isArray(report.projects) || !report.projects.length || !Array.isArray(report.files)) fail('IMPACT_CONTEXT_MISMATCH', '仅支持静态开发预览报告的快照对照。');
    if (report.projects.some(p => !p.id || !p.root) || new Set(report.projects.map(p => p.id)).size !== report.projects.length) fail('IMPACT_CONTEXT_MISMATCH', '工程身份不完整或重复，无法对照。');
  }
  if (before.snapshotId === after.snapshotId) fail('INVALID_SNAPSHOT_COMPARISON', '请选择两个不同的快照。');
  const projects = report => report.projects.map(p => [p.id, p.root]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (canonical(projects(before)) !== canonical(projects(after))) fail('IMPACT_CONTEXT_MISMATCH', '两个快照的登记工程范围不同，不能直接对照。');
  if (before.comparisonScope && after.comparisonScope && canonical(before.comparisonScope) !== canonical(after.comparisonScope)) fail('IMPACT_CONTEXT_MISMATCH', '两个快照的分析版本、入口或连接配置不同，请选择相同分析范围的快照。');
  const left = fileMap(before), right = fileMap(after), files = [], summary = { added: 0, removed: 0, modified: 0, unchanged: 0 };
  const reference = (report, file) => file ? { snapshotId: report.snapshotId, fileId: file.id } : null;
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(key), b = right.get(key);
    if (a && b && a.text === b.text) { summary.unchanged++; continue; }
    const kind = !a ? 'added' : !b ? 'removed' : 'modified', file = b || a;
    summary[kind]++;
    files.push({ key, projectId: file.projectId, path: file.path, kind, before: reference(before, a), after: reference(after, b) });
  }
  return { beforeSnapshotId: before.snapshotId, afterSnapshotId: after.snapshotId, files, summary,
    coverage: { complete: false, diffEnumeration: 'captured-files', scope: before.comparisonScope && after.comparisonScope ? 'matched' : 'unknown',
      limitations: ['枚举两份报告中的全部捕获文件，新增/删除仅指捕获集合的变化，不证明磁盘文件已创建或删除；重命名按两项展示。',
        '同工程同路径只用于文件对照；步骤与事实不跨快照强行配对，关联步骤仅表示各侧已记录的潜在影响。',
        '逐文件查询两侧已记录依赖，能展示目标侧已捕获的新文件及其步骤；尚无失败查询、目录/注册集合、完整配置依赖或业务结果重验。',
        '文本一致不代表分析事实或业务行为一致；无文件差异不表示没有影响。',
        ...(!before.comparisonScope || !after.comparisonScope ? ['旧报告缺少分析范围元数据，入口、连接和分析版本是否一致尚未核验。'] : [])] } };
}

export function querySnapshotFileImpact(beforeIndex, afterIndex, comparison, key, budget) {
  if (beforeIndex.snapshotId !== comparison.beforeSnapshotId || afterIndex.snapshotId !== comparison.afterSnapshotId) fail('IMPACT_SNAPSHOT_MISMATCH', '影响依据不属于选定的两份快照。');
  const file = comparison.files.find(row => row.key === key);
  if (!file) fail('IMPACT_TARGET_NOT_FOUND', '该文件不在本次快照差异中。');
  const query = (index, ref) => ref ? queryImpact(index, { snapshotId: ref.snapshotId, target: { kind: 'file', fileId: ref.fileId } }, budget) : null;
  return { before: query(beforeIndex, file.before), after: query(afterIndex, file.after) };
}

export async function querySnapshotImpactSummary(beforeIndex, afterIndex, comparison, {
  budget = SNAPSHOT_IMPACT_BUDGET, signal, onProgress = () => {}, yieldControl = () => new Promise(resolve => setTimeout(resolve, 0))
} = {}) {
  if (beforeIndex.snapshotId !== comparison.beforeSnapshotId || afterIndex.snapshotId !== comparison.afterSnapshotId) fail('IMPACT_SNAPSHOT_MISMATCH', '汇总依据不属于选定的两份快照。');
  for (const key of Object.keys(SNAPSHOT_IMPACT_BUDGET)) if (!Number.isSafeInteger(budget[key]) || budget[key] < 1) fail('INVALID_IMPACT_QUERY', '汇总查询预算必须为正整数。');
  const changes = [...comparison.files].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0), seen = new Set();
  // Validate every reference, including files that may later be skipped by a budget.
  for (const change of changes) {
    if (seen.has(change.key) || change.key !== JSON.stringify([change.projectId, change.path]) || (!change.before && !change.after)) fail('INVALID_SNAPSHOT_COMPARISON', '变更文件身份重复或无效。');
    seen.add(change.key);
    for (const [side, index] of [['before', beforeIndex], ['after', afterIndex]]) {
      const ref = change[side];
      if (!ref) continue;
      const file = index.files.get(ref.fileId);
      if (ref.snapshotId !== index.snapshotId || !file || file.projectId !== change.projectId || file.path !== change.path) fail('IMPACT_SNAPSHOT_MISMATCH', '变更文件引用与对应侧快照不一致。');
    }
  }
  const checkCancelled = () => {
    if (signal?.aborted) { const error = new Error('变更影响汇总已取消。'); error.name = 'AbortError'; throw error; }
  };
  const result = { beforeSnapshotId: comparison.beforeSnapshotId, afterSnapshotId: comparison.afterSnapshotId,
    fileCount: changes.length, changeKind: 'potentially-affected', coverage: { complete: false, scope: comparison.coverage.scope,
      limitations: ['汇总全部变更文件在各侧已记录的潜在影响；同侧步骤去重，每个文件的依据分别保留。',
        '两侧场景和步骤独立计数，不按相同名称或 ID 推断身份连续、步骤新增删除或业务结果变化。',
        '汇总与单文件查询均有上限；未查询、查询截断和原分析截断分别保留，显示更多不会继续查询。',
        '未找到关联步骤、此侧未捕获或无文件变化，都不能证明没有影响；未捕获消费者、失败查询及完整配置依赖仍未覆盖。'] } };
  checkCancelled();
  await yieldControl();
  for (const [side, index] of [['before', beforeIndex], ['after', afterIndex]]) {
    const usage = { files: 0, states: 0, edges: 0, matches: 0 }, stopped = new Set(), files = [], scenarios = new Map();
    for (let position = 0; position < changes.length; position++) {
      checkCancelled();
      const change = changes[position], ref = change[side];
      const fileRow = { key: change.key, fileId: ref?.fileId || null, status: ref ? 'not-queried' : 'absent', stepCount: null, queryExecution: null };
      files.push(fileRow);
      let queried = false;
      if (ref) {
        const exhausted = Object.keys(usage).filter(key => usage[key] >= budget[key]);
        if (exhausted.length) exhausted.forEach(key => stopped.add(key));
        else {
          const remaining = Object.fromEntries(Object.keys(IMPACT_BUDGET).map(key => [key, Math.min(IMPACT_BUDGET[key], key === 'depth' ? budget.depth : budget[key] - usage[key])]));
          const impact = queryImpact(index, { snapshotId: index.snapshotId, target: { kind: 'file', fileId: ref.fileId } }, remaining);
          queried = true; usage.files++;
          for (const key of ['states', 'edges', 'matches']) usage[key] += impact.queryExecution.usage[key];
          impact.queryExecution.stoppedBy.forEach(key => stopped.add(key));
          Object.assign(fileRow, { status: impact.queryExecution.complete ? 'complete' : 'partial', stepCount: impact.steps.length, queryExecution: impact.queryExecution });
          for (const hit of impact.steps) {
            if (!scenarios.has(hit.scenarioId)) scenarios.set(hit.scenarioId, { scenarioId: hit.scenarioId, projectId: hit.projectId, changeKeys: new Set(), steps: new Map() });
            const scenario = scenarios.get(hit.scenarioId); scenario.changeKeys.add(change.key);
            if (!scenario.steps.has(hit.stepId)) scenario.steps.set(hit.stepId, { stepId: hit.stepId, analysisTruncated: hit.analysisTruncated, contributions: [] });
            scenario.steps.get(hit.stepId).contributions.push({ key: change.key, fileId: ref.fileId, queryComplete: impact.queryExecution.complete, matchedNodeIds: hit.matchedNodeIds, reasons: hit.reasons });
          }
        }
      }
      if (queried || position === changes.length - 1 || (position + 1) % 20 === 0) {
        onProgress({ side, processedFiles: position + 1, totalFiles: changes.length });
        await yieldControl();
      }
    }
    const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    const groups = [...scenarios.values()].sort((a, b) => order(a.scenarioId, b.scenarioId)).map(scenario => ({
      scenarioId: scenario.scenarioId, projectId: scenario.projectId, changeKeys: [...scenario.changeKeys],
      steps: [...scenario.steps.values()].sort((a, b) => order(a.stepId, b.stepId))
    }));
    const count = status => files.filter(file => file.status === status).length;
    result[side] = { snapshotId: index.snapshotId, files, scenarios: groups,
      summary: { scenarioCount: groups.length, stepCount: groups.reduce((sum, group) => sum + group.steps.length, 0),
        capturedFiles: files.length - count('absent'), queriedFiles: usage.files, completedFiles: count('complete'), partialFiles: count('partial'), unqueriedFiles: count('not-queried'), absentFiles: count('absent'),
        analysisTruncatedSteps: groups.reduce((sum, group) => sum + group.steps.filter(step => step.analysisTruncated).length, 0) },
      queryExecution: { complete: stopped.size === 0, stoppedBy: [...stopped].sort(), budget: { ...budget }, usage } };
  }
  checkCancelled();
  return result;
}

// Linear prefix/suffix scan. A bounded excerpt, not a minimal edit script.
export function sourceChangePreview(beforeFile, afterFile, maxLines = 40) {
  if (!Number.isInteger(maxLines) || maxLines < 1) fail('INVALID_SNAPSHOT_COMPARISON', '源码片段行数必须为正整数。');
  const a = beforeFile ? beforeFile.text.split('\n') : [], b = afterFile ? afterFile.text.split('\n') : [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const excerpt = (lines, end) => {
    const first = Math.max(0, start - 2), last = Math.min(lines.length, end + 2), shownEnd = Math.min(last, first + maxLines);
    return { startLine: first + 1, changedStartLine: start + 1, changedEndLine: end, lines: lines.slice(first, shownEnd), omittedLines: Math.max(0, last - shownEnd) };
  };
  return { before: beforeFile ? excerpt(a, endA) : null, after: afterFile ? excerpt(b, endB) : null };
}
