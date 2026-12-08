// A read-only projection of one preview report, not a source-change detector.
const DEPENDENCY_KINDS = new Set(['calls', 'context-call', 'contains', 'handles', 'http-match', 'triggers', 'registers', 'dispatches']);
export const IMPACT_BUDGET = Object.freeze({ states: 6000, edges: 24000, matches: 20000, depth: 32 });
export const IMPACT_LINE_LIMIT = 40000;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const append = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
const fail = (code, message) => { const error = new Error(message); error.code = code; throw error; };

export function createImpactIndex(report) {
  const index = { report, snapshotId: report.snapshotId, nodes: new Map(), files: new Map(), fileNodes: new Map(), incoming: new Map(), memberships: new Map(), importers: new Map(), unsupportedKinds: new Set() };
  for (const file of report.files) index.files.set(file.id, file);
  for (const node of report.nodes) {
    index.nodes.set(node.id, node); append(index.fileNodes, node.fileId, node);
    const targetFileId = node.kind === 'import' ? node.meta?.targetFileId : node.kind === 'component' ? node.meta?.componentFileId : null;
    if (index.files.has(targetFileId) && index.files.has(node.fileId)) append(index.importers, targetFileId, { nodeId: node.id, fromFileId: node.fileId, toFileId: targetFileId, kind: node.kind });
  }
  for (const edge of report.edges) {
    if (!DEPENDENCY_KINDS.has(edge.kind)) { index.unsupportedKinds.add(edge.kind); continue; }
    // Lexical module/page containment is not a dependency of every sibling.
    if (edge.kind === 'contains' && index.nodes.get(edge.from)?.kind !== 'function') continue;
    if (index.nodes.has(edge.from) && index.nodes.has(edge.to)) append(index.incoming, edge.to, edge);
  }
  for (const list of index.incoming.values()) list.sort((a, b) => compare(a.id, b.id));
  for (const list of index.importers.values()) list.sort((a, b) => compare(a.nodeId, b.nodeId));
  for (const scenario of report.scenarios) for (const step of scenario.steps) {
    for (const nodeId of new Set(step.nodeIds)) append(index.memberships, nodeId, { scenario, step });
  }
  for (const list of index.memberships.values()) list.sort((a, b) => compare(a.scenario.id, b.scenario.id) || compare(a.step.id, b.step.id));
  return index;
}

function targetNodes(index, target) {
  if (target?.kind === 'node') {
    const node = index.nodes.get(target.nodeId);
    if (!node) fail('IMPACT_TARGET_NOT_FOUND', '当前快照没有这个代码事实。');
    return [node];
  }
  if (!target || !['file', 'line', 'lines'].includes(target.kind)) fail('INVALID_IMPACT_QUERY', '请选择文件、源码行或代码事实。');
  const file = index.files.get(target.fileId);
  if (!file) fail('IMPACT_TARGET_NOT_FOUND', '当前快照没有这个捕获文件。');
  if (target.kind === 'line' && (!Number.isInteger(target.line) || target.line < 1 || target.line > file.text.split(/\r?\n/).length)) fail('INVALID_IMPACT_QUERY', '源码行号超出捕获文本范围。');
  const nodes = index.fileNodes.get(file.id) || [];
  if (target.kind === 'file') return [...nodes];
  if (target.kind === 'lines') {
    // A union of exact lines, not the bounding span: gaps must not seed unrelated facts.
    const count = file.text ? file.text.split('\n').length - (file.text.endsWith('\n') ? 1 : 0) : 0;
    if (!Array.isArray(target.lines) || !target.lines.length || target.lines.length > IMPACT_LINE_LIMIT) fail('INVALID_IMPACT_QUERY', '请选择捕获文本内的有效源码行，单次最多 40000 行。');
    for (const line of target.lines) if (!Number.isSafeInteger(line) || line < 1 || line > count) fail('INVALID_IMPACT_QUERY', '源码行号超出捕获文本范围。');
    target.lines = [...new Set(target.lines)].sort((a, b) => a - b);
    return nodes.filter(node => {
      if (['module', 'page'].includes(node.kind)) return false;
      let start = 0, end = target.lines.length;
      while (start < end) { const middle = (start + end) >>> 1; if (target.lines[middle] < node.line) start = middle + 1; else end = middle; }
      return start < target.lines.length && target.lines[start] <= (node.endLine || node.line);
    });
  }
  const covering = nodes.filter(node => node.line <= target.line && (node.endLine || node.line) >= target.line);
  // Keep the enclosing function, but do not turn any line into a whole-file query.
  return covering.filter(node => !['module', 'page'].includes(node.kind));
}

function proof(state) {
  const nodeIds = [], edgeIds = [], conditions = [];
  for (let cursor = state; cursor; cursor = cursor.previous) {
    nodeIds.push(cursor.nodeId);
    conditions.push(...(cursor.node.conditions || []));
    if (cursor.edge) { edgeIds.push(cursor.edge.id); if (cursor.edge.condition) conditions.push(cursor.edge.condition); }
  }
  return { nodeId: state.nodeId, seedNodeId: nodeIds.at(-1), nodeIds, edgeIds, contextId: state.contextId || null, candidate: state.candidate, conditions: [...new Set(conditions)] };
}

