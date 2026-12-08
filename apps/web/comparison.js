import { compareSnapshots, querySnapshotFileImpact, sourceChangePreview } from '/snapshot-diff.mjs';
import { createImpactIndex } from '/impact.mjs';

export function createComparisonView({ el, button, badge, title, section, empty, fetchJSON, normalizeReport, render, navigate }) {
  const state = { snapshots: [], currentId: '', beforeId: '', afterId: '', pair: null, diff: null, selected: '', impact: null, filter: '', project: '', error: '', listError: '', loading: false, loaded: false, limit: 20, stepLimits: { before: 10, after: 10 } };
  let revision = 0, listRevision = 0;
  const sideName = side => side === 'before' ? '对照前' : '对照后';
  const labels = { added: '捕获新增', removed: '捕获删除', modified: '内容修改' };
  const resetSelection = () => { revision++; state.loading = false; state.pair = null; state.diff = null; state.selected = ''; state.impact = null; state.error = ''; state.limit = 20; state.stepLimits = { before: 10, after: 10 }; };
  const snapshotLabel = item => `${new Date(item.createdAt).toLocaleString('zh-CN')} · ${item.fileCount} 文件 · ${item.snapshotId}${item.snapshotId === state.currentId ? '（当前发布）' : ''}`;

  async function refresh(report) {
    const token = ++listRevision;
    try {
      const data = await fetchJSON('/api/snapshots');
      if (token !== listRevision) return;
      state.snapshots = data.snapshots; state.currentId = data.currentSnapshotId; state.loaded = true;
      if (!state.beforeId && !state.afterId) {
        state.afterId = state.snapshots.some(item => item.snapshotId === report.snapshotId) ? report.snapshotId : data.currentSnapshotId;
        state.beforeId = state.snapshots.find(item => item.snapshotId !== state.afterId)?.snapshotId || '';
      }
      state.listError = '';
    } catch (error) { if (token === listRevision) { state.listError = error.message; state.loaded = true; } }
    if (token === listRevision) render();
  }

  async function compare(readingReport) {
    resetSelection();
    const token = revision, beforeId = state.beforeId, afterId = state.afterId;
    state.loading = true; render();
    try {
      const get = async id => {
        const report = id === readingReport.snapshotId ? readingReport : normalizeReport(await fetchJSON(`/api/report?snapshotId=${encodeURIComponent(id)}`));
        if (report.snapshotId !== id) throw new Error('返回报告与所选快照不一致，请重新选择。');
        return report;
      };
      const [before, after] = await Promise.all([get(beforeId), get(afterId)]);
      if (token !== revision) return;
      const diff = compareSnapshots(before, after);
      state.diff = diff;
      state.pair = { before: { report: before, index: null }, after: { report: after, index: null } };
      state.project = ''; state.filter = '';
    } catch (error) { if (token === revision) state.error = error.message; }
    finally { if (token === revision) { state.loading = false; render(); } }
  }

  function selectFile(row) {
    state.selected = row.key; state.impact = null; state.error = ''; state.stepLimits = { before: 10, after: 10 };
    try {
      for (const side of ['before', 'after']) state.pair[side].index ||= createImpactIndex(state.pair[side].report);
      state.impact = querySnapshotFileImpact(state.pair.before.index, state.pair.after.index, state.diff, row.key);
    } catch (error) { state.error = error.message; }
    render();
  }

  function sidePanel(side, row, excerpt) {
    const { report, index } = state.pair[side], ref = row[side], label = sideName(side);
    const panel = el('section', { class: 'comparison-side', 'aria-label': `${label}源码与影响` }, el('h3', {}, label), el('p', { class: 'snapshot' }, report.snapshotId));
    if (!ref) { panel.append(el('p', { class: 'section-note' }, '此侧未捕获该路径，不能生成该侧文件的步骤或源码依据。')); return panel; }
    const file = index.files.get(ref.fileId), result = state.impact[side];
    const navigateTo = target => navigate(report, target);
    panel.append(el('p', { class: 'snapshot' }, `SHA: ${file.hash}`),
      el('div', { class: 'inline-actions' }, button(`阅读${label}源码`, () => navigateTo({ fileId: file.id, line: excerpt.changedStartLine <= file.text.split('\n').length ? excerpt.changedStartLine : 1 })), button(`查看${label}完整影响`, () => navigateTo({ impactFileId: file.id }))),
      el('div', { class: 'source-code comparison-source', role: 'region', 'aria-label': `${label}变更源码片段`, tabindex: '0' }, excerpt.lines.map((text, i) => {
        const line = excerpt.startLine + i;
        return el('div', { class: `code-line ${line >= excerpt.changedStartLine && line <= excerpt.changedEndLine ? 'selected' : ''}` }, el('span', { class: 'line-number' }, line), el('span', { class: 'line-text' }, text.slice(0, 1000)));
      })), el('p', { class: 'code-notice' }, `展示首个至最后一个差异之间的片段（含上下文），最多 40 行、每行 1000 字符；省略 ${excerpt.omittedLines} 行。不是逐行最小差异。`),
      el('h3', {}, `${label}关联步骤 · ${result.steps.length}`));
    if (!result.queryExecution.complete) panel.append(el('div', { class: 'notice-box' }, `此侧查询截断：${result.queryExecution.stoppedBy.join('、')}。显示更多仅展开已取得结果。`));
    if (!result.steps.length) panel.append(el('p', { class: 'section-note' }, '未找到已记录的关联步骤，不能据此判断没有影响。'));
    const scenarios = new Map(report.scenarios.map(item => [item.id, item]));
    for (const hit of result.steps.slice(0, state.stepLimits[side])) {
      const scenario = scenarios.get(hit.scenarioId), step = scenario.steps.find(item => item.id === hit.stepId);
      panel.append(el('article', { class: 'comparison-step' }, button(`${step.label} · ${scenario.title}`, () => navigateTo({ scenarioId: scenario.id, stepId: step.id }), 'reverse-link'),
        hit.analysisTruncated && badge('原分析步骤截断', 'warning'),
        hit.reasons.map((reason, position) => el('details', { class: 'impact-reason', 'data-disclosure': `comparison-${report.snapshotId}-${row.key}-${step.id}-${position}` }, el('summary', {}, reason.candidate ? '经候选连接，需核对' : reason.kind === 'membership' ? '步骤包含该文件事实' : '沿已记录依赖关联'),
          el('ol', { class: 'impact-path' }, reason.nodeIds.map(id => {
            const node = index.nodes.get(id), source = index.files.get(node.fileId);
            return el('li', {}, button(node.label, () => navigateTo({ nodeId: id }), 'impact-node'), el('div', { class: 'trace-location' }, `${source.path}:${node.line}`));
          })), reason.conditions.length > 0 && el('div', { class: 'condition-list' }, reason.conditions.join('；')),
          reason.occurrences.map(item => el('div', { class: 'trace-binding' }, [item.binding, ...item.conditions].filter(Boolean).join('；')))))));
    }
    panel.append(el('p', { class: 'section-note' }, `展示 ${Math.min(state.stepLimits[side], result.steps.length)} / ${result.steps.length} 步骤 · ${result.dependentFiles.length} 个导入者 · ${result.dependencies.length} 项依赖事实。`));
    if (state.stepLimits[side] < result.steps.length) panel.append(button(`再显示${label}步骤`, () => { state.stepLimits[side] += 10; render(); }, 'load-more'));
    return panel;
  }

  function view(report) {
    const select = (side, heading) => {
      const node = el('select', { id: `comparison-${side}`, 'aria-label': heading, onchange: event => { state[`${side}Id`] = event.target.value; resetSelection(); render(); } }, el('option', { value: '' }, '请选择快照'), state.snapshots.map(item => el('option', { value: item.snapshotId }, snapshotLabel(item))));
      node.value = state[`${side}Id`];
      return el('label', { class: 'comparison-selector' }, el('span', {}, heading), node);
    };
    const container = el('div', {}, title('快照对照', '选择两份分析报告，查看捕获文件的变化及两侧各自的关联步骤。'),
      el('div', { class: 'comparison-controls' }, select('before', '对照前快照'), select('after', '对照后快照')),
      el('div', { class: 'inline-actions' }, button(state.loading ? '正在对照…' : '开始对照', () => compare(report), 'button primary', { disabled: state.loading || !state.beforeId || !state.afterId || state.beforeId === state.afterId }), button('刷新快照列表', () => refresh(report))),
      el('p', { class: 'section-note' }, '比较与刷新列表不会切换正在阅读的报告。点击某一侧的源码或步骤时，整页切换到该侧快照。'));
    for (const error of [state.error, state.listError]) if (error) container.append(el('div', { class: 'banner error', role: 'alert' }, error));
    if (!state.loaded) container.append(el('p', { role: 'status' }, '正在读取快照列表…'));
    else if (state.snapshots.length < 2) container.append(empty('还需要另一份快照', '修改工程后重新分析，或选择已经保存的历史报告。新报告成功保存后，原报告会进入历史。'));
    if (!state.diff) return container;
    const diff = state.diff;
    container.append(el('div', { class: 'notice-box' }, el('div', { class: 'snapshot' }, `对照前：${diff.beforeSnapshotId}`), el('div', { class: 'snapshot' }, `对照后：${diff.afterSnapshotId}`), '文件变化与潜在影响分别呈现，关联步骤不代表业务行为已改变。'),
      el('div', { class: 'statistics' }, Object.entries(labels).map(([kind, label]) => el('div', { class: 'stat' }, el('strong', {}, diff.summary[kind]), el('span', {}, `${label}文件`)))));
    const filter = el('select', { 'aria-label': '文件差异类型', onchange: event => { state.filter = event.target.value; state.limit = 20; render(); } }, el('option', { value: '' }, '全部变化'), Object.entries(labels).map(([value, label]) => el('option', { value }, label))); filter.value = state.filter;
    const project = el('select', { 'aria-label': '差异文件工程', onchange: event => { state.project = event.target.value; state.limit = 20; render(); } }, el('option', { value: '' }, '所有工程'), state.pair.before.report.projects.map(p => el('option', { value: p.id }, p.name))); project.value = state.project;
    const files = diff.files.filter(row => (!state.filter || row.kind === state.filter) && (!state.project || row.projectId === state.project));
    container.append(section('变更文件', `另有 ${diff.summary.unchanged} 个文件捕获文本一致`), el('div', { class: 'graph-controls' }, filter, project), el('p', { class: 'section-note' }, '筛选只改变文件列表；选定文件的两侧影响查询覆盖各自全部登记工程。'));
    for (const row of files.slice(0, state.limit)) container.append(button([badge(labels[row.kind], row.kind === 'removed' ? 'warning' : 'green'), el('span', {}, `${state.pair.before.report.projects.find(p => p.id === row.projectId).name} / ${row.path}`)], () => selectFile(row), `comparison-file ${row.key === state.selected ? 'selected' : ''}`));
    if (!files.length) container.append(empty(diff.files.length ? '筛选范围内没有变更文件' : '捕获文本未发现差异', '未捕获的输入、分析事实变化及完整依赖尚未核验，不能据此认定没有影响。'));
    container.append(el('p', { class: 'section-note' }, `显示 ${Math.min(state.limit, files.length)} / ${files.length} 个变更文件（全部 ${diff.files.length} 个）。`));
    if (files.length > state.limit) container.append(button('再显示 20 个变更文件', () => { state.limit += 20; render(); }, 'load-more'));
    const selected = diff.files.find(row => row.key === state.selected);
    if (selected && state.impact) {
      const beforeFile = selected.before && state.pair.before.index.files.get(selected.before.fileId), afterFile = selected.after && state.pair.after.index.files.get(selected.after.fileId);
      const preview = sourceChangePreview(beforeFile, afterFile);
      container.append(section(`文件对照 · ${selected.path}`, labels[selected.kind]));
      if (!files.includes(selected)) container.append(el('p', { class: 'section-note' }, '当前选定文件被列表筛选隐藏，详情仍保留。'));
      container.append(el('div', { class: 'comparison-sides' }, sidePanel('before', selected, preview.before), sidePanel('after', selected, preview.after)));
    }
    container.append(el('details', { class: 'diagnostics', 'data-disclosure': 'comparison-coverage' }, el('summary', {}, `对照范围与限制 · ${diff.coverage.scope === 'matched' ? '分析范围匹配' : '旧报告范围待核验'}`), el('ul', {}, diff.coverage.limitations.map(text => el('li', {}, text)))));
    return container;
  }
  return { view, refresh, open(report) { if (!state.loaded) refresh(report); } };
}
