import { queryImpact } from './impact.mjs';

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
