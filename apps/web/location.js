// Locations refer only to captured report IDs. They never name a disk path.
const VIEWS = new Set(['overview', 'scenarios', 'technical', 'code']);
const FIELDS = { snapshotId: 'snapshotId', view: 'view', scene: 'scenarioId', step: 'stepId', node: 'nodeId', file: 'fileId', line: 'line', endLine: 'endLine' };
const fail = message => { throw new Error(`阅读定位无效：${message}`); };

export function parseReaderLocation(search) {
  if (search.length > 8192) fail('链接过长。');
  const params = new URLSearchParams(search);
  if (!params.size) return null;
  for (const key of params.keys()) {
    if (!Object.hasOwn(FIELDS, key)) fail('链接包含不支持的参数。');
    if (params.getAll(key).length !== 1) fail('链接包含重复参数。');
    const value = params.get(key);
    if (!value || value.length > (key === 'snapshotId' ? 200 : 1024) || /[\u0000-\u001f\u007f]/.test(value)) fail('链接参数为空、过长或包含控制字符。');
  }
  // Preserve old scene bookmarks, with an explicit unpinned notice in the UI.
  if (params.size === 1 && params.has('scene')) return { legacyScene: params.get('scene') };
  if (!params.has('snapshotId')) fail('缺少快照标识。');
  const location = { view: 'overview' };
  for (const [key, value] of params) location[FIELDS[key]] = value;
  if (!VIEWS.has(location.view)) fail('不支持此阅读视图。');
  for (const key of ['line', 'endLine']) if (params.has(key)) {
    if (!/^[1-9]\d*$/.test(location[key]) || !Number.isSafeInteger(Number(location[key]))) fail('行号必须是正整数。');
    location[key] = Number(location[key]);
  }
  if (location.stepId && !location.scenarioId) fail('步骤必须指定所属场景。');
  if (location.nodeId && location.fileId) fail('事实与源码位置不能同时指定。');
  if ((location.line || location.endLine) && !location.fileId) fail('源码行必须指定捕获文件。');
  if (location.endLine && (!location.line || location.endLine < location.line)) fail('源码行范围无效。');
  if (location.scenarioId && (location.nodeId || location.fileId)) fail('场景步骤与独立证据不能混合定位。');
  if (location.scenarioId && !['scenarios', 'code'].includes(location.view)) fail('场景步骤必须使用业务场景或场景代码视图。');
  if ((location.nodeId || location.fileId) && location.view !== 'technical') fail('独立证据必须使用技术总览视图。');
  if (['scenarios', 'code'].includes(location.view) && !location.scenarioId) fail('此视图必须指定场景。');
  return location;
}

export function serializeReaderLocation(location) {
  const params = new URLSearchParams();
  for (const [key, field] of Object.entries(FIELDS)) if (location[field] != null) params.set(key, String(location[field]));
  const search = `?${params}`;
  const parsed = parseReaderLocation(search);
  if (!parsed || parsed.legacyScene) fail('新链接必须绑定快照。');
  return search;
}

function exact(items, id, label) {
  const matches = items.filter(item => item.id === id);
  if (matches.length !== 1) fail(`${label}在指定快照中不存在或无法唯一定位。`);
  return matches[0];
}

export function resolveReaderLocation(report, input) {
  if (!input) return null;
  const legacy = Boolean(input.legacyScene);
  const location = legacy ? { snapshotId: report.snapshotId, view: 'scenarios', scenarioId: input.legacyScene } : parseReaderLocation(serializeReaderLocation(input));
  if (report.snapshotId !== location.snapshotId) fail('返回报告与指定快照不一致。');
  const selection = { view: location.view, scenario: '', step: '', node: '', file: '', line: 1, endLine: 1 };
  let node;
  if (location.scenarioId) {
    const scene = exact(report.scenarios, location.scenarioId, '场景');
    const step = location.stepId ? exact(scene.steps, location.stepId, '场景步骤')
      : scene.steps.find(item => item.id === scene.primaryStepId) || scene.steps.find(item => item.id.endsWith(':entry')) || scene.steps[0];
    selection.scenario = scene.id; selection.step = step?.id || ''; selection.file = scene.fileId;
    // Choose a default only when the link names the step, not a specific fact.
    const first = (step?.nodeIds || scene.entryIds || []).find(id => report.nodes.some(item => item.id === id));
    if (first) node = exact(report.nodes, first, '步骤事实');
  } else if (location.nodeId) node = exact(report.nodes, location.nodeId, '代码事实');
  else if (location.fileId) selection.file = location.fileId;
  if (node) Object.assign(selection, { node: node.id, file: node.fileId, line: node.line, endLine: node.endLine || node.line });
  else if (location.fileId) Object.assign(selection, { line: location.line || 1, endLine: location.endLine || location.line || 1 });
  if (selection.file) {
    const file = exact(report.files, selection.file, '捕获文件');
    if (typeof file.text !== 'string') fail('捕获源码不可用。');
    // Match the evidence reader's line policy, including its terminal empty line.
    const lineCount = file.text.split(/\r?\n/).length;
    if (!Number.isSafeInteger(selection.line) || !Number.isSafeInteger(selection.endLine) || selection.line < 1 || selection.endLine < selection.line || selection.endLine > lineCount) fail('源码行范围超出捕获文本。');
  } else if (node || location.scenarioId) fail('目标没有可定位的捕获文件。');
  return { location, selection, notice: legacy ? '此旧场景链接未绑定快照，已在当前发布报告中定位；请重新复制步骤链接以固定快照。' : '' };
}

// A single publication point prevents stale successes/errors from changing the reader.
export function createLocationLoader({ fetchJSON, normalizeReport, start, accept, reject, finish }) {
  let revision = 0, controller;
  function cancel() { revision++; controller?.abort(); controller = null; }
  async function load(readLocation) {
    cancel();
    const token = revision;
    controller = new AbortController();
    const signal = controller.signal;
    start();
    try {
      const location = typeof readLocation === 'function' ? readLocation() : readLocation;
      const id = location?.snapshotId;
      const report = normalizeReport(await fetchJSON(id ? `/api/report?snapshotId=${encodeURIComponent(id)}` : '/api/report', { signal }));
      if (token !== revision) return;
      const resolved = resolveReaderLocation(report, location);
      if (token !== revision) return;
      accept(report, resolved, !id);
    } catch (error) { if (token === revision) reject(error); }
    finally { if (token === revision) { controller = null; finish(); } }
  }
  return { load, cancel };
}
