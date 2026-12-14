import { createImpactIndex, queryImpact } from '/impact.mjs';
import { createComparisonView } from '/comparison.js';
import { createFreshnessView } from '/freshness.js';
import { businessOutcomes } from '/outcomes.js';
import { operationLabel, operationOptions, businessContinuity, businessAvailability } from '/continuity.js';
import { resultHandoffsView } from '/handoffs.js';
import { objectProcessesView } from '/processes.js';
import { sceneProcessOverview, sceneProcessDestinations, outcomeProcessEvidence } from '/scene-process.js';
import { asyncFlowView } from '/async-flow.js';
import { componentEventHandoffsView } from '/component-events.js';
import { isUserOperation, scenarioMatchesFilter, defaultStep, catalogueSelection, operationOutlineView } from '/business-catalogue.js';
import { parseReaderLocation, serializeReaderLocation, resolveReaderLocation, createLocationLoader } from '/location.js';

const VIEWS = [['overview', '业务总览'], ['scenarios', '业务场景'], ['technical', '技术总览'], ['code', '场景代码']];
const TOOL_VIEWS = [['impact', '影响查询'], ['comparison', '快照对照'], ['freshness', '源码检查']];
const KIND = { 'ui-event': '界面事件', lifecycle: '生命周期', 'http-request': 'HTTP 请求', route: '服务端路由', function: '函数', component: '组件', 'form-field': '表单字段', storage: '数据操作', import: '模块导入', condition: '条件', page: '页面', call: '调用', calls: '调用', renders: '渲染', 'http-match': 'HTTP 匹配候选', 'handles': '处理', 'contains': '包含', 'emits': '事件派发', 'event-handler': '事件处理', assignment: '字段赋值', return: '返回结果', response: 'HTTP 响应', 'render-binding': '界面显示', 'context-call': '当前上下文调用', 'ui-container': '弹窗', trigger: '定时入口', 'event-listener': '消息入口', registers: '注册', triggers: '异步触发', message: '发送消息', error: '异常', 'storage-model': '数据模型' };
const state = { report: null, error: '', loading: true, view: 'overview', project: '', query: '', entryKind: 'interaction', sourceQuery: '', scenario: '', step: '', node: '', file: '', line: 1, endLine: 1, module: '', edgeKind: 'integration', technicalQuery: '', limits: {}, pendingSnapshot: '', analyzing: false, analysisMessage: '', sourceWindow: null, impact: null, impactFile: '', impactProject: '', impactError: '' };
let index = null;
let searchTimer;
let toastTimer;
let analysisPoll;
let publishedSnapshot = '';
let locationNotice = '', locationFailure = false, sharedLocation = null;
let renderedView = '';
let processReturn = null;
const app = document.getElementById('app');

