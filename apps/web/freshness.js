const labels = { modified: '内容修改', deleted: '磁盘缺失', added: '扫描新增', unknown: '未核验', unchanged: '文本一致' };

export function createFreshnessView({ el, button, badge, title, section, empty, fetchJSON, render, navigate, analyze, compare }) {
  let activeId = '', revision = 0, controller;
  const state = { result: null, loading: false, error: '', filter: 'changed', project: '', limit: 30 };
  function activate(report) {
    if (activeId === report.snapshotId) return;
    activeId = report.snapshotId; revision++; controller?.abort(); controller = null;
    Object.assign(state, { result: null, loading: false, error: '', filter: 'changed', project: '', limit: 30 });
  }
  async function check(report) {
    activate(report);
    controller?.abort(); controller = new AbortController();
    const token = ++revision;
    state.loading = true; state.result = null; state.error = ''; state.limit = 30; render();
    try {
      const result = await fetchJSON('/api/freshness', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snapshotId: report.snapshotId }), signal: controller.signal });
      if (token !== revision) return;
      if (result.snapshotId !== activeId) throw new Error('检查结果与当前阅读快照不一致，请重新检查。');
      state.result = result;
    } catch (error) { if (token === revision) state.error = error.message; }
    finally { if (token === revision) { state.loading = false; controller = null; render(); } }
  }
  function cancel() { revision++; controller?.abort(); controller = null; state.loading = false; state.result = null; state.error = '检查已取消，未生成检查结论。'; render(); }
  function view(report, { analyzing = false, pendingSnapshot = '' } = {}) {
    activate(report);
    const valid = () => activeId === report.snapshotId;
    const container = el('div', {}, title('源码新鲜度检查', '核对当前阅读快照与磁盘源码，决定是否需要重新分析。'),
      el('p', { class: 'snapshot' }, `检查基准：${report.snapshotId}`),
      el('div', { class: 'inline-actions' }, button(state.loading ? '正在检查…' : '检查磁盘源码', () => valid() && check(report), 'button primary', { disabled: state.loading }),
        state.loading && button('取消检查', cancel), button(analyzing ? '分析中…' : '重新分析已登记工程', analyze, 'button', { disabled: analyzing }),
        pendingSnapshot && button('与当前发布快照对照', () => valid() && compare(report, pendingSnapshot))),
      el('p', { class: 'section-note' }, '检查仅在点击时执行。阅读中的事实与捕获源码保持同一快照；重新分析完成后可与新快照对照。'));
    if (state.loading) container.append(el('div', { class: 'notice-box', role: 'status' }, '正在只读检查已登记工程；文件较多时可取消。'));
    if (state.error) container.append(el('div', { class: 'notice-box', role: 'alert' }, state.error));
    const result = state.result;
    if (!result) { if (!state.loading && !state.error) container.append(empty('尚未检查磁盘源码', '先检查当前磁盘内容。此操作不会生成新的分析快照。')); return container; }
    const currentResult = () => valid() && state.result === result;
    const heading = result.status === 'changed' ? '发现与快照不同的源码' : result.status === 'unchanged' ? '检查范围内未发现变化' : '检查范围尚未完全核验';
    container.append(el('div', { class: 'notice-box', role: 'status' }, el('strong', {}, heading), el('div', {}, `检查时间：${new Date(result.startedAt).toLocaleString('zh-CN')} — ${new Date(result.checkedAt).toLocaleString('zh-CN')}；这是本次观察结果，之后仍可能有变化。`)),
      el('div', { class: 'freshness-counts' }, Object.entries(labels).map(([status, label]) => el('div', { class: 'stat' }, el('strong', {}, result.summary[status]), el('span', {}, label)))));
    if (!result.checkExecution.complete) container.append(el('p', { class: 'section-note' }, '检查未覆盖全部扫描范围；未核验项不能作为删除或一致的结论。'));
    if (result.scope === 'unknown') container.append(el('p', { class: 'section-note' }, '旧快照扫描规则版本未匹配；已捕获文本仍可核对，新增只表示本次扫描取得。'));
    const filter = el('select', { 'aria-label': '源码检查状态', onchange: event => { state.filter = event.target.value; state.limit = 30; render(); } },
      el('option', { value: 'changed' }, '变化与未核验'), el('option', { value: '' }, '所有已列文件'), Object.entries(labels).map(([value, label]) => el('option', { value }, label))); filter.value = state.filter;
    const project = el('select', { 'aria-label': '源码检查工程', onchange: event => { state.project = event.target.value; state.limit = 30; render(); } }, el('option', { value: '' }, '所有登记工程'), report.projects.map(item => el('option', { value: item.id }, item.name))); project.value = state.project;
    const rows = result.files.filter(row => (!state.project || row.projectId === state.project) && (!state.filter || (state.filter === 'changed' ? row.status !== 'unchanged' : row.status === state.filter)));
    container.append(section('文件检查结果', '筛选只改变显示，不缩小检查范围'), el('div', { class: 'graph-controls' }, filter, project));
    for (const row of rows.slice(0, state.limit)) container.append(el('article', { class: 'freshness-file' },
      el('div', { class: 'freshness-file-title' }, badge(labels[row.status], ['unknown', 'deleted', 'modified'].includes(row.status) ? 'warning' : ''), el('strong', {}, `${report.projects.find(item => item.id === row.projectId)?.name || row.projectId} / ${row.path}`)),
      row.reason && el('p', { class: 'section-note' }, row.reason),
      row.fileId ? el('div', { class: 'inline-actions' }, button('阅读快照源码', () => currentResult() && navigate(report, { fileId: row.fileId, line: 1 })), button('查询快照中的潜在影响', () => currentResult() && navigate(report, { impactFileId: row.fileId }))) : el('p', { class: 'section-note' }, '此文件未被该快照捕获；需重新分析后查询其事实与影响。'),
      el('details', {}, el('summary', {}, '文本哈希'), el('p', { class: 'snapshot' }, `快照：${row.snapshotHash || '未捕获'}\n磁盘：${row.diskHash || '未取得'}`))));
    if (!rows.length) container.append(empty('当前筛选下没有文件', '可切换为所有已列文件；目录问题和检查限制见下方。'));
    container.append(el('p', { class: 'section-note' }, `显示 ${Math.min(state.limit, rows.length)} / ${rows.length} 个文件（本次共列 ${result.files.length} 个）。`));
    if (rows.length > state.limit) container.append(button('再显示 30 个检查文件', () => { state.limit += 30; render(); }, 'load-more'));
    const issueLimit = state.limit;
    container.append(el('details', { class: 'diagnostics', 'data-disclosure': 'freshness-limitations' }, el('summary', {}, `检查范围与限制 · ${result.issues.length} 项目录或路径问题`),
      el('ul', {}, result.limitations.map(message => el('li', {}, message))),
      el('p', { class: 'section-note' }, `已检查 ${result.checkExecution.usage.files} 个候选文件、${result.checkExecution.usage.entries} 个目录项、读取 ${result.checkExecution.usage.bytes} 字节。${result.checkExecution.stoppedBy.length ? `触及上限：${result.checkExecution.stoppedBy.map(name => ({ files: '文件数', entries: '目录项', bytes: '总读取量', depth: '目录深度', durationMs: '检查时间' })[name]).join('、')}。` : ''}`),
      result.issues.slice(0, issueLimit).map(item => el('p', { class: 'section-note' }, `${report.projects.find(project => project.id === item.projectId)?.name || item.projectId} / ${item.path || '(工程根目录)'}：${item.reason}`)),
      result.issues.length > issueLimit && button('再显示检查问题', () => { state.limit += 30; render(); }, 'load-more')));
    return container;
  }
  return { view, activate };
}
