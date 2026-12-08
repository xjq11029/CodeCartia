import { compareSnapshots, querySnapshotFileImpact, querySnapshotImpactSummary, sourceChangePreview } from '/snapshot-diff.mjs';
import { createImpactIndex, queryImpact } from '/impact.mjs';
import { diffSourceLines } from '/source-diff.mjs';
import { createSnapshotImpactExport, serializeSnapshotImpactExport } from '/impact-export.mjs';

export function createComparisonView({ el, button, badge, title, section, empty, fetchJSON, normalizeReport, render, navigate, downloadFile, yieldSummary }) {
  const state = { snapshots: [], currentId: '', beforeId: '', afterId: '', pair: null, diff: null, selected: '', impact: null, filter: '', project: '', error: '', listError: '', loading: false, loaded: false, limit: 20, stepLimits: { before: 10, after: 10 } };
  let revision = 0, listRevision = 0, summaryRevision = 0, summaryAbort, fileDetail, changeDetail;
  const sideName = side => side === 'before' ? '对照前' : '对照后';
  const labels = { added: '捕获新增', removed: '捕获删除', modified: '内容修改' };
  const resetSummary = () => {
    summaryRevision++; summaryAbort?.abort(); summaryAbort = null;
    state.summary = null; state.summaryLoading = false; state.summaryError = ''; state.summaryProgress = null; state.summaryProject = ''; state.summaryLimits = {}; state.exportMessage = '';
  };
  resetSummary();
  const resetChanges = () => { state.lineImpact = null; state.lineError = ''; state.lineLimits = { before: 10, after: 10 }; };
  const resetSource = () => { resetChanges(); state.sourceDiff = null; state.sourcePreview = null; state.hunk = 0; state.diffPage = 0; };
  const resetSelection = () => { revision++; resetSummary(); resetSource(); state.loading = false; state.pair = null; state.diff = null; state.selected = ''; state.impact = null; state.error = ''; state.limit = 20; state.stepLimits = { before: 10, after: 10 }; };
  const snapshotLabel = item => `${new Date(item.createdAt).toLocaleString('zh-CN')} · ${item.fileCount} 文件 · ${item.snapshotId}${item.snapshotId === state.currentId ? '（当前发布）' : ''}`;
  const ensureIndexes = () => { for (const side of ['before', 'after']) state.pair[side].index ||= createImpactIndex(state.pair[side].report); };

  async function summarize() {
    resetSummary();
    const token = summaryRevision;
    summaryAbort = new AbortController();
    state.summaryLoading = true; render();
    try {
      ensureIndexes();
      const summary = await querySnapshotImpactSummary(state.pair.before.index, state.pair.after.index, state.diff, {
        signal: summaryAbort.signal, yieldControl: yieldSummary,
        onProgress: progress => { if (token === summaryRevision) { state.summaryProgress = progress; render(); } }
      });
      if (token === summaryRevision) state.summary = summary;
    } catch (error) { if (token === summaryRevision) state.summaryError = error.message; }
    finally { if (token === summaryRevision) { state.summaryLoading = false; state.summaryProgress = null; summaryAbort = null; render(); } }
  }

  function exportSummary(format) {
    if (!state.summary || state.summaryLoading || !state.pair) return;
    try {
      const data = createSnapshotImpactExport(state.pair.before.report, state.pair.after.report, state.diff, state.summary);
      const file = serializeSnapshotImpactExport(data, format);
      downloadFile(file);
      state.exportMessage = `已发起 ${format.toUpperCase()} 下载：${file.filename}。包含全部已取得汇总，查询限制和片段截短已保留。`;
    } catch (error) { state.exportMessage = `导出失败：${error.message}`; }
    render();
  }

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
    resetSource();
    state.selected = row.key; state.impact = null; state.error = ''; state.stepLimits = { before: 10, after: 10 };
    try {
      ensureIndexes();
      state.impact = querySnapshotFileImpact(state.pair.before.index, state.pair.after.index, state.diff, row.key);
      const before = row.before && state.pair.before.index.files.get(row.before.fileId), after = row.after && state.pair.after.index.files.get(row.after.fileId);
      state.sourceDiff = diffSourceLines(before, after);
      if (!state.sourceDiff.queryExecution.complete && !state.sourceDiff.queryExecution.stoppedBy.some(key => ['characters', 'lines'].includes(key))) state.sourcePreview = sourceChangePreview(before, after);
    } catch (error) { state.error = error.message; }
    render();
    fileDetail?.scrollIntoView?.({ block: 'start' });
  }

  const lineRanges = lines => {
    const ranges = [];
    for (const line of lines) {
      const last = ranges.at(-1);
      if (last && line === last[1] + 1) last[1] = line; else ranges.push([line, line]);
    }
    return ranges.map(([start, end]) => start === end ? `${start}` : `${start}–${end}`).join('、');
  };

  function proofDetails(side, reasons, disclosure, selectedLines) {
    const { report, index } = state.pair[side];
    return reasons.map((reason, position) => el('details', { class: 'impact-reason', 'data-disclosure': `${disclosure}-${position}` },
      el('summary', {}, reason.candidate ? '经候选连接，需核对' : reason.kind === 'membership' ? selectedLines ? '步骤包含所选行覆盖的事实' : '步骤包含该文件事实' : '沿已记录依赖关联'),
      selectedLines && (() => {
        const seed = index.nodes.get(reason.seedNodeId), lines = selectedLines.filter(line => seed.line <= line && line <= (seed.endLine || seed.line));
        return el('p', { class: 'section-note' }, `本条依据的起点事实：${seed.label}；覆盖所选第 ${lineRanges(lines)} 行。覆盖函数的事实可能涉及函数其他路径。`);
      })(),
      el('ol', { class: 'impact-path' }, reason.nodeIds.map(id => {
        const node = index.nodes.get(id), source = index.files.get(node.fileId), project = report.projects.find(item => item.id === source.projectId);
        return el('li', {}, button(node.label, () => navigate(report, { nodeId: id }), 'impact-node'), el('div', { class: 'trace-location' }, `${project.name} / ${source.path}:${node.line}`));
      })), reason.conditions.length > 0 && el('div', { class: 'condition-list' }, reason.conditions.join('；')),
      reason.occurrences.map(item => el('div', { class: 'trace-binding' }, [item.binding, ...item.conditions].filter(Boolean).join('；')))));
  }

  function queryChanges(row, sourceDiff, hunkIndex, selection = {}) {
    // A detached control must not query a replacement file, hunk or snapshot pair.
    if (state.sourceDiff !== sourceDiff || state.selected !== row.key || state.hunk !== hunkIndex || !sourceDiff.queryExecution.complete) return;
    resetChanges();
    const hunk = sourceDiff.hunks[hunkIndex];
    try {
      const result = { label: selection.side ? `${sideName(selection.side)}第 ${selection.line} 行` : `变化块 ${hunkIndex + 1} 的全部增删行` };
      for (const side of ['before', 'after']) {
        const lines = hunk.rows.filter(item => item.kind === 'change' && item[side] && (!selection.side || selection.side === side && selection.line === item[side].line)).map(item => item[side].line);
        const status = !row[side] ? 'absent' : selection.side && selection.side !== side ? 'not-selected' : !lines.length ? 'no-changes' : 'queried';
        result[side] = { status, lines, result: status === 'queried' ? queryImpact(state.pair[side].index, {
          snapshotId: row[side].snapshotId, target: { kind: 'lines', fileId: row[side].fileId, lines }
        }) : null };
      }
      state.lineImpact = result;
    } catch (error) { state.lineError = `变化行查询失败：${error.message}`; }
    render();
    changeDetail?.scrollIntoView?.({ block: 'start' });
  }

  function changeImpactView(row) {
    if (!state.lineImpact && !state.lineError) return null;
    const container = el('section', { class: 'change-line-impact', 'aria-label': '变化行影响查询' }, section('变化行影响查询', state.lineImpact?.label || '查询失败'));
    changeDetail = container;
    if (state.lineError) { container.append(el('p', { class: 'notice-box', role: 'alert' }, state.lineError)); return container; }
    container.append(el('p', { class: 'section-note' }, '仅以所选增删行为起点，不含未改动上下文行；覆盖这些行的函数也参与查询，可能涉及函数内其他路径。两侧独立查询和计数，空结果不代表没有影响。'),
      button('清除变化行查询', () => { resetChanges(); render(); }, 'button text'),
      el('div', { class: 'comparison-sides' }, ['before', 'after'].map(side => {
        const { status, lines, result } = state.lineImpact[side], { report } = state.pair[side], label = sideName(side);
        const panel = el('section', { class: 'comparison-side', 'aria-label': `${label}变化行影响` }, el('h3', {}, `${label}变化行影响`), el('p', { class: 'snapshot' }, report.snapshotId));
        if (!result) {
          panel.append(el('p', { class: 'section-note' }, { absent: '此侧未捕获该文件，未执行变化行查询。', 'not-selected': '本次只选择另一侧的单行，此侧未查询。', 'no-changes': '此变化块在该侧没有增删行，未查询上下文行。' }[status]));
          return panel;
        }
        panel.append(el('p', { class: 'change-line-selection' }, `查询第 ${lineRanges(lines)} 行 · 共 ${lines.length} 行 · ${result.seedCount} 个起点事实`),
          el('p', { class: 'summary-counts' }, `已找到 ${new Set(result.steps.map(hit => hit.scenarioId)).size} 个场景 · ${result.steps.length} 个步骤`));
        if (!result.queryExecution.complete) panel.append(el('p', { class: 'notice-box', role: 'status' }, `变化行查询截断：${result.queryExecution.stoppedBy.join('、')}。当前仅为已找到结果；显示更多不会继续查询。`));
        if (!result.seedCount) panel.append(el('p', { class: 'notice-box' }, '所选变化行没有覆盖到已记录事实，未扩大为整文件查询；未找到不代表没有影响。'));
        else if (!result.steps.length) panel.append(el('p', { class: 'section-note' }, '未找到已记录的关联步骤，不能据此判断没有影响。'));
        const scenarios = new Map(report.scenarios.map(item => [item.id, item]));
        for (const hit of result.steps.slice(0, state.lineLimits[side])) {
          const scenario = scenarios.get(hit.scenarioId), step = scenario.steps.find(item => item.id === hit.stepId);
          panel.append(el('article', { class: 'comparison-step' }, button(`阅读${label}变化行关联步骤：${step.label} · ${scenario.title}`, () => navigate(report, { scenarioId: scenario.id, stepId: step.id }), 'reverse-link'),
            hit.analysisTruncated && badge('原分析步骤截断', 'warning'),
            proofDetails(side, hit.reasons, `change-lines-${report.snapshotId}-${row.key}-${state.hunk}-${state.lineImpact.label}-${scenario.id}-${step.id}`, lines)));
        }
        panel.append(el('p', { class: 'section-note' }, `展示 ${Math.min(state.lineLimits[side], result.steps.length)} / ${result.steps.length} 步骤。`));
        if (state.lineLimits[side] < result.steps.length) panel.append(button(`再显示${label}变化行关联步骤`, () => { state.lineLimits[side] += 10; render(); }, 'load-more'));
        panel.append(el('details', { class: 'diagnostics', 'data-disclosure': `change-lines-limits-${side}` }, el('summary', {}, '查询预算与覆盖限制'),
          el('p', { class: 'section-note' }, `已用状态 ${result.queryExecution.usage.states} / ${result.queryExecution.budget.states}；关系检查 ${result.queryExecution.usage.edges} / ${result.queryExecution.budget.edges}；步骤匹配 ${result.queryExecution.usage.matches} / ${result.queryExecution.budget.matches}；依赖深度上限 ${result.queryExecution.budget.depth}。`),
          el('ul', {}, result.coverage.limitations.map(note => el('li', {}, note)))));
        return panel;
      })));
    return container;
  }

  const summaryLimit = (key, size) => state.summaryLimits[key] || size;
  function summaryMore(key, total, size, label) {
    const limit = summaryLimit(key, size);
    return el('div', {}, el('p', { class: 'section-note' }, `显示 ${Math.min(limit, total)} / ${total} ${label}`), total > limit && button(`再显示${label}`, () => { state.summaryLimits[key] = limit + size; render(); }, 'load-more'));
  }

  function summarySide(side) {
    const result = state.summary[side], { report, index } = state.pair[side], label = sideName(side), counts = result.summary;
    const scenes = new Map(report.scenarios.map(scene => [scene.id, scene])), changes = new Map(state.diff.files.map(row => [row.key, row]));
    const projectName = id => report.projects.find(project => project.id === id).name;
    const pathLabel = change => `${projectName(change.projectId)} / ${change.path}`;
    const panel = el('section', { class: 'comparison-side summary-side', 'aria-label': `${label}影响汇总` }, el('h3', {}, `${label}影响汇总`), el('p', { class: 'snapshot' }, result.snapshotId),
      el('p', { class: 'summary-counts' }, `已找到 ${counts.scenarioCount} 个场景 · ${counts.stepCount} 个步骤`),
      el('p', { class: 'section-note' }, `已查询 ${counts.queriedFiles} / ${counts.capturedFiles} 个此侧捕获的变更文件；${counts.absentFiles} 个此侧未捕获。`));
    if (!result.queryExecution.complete) panel.append(el('div', { class: 'notice-box' }, `汇总未查完：${counts.partialFiles} 个文件查询截断，${counts.unqueriedFiles} 个尚未查询。当前计数仅为已找到结果。可在下方逐个查看文件的完整影响。`));
    if (counts.analysisTruncatedSteps) panel.append(el('p', { class: 'section-note' }, `${counts.analysisTruncatedSteps} 个关联步骤的原分析存在截断。`));
    const groups = result.scenarios.filter(group => !state.summaryProject || group.projectId === state.summaryProject);
    for (const group of groups.slice(0, summaryLimit(`${side}-scenarios`, 10))) {
      const scenario = scenes.get(group.scenarioId), stepKey = JSON.stringify([side, group.scenarioId]);
      const card = el('details', { class: 'module-card summary-scenario', 'data-disclosure': `summary-${result.snapshotId}-${group.scenarioId}` },
        el('summary', { class: 'module-title' }, scenario.title), el('p', { class: 'module-summary' }, `${projectName(group.projectId)} · ${group.steps.length} 个步骤 · 关联 ${group.changeKeys.length} 个变更文件`));
      const body = el('div', { class: 'module-members' });
      for (const hit of group.steps.slice(0, summaryLimit(stepKey, 5))) {
        const step = scenario.steps.find(item => item.id === hit.stepId), contributionKey = JSON.stringify([side, scenario.id, step.id]);
        const item = el('article', { class: 'comparison-step summary-step' }, button(`阅读${label}步骤：${step.label}`, () => navigate(report, { scenarioId: scenario.id, stepId: step.id }), 'reverse-link'),
          el('div', { class: 'step-tags' }, badge(`${hit.contributions.length} 个变更文件`), hit.analysisTruncated && badge('原分析步骤截断', 'warning'), hit.contributions.some(file => file.reasons.some(reason => reason.candidate)) && badge('含候选依据', 'warning')));
        for (const contribution of hit.contributions.slice(0, summaryLimit(contributionKey, 5))) {
          const change = changes.get(contribution.key);
          item.append(el('details', { class: 'summary-contribution', 'data-disclosure': `summary-${result.snapshotId}-${contributionKey}-${change.key}` },
            el('summary', {}, pathLabel(change)), el('div', { class: 'step-tags' }, badge(labels[change.kind]), !contribution.queryComplete && badge('该文件查询截断', 'warning')),
            el('div', { class: 'inline-actions' }, button('查看文件对照', () => selectFile(change)), button(`查看${label}文件影响`, () => navigate(report, { impactFileId: contribution.fileId }))),
            proofDetails(side, contribution.reasons, `summary-proof-${result.snapshotId}-${contributionKey}-${change.key}`)));
        }
        item.append(summaryMore(contributionKey, hit.contributions.length, 5, '文件依据')); body.append(item);
      }
      body.append(summaryMore(stepKey, group.steps.length, 5, '关联步骤')); card.append(body); panel.append(card);
    }
    if (!groups.length) panel.append(el('p', { class: 'section-note' }, result.scenarios.length ? '当前工程筛选下没有已找到的关联场景。' : '尚未找到已记录的关联场景，不能据此判断没有影响。'));
    panel.append(summaryMore(`${side}-scenarios`, groups.length, 10, '关联场景'));
    const statusLabel = row => row.status === 'absent' ? '此侧未捕获' : row.status === 'not-queried' ? '尚未查询（汇总预算用尽）' : `${row.status === 'partial' ? '查询截断 · ' : ''}${row.stepCount ? `已找到 ${row.stepCount} 个步骤` : '未找到已记录的关联步骤'}`;
    const statuses = { 'not-queried': 0, partial: 1, complete: 2, absent: 3 };
    const files = [...result.files].sort((a, b) => statuses[a.status] - statuses[b.status]);
    panel.append(el('details', { class: 'diagnostics', 'data-disclosure': `summary-files-${result.snapshotId}` }, el('summary', {}, `全部变更文件的查询情况 · ${files.length}`),
      el('p', { class: 'section-note' }, '此表保留全部输入文件，不随结果工程筛选变化。未找到步骤不等于无影响。'),
      files.slice(0, summaryLimit(`${side}-files`, 10)).map(row => el('div', { class: 'summary-file-status' }, button(pathLabel(changes.get(row.key)), () => selectFile(changes.get(row.key)), 'impact-node'),
        el('p', { class: 'section-note' }, statusLabel(row)), row.queryExecution && !row.queryExecution.complete && el('p', { class: 'section-note' }, `触及查询上限：${row.queryExecution.stoppedBy.join('、')}`))),
      summaryMore(`${side}-files`, files.length, 10, '查询情况')));
    return panel;
  }

  function summaryView() {
    const container = el('section', { class: 'impact-summary', 'aria-label': '变更影响汇总' }, section('变更影响汇总', `全部 ${state.diff.files.length} 个变更文件`),
      el('p', { class: 'section-note' }, '按两侧场景与步骤分别汇总，每个变更文件的依据单独保留。下方文件列表筛选不改变汇总范围。'),
      el('div', { class: 'inline-actions' }, button(state.summaryLoading ? '正在汇总…' : '汇总全部变更影响', summarize, 'button primary', { disabled: state.summaryLoading }),
        state.summaryLoading && button('取消汇总', () => { resetSummary(); state.summaryError = '汇总已取消，可重新生成。'; render(); })));
    if (state.summaryLoading) container.append(el('p', { class: 'section-note', role: 'status' }, state.summaryProgress ? `正在检查${sideName(state.summaryProgress.side)}：${state.summaryProgress.processedFiles} / ${state.summaryProgress.totalFiles} 个变更文件` : '正在准备汇总…'));
    if (state.summaryError) container.append(el('p', { class: 'notice-box', role: 'status' }, state.summaryError));
    if (!state.summary) return container;
    container.append(el('div', { class: 'inline-actions' }, button('导出影响报告 HTML', () => exportSummary('html')), button('导出影响数据 JSON', () => exportSummary('json'))),
      el('p', { class: 'section-note' }, '导出全部已取得汇总，不受筛选或分页影响；包含工程路径、条件、参数及有限源码片段。HTML 可离线阅读，JSON 便于后续处理。'));
    if (state.exportMessage) container.append(el('p', { class: 'notice-box', role: 'status' }, state.exportMessage));
    const project = el('select', { 'aria-label': '汇总结果工程', onchange: event => { state.summaryProject = event.target.value; state.summaryLimits = {}; render(); } },
      el('option', { value: '' }, '结果：所有工程'), state.pair.before.report.projects.map(item => el('option', { value: item.id }, item.name))); project.value = state.summaryProject;
    container.append(el('div', { class: 'graph-controls' }, project), el('p', { class: 'section-note' }, '结果筛选只改变场景显示，跨工程文件依据仍保留。两侧计数独立，不能相减判断新增或消失的业务。'),
      el('div', { class: 'comparison-sides' }, summarySide('before'), summarySide('after')),
      el('details', { class: 'diagnostics', 'data-disclosure': 'summary-coverage' }, el('summary', {}, '汇总范围与限制 · 潜在影响，需核验'),
        el('ul', {}, state.summary.coverage.limitations.map(text => el('li', {}, text)))));
    return container;
  }

  function sourceDiffView(row) {
    const result = state.sourceDiff;
    const panel = el('section', { class: 'source-diff', 'aria-label': '逐行源码差异' }, section('逐行源码差异', '− 删除 / + 新增 · 行号可打开对应快照源码'));
    if (!result.queryExecution.complete) {
      const reasons = { characters: '捕获文本大小', lines: '源码行数', work: '差异计算量', traceCells: '差异回溯空间' };
      panel.append(el('p', { class: 'notice-box', role: 'status' }, `逐行差异未生成：${result.queryExecution.stoppedBy.map(key => reasons[key]).join('、')}超过上限。可分别阅读两侧完整源码。${state.sourcePreview ? '下方仅展示变化范围片段，不标记具体增删行。' : ''}`));
      return panel;
    }
    panel.append(el('p', { class: 'section-note' }, `新增 ${result.summary.added} 行 · 删除 ${result.summary.removed} 行 · 未变化 ${result.summary.unchanged} 行。保留空白及行尾差异，LF / CRLF / 无行尾换行分别标明；文本差异不代表业务结果变化。`));
    if (!result.hunks.length) {
      panel.append(el('p', { class: 'notice-box' }, '没有增删行；空文件的捕获新增或删除仍记录在文件列表中。'));
      return panel;
    }
    const hunkIndex = state.hunk, hunk = result.hunks[hunkIndex], pageSize = 80, offset = state.diffPage * pageSize;
    const range = side => hunk[side] ? `${sideName(side)} ${hunk[side].startLine}–${hunk[side].endLine} 行` : `${sideName(side)}无对应行`;
    const changeHunk = position => { if (position < 0 || position >= result.hunks.length) return; resetChanges(); state.hunk = position; state.diffPage = 0; render(); };
    const jump = el('input', { id: 'source-diff-hunk', type: 'number', min: 1, max: result.hunks.length, value: state.hunk + 1, 'aria-label': '跳转变化块', onchange: event => {
      const value = Number(event.target.value);
      if (Number.isInteger(value) && value >= 1 && value <= result.hunks.length) changeHunk(value - 1);
      else event.target.value = state.hunk + 1;
    } });
    panel.append(el('div', { class: 'graph-controls diff-controls' },
      button('上一个变化块', () => changeHunk(state.hunk - 1), 'button', { disabled: state.hunk === 0 }),
      el('span', { role: 'status' }, `变化块 ${state.hunk + 1} / ${result.hunks.length}`),
      button('下一个变化块', () => changeHunk(state.hunk + 1), 'button', { disabled: state.hunk === result.hunks.length - 1 }),
      el('label', { for: 'source-diff-hunk' }, '跳转到'), jump,
      button('查询此变化块影响', () => queryChanges(row, result, hunkIndex), 'button primary')),
      el('p', { class: 'section-note' }, `${range('before')} · ${range('after')}；块外折叠 ${result.collapsedEqualLines} 行未变化文本。`));
    const cell = (side, item) => {
      const line = item[side], ref = row[side];
      if (!line) return el('div', { class: 'diff-cell diff-empty', 'aria-label': `${sideName(side)}无对应行` }, '—');
      const change = item.kind === 'change', sign = change ? side === 'before' ? '−' : '+' : ' ', label = sideName(side);
      const ending = { lf: 'LF', crlf: 'CRLF', none: '无行尾换行' }[line.ending];
      return el('div', { class: `diff-cell ${change ? side === 'before' ? 'diff-removed' : 'diff-added' : 'diff-equal'}` },
        el('span', { class: 'diff-side-tag' }, label), el('span', { class: 'diff-sign', 'aria-label': change ? side === 'before' ? '删除行' : '新增行' : '未变化行' }, sign),
        button(line.line, () => navigate(state.pair[side].report, { fileId: ref.fileId, line: line.line }), 'diff-line-number', { 'aria-label': `阅读${label}第 ${line.line} 行`, title: `打开${label}第 ${line.line} 行` }),
        el('span', { class: 'diff-code' }, el('span', { class: 'diff-text' }, line.text.slice(0, 1000)), line.text.length > 1000 && el('span', { class: 'diff-clipped' }, '…（此行已截短）'), el('span', { class: 'diff-ending' }, ending)),
        change && button('影响', () => queryChanges(row, result, hunkIndex, { side, line: line.line }), 'diff-impact-button', { 'aria-label': `查询${label}第 ${line.line} 行影响`, title: `查询${label}第 ${line.line} 行影响` }));
    };
    panel.append(el('div', { class: 'diff-column-headings' }, ['before', 'after'].map(side => el('div', {}, el('strong', {}, sideName(side)), el('p', { class: 'snapshot' }, state.pair[side].report.snapshotId)))),
      el('div', { class: 'diff-rows', role: 'region', 'aria-label': '增删行对照', tabindex: '0' }, hunk.rows.slice(offset, offset + pageSize).map(item => el('div', { class: 'source-diff-row' }, cell('before', item), cell('after', item)))),
      el('p', { class: 'code-notice' }, `当前块显示 ${offset + 1}–${Math.min(offset + pageSize, hunk.rows.length)} / ${hunk.rows.length} 行对照；每行最多显示 1000 字符，点击行号可阅读该侧源码。替换区域按两侧行序排列，不推断符号身份对应。`));
    if (hunk.rows.length > pageSize) panel.append(el('div', { class: 'inline-actions' },
      button('上一页差异行', () => { state.diffPage--; render(); }, 'button', { disabled: state.diffPage === 0 }),
      button('下一页差异行', () => { state.diffPage++; render(); }, 'button', { disabled: offset + pageSize >= hunk.rows.length })));
    const lineView = changeImpactView(row);
    if (lineView) panel.append(lineView);
    return panel;
  }

  function sidePanel(side, row) {
    const { report, index } = state.pair[side], ref = row[side], label = sideName(side);
    const panel = el('section', { class: 'comparison-side', 'aria-label': `${label}源码与影响` }, el('h3', {}, label), el('p', { class: 'snapshot' }, report.snapshotId));
    if (!ref) { panel.append(el('p', { class: 'section-note' }, '此侧未捕获该路径，不能生成该侧文件的步骤或源码依据。')); return panel; }
    const file = index.files.get(ref.fileId), result = state.impact[side], excerpt = state.sourcePreview?.[side];
    const sourceLine = state.sourceDiff?.hunks[state.hunk]?.rows.find(item => item.kind === 'change' && item[side])?.[side].line || 1;
    const navigateTo = target => navigate(report, target);
    panel.append(el('p', { class: 'snapshot' }, `SHA: ${file.hash}`),
      el('div', { class: 'inline-actions' }, button(`阅读${label}源码`, () => navigateTo({ fileId: file.id, line: sourceLine })), button(`查看${label}完整影响`, () => navigateTo({ impactFileId: file.id }))));
    if (excerpt) panel.append(el('div', { class: 'source-code comparison-source', role: 'region', 'aria-label': `${label}变化范围片段`, tabindex: '0' }, excerpt.lines.map((text, i) => {
        const line = excerpt.startLine + i;
        return el('div', { class: 'code-line' }, button(line, () => navigateTo({ fileId: file.id, line }), 'line-number', { 'aria-label': `阅读${label}范围片段第 ${line} 行` }), el('span', { class: 'line-text' }, text.slice(0, 1000)));
      })), el('p', { class: 'code-notice' }, `仅变化范围片段，最多 40 行、每行 1000 字符；省略 ${excerpt.omittedLines} 行。片段中可能包含未变化行，不是逐行差异。`));
    panel.append(el('h3', {}, `${label}关联步骤 · ${result.steps.length}`));
    if (!result.queryExecution.complete) panel.append(el('div', { class: 'notice-box' }, `此侧查询截断：${result.queryExecution.stoppedBy.join('、')}。显示更多仅展开已取得结果。`));
    if (!result.steps.length) panel.append(el('p', { class: 'section-note' }, '未找到已记录的关联步骤，不能据此判断没有影响。'));
    const scenarios = new Map(report.scenarios.map(item => [item.id, item]));
    for (const hit of result.steps.slice(0, state.stepLimits[side])) {
      const scenario = scenarios.get(hit.scenarioId), step = scenario.steps.find(item => item.id === hit.stepId);
      panel.append(el('article', { class: 'comparison-step' }, button(`${step.label} · ${scenario.title}`, () => navigateTo({ scenarioId: scenario.id, stepId: step.id }), 'reverse-link'),
        hit.analysisTruncated && badge('原分析步骤截断', 'warning'),
        proofDetails(side, hit.reasons, `comparison-${report.snapshotId}-${row.key}-${step.id}`)));
    }
    panel.append(el('p', { class: 'section-note' }, `展示 ${Math.min(state.stepLimits[side], result.steps.length)} / ${result.steps.length} 步骤 · ${result.dependentFiles.length} 个导入者 · ${result.dependencies.length} 项依赖事实。`));
    if (state.stepLimits[side] < result.steps.length) panel.append(button(`再显示${label}步骤`, () => { state.stepLimits[side] += 10; render(); }, 'load-more'));
    return panel;
  }

  function view(report) {
    fileDetail = null; changeDetail = null;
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
      el('div', { class: 'statistics' }, Object.entries(labels).map(([kind, label]) => el('div', { class: 'stat' }, el('strong', {}, diff.summary[kind]), el('span', {}, `${label}文件`)))), summaryView());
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
      fileDetail = section(`文件对照 · ${selected.path}`, labels[selected.kind]); container.append(fileDetail);
      if (!files.includes(selected)) container.append(el('p', { class: 'section-note' }, '当前选定文件被列表筛选隐藏，详情仍保留。'));
      if (state.sourceDiff) container.append(sourceDiffView(selected));
      container.append(el('div', { class: 'comparison-sides' }, sidePanel('before', selected), sidePanel('after', selected)));
    }
    container.append(el('details', { class: 'diagnostics', 'data-disclosure': 'comparison-coverage' }, el('summary', {}, `对照范围与限制 · ${diff.coverage.scope === 'matched' ? '分析范围匹配' : '旧报告范围待核验'}`), el('ul', {}, diff.coverage.limitations.map(text => el('li', {}, text)))));
    return container;
  }
  return { view, refresh, open(report) { if (!state.loaded) refresh(report); },
    compareWith(report, afterId) {
      state.beforeId = report.snapshotId; state.afterId = afterId;
      refresh(report);
      return compare(report);
    }
  };
}