function append(parent, ...children) {
  for (const child of children.flat(Infinity)) if (child != null && child !== false) parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
}
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
const button = (label, action, cls = 'button', attrs = {}) => el('button', { type: 'button', class: cls, onclick: action, ...attrs }, label);
const badge = (label, cls = '') => el('span', { class: `badge ${cls}` }, label);
const title = (heading, detail) => el('div', { class: 'content-heading' }, el('div', {}, el('div', { class: 'eyebrow' }, 'CODECARTIA / SOURCE EXPLORER'), el('h1', {}, heading), detail && el('p', { class: 'subtitle' }, detail)));
const section = (heading, detail) => el('div', { class: 'section-header' }, el('h2', {}, heading), detail && el('small', {}, detail));
const kindName = kind => KIND[kind] || kind || '关联';
const short = (str, length = 80) => String(str || '').length > length ? `${String(str).slice(0, length)}…` : String(str || '');
const fileName = fileId => index?.files.get(fileId)?.path || fileId || '未提供来源文件';
const projectName = projectId => index?.projects.get(projectId)?.name || projectId;
const currentScenario = () => index?.scenarios.get(state.scenario);
const currentStep = () => currentScenario()?.steps.find(step => step.id === state.step);
const currentNode = () => index?.nodes.get(state.node);
const mainSteps = scenario => scenario.steps.filter(step => !step.alternativeOf);
const stepLabel = (step, scenario) => step ? operationLabel(step, scenario) : '';
const inProject = item => !state.project || item.projectId === state.project;
const textMatches = value => !state.query || String(value).toLocaleLowerCase().includes(state.query.toLocaleLowerCase());
const scenarioMatches = scenario => scenarioMatchesFilter(scenario, state, fileName);
const limit = (key, fallback = 30) => state.limits[key] || fallback;
function more(key, total, fallback = 30, noun = '项') {
  const count = limit(key, fallback);
  return el('div', {}, el('div', { class: 'limits-text' }, `显示 ${Math.min(count, total)} / ${total} ${noun}${total > count ? ' · 当前列表有截取，可继续展开或筛选' : ''}`), total > count && button(`再显示 ${Math.min(fallback, total - count)} ${noun}`, () => { state.limits[key] = count + fallback; render(); }, 'load-more'));
}
function empty(heading, detail) { return el('div', { class: 'empty-state' }, el('strong', {}, heading), el('div', {}, detail)); }
function buildIndex(report) {
  index = { files: new Map(report.files.map(file => [file.id, file])), nodes: new Map(report.nodes.map(node => [node.id, node])), projects: new Map(report.projects.map(project => [project.id, project])), scenarios: new Map(report.scenarios.map(scenario => [scenario.id, scenario])), outgoing: new Map(), incoming: new Map(), nodeSteps: new Map(), fileNodes: new Map(), lines: new Map(), modules: new Map() };
  for (const node of report.nodes) {
    appendMap(index.fileNodes, node.fileId, node);
    appendMap(index.modules, moduleKey(node), node);
  }
  for (const edge of report.edges) { appendMap(index.outgoing, edge.from, edge); appendMap(index.incoming, edge.to, edge); }
  for (const scenario of report.scenarios) for (const step of scenario.steps) for (const nodeId of step.nodeIds) appendMap(index.nodeSteps, nodeId, { scenario, step });
  index.edges = new Map(report.edges.map(edge => [edge.id, edge]));
  index.impact = createImpactIndex(report);
}
function appendMap(map, key, value) { if (!map.has(key)) map.set(key, []); map.get(key).push(value); }
function moduleKey(node) { const path = fileName(node.fileId).replaceAll('\\', '/'); return `${node.projectId}::${path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '(根目录)'}`; }
function moduleLabel(key) { const [projectId, ...parts] = key.split('::'); return `${projectName(projectId)} / ${parts.join('::')}`; }
function linesFor(file) { if (!index.lines.has(file.id)) index.lines.set(file.id, file.text.split(/\r?\n/)); return index.lines.get(file.id); }
function selectNode(nodeId, shouldRender = true) {
  const node = index.nodes.get(nodeId);
  if (!node) return;
  state.node = node.id; state.file = node.fileId; state.line = node.line || 1; state.endLine = node.endLine || state.line; state.sourceWindow = null;
  if (shouldRender) { render(); if (state.view === 'code') revealSelection(); }
}
function selectStep(scenarioId, stepId, view = state.view) {
  const scenario = index.scenarios.get(scenarioId); if (!scenario) return;
  if (!scenarioMatches(scenario)) { state.project = ''; state.entryKind = ''; state.query = ''; }
  state.scenario = scenario.id; state.step = stepId || defaultStep(scenario)?.id || ''; state.view = view;
  const step = scenario.steps.find(item => item.id === state.step);
  const firstId = step?.nodeIds.find(id => index.nodes.has(id)) || scenario.entryIds.find(id => index.nodes.has(id));
  state.node = ''; state.file = scenario.fileId; state.line = 1; state.endLine = 1; state.sourceWindow = null;
  if (firstId) selectNode(firstId, false);
  render(); revealSelection();
}
function revealSelection() {
  const selected = document.querySelector(state.view === 'scenarios' ? '.operation-outline' : state.view === 'code' ? '.trace-item.selected' : '#main-content');
  selected?.scrollIntoView({ block: 'start' });
}
function selectSource(fileId, line, endLine = line) {
  state.file = fileId; state.line = line; state.endLine = endLine; state.node = ''; state.sourceWindow = null; render();
}
function ensureSelection() {
  const scenario = currentScenario();
  if (!scenario || !scenarioMatches(scenario)) {
    const { scene: first, step } = catalogueSelection(state.report.scenarios, state, fileName);
    state.scenario = first?.id || ''; state.step = step?.id || '';
    state.node = ''; state.file = first?.fileId || state.report.files.find(inProject)?.id || ''; state.line = 1; state.endLine = 1;
    const nodeId = step?.nodeIds.find(id => index.nodes.has(id)) || first?.entryIds.find(id => index.nodes.has(id));
    if (nodeId) selectNode(nodeId, false);
  } else {
    const step = scenario.steps.find(item => item.id === state.step) || defaultStep(scenario);
    state.step = step?.id || '';
    const selected = index.nodes.get(state.node);
    const nextNodeId = selected && inProject(selected) ? selected.id : step?.nodeIds.find(id => index.nodes.has(id));
    if (nextNodeId) selectNode(nextNodeId, false);
    else { state.node = ''; state.file = scenario.fileId; state.line = 1; state.endLine = 1; state.sourceWindow = null; }
  }
}
async function fetchJSON(url, options) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || data.error || data.message || `本地服务返回 ${response.status}`);
  return data;
}
function normalizeReport(data) {
  const report = data.report || data;
  for (const field of ['projects', 'files', 'nodes', 'edges', 'scenarios', 'diagnostics']) if (!Array.isArray(report[field])) throw new Error(`报告缺少 ${field} 数组；请检查本地分析器版本。`);
  if (!report.snapshotId) throw new Error('报告没有快照标识，无法安全关联源码。');
  return Object.freeze(report);
}
function activateReport(report) {
  processReturn = null;
  freshness.activate(report);
  sharedLocation = null; locationNotice = ''; locationFailure = false;
  state.report = report; state.pendingSnapshot = publishedSnapshot && publishedSnapshot !== report.snapshotId ? publishedSnapshot : ''; state.analysisMessage = ''; state.limits = {}; state.sourceWindow = null;
  state.impact = null; state.impactFile = ''; state.impactProject = ''; state.impactError = '';
  state.project = ''; state.scenario = ''; state.step = ''; state.node = ''; state.file = ''; state.module = ''; state.error = '';
  state.entryKind = report.scenarios.some(s => s.kind === 'interaction') ? 'interaction' : '';
  buildIndex(report); ensureSelection();
}
function loadReport(snapshotId = '') {
  return locationLoader.load(snapshotId ? { snapshotId, view: 'overview' } : null);
}
function openAddress() { return locationLoader.load(() => parseReaderLocation(location.search)); }
function locationURL(target, report = state.report) {
  const value = { snapshotId: report.snapshotId, ...target };
  resolveReaderLocation(report, value);
  const url = new URL('/', location.href);
  url.search = serializeReaderLocation(value);
  return url.href;
}
function rememberLocation(target, report = state.report) {
  history.replaceState(null, '', locationURL(target, report));
}
async function copyLocation(target) {
  let value;
  try { value = { url: locationURL(target), message: '定位链接已生成。' }; }
  catch (error) { notify(error.message); return; }
  sharedLocation = value; render();
  try {
    await navigator.clipboard.writeText(value.url);
    value.message = '已复制定位链接；打开时使用指定快照。';
  } catch { value.message = '浏览器未允许自动复制，请选中下方链接手动复制。'; }
  if (sharedLocation === value) render();
}
function statusSnapshot(data) { return data.snapshotId || data.currentSnapshotId || data.snapshot?.snapshotId || data.snapshot?.id || data.report?.snapshotId; }
function statusRunning(data) { return data.running === true || data.analyzing === true || ['running', 'analyzing', 'queued'].includes(data.status); }
async function observeStatus() {
  try {
    const status = await fetchJSON('/api/status');
    const nextId = statusSnapshot(status);
    if (nextId) { publishedSnapshot = nextId; state.pendingSnapshot = nextId !== state.report?.snapshotId ? nextId : ''; }
    const running = statusRunning(status);
    if (!running && state.analyzing) {
      state.analyzing = false;
      state.analysisMessage = state.pendingSnapshot ? '新快照已生成。切换前，仍在阅读原快照的分析事实与捕获源码。' : status.error?.message || status.error || '分析已结束，当前快照未改变。';
      if (status.error) state.analysisMessage = `分析失败：${status.error?.message || status.error}；继续保留原报告。`;
      comparison.refresh(state.report);
    }
    if (state.analyzing) analysisPoll = setTimeout(observeStatus, 1500);
    render();
  } catch (error) { state.analyzing = false; state.analysisMessage = `读取分析状态失败：${error.message}`; render(); }
}
async function analyze() {
  if (state.analyzing) return;
  state.analyzing = true; state.analysisMessage = '正在静态分析已登记工程；当前视图继续使用原快照。'; render();
  clearTimeout(analysisPoll);
  try {
    const data = await fetchJSON('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const nextId = statusSnapshot(data);
    if (nextId && nextId !== state.report?.snapshotId) state.pendingSnapshot = nextId;
    await observeStatus();
  } catch (error) { state.analyzing = false; state.analysisMessage = `重新分析失败：${error.message}`; render(); }
}
function notify(message) {
  document.querySelector('.toast')?.remove(); clearTimeout(toastTimer);
  const toast = el('div', { class: 'toast', role: 'status' }, message); document.body.append(toast);
  toastTimer = setTimeout(() => toast.remove(), 3000);
}
function downloadFile({ text, mimeType, filename }) {
  const url = URL.createObjectURL(new Blob([text], { type: mimeType })), link = el('a', { href: url, download: filename });
  try { document.body.append(link); link.click(); }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
function download() {
  downloadFile({ text: JSON.stringify(state.report, null, 2), mimeType: 'application/json;charset=utf-8', filename: `codecartia-${state.report.snapshotId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json` });
  notify('已导出当前快照 JSON（包含捕获源码）');
}
function sidebar() {
  const projects = el('select', { class: 'project-select', id: 'project-filter', 'aria-label': '工程筛选', onchange: event => { state.project = event.target.value; state.module = ''; state.limits = {}; ensureSelection(); render(); } }, el('option', { value: '' }, '所有已登记工程'), state.report.projects.map(project => el('option', { value: project.id }, project.name)));
  projects.value = state.project;
  const kinds = el('select', { class: 'project-select', 'aria-label': '入口类型', onchange: event => { state.entryKind = event.target.value; state.limits = {}; ensureSelection(); render(); } }, [['interaction', '用户操作'], ['route', '接口入口'], ['async', '调度与事件入口'], ['', '全部操作与入口']].map(([value, label]) => el('option', { value }, label))); kinds.value = state.entryKind;
  const scenarios = state.report.scenarios.filter(scenarioMatches);
  const pages = state.report.files.filter(file => inProject(file) && textMatches(file.path) && (/\.(vue|jsx|tsx|html)$/i.test(file.path) || (index.fileNodes.get(file.id) || []).some(node => ['page', 'component', 'route'].includes(node.kind))));
  return el('aside', { class: 'sidebar', 'aria-label': '工程和场景导航' }, el('div', { class: 'brand' }, el('div', { class: 'brand-icon', 'aria-hidden': 'true' }, '⌘'), el('div', {}, el('div', { class: 'brand-name' }, '源图'), el('div', { class: 'brand-sub' }, 'CODECARTIA'))),
    el('div', { class: 'sidebar-body' }, el('label', { class: 'field-label', for: 'project-filter' }, '工作空间 / WORKSPACE'), projects, kinds,
      el('input', { class: 'search', id: 'navigation-search', type: 'search', value: state.query, placeholder: '搜索业务操作、页面或接口…', 'aria-label': '搜索页面场景和步骤', oninput: event => { state.query = event.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(() => { ensureSelection(); render(); }, 180); } }),
      el('div', { class: 'side-heading' }, state.entryKind === 'interaction' ? '用户操作' : '操作与实现入口', el('span', {}, scenarios.length)),
      el('div', { class: 'side-list' }, scenarios.slice(0, limit('sidebar', 35)).map(scenario => button([el('span', { class: 'item-icon' }, '◇'), el('span', { class: 'item-title' }, scenario.title)], () => selectStep(scenario.id, '', 'scenarios'), `side-item ${state.scenario === scenario.id ? 'active' : ''}`, { title: `${projectName(scenario.projectId)} · ${fileName(scenario.fileId)}` })), !scenarios.length && el('div', { class: 'side-empty' }, '没有匹配场景。可调整筛选，或查看技术事实。'), scenarios.length > limit('sidebar', 35) && more('sidebar', scenarios.length, 35, '个场景')),
      el('div', { class: 'side-heading' }, '页面与入口文件', el('span', {}, pages.length)),
      el('div', { class: 'side-list' }, pages.slice(0, limit('pages', 20)).map(file => button([el('span', { class: 'item-icon' }, '▱'), el('span', { class: 'item-title' }, file.path)], () => { state.view = 'technical'; selectSource(file.id, 1); }, `side-item ${state.file === file.id && state.view === 'technical' ? 'active' : ''}`, { title: `${projectName(file.projectId)} / ${file.path}` })), !pages.length && el('div', { class: 'side-empty' }, '暂无匹配的页面或入口文件。'), pages.length > limit('pages', 20) && more('pages', pages.length, 20, '个文件'))),
    el('div', { class: 'sidebar-footer' }, el('div', {}, el('span', { class: 'live-dot' }), '本地工作空间 · 静态事实'), el('div', { class: 'snapshot', title: state.report.snapshotId }, `快照 ${short(state.report.snapshotId, 25)}`), el('div', {}, new Date(state.report.createdAt).toLocaleString('zh-CN'))));
}
function toolbar() {
  const switchView = id => { document.querySelector('.tool-menu')?.removeAttribute('open'); state.view = id; if (id === 'comparison') comparison.open(state.report); render(); };
  const activeTool = TOOL_VIEWS.find(([id]) => id === state.view);
  return el('header', { class: 'topbar' }, el('div', { class: 'view-navigation' },
    el('nav', { class: 'tabs', 'aria-label': '主要视图' }, VIEWS.map(([id, name]) => button(name, () => switchView(id), state.view === id ? 'tab active' : 'tab', { 'aria-current': state.view === id ? 'page' : null }))),
    el('details', { class: 'tool-menu', 'data-disclosure': 'engineering-tools' }, el('summary', { 'aria-label': '工程工具' }, activeTool ? '工程工具 · ' + activeTool[1] : '工程工具'),
      el('div', { class: 'tool-menu-items' }, TOOL_VIEWS.map(([id, name]) => button(name, () => switchView(id), state.view === id ? 'tool-option active' : 'tool-option', { 'aria-current': state.view === id ? 'page' : null }))))),
    el('div', { class: 'toolbar' }, badge('开发预览', 'warning'), button('复制快照链接', () => copyLocation({ view: 'overview' })), button([el('span', { 'aria-hidden': 'true' }, '↓'), el('span', { class: 'export-label' }, '导出 JSON')], download, 'button', { title: '导出当前快照及捕获源码' }), button(state.analyzing ? '分析中…' : '↻ 重新分析', analyze, 'button primary', { disabled: state.analyzing })));
}
function render() {
  const viewChanged = renderedView !== state.view;
  const scrollY = viewChanged ? 0 : window.scrollY;
  const sidebarScroll = document.querySelector('.sidebar-body')?.scrollTop || 0;
  const focused = document.activeElement; const focusId = focused?.id; const selection = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd] : null;
  const disclosures = new Map([...document.querySelectorAll('details[data-disclosure]')].map(item => [item.getAttribute('data-disclosure'), item.open]));
  app.replaceChildren();
  if (!state.report) {
    app.append(el('div', { class: 'initial-loading' }, el('div', { class: 'eyebrow' }, 'CODECARTIA / LOCAL EXPLORER'), el('h1', {}, '源图 · 本地代码阅读'), state.loading ? el('p', { role: 'status' }, '正在读取本地分析快照…') : el('div', {}, el('p', { role: 'alert' }, state.error || '暂无分析快照'), el('p', {}, '未打开目标报告。请确认本地服务及该快照仍可读取，或明确选择当前发布报告。'), button('重试此链接', openAddress, 'button primary'), button('打开当前发布快照', () => loadReport())))); return;
  }
  const shell = el('div', { class: 'shell' }, sidebar());
  const main = el('div', { class: 'main-shell' }, toolbar(), el('div', { class: 'banner' }, el('span', {}, '◈'), el('span', {}, '静态推导 · 未执行被分析代码。场景与连线只反映已识别的源码关系，候选关系需核对，未解析项见覆盖说明。')));
  if (state.error) main.append(el('div', { class: 'banner error', role: 'alert' }, state.error, locationFailure && el('span', {}, '继续显示此前已打开的快照。'), locationFailure && button('重试此链接', openAddress), locationFailure && button('打开当前发布快照', () => loadReport())));
  if (locationNotice) main.append(el('div', { class: 'banner', role: 'status' }, locationNotice));
  if (sharedLocation) main.append(el('div', { class: 'location-share', role: 'status' }, el('div', {}, sharedLocation.message), el('input', { id: 'shared-location', type: 'text', readonly: true, value: sharedLocation.url, 'aria-label': '固定快照定位链接', onclick: event => event.target.select() }), el('div', { class: 'inline-actions' }, el('a', { class: 'button', href: sharedLocation.url }, '打开定位链接'), button('收起定位链接', () => { sharedLocation = null; render(); })), el('small', {}, '需在同一本地服务中打开；链接不包含源码，也不传送快照。')));
  if (state.analysisMessage || state.pendingSnapshot) main.append(el('div', { class: `banner ${state.pendingSnapshot ? 'success' : ''}`, role: 'status' }, el('span', {}, state.analysisMessage || '当前正在阅读历史快照；可切换到当前发布报告。'), state.pendingSnapshot && button(state.loading ? '切换中…' : '切换到新快照', () => loadReport(state.pendingSnapshot), 'button primary', { disabled: state.loading })));
  const content = el('main', { class: 'content', id: 'main-content' });
  if (processReturn?.targetScenarioId === state.scenario && ['scenarios', 'code'].includes(state.view)) {
    const previous = processReturn;
    content.append(button(`← 返回原业务操作：${previous.label}`, () => {
      processReturn = null; processUI().viewStep(previous.scenarioId, previous.stepId, false);
    }, 'button process-return'));
  }
  const views = { overview: businessOverview, scenarios: scenarioView, technical: technicalView, code: codeView, impact: impactView, comparison: () => comparison.view(state.report), freshness: () => freshness.view(state.report, state) };
  content.append((views[state.view] || businessOverview)());
  const standalone = ['comparison', 'freshness'].includes(state.view);
  if (!standalone) content.append(coverage());
  main.append(el('div', { class: `workspace ${standalone ? 'comparison-workspace' : ''}` }, content, !standalone && evidencePanel())); shell.append(main); app.append(shell);
  for (const item of document.querySelectorAll('details[data-disclosure]')) if (disclosures.has(item.getAttribute('data-disclosure'))) item.open = disclosures.get(item.getAttribute('data-disclosure'));
  if (focusId) {
    const next = document.getElementById(focusId); next?.focus({ preventScroll: true });
    if (selection && next instanceof HTMLInputElement && ['search', 'text'].includes(next.type)) next.setSelectionRange(...selection);
  }
  renderedView = state.view;
  window.scrollTo({ top: scrollY });
  const sidebarBody = document.querySelector('.sidebar-body'); if (sidebarBody) sidebarBody.scrollTop = sidebarScroll;
  if (viewChanged && ['scenarios', 'code'].includes(state.view)) revealSelection();
}
function scenarioCard(scenario) {
  const origin = scenario.pageFileId ? `页面 ${fileName(scenario.pageFileId)} · 操作 ${fileName(scenario.entryFileId || scenario.fileId)}` : fileName(scenario.fileId);
  const primary = defaultStep(scenario);
  const requests = primary?.nodeIds.map(id => index.nodes.get(id)).filter(node => node?.kind === 'http-request') || [];
  return button([el('div', { class: 'card-top' }, el('div', { class: 'card-mark' }, '◇'), el('div', { class: 'card-title' }, scenario.title)),
    el('div', { class: 'card-meta' }, `${projectName(scenario.projectId)} · ${origin}`),
    el('p', { class: 'card-description' }, primary?.business?.summary || '结果尚未解析，可查看实际源码。'),
    requests.length > 0 && el('div', { class: 'flow-mini' }, requests.slice(0, 3).map(node => `${node.meta.method} ${node.meta.path}`)),
    el('div', { class: 'flow-mini' }, mainSteps(scenario).slice(0, 3).flatMap((step, i) => [i > 0 && el('span', { class: 'arrow' }, '·'), el('span', { title: step.label }, step.label)]), mainSteps(scenario).length > 3 && el('span', {}, `+${mainSteps(scenario).length - 3}`)),
    el('div', { class: 'card-bottom' }, badge(`${mainSteps(scenario).length} 个操作步骤`), scenario.steps.some(step => step.alternativeOf) && badge(`${scenario.steps.filter(step => step.alternativeOf).length} 种操作衔接`, 'green'), el('span', { class: 'muted', style: 'margin-left:auto;font-size:11px' }, '阅读场景 ↗'))], () => selectStep(scenario.id, '', 'scenarios'), `scenario-card ${state.scenario === scenario.id ? 'selected' : ''}`);
}
function businessOverview() {
  const scenarios = state.report.scenarios.filter(scenarioMatches);
  const operations = scenarios.filter(isUserOperation);
  const technical = state.report.scenarios.filter(scene => !isUserOperation(scene) && inProject(scene) && (state.entryKind === 'interaction'
    ? textMatches(`${scene.title} ${fileName(scene.fileId)} ${scene.steps.map(step => step.label).join(' ')}`)
    : scenarioMatches(scene)));
  const groups = new Map();
  for (const scene of operations) { if (!groups.has(scene.fileId)) groups.set(scene.fileId, []); groups.get(scene.fileId).push(scene); }
  return el('div', {}, title('这个工程提供哪些业务操作', '选择源码中已识别的操作，阅读输入、规则、处理与结果，再定位对应实现。业务能力的完整归组仍待补齐。'),
    el('div', { class: 'statistics' }, [[operations.length, '当前筛选下的用户操作'], [groups.size, '关联页面'], [technical.length, '可另行核对的技术入口']].map(([count, label]) => el('div', { class: 'stat' }, el('strong', {}, count.toLocaleString()), el('span', {}, label)))),
    section('用户操作', '名称来自界面文案；同一页面中的独立动作分别阅读'),
    operations.length ? el('div', {}, [...groups].slice(0, limit('overview-groups', 8)).map(([fileId, members]) => el('section', { class: 'business-group' }, el('h3', {}, `${projectName(members[0].projectId)} / ${fileName(fileId)}`), el('div', { class: 'cards overview-cards' }, members.slice(0, limit(`overview-${fileId}`, 4)).map(scenarioCard)), more(`overview-${fileId}`, members.length, 4, '个操作'))), more('overview-groups', groups.size, 8, '组来源')) : empty('当前筛选下没有用户操作', '这不代表工程没有业务。可调整工程筛选，或从接口入口阅读后端处理。'),
    !operations.length && el('div', { class: 'inline-actions' }, button('查看所有工程的用户操作', () => { state.project = ''; state.entryKind = 'interaction'; ensureSelection(); render(); }), button('查看接口入口', () => { state.entryKind = 'route'; ensureSelection(); render(); })),
    technical.length > 0 && el('section', {}, section('接口与后台实现入口', '保留独立入口及源码，不以入口数量代表业务数量'), el('div', { class: 'cards' }, technical.slice(0, limit('technical-entries', 8)).map(scenarioCard)), more('technical-entries', technical.length, 8, '个技术入口')),
    el('details', { class: 'diagnostics', 'data-disclosure': 'overview-evidence' }, el('summary', {}, '展开对象读写与跨入口协作依据'), businessObjects(scenarios), resultHandoffs(scenarios), integrationView(scenarios)));
}
function businessObjects(scenarios) {
  const groups = new Map();
  for (const scenario of scenarios) for (const step of scenario.steps) for (const effect of step.effects || []) {
    const key = `${effect.projectId}:${effect.resource}`;
    if (!groups.has(key)) groups.set(key, { projectId: effect.projectId, resource: effect.resource, rows: new Map() });
    const rowKey = JSON.stringify([scenario.id, step.id, effect.operation, effect.fields, effect.conditions]);
    groups.get(key).rows.set(rowKey, { scenario, step, effect });
  }
  if (!groups.size) return empty('此范围尚无已识别的数据读写', '可从页面操作或技术入口继续核对。');
  return el('div', {}, [...groups].slice(0, limit('business-objects', 6)).map(([key, group]) => el('details', { class: 'module-card', 'data-disclosure': `object-${key}` },
    el('summary', { class: 'module-title' }, group.resource, badge(projectName(group.projectId)), badge(`${group.rows.size} 项操作依据`)),
    el('p', { class: 'section-note' }, '同类对象的操作与状态条件；不表示同一记录或实际执行顺序。'),
    [...group.rows.values()].slice(0, limit(`object-rows-${key}`, 8)).map(({ scenario, step, effect }) => el('div', { class: 'business-action' },
      button(`${scenario.title} / ${stepLabel(step, scenario)}`, () => { state.project = ''; state.entryKind = ''; selectStep(scenario.id, step.id, 'scenarios'); }, 'reverse-link'),
      el('div', {}, badge(effect.write ? '改变对象' : '读取对象', effect.write ? 'green' : ''), ` ${effect.operation}`),
      effect.fields?.length > 0 && el('p', { class: 'business-detail' }, `${effect.write ? '写入已知字段' : '筛选条件'}：${effect.fields.map(field => `${field.field} = ${JSON.stringify(field.value)}`).join('；')}`),
      effect.conditions?.length > 0 && el('details', {}, el('summary', {}, '操作成立条件'), effect.conditions.map(condition => el('div', { class: 'business-detail' }, condition))),
      button('查看对象操作代码', () => { state.project = ''; selectStep(scenario.id, step.id, 'code'); selectNode(effect.nodeId); }, 'button text'))),
    more(`object-rows-${key}`, group.rows.size, 8, '项操作依据'))), more('business-objects', groups.size, 6, '类对象'));
}
function jumpScenario(id) {
  const scene = index.scenarios.get(id); if (!scene) return;
  state.project = ''; state.entryKind = ''; selectStep(id, '', 'scenarios');
}
function integrationEndpoint(edge, from) {
  const scenario = index.scenarios.get(from ? edge.from : edge.to);
  const step = scenario?.steps.find(item => item.id === (from ? edge.fromStepId : edge.toStepId));
  return button([scenario?.title || (from ? edge.from : edge.to), step && el('small', {}, stepLabel(step, scenario))], () => {
    if (!scenario) return;
    state.project = ''; state.entryKind = ''; selectStep(scenario.id, step?.id, 'scenarios');
  }, 'relation-node');
}
function integrationView(scenarios, stepId) {
  const allowed = new Set(scenarios.map(scene => scene.id));
  const relations = (state.report.integrations || []).filter(edge => (allowed.has(edge.from) || allowed.has(edge.to)) && (!stepId || (allowed.has(edge.from) ? !edge.fromStepId || edge.fromStepId === stepId : !edge.toStepId || edge.toStepId === stepId)));
  const ordered = [...relations].sort((a, b) => Number(b.kind === 'state-condition') - Number(a.kind === 'state-condition'));
  const resources = (state.report.resources || []).filter(resource => [...resource.readers, ...resource.writers].some(item => allowed.has(item.scenarioId)));
  return el('div', {}, ordered.length ? el('div', {}, ordered.slice(0, limit('integrations', 12)).map(edge => el('div', { class: 'relation' }, integrationEndpoint(edge, true), el('div', { class: 'relation-kind' }, edge.kind === 'state-condition' ? '条件衔接' : edge.kind === 'registers' ? '等待触发' : '接口请求'), integrationEndpoint(edge, false), el('div', { class: 'relation-meta' }, edge.label, edge.caveat && el('p', {}, edge.caveat), edge.conditions?.length > 0 && el('details', {}, el('summary', {}, '衔接条件'), edge.conditions.map(condition => el('div', {}, condition))), nodeLinks(edge.nodeIds || [], `integration-${edge.from}-${edge.fromStepId}-${edge.to}`, 3)))), more('integrations', ordered.length, 12, '项关联')) : empty('此范围暂无明确的跨入口衔接', '可以展开对象读写或切换到技术总览继续核对。'),
    el('details', { class: 'diagnostics', 'data-disclosure': 'resource-integration' }, el('summary', {}, `业务对象与结果去向 · ${resources.length} 类资源`), el('p', { class: 'section-note' }, '同类对象的读写关联。每项都可展开到操作依据；共享资源不表示执行先后。'), resources.slice(0, limit('resources', 15)).map(resource => el('div', { class: 'module-card' }, el('div', { class: 'module-title' }, resource.resource), el('div', { class: 'module-members' }, ['writers', 'readers'].map(kind => el('div', {}, el('h3', {}, kind === 'writers' ? '产生或改变对象' : '读取或消费对象'), resource[kind].slice(0, 10).map(item => button(index.scenarios.get(item.scenarioId)?.title || item.scenarioId, () => jumpScenario(item.scenarioId), 'reverse-link')), resource[kind].length > 10 && el('p', {}, `还有 ${resource[kind].length - 10} 项，详见报告 JSON。`)))))), more('resources', resources.length, 15, '类资源')));
}
function resultHandoffs(scenarios, stepId) {
  const selection = { scenarioIds: scenarios.map(scene => scene.id), stepId }, ui = { el, button, limit, more,
    viewStep: (scenarioId, stepId) => { state.project = ''; state.entryKind = ''; selectStep(scenarioId, stepId, 'scenarios'); },
    viewCode: (scenarioId, stepId, nodeId) => { state.project = ''; state.entryKind = ''; selectStep(scenarioId, stepId, 'code'); selectNode(nodeId); }
  };
  return el('div', {}, objectProcessesView(state.report, selection, ui), resultHandoffsView(state.report, selection, ui));
}
function processUI() {
  const prepare = (scenarioId, stepId) => {
    const scene = index.scenarios.get(scenarioId), step = scene?.steps.find(item => item.id === stepId);
    state.limits.steps = Math.max(limit('steps', 40), scene ? mainSteps(scene).findIndex(item => item.id === (step?.alternativeOf || stepId)) + 1 : 0);
    state.project = ''; state.entryKind = '';
  };
  return { el, button, limit, more,
    viewStep: (scenarioId, stepId, remember = true) => {
      if (remember && scenarioId !== state.scenario && currentStep()) processReturn = { scenarioId: state.scenario, stepId: state.step,
        label: `${currentScenario().title} / ${operationLabel(currentStep(), currentScenario())}`, targetScenarioId: scenarioId };
      prepare(scenarioId, stepId); selectStep(scenarioId, stepId, 'scenarios');
    },
    viewCode: (scenarioId, stepId, nodeId) => { prepare(scenarioId, stepId); selectStep(scenarioId, stepId, 'code'); selectNode(nodeId); },
    viewProcess: (scenarioId, stepId, processId) => {
      const rows = state.report.objectProcesses.filter(process => process.scenarioId === scenarioId && process.stepId === stepId);
      state.limits[`object-processes-${stepId}`] = Math.max(4, rows.findIndex(process => process.id === processId) + 1);
      prepare(scenarioId, stepId); selectStep(scenarioId, stepId, 'scenarios');
      document.getElementById(processId)?.scrollIntoView({ block: 'start' });
    }
  };
}
function sharedSteps(scenarios) {
  const allowed = new Set(scenarios.map(scenario => scenario.id)); const shared = [];
  for (const [nodeId, matches] of index.nodeSteps) {
    const filtered = matches.filter(match => allowed.has(match.scenario.id));
    if (new Set(filtered.map(match => match.scenario.id)).size > 1) shared.push({ node: index.nodes.get(nodeId), matches: filtered });
  }
  if (!shared.length) return el('div', { class: 'notice-box' }, '当前可见场景中没有识别到共享的代码事实。未识别到关联不代表业务之间不存在关系。');
  return el('div', { class: 'cards' }, shared.slice(0, limit('shared', 6)).map(({ node, matches }) => el('div', { class: 'module-card' }, el('div', { class: 'module-title' }, node?.label || '共享事实', badge(`${new Set(matches.map(match => match.scenario.id)).size} 个场景`)), el('div', { class: 'module-members' }, matches.slice(0, 12).map(match => reverseLink(match)), matches.length > 12 && el('p', { class: 'section-note' }, `此事实共有 ${matches.length} 个步骤映射；点击事实查看全部反查结果。`), node && button('查看共享事实 →', () => selectNode(node.id), 'button text')))), more('shared', shared.length, 6, '个共享事实'));
}
function operationContext(step, scenario) {
  const options = operationOptions(step, scenario);
  if (options.length < 2) return null;
  const selector = el('select', { 'aria-label': '选择此前操作', onchange: event => selectStep(scenario.id, event.target.value, state.view) }, options.map(item => el('option', { value: item.id }, item.label)));
  selector.value = step.id;
  return el('div', { class: 'operation-context' }, el('label', {}, '此前做了什么', selector), el('p', {}, scenario.continuityCoverage ? '列出已分析且未被确定阻止的操作上下文。每种顺序单独分析，未知条件仍需核对；期间其他改值和更长过程未展开。' : '这份历史报告只包含当时已记录的操作衔接；更多组合需重新分析。'));
}
function businessDetails(step, scenario) {
  if (!step.business) return el('div', { class: 'notice-box' }, '这份历史报告尚未记录业务规则与结果。重新分析后可阅读；原源码定位仍可用。');
  const items = step.business.items || [];
  const groups = [
    ['输入与字段变化', items.filter(item => ['input', 'field'].includes(item.kind))],
    ['规则与校验', items.filter(item => item.kind === 'validation')],
    ['处理与结果', items.filter(item => !['input', 'field', 'rule', 'validation', 'return'].includes(item.kind) && item.branch !== 'exception')],
    ['异常与提前结束', items.filter(item => item.branch === 'exception' && !['input', 'field', 'rule', 'validation', 'return'].includes(item.kind))]
  ];
  const itemView = (item, number) => el('article', { class: `business-action ${item.branch === 'exception' ? 'business-exception' : ''}` },
    el('div', { class: 'business-action-title' }, el('strong', {}, item.label), item.resolution === 'candidate' && badge('经候选端点', 'warning')),
    item.detail && el('div', { class: 'business-detail' }, item.detail),
    item.values?.length > 0 && el('details', { class: 'business-values' }, el('summary', {}, `字段取值 · ${item.values.length} 项摘录`), item.values.map(value => el('div', { class: 'business-value' }, el('span', {}, value.field), el('code', {}, value.value)))),
    item.conditions?.length > 0 && el('details', {}, el('summary', {}, `成立条件 · ${item.conditions.length} 项`), el('div', { class: 'condition-list' }, item.conditions.map(condition => el('div', {}, condition)))),
    button('查看代码依据 →', () => { state.view = 'code'; selectNode(item.nodeIds[0]); }, 'button text', { 'aria-label': `查看${item.label}的代码依据 ${number + 1}` }));
  return el('div', { class: 'business-details', 'aria-label': '业务规则与结果' },
    businessAvailability(step, scenario, { el, button, viewCode: (stepId, nodeId) => { state.step = stepId; state.view = 'code'; selectNode(nodeId); } }),
    businessOutcomes(step, { el, button, badge, itemView, limit, more, scopeLabel: id => index.nodes.get(id)?.label || '当前函数', viewCode: id => { state.view = 'code'; selectNode(id); }, processView: path => outcomeProcessEvidence(state.report, scenario, step, path, processUI()) }),
    sceneProcessDestinations(state.report, scenario, step, processUI()),
    el('details', { class: 'diagnostics', 'data-disclosure': 'async-' + step.id }, el('summary', {}, '展开异步调用和客户端处理依据'), asyncFlowView(state.report, scenario, step, processUI())),
    businessContinuity(step, scenario, { el, button, limit, more, viewStep: id => selectStep(scenario.id, id, 'scenarios'), viewCode: (stepId, nodeId) => { state.step = stepId; state.view = 'code'; selectNode(nodeId); } }),
    el('details', { class: 'diagnostics', 'data-disclosure': 'objects-' + step.id }, el('summary', {}, '展开对象过程和跨步骤字段依据'), resultHandoffs([scenario], step.id)),
    groups.filter(([, rows]) => rows.length).map(([heading, rows]) => el('section', { class: 'business-section' }, el('h3', {}, heading), rows.slice(0, limit(`business-${step.id}-${heading}`, 6)).map(itemView), more(`business-${step.id}-${heading}`, rows.length, 6, '项业务依据'))),
    items.some(item => item.kind === 'rule') && el('details', { class: 'diagnostics', 'data-disclosure': `rules-${step.id}` }, el('summary', {}, '展开其他入口条件判断'), items.filter(item => item.kind === 'rule').map(itemView)),
    !items.length && el('p', { class: 'section-note' }, '此步骤尚未提取到可解释的业务作用，可查看现有代码依据。'));
}
function scenarioView() {
  const scenario = currentScenario();
  if (!scenario) return el('div', {}, title('业务场景', '从左侧选择静态分析发现的业务入口。'), empty('当前筛选下没有可阅读的操作', '当前详情已清空；可以切换工程或入口类型继续核对。'));
  const origin = scenario.pageFileId ? `页面 ${fileName(scenario.pageFileId)} · 操作实现 ${fileName(scenario.entryFileId || scenario.fileId)}` : fileName(scenario.fileId);
  return el('div', {}, el('div', { class: 'breadcrumb' }, `${projectName(scenario.projectId)} / ${origin}`), title(scenario.title, isUserOperation(scenario) ? '从用户操作读到输入、规则与结果。每项说明可以定位到本次操作的源码。' : '这是独立技术入口。保留已分析的处理与结果，业务归属尚需核对。'),
    el('div', { class: 'inline-actions' }, badge(`${mainSteps(scenario).length} 个步骤`, 'green'), button('查看同一场景代码 →', () => { state.view = 'code'; render(); }, 'button text'), button('复制场景链接', () => copyLocation({ view: 'scenarios', scenarioId: scenario.id })), currentStep() && button('复制此步骤链接', () => copyLocation({ view: 'scenarios', scenarioId: scenario.id, stepId: state.step }))),
    scenario.continuityCoverage && el('p', { class: scenario.continuityCoverage.truncated ? 'notice-box' : 'section-note' }, `操作组合已检查 ${scenario.continuityCoverage.checked} 组；最多 ${scenario.continuityCoverage.budget.priorEvents} 次前置选择、${scenario.continuityCoverage.budget.sequences} 组组合。${scenario.continuityCoverage.truncated ? '已达到组合上限，其余组合未展开。' : '未覆盖任意长度的完整用户过程。'}`),
    operationOutlineView(scenario, currentStep(), { el, button, limit, more, viewCode: (stepId, nodeId) => { selectStep(scenario.id, stepId, 'code'); selectNode(nodeId); } }),
    el('details', { class: 'diagnostics', 'data-disclosure': 'scene-process-' + scenario.id }, el('summary', {}, '展开各操作结果与后续交接'), sceneProcessOverview(state.report, scenario, state.step, processUI())),
    section('操作与业务过程', '选择步骤，直接阅读规则、变化与结果'),
    el('div', { class: 'steps' }, mainSteps(scenario).slice(0, limit('steps', 40)).map((base, position) => {
      const selected = state.step === base.id || currentStep()?.alternativeOf === base.id;
      const step = selected ? currentStep() : base;
      return el('article', { class: `step ${selected ? 'selected' : ''}` }, el('span', { class: 'step-number' }, position + 1), button([el('div', { class: 'step-title' }, base.label), el('p', { class: 'step-description' }, step.description), el('div', { class: 'step-tags' }, badge(step.trigger || '静态步骤'), step.continuity && badge('沿前一步继续', 'green'), step.truncated && badge('部分展开', 'warning'))], () => selectStep(scenario.id, selected ? step.id : base.id), 'step-button', { 'aria-expanded': selected }), selected && el('div', { class: 'step-content' }, operationContext(step, scenario), componentEventHandoffsView(state.report, scenario, step, { el, button, badge, limit, more, viewCode: (stepId, nodeId) => { selectStep(scenario.id, stepId, 'code'); selectNode(nodeId); } }), el('details', { class: 'diagnostics', 'data-disclosure': 'full-step-' + step.id }, el('summary', {}, '展开完整分支、字段流转与代码事实'), businessDetails(step, scenario)), (step.notes || []).map(note => el('p', { class: 'section-note' }, note)), button('展开这一步的代码实现 →', () => { state.view = 'code'; render(); }, 'button primary'), step.after?.length > 0 && el('p', { class: 'section-note' }, `进入条件：已完成「${step.after.map(id => scenario.steps.find(s => s.id === id)?.label || id).join('、')}」；后续动作由对应触发发起。`)));
    })), more('steps', mainSteps(scenario).length, 40, '个步骤'), section('当前步骤之后', '区分接口请求、等待触发和状态条件衔接'), integrationView([scenario], state.step));
}
function nodeLinks(nodeIds, key, count = 20) {
  const nodes = nodeIds.map(id => index.nodes.get(id)).filter(Boolean);
  return el('div', { class: 'node-links' }, nodes.slice(0, limit(key, count)).map(node => button([badge(kindName(node.kind)), el('span', { class: 'node-label' }, node.label), el('small', {}, `L${node.line}`)], () => selectNode(node.id), `node-link ${state.node === node.id ? 'active' : ''}`, { title: fileName(node.fileId) })), !nodes.length && el('p', { class: 'section-note' }, '此步骤没有可定位的代码事实。'), nodes.length > limit(key, count) && more(key, nodes.length, count, '个事实'));
}
function sourceSearch() {
  const searchInput = el('input', { class: 'search', id: 'source-query', value: state.sourceQuery, placeholder: '搜索捕获源码，按 Enter 查询', 'aria-label': '搜索捕获源码', oninput: event => { state.sourceQuery = event.target.value; }, onkeydown: event => { if (event.key === 'Enter') { state.limits.sourceResults = 30; render(); } } });
  const result = el('div', {}, el('div', { class: 'graph-controls' }, searchInput, button('搜索源码', () => { state.limits.sourceResults = 30; render(); })), el('div', { class: 'section-note' }, '搜索范围：当前工程筛选下，本快照捕获的原始文本。'));
  if (state.sourceQuery.trim().length < 2) return result;
  const query = state.sourceQuery.toLocaleLowerCase(); const found = [];
  for (const file of state.report.files.filter(inProject)) {
    const lines = linesFor(file);
    for (let i = 0; i < lines.length; i++) if (lines[i].toLocaleLowerCase().includes(query)) found.push({ file, line: i + 1, text: lines[i] });
  }
  result.append(el('div', { class: 'search-results' }, el('h3', {}, `源码命中 · ${found.length} 行`), found.slice(0, limit('sourceResults', 30)).map(match => button([el('div', {}, `${match.file.path}:${match.line}`), el('code', {}, short(match.text.trim(), 180))], () => selectSource(match.file.id, match.line), 'source-result')), !found.length && el('p', { class: 'section-note' }, '没有匹配文本。'), more('sourceResults', found.length, 30, '行')));
  return result;
}
function filteredEdges() {
  const query = state.technicalQuery.toLocaleLowerCase();
  return state.report.edges.filter(edge => {
    const from = index.nodes.get(edge.from); const to = index.nodes.get(edge.to);
    if (!from || !to || (state.project && from.projectId !== state.project && to.projectId !== state.project)) return false;
    if (state.edgeKind === 'integration' ? edge.kind === 'contains' || from.fileId === to.fileId : state.edgeKind && edge.kind !== state.edgeKind) return false;
    if (state.module && moduleKey(from) !== state.module && moduleKey(to) !== state.module) return false;
    return !query || `${from.label} ${to.label} ${fileName(from.fileId)} ${fileName(to.fileId)} ${edge.label}`.toLocaleLowerCase().includes(query);
  });
}
function technicalView() {
  const kinds = [...new Set(state.report.edges.map(edge => edge.kind))].sort();
  const selector = el('select', { 'aria-label': '关系类型筛选', onchange: event => { state.edgeKind = event.target.value; render(); } }, el('option', { value: 'integration' }, '跨文件与工程集成'), el('option', { value: '' }, '所有关系类型'), kinds.map(kind => el('option', { value: kind }, kindName(kind)))); selector.value = state.edgeKind;
  const edges = filteredEdges();
  const groups = new Map();
  for (const edge of edges) {
    const from = moduleKey(index.nodes.get(edge.from)); const to = moduleKey(index.nodes.get(edge.to));
    const key = `${from}\n${edge.kind}\n${to}`;
    if (!groups.has(key)) groups.set(key, { from, to, kind: edge.kind, edges: [] });
    groups.get(key).edges.push(edge);
  }
  const modules = [...index.modules].filter(([, nodes]) => nodes.some(inProject));
  const container = el('div', {}, title('实现结构与连接', '按工程和源码目录聚合事实与连接；展开模块查看成员，沿已识别关系进入具体实现。'), sourceSearch(),
    el('div', { class: 'graph-controls' }, selector, el('input', { id: 'technical-query', value: state.technicalQuery, placeholder: '筛选关系两端或文件…', 'aria-label': '筛选技术关系', oninput: event => { state.technicalQuery = event.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(render, 180); } }), state.module && button('清除模块筛选', () => { state.module = ''; render(); }, 'button')));
  if (state.module) append(container, el('p', { class: 'section-note' }, `当前模块：${moduleLabel(state.module)}`));
  const systems = new Map();
  for (const edge of edges) {
    const from = index.nodes.get(edge.from), to = index.nodes.get(edge.to);
    if (from.projectId === to.projectId) continue;
    const key = `${from.projectId}:${edge.kind}:${to.projectId}`;
    if (!systems.has(key)) systems.set(key, { from: from.projectId, to: to.projectId, kind: edge.kind, edges: [] });
    systems.get(key).edges.push(edge);
  }
  append(container, section('工程之间怎样协作', '当前筛选下的跨工程连接，可继续展开到请求与处理器'), systems.size ? el('div', {}, [...systems].slice(0, limit('system-edges', 10)).map(([key, group]) => el('details', { class: 'module-card', 'data-disclosure': `system-${key}` }, el('summary', { class: 'module-title' }, `${projectName(group.from)} → ${projectName(group.to)}`, badge(kindName(group.kind)), badge(`${group.edges.length} 条连接`)), el('p', { class: 'section-note' }, `${group.edges.filter(edge => edge.resolution === 'candidate').length} 条候选连接；下钻后核对各自条件与源码。`), group.edges.slice(0, limit(`system-${key}`, 8)).map(edgeRow), more(`system-${key}`, group.edges.length, 8, '条连接'))), more('system-edges', systems.size, 10, '组工程连接')) : empty('当前筛选下没有跨工程连接', '同一工程的模块关系和资源操作仍可在下方阅读。'));
  append(container, section('模块连接', `${groups.size} 组 · ${edges.length} 条原始关系`), groups.size ? el('div', {}, [...groups.values()].slice(0, limit('module-edges', 20)).map(group => el('div', { class: 'relation' }, button(moduleLabel(group.from), () => { state.module = group.from; render(); }, 'relation-node'), el('div', { class: 'relation-kind' }, kindName(group.kind)), button(moduleLabel(group.to), () => { state.module = group.to; render(); }, 'relation-node'), el('div', { class: 'relation-meta' }, `${group.edges.length} 条成员关系 · ${group.edges.filter(edge => edge.resolution === 'candidate').length} 条候选`, el('details', { 'data-disclosure': `group-${group.from}-${group.kind}-${group.to}` }, el('summary', { style: 'cursor:pointer;margin-top:7px' }, '展开原始连接'), group.edges.slice(0, limit(`group-${group.from}-${group.kind}-${group.to}`, 12)).map(edgeRow), more(`group-${group.from}-${group.kind}-${group.to}`, group.edges.length, 12, '条关系'))))), more('module-edges', groups.size, 20, '组关系')) : empty('没有匹配关系', '请调整工程、模块或关系类型筛选。无连线的代码事实仍显示在模块成员中。'));
  const visibleModules = modules.filter(([key]) => !state.module || key === state.module);
  append(container, section('模块与成员', `${visibleModules.length} 个目录模块`), visibleModules.slice(0, limit('modules', 20)).map(([key, nodes]) => el('details', { class: 'module-card', open: key === state.module, 'data-disclosure': `module-${key}` }, el('summary', { class: 'module-title' }, moduleLabel(key), badge(`${nodes.length} 个事实`)), el('div', { class: 'module-summary' }, `${new Set(nodes.map(node => node.fileId)).size} 个文件 · ${[...new Set(nodes.map(node => kindName(node.kind)))].join(' / ')}`), el('div', { class: 'module-members' }, button('筛选此模块连接', () => { state.module = key; render(); }, 'button text'), nodeLinks(nodes.map(node => node.id), `members-${key}`, 30)))), more('modules', visibleModules.length, 20, '个模块'));
  return container;
}
function edgeRow(edge) {
  const from = index.nodes.get(edge.from); const to = index.nodes.get(edge.to);
  return el('div', { class: 'relation' }, button(from?.label || edge.from, () => selectNode(edge.from), 'relation-node'), el('div', { class: 'relation-kind' }, edge.label || kindName(edge.kind)), button(to?.label || edge.to, () => selectNode(edge.to), 'relation-node'), el('div', { class: 'relation-meta' }, badge(edge.resolution === 'candidate' ? '候选，需核对' : '静态关联', edge.resolution === 'candidate' ? 'warning' : 'green'), ` ${edge.condition || '未提供额外条件'}`, edge.evidence?.[0] && button('查看连线证据', () => { const evidence = edge.evidence[0]; selectSource(evidence.fileId, evidence.line, evidence.endLine); }, 'button text')));
}
function codeView() {
  const scenario = currentScenario(); const step = currentStep(); const node = currentNode();
  const container = el('div', {}, title('场景与代码，一起阅读', '保留同一场景和步骤，查看实现事实与直接调用。点击源码行号，可反查全部匹配步骤。'));
  if (step) container.append(button('复制此步骤链接', () => copyLocation({ view: 'code', scenarioId: scenario.id, stepId: step.id })));
  if (scenario) append(container, el('div', { class: 'breadcrumb' }, `${scenario.title} / ${step?.label || '场景入口'}`), el('div', { class: 'graph-controls' }, (() => { const select = el('select', { 'aria-label': '切换场景步骤', onchange: event => selectStep(scenario.id, event.target.value, 'code') }, scenario.steps.map((item, i) => el('option', { value: item.id }, `${i + 1}. ${stepLabel(item, scenario)}`))); select.value = state.step; return select; })(), button('返回业务步骤 →', () => { state.view = 'scenarios'; render(); }, 'button text')), step && el('p', { class: 'section-note' }, step.description), step?.conditions.length > 0 && el('div', { class: 'condition-list' }, step.conditions.map(condition => el('div', {}, condition))), step && el('details', { class: 'diagnostics' }, el('summary', {}, '此步骤的全部源码事实'), nodeLinks(step.nodeIds, 'code-step-nodes', 20)));
  else append(container, empty('暂无场景上下文', '可以从技术总览选择代码事实，仍可查看直接连接和捕获源码。'));
  if (step) append(container, operationContext(step, scenario));
  if (step?.trace?.length) append(container, traceView(step));
  append(container, section('直接连接', '按当前步骤过滤上下文调用；静态声明关系保留'));
  if (node) {
    const applicable = edge => !edge.contextId || edge.contextId === step?.id;
    const outgoing = (index.outgoing.get(node.id) || []).filter(applicable); const incoming = (index.incoming.get(node.id) || []).filter(applicable);
    append(container, el('div', { class: 'call-tree' }, el('div', { class: 'tree-origin' }, badge(kindName(node.kind), 'green'), ' ', node.label), el('div', { class: 'tree-branch' }, outgoing.slice(0, limit('outgoing', 20)).map(edge => el('div', { class: 'tree-leaf' }, badge(kindName(edge.kind), edge.resolution === 'candidate' ? 'warning' : ''), el('span', { class: 'arrow' }, '→'), button(index.nodes.get(edge.to)?.label || edge.to, () => selectNode(edge.to)), edge.resolution === 'candidate' && el('small', { class: 'muted' }, '候选'))), !outgoing.length && el('p', { class: 'section-note' }, '未提取到此事实的下游连接。'), more('outgoing', outgoing.length, 20, '条下游关系'))), section('上游来源', `${incoming.length} 条直接连接`), incoming.slice(0, limit('incoming', 15)).map(edgeRow), more('incoming', incoming.length, 15, '条上游关系'));
  } else append(container, empty('选择一个代码事实', '从步骤事实列表或技术总览选择，可查看其直接连接。'));
  append(container, section('在快照源码中搜索'), sourceSearch()); return container;
}
function traceView(step) {
  const key = `trace-${step.id}`;
  const expanded = state.limits[`${key}-all`] === 1;
  const items = expanded ? step.trace : step.trace.filter(item => {
    const node = index.nodes.get(item.nodeId);
    return node && (['ui-event', 'lifecycle', 'http-request', 'route', 'storage', 'response', 'render-binding', 'form-field', 'trigger', 'event-listener', 'error'].includes(node.kind) || (node.kind === 'function' && item.depth <= 5) || (node.kind === 'assignment' && !node.meta?.declaration && /\.(vue|tsx?)$/.test(fileName(node.fileId))));
  });
  return el('div', {}, section('这一步的实现过程', '按调用上下文展开；异步、条件与异常保留标记'), button(expanded ? '收起内部细节' : `展开全部 ${step.trace.length} 项实现记录`, () => { state.limits[`${key}-all`] = expanded ? 0 : 1; render(); }, 'button'), (step.notes || []).map(note => el('div', { class: 'notice-box' }, note)), step.truncated && el('div', { class: 'notice-box' }, '本步骤触及展开预算，以下为部分链路；未展开处不能视为没有后续。'),
    el('div', { class: 'implementation-trace' }, items.slice(0, limit(key, 45)).map((item, position) => {
      const node = index.nodes.get(item.nodeId); if (!node) return null;
      return el('article', { class: `trace-item ${state.node === node.id ? 'selected' : ''}`, style: `--trace-depth:${Math.min(item.depth, 5)}` }, el('div', { class: 'trace-heading' }, el('span', { class: 'trace-index' }, position + 1), badge(kindName(node.kind), ['http-request', 'storage', 'render-binding'].includes(node.kind) ? 'green' : ''), button(node.label, () => selectNode(node.id), 'trace-node')), el('div', { class: 'trace-location' }, `${projectName(node.projectId)} · ${fileName(node.fileId)}:${node.line}`), item.binding && el('div', { class: 'trace-binding' }, item.binding), item.conditions?.length > 0 && el('details', {}, el('summary', {}, `${item.conditions.length} 项成立条件`), el('div', { class: 'condition-list' }, item.conditions.map(condition => el('div', {}, condition)))));
    })), more(key, items.length, 45, expanded ? '项实现记录' : '项主要实现记录'));
}
function reverseMatches(fileId, line, nodeId) {
  const matches = new Map();
  const ids = nodeId ? [nodeId] : (index.fileNodes.get(fileId) || []).filter(node => node.line <= line && (node.endLine || node.line) >= line).map(node => node.id);
  for (const id of ids) for (const match of index.nodeSteps.get(id) || []) matches.set(`${match.scenario.id}::${match.step.id}`, match);
  return [...matches.values()];
}
function reverseLink(match) { return button([stepLabel(match.step, match.scenario), el('small', {}, `${projectName(match.scenario.projectId)} · ${match.scenario.title}`)], () => { if (state.project && match.scenario.projectId !== state.project) state.project = ''; selectStep(match.scenario.id, match.step.id, 'scenarios'); }, 'reverse-link'); }
function runImpact(target) {
  state.view = 'impact'; state.impact = null; state.impactError = ''; state.impactProject = '';
  for (const key of Object.keys(state.limits)) if (key.startsWith('impact-')) delete state.limits[key];
  try {
    state.impact = queryImpact(index.impact, { snapshotId: state.report.snapshotId, target });
    state.impactFile = target.fileId || index.nodes.get(target.nodeId)?.fileId || '';
    if (target.kind === 'node') selectNode(target.nodeId, false);
    else { state.node = ''; state.file = target.fileId; state.line = target.line || 1; state.endLine = state.line; state.sourceWindow = null; }
  } catch (error) { state.impactError = error.message; }
  render();
}
function impactActions() {
  return [currentNode() && button('查询此事实影响', () => runImpact({ kind: 'node', nodeId: state.node }), 'button text'),
    index.files.has(state.file) && button('查询此行影响', () => runImpact({ kind: 'line', fileId: state.file, line: state.line }), 'button text'),
    index.files.has(state.file) && button('查询此文件影响', () => runImpact({ kind: 'file', fileId: state.file }), 'button text')];
}
function impactProof(reason) {
  return el('div', {}, reason.contextId && el('p', { class: 'section-note' }, '此路径限定在一个步骤调用上下文内。'),
    el('ol', { class: 'impact-path' }, reason.nodeIds.map((id, position) => {
      const node = index.nodes.get(id), edge = index.edges.get(reason.edgeIds[position]);
      return el('li', {}, button(node?.label || id, () => selectNode(id), 'impact-node'), el('div', { class: 'trace-location' }, `${projectName(node?.projectId)} · ${fileName(node?.fileId)}:${node?.line || 1}`), edge && el('div', { class: 'impact-hop' }, `↓ ${edge.label || kindName(edge.kind)}`, edge.resolution === 'candidate' && badge('候选', 'warning')));
    })), reason.conditions.length > 0 && el('div', { class: 'condition-list' }, el('strong', {}, '路径中的条件（尚未联合求解）'), reason.conditions.map(condition => el('div', {}, condition))),
    reason.occurrences?.length > 0 && el('details', {}, el('summary', {}, `该步骤中的使用记录 · ${reason.occurrences.length}`), reason.occurrences.map(item => el('div', { class: 'impact-occurrence' }, item.binding && el('div', { class: 'trace-binding' }, item.binding), item.conditions.length ? el('div', { class: 'condition-list' }, item.conditions.map(condition => el('div', {}, condition))) : el('p', { class: 'section-note' }, '此记录未附额外条件；仍需结合路径核验。')))));
}
function impactView() {
  const fileSelect = el('select', { id: 'impact-file', class: 'impact-file-select', 'aria-label': '影响查询文件', onchange: event => { state.impactFile = event.target.value; } },
    el('option', { value: '' }, '选择捕获文件…'), state.report.files.map(file => el('option', { value: file.id }, `${projectName(file.projectId)} / ${file.path}`)));
  fileSelect.value = state.impactFile || state.file;
  const container = el('div', {}, title('代码影响查询', '假设选中的代码发生变化，从当前快照查找需要重新核验的场景、步骤与依赖。'),
    el('div', { class: 'graph-controls' }, fileSelect, button('查询文件影响', () => runImpact({ kind: 'file', fileId: fileSelect.value }), 'button primary')),
    el('p', { class: 'section-note' }, '也可按代码证据中的当前选择查询：'), el('div', { class: 'inline-actions' }, impactActions()),
    el('p', { class: 'section-note' }, '查询覆盖快照内全部已登记工程。右侧可查看依据；查看其他代码不会改变查询起点。'));
  if (state.impactError) container.append(el('div', { class: 'notice-box', role: 'alert' }, state.impactError));
  const result = state.impact;
  if (!result) { container.append(empty('选择代码，建立核验清单', '选择上方文件，或从右侧事实和源码行发起查询。切换快照后需要重新查询。')); return container; }
  const target = result.target, node = index.nodes.get(target.nodeId), file = index.files.get(target.fileId || node?.fileId);
  const targetLabel = target.kind === 'node' ? `代码事实：${node.label}` : target.kind === 'line' ? `源码行：${file.path}:${target.line}` : `整个文件：${file.path}`;
  append(container, el('div', { class: 'notice-box impact-target' }, el('strong', {}, targetLabel), el('div', { class: 'trace-location' }, `${projectName(file.projectId)} / ${file.path}`), el('div', { class: 'snapshot' }, `查询快照：${result.snapshotId}`), button('定位查询起点', () => target.kind === 'node' ? selectNode(target.nodeId) : selectSource(target.fileId, target.line || 1), 'button text')),
    el('p', { class: 'section-note' }, '以下是潜在影响，尚未检查磁盘变更或重跑分析；未列出不代表没有影响。'));
  if (target.kind === 'line') append(container, el('p', { class: 'section-note' }, '源码行查询包含覆盖该行的函数与具体事实；函数关联可能涉及该函数的其他路径。'));
  if (!result.queryExecution.complete) append(container, el('div', { class: 'notice-box', role: 'status' }, `查询触及预算，当前为部分结果：${result.queryExecution.stoppedBy.map(key => ({ states: '遍历状态', edges: '关系检查', matches: '步骤匹配', depth: '依赖深度' })[key]).join('、')}。显示更多只能展开已取得的结果。`));
  const projectSelect = el('select', { id: 'impact-project-filter', 'aria-label': '影响结果工程筛选', onchange: event => { state.impactProject = event.target.value; render(); } }, el('option', { value: '' }, '结果：所有工程'), state.report.projects.map(project => el('option', { value: project.id }, project.name)));
  projectSelect.value = state.impactProject;
  const visible = projectId => !state.impactProject || projectId === state.impactProject;
  const steps = result.steps.filter(row => visible(row.projectId));
  const dependencies = result.dependencies.filter(row => visible(index.nodes.get(row.nodeId)?.projectId));
  const files = result.dependentFiles.filter(row => visible(index.files.get(row.fileId)?.projectId));
  append(container, el('div', { class: 'graph-controls' }, projectSelect, el('span', { class: 'section-note' }, '仅筛选显示，跨工程的中间依据仍保留。')),
    el('div', { class: 'statistics' }, [[new Set(steps.map(row => row.scenarioId)).size, '个关联场景'], [steps.length, `个待核验步骤 / 全部 ${result.steps.length}`], [dependencies.length, `项依赖事实 / 全部 ${result.dependencies.length}`]].map(([value, label]) => el('div', { class: 'stat' }, el('strong', {}, value), el('span', {}, label)))),
    section('关联场景与步骤', `每类依据保留一条最短代表路径 · 起点 ${result.seedCount} 个事实`),
    steps.length ? steps.slice(0, limit('impact-steps', 20)).map(row => {
      const scenario = index.scenarios.get(row.scenarioId), step = scenario.steps.find(item => item.id === row.stepId);
      return el('article', { class: 'module-card' }, el('div', { class: 'module-title' }, button(`${step.label} · ${scenario.title}`, () => { if (state.project && state.project !== scenario.projectId) state.project = ''; selectStep(scenario.id, step.id, 'code'); }, 'impact-node'), badge('需核验', 'warning')),
        el('div', { class: 'module-summary' }, `${projectName(scenario.projectId)} · ${row.matchedNodeIds.length} 个事实关联`, row.analysisTruncated && el('p', {}, '原分析步骤存在截断，关联范围不完整。')),
        el('div', { class: 'module-members' }, row.reasons.map(reason => el('details', { class: 'impact-reason', 'data-disclosure': `impact-${row.scenarioId}-${row.stepId}-${reason.kind}` }, el('summary', {}, ({ membership: '步骤直接包含查询事实', dependency: '沿已记录关系关联到步骤', 'candidate-dependency': '经过候选关系，需进一步核对' })[reason.kind]), impactProof(reason)))));
    }) : empty('当前范围未找到关联步骤', '可能尚未提取到相关依赖；空结果不能作为没有影响的结论。'), more('impact-steps', steps.length, 20, '个步骤'),
    section('依赖事实', '从调用方或包含函数指向查询起点；上下文分别保留'),
    dependencies.slice(0, limit('impact-dependencies', 15)).map((reason, position) => el('details', { class: 'module-card', 'data-disclosure': `impact-dependency-${position}-${reason.nodeId}-${reason.contextId}-${reason.candidate}` }, el('summary', { class: 'module-title' }, index.nodes.get(reason.nodeId)?.label || reason.nodeId, badge(reason.candidate ? '含候选连接' : '已记录关系', reason.candidate ? 'warning' : '')), el('div', { class: 'module-members' }, impactProof(reason)))),
    !dependencies.length && el('p', { class: 'section-note' }, '当前范围没有已记录的反向依赖事实；尚不能排除未捕获的依赖。'), more('impact-dependencies', dependencies.length, 15, '项依赖'));
  if (target.kind === 'file') append(container, section('直接与间接导入者', `${files.length} / ${result.dependentFiles.length} 个文件 · 不扩张为这些文件的全部步骤`), files.slice(0, limit('impact-files', 15)).map(item => el('details', { class: 'module-card', 'data-disclosure': `impact-file-${item.fileId}` }, el('summary', { class: 'module-title' }, `${projectName(index.files.get(item.fileId)?.projectId)} / ${fileName(item.fileId)}`, badge(`${item.path.length} 层引用`)), el('div', { class: 'module-members' }, item.path.map(link => button([`${fileName(link.fromFileId)} → ${fileName(link.toFileId)}`, el('small', {}, `查看${link.kind === 'component' ? '组件' : '导入'}引用依据`)], () => selectNode(link.nodeId), 'reverse-link'))))), !files.length && el('p', { class: 'section-note' }, '当前范围未找到已解析的文件导入者。'), more('impact-files', files.length, 15, '个文件'));
  append(container, el('details', { class: 'diagnostics', 'data-disclosure': 'impact-coverage' }, el('summary', {}, '影响查询范围与限制 · 覆盖不完整'), el('ul', {}, result.coverage.limitations.map(text => el('li', {}, text))), el('p', { class: 'section-note' }, `原分析截断步骤：${result.coverage.analysisTruncatedSteps}；查询${result.queryExecution.complete ? '已遍历声明范围' : '存在截断'}。${result.coverage.unsupportedRelationKinds.length ? `未追踪的关系类型：${result.coverage.unsupportedRelationKinds.map(kindName).join('、')}。` : ''}`)));
  return container;
}
function evidencePanel() {
  const node = currentNode(); const file = index.files.get(state.file); const step = currentStep();
  const panel = el('aside', { class: 'evidence', 'aria-label': '代码证据与反查' }, el('div', { class: 'panel-eyebrow' }, el('span', { class: 'eyebrow' }, 'SOURCE EVIDENCE'), badge('捕获源码', 'green')), el('h2', { class: 'panel-title' }, node?.label || (file ? `${file.path}:${state.line}` : '代码证据')), el('p', { class: 'panel-subtitle' }, node ? `${kindName(node.kind)} · ${projectName(node.projectId)}` : '选择业务步骤或代码事实，查看原始来源。'));
  if (!file) { append(panel, empty('尚未选择来源', '选中场景或技术事实后，证据将显示在这里。')); return panel; }
  append(panel, el('div', { class: 'detail-row' }, el('span', {}, '来源'), el('span', {}, file.path)), el('div', { class: 'detail-row' }, el('span', {}, '定位'), el('span', {}, `L${state.line}${state.endLine !== state.line ? `–${state.endLine}` : ''}`)),
    el('div', { class: 'inline-actions' }, button('复制证据定位', async () => {
      const locator = `${projectName(file.projectId)}/${file.path}:${state.line}-${state.endLine}\nsnapshotId=${state.report.snapshotId}\nfileHash=${file.hash}${node ? `\nnodeId=${node.id}` : ''}`;
      try { await navigator.clipboard.writeText(locator); notify('已复制文件、行号、快照与文件哈希'); } catch { notify('浏览器无法写入剪贴板，请从来源与定位信息复制。'); }
    }), node && button('复制事实链接', () => copyLocation({ view: 'technical', nodeId: node.id })), button('复制源码链接', () => copyLocation({ view: 'technical', fileId: file.id, line: state.line, endLine: state.endLine })), node && button('查看代码连接', () => { state.view = 'code'; render(); }, 'button text')), el('div', { class: 'inline-actions' }, impactActions()));
  const lines = linesFor(file); const windowStart = state.sourceWindow ?? Math.max(0, state.line - 7); const windowEnd = Math.min(lines.length, windowStart + 100);
  append(panel, el('div', { class: 'code-file' }, file.path), el('div', { class: 'source-code', role: 'region', 'aria-label': '带行号的捕获源码', tabindex: '0' }, lines.slice(windowStart, windowEnd).map((text, offset) => {
    const line = windowStart + offset + 1;
    return el('div', { class: `code-line ${line >= state.line && line <= state.endLine ? 'selected' : ''}` }, button(line, () => { state.line = line; state.endLine = line; state.node = ''; state.sourceWindow = windowStart; render(); }, 'line-number', { title: `反查第 ${line} 行关联的全部步骤`, 'aria-label': `反查第 ${line} 行` }), el('span', { class: 'line-text', title: text.length > 1000 ? '此行较长，仅展示前 1000 字符；导出 JSON 可取得完整文本。' : null }, text.slice(0, 1000)));
  })), el('div', { class: 'source-pager' }, windowStart > 0 && button('← 前 100 行', () => { state.sourceWindow = Math.max(0, windowStart - 100); render(); }), windowEnd < lines.length && button('后 100 行 →', () => { state.sourceWindow = windowEnd; render(); }), button('回到定位行', () => { state.sourceWindow = null; render(); }, 'button text')),
    el('p', { class: 'code-notice' }, `显示 L${windowStart + 1}–${windowEnd} / ${lines.length} 行；单行最多展示 1000 字符。点击行号反查场景。`));
  if (node?.detail) append(panel, el('div', { class: 'panel-section' }, el('h3', {}, '提取说明'), el('div', { class: 'detail-copy' }, node.detail)));
  const pathConditions = [...new Set((step?.trace || []).filter(item => item.nodeId === node?.id).map(item => item.conditions.join('；')).filter(Boolean))];
  const conditions = [...new Set([...(node?.conditions || []), ...(step?.nodeIds.includes(node?.id) ? step.conditions : []), ...pathConditions.map((value, i) => `当前步骤路径 ${i + 1}（各组分别成立）：${value}`)])];
  append(panel, el('div', { class: 'panel-section' }, el('h3', {}, '条件与解释边界'), conditions.length ? el('div', { class: 'condition-list' }, conditions.map(condition => el('div', {}, condition))) : el('div', { class: 'detail-copy' }, '此定位未提取到显式条件；不据此推断允许访问、授权通过或必然执行。')));
  const unresolved = state.report.diagnostics.filter(item => item.fileId === file.id && (!item.line || (item.line >= state.line && item.line <= state.endLine)));
  if (unresolved.length) append(panel, el('details', { class: 'diagnostics', open: true }, el('summary', {}, `此处诊断 / 未解析 · ${unresolved.length}`), el('ul', {}, unresolved.slice(0, limit('local-diagnostics', 15)).map(item => el('li', {}, `${item.code} · ${item.message}`))), more('local-diagnostics', unresolved.length, 15, '条诊断')));
  const matches = reverseMatches(file.id, state.line, node?.id);
  append(panel, el('div', { class: 'panel-section' }, el('h3', {}, `反查场景步骤 · ${matches.length} 项匹配`), el('p', { class: 'code-notice' }, node ? '按当前事实精确反查。点击行号可按覆盖该行的全部事实反查。' : '按覆盖所选行的已提取事实反查；列表保留所有匹配步骤。'), matches.slice(0, limit('reverse', 20)).map(reverseLink), !matches.length && el('div', { class: 'detail-copy' }, '当前事实或行号没有已识别的步骤关联。'), more('reverse', matches.length, 20, '项匹配')),
    el('div', { class: 'panel-section' }, el('h3', {}, '快照与来源'), el('div', { class: 'detail-copy snapshot' }, state.report.snapshotId), el('div', { class: 'detail-copy snapshot' }, `SHA: ${file.hash}`), el('p', { class: 'code-notice' }, '代码来自这一快照的捕获文本。切换快照时，事实、关系与源码一并更新。')));
  return panel;
}
function coverage() {
  const coverage = state.report.coverage || {}; const limitations = coverage.limitations || (coverage.limitation ? [coverage.limitation] : []);
  const diagnostics = state.report.diagnostics.filter(item => !state.project || !item.fileId || index.files.get(item.fileId)?.projectId === state.project);
  return el('div', {}, el('details', { class: 'diagnostics', 'data-disclosure': 'coverage' }, el('summary', {}, `覆盖与已知限制 · ${limitations.length} 项限制 · 当前分析不完整`), el('p', { class: 'section-note' }, `本快照 ${coverage.files ?? state.report.files.length} 个文件 · 分析耗时 ${Number(coverage.durationMs || 0).toLocaleString()} ms`), el('ul', {}, (coverage.supported || []).map(item => el('li', {}, `已声明支持：${item}`)), limitations.map(item => el('li', {}, item)))), el('details', { class: 'diagnostics', 'data-disclosure': 'diagnostics' }, el('summary', {}, `诊断与未解析事项 · ${diagnostics.length}`), el('ul', {}, diagnostics.slice(0, limit('diagnostics', 40)).map(item => el('li', {}, `${item.code} · ${item.message}`, item.fileId && button(`${fileName(item.fileId)}${item.line ? `:${item.line}` : ''}`, () => selectSource(item.fileId, item.line || 1), 'button text')))), more('diagnostics', diagnostics.length, 40, '条诊断')));
}

function navigateReport(report, target) {
  locationLoader.cancel(); state.loading = false; locationFailure = false; state.error = '';
  if (state.report.snapshotId !== report.snapshotId) activateReport(report);
  rememberLocation(target.scenarioId ? { view: 'code', scenarioId: target.scenarioId, stepId: target.stepId } : target.nodeId ? { view: 'technical', nodeId: target.nodeId } : { view: 'technical', fileId: target.fileId || target.impactFileId, line: target.line || 1 }, report);
  if (target.scenarioId) { state.project = ''; selectStep(target.scenarioId, target.stepId, 'code'); }
  else if (target.impactFileId) runImpact({ kind: 'file', fileId: target.impactFileId });
  else { state.view = 'technical'; if (target.nodeId) selectNode(target.nodeId); else selectSource(target.fileId, target.line || 1); }
}
const comparison = createComparisonView({ el, button, badge, title, section, empty, fetchJSON, normalizeReport, render, downloadFile, navigate: navigateReport });
const freshness = createFreshnessView({ el, button, badge, title, section, empty, fetchJSON, render, analyze, navigate: navigateReport,
  compare(report, afterId) { state.view = 'comparison'; comparison.compareWith(report, afterId); }
});
const locationLoader = createLocationLoader({ fetchJSON, normalizeReport,
  start() { state.loading = true; state.error = ''; locationFailure = false; sharedLocation = null; render(); },
  accept(report, resolved, isCurrent) {
    if (isCurrent) publishedSnapshot = report.snapshotId;
    activateReport(report);
    state.view = 'overview';
    if (resolved) {
      Object.assign(state, resolved.selection);
      state.entryKind = ''; state.query = ''; state.sourceQuery = ''; state.technicalQuery = ''; locationNotice = resolved.notice;
      // Keep a requested later step visible even when it is beyond the first page.
      const scene = currentScenario(), stepIndex = scene?.steps.findIndex(step => step.id === state.step) ?? -1;
      if (stepIndex >= 40) state.limits.steps = stepIndex + 1;
    }
    rememberLocation(resolved?.location || { view: 'overview' }, report);
    comparison.refresh(report);
  },
  reject(error) { state.error = `无法打开阅读定位：${error.message}`; locationFailure = true; },
  finish() { state.loading = false; render(); if (!locationFailure) revealSelection(); }
});
window.addEventListener('popstate', () => { openAddress(); });
openAddress().then(observeStatus);