export function queryImpact(index, request, budget = IMPACT_BUDGET) {
  if (request?.snapshotId !== index.snapshotId) fail('IMPACT_SNAPSHOT_MISMATCH', '查询起点不属于当前阅读快照，请重新选择。');
  for (const key of Object.keys(IMPACT_BUDGET)) if (!Number.isInteger(budget[key]) || budget[key] < 1) fail('INVALID_IMPACT_QUERY', '影响查询预算必须为正整数。');
  const target = { ...request.target };
  const seeds = targetNodes(index, target).sort((a, b) => compare(a.id, b.id));
  const usage = { states: 0, edges: 0, matches: 0 }, stopped = new Set();
  const charge = key => { if (usage[key] >= budget[key]) { stopped.add(key); return false; } usage[key]++; return true; };
  const queue = [], visited = new Set(), rows = new Map();
  const enqueue = state => {
    const key = JSON.stringify([state.nodeId, state.contextId, state.candidate]);
    if (visited.has(key)) return;
    if (state.depth > budget.depth) { stopped.add('depth'); return; }
    if (!charge('states')) return;
    visited.add(key); queue.push(state);
  };
  for (const node of seeds) {
    enqueue({ nodeId: node.id, node, contextId: node.meta?.contextId || '', candidate: false, depth: 0 });
    if (stopped.has('states')) break;
  }
  for (let i = 0; i < queue.length; i++) {
    const state = queue[i];
    for (const { scenario, step } of index.memberships.get(state.nodeId) || []) {
      if (!charge('matches')) break;
      if (state.contextId && state.contextId !== step.id) continue;
      const key = JSON.stringify([scenario.id, step.id]);
      if (!rows.has(key)) rows.set(key, { scenarioId: scenario.id, stepId: step.id, projectId: scenario.projectId, analysisTruncated: !!step.truncated, matchedNodeIds: new Set(), representatives: new Map() });
      const row = rows.get(key); row.matchedNodeIds.add(state.nodeId);
      const kind = !state.depth ? 'membership' : state.candidate ? 'candidate-dependency' : 'dependency';
      // BFS retains one shortest proof per category, not an enumeration of paths.
      if (!row.representatives.has(kind)) row.representatives.set(kind, { state, step });
    }
    for (const edge of index.incoming.get(state.nodeId) || []) {
      if (!charge('edges')) break;
      const from = index.nodes.get(edge.from);
      const contexts = [state.contextId, edge.contextId, from.meta?.contextId].filter(Boolean);
      if (new Set(contexts).size > 1) continue;
      enqueue({ nodeId: from.id, node: from, contextId: contexts[0] || '', candidate: state.candidate || edge.resolution === 'candidate', depth: state.depth + 1, previous: state, edge });
    }
  }
  const dependentFiles = [];
  if (target.kind === 'file') {
    const files = [{ fileId: target.fileId, path: [] }], seen = new Set([target.fileId]);
    for (let i = 0; i < files.length; i++) for (const link of index.importers.get(files[i].fileId) || []) {
      if (!charge('edges')) break;
      if (seen.has(link.fromFileId)) continue;
      if (files[i].path.length >= budget.depth) { stopped.add('depth'); continue; }
      if (!charge('states')) break;
      seen.add(link.fromFileId);
      const item = { fileId: link.fromFileId, path: [link, ...files[i].path] };
      files.push(item); dependentFiles.push(item);
    }
  }
  const steps = [...rows.values()].map(row => ({
    scenarioId: row.scenarioId, stepId: row.stepId, projectId: row.projectId, analysisTruncated: row.analysisTruncated,
    matchedNodeIds: [...row.matchedNodeIds].sort(compare),
    reasons: [...row.representatives].map(([kind, { state, step }]) => ({ kind, ...proof(state), occurrences: (step.trace || []).filter(item => item.nodeId === state.nodeId).map(item => ({ conditions: item.conditions || [], binding: item.binding, role: item.role })) }))
  })).sort((a, b) => compare(a.scenarioId, b.scenarioId) || compare(a.stepId, b.stepId));
  return {
    snapshotId: index.snapshotId, target, mode: 'recorded-dependencies', changeKind: 'potentially-affected',
    seedCount: seeds.length, steps, dependencies: queue.filter(state => state.depth > 0).map(proof), dependentFiles,
    queryExecution: { complete: stopped.size === 0, stoppedBy: [...stopped], budget: { ...budget }, usage },
    coverage: { complete: false, unsupportedRelationKinds: [...index.unsupportedKinds].sort(compare), analysisTruncatedSteps: steps.filter(row => row.analysisTruncated).length,
      limitations: ['只查询本快照已记录的步骤、调用/包含/请求/触发关系及文件导入；未列出不代表没有影响。', '查询只使用指定快照的已记录关系，没有检查磁盘变更或重新判定业务结果。', '尚无失败查询、目录/注册集合及完整配置依赖，不能发现未捕获的新增消费者或全部动态依赖。', '按相同事实、调用上下文和候选状态去重；每类步骤依据仅展示一条最短代表路径，路径条件未做可满足性求解。', '文件导入链只说明模块依赖，不据此将导入文件的全部步骤判为受影响。', ...(['line', 'lines'].includes(target.kind) ? ['源码行选中覆盖它的具体事实及外层函数，可能关联函数内其他路径；未建模行不扩大为整文件查询。'] : [])] }
  };
}
