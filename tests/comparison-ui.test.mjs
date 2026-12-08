import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

// Exercise the real view controller with deferred transport and a small render tree.
const source = (await fs.readFile(new URL('../apps/web/comparison.js', import.meta.url), 'utf8'))
  .replace("'/snapshot-diff.mjs'", JSON.stringify(new URL('../packages/query/snapshot-diff.mjs', import.meta.url).href))
  .replace("'/source-diff.mjs'", JSON.stringify(new URL('../packages/query/source-diff.mjs', import.meta.url).href))
  .replace("'/impact-export.mjs'", JSON.stringify(new URL('../packages/query/impact-export.mjs', import.meta.url).href))
  .replace("'/impact.mjs'", JSON.stringify(new URL('../packages/query/impact.mjs', import.meta.url).href));
const { createComparisonView } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const report = id => ({ schemaVersion: 'codecartia-preview/1', snapshotId: id, createdAt: '2026-12-07T01:00:00Z', origin: 'static',
  projects: [{ id: 'p', root: '/example', name: 'example' }], files: [{ id: `file-${id}`, projectId: 'p', path: 'file.js', hash: id, text: id }], nodes: [], edges: [], scenarios: [], diagnostics: [] });
function element(tag, attrs = {}, ...children) {
  const value = { tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) };
  value.append = (...items) => value.children.push(...items.flat(Infinity).filter(item => item != null && item !== false));
  return value;
}
const text = item => typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
const find = (tree, predicate) => typeof tree === 'object' && (predicate(tree) ? tree : tree.children.map(child => find(child, predicate)).find(Boolean));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function harness({ prepare = () => {}, yieldSummary, downloadFile } = {}) {
  const before = report('before'), oldAfter = report('old-after'), latest = report('latest'), pending = new Map(), navigations = [];
  for (const value of [before, oldAfter, latest]) prepare(value);
  let tree; const downloads = [];
  const view = createComparisonView({ el: element, button: (label, action, cls, attrs) => element('button', { ...attrs, onclick: action }, label),
    badge: label => element('badge', {}, label), title: (...items) => element('title', {}, items), section: (...items) => element('section', {}, items), empty: (...items) => element('empty', {}, items),
    fetchJSON: async url => url === '/api/snapshots' ? { currentSnapshotId: 'latest', snapshots: [latest, oldAfter, before].map(r => ({ ...r, fileCount: 1 })) } : pending.get(new URL(url, 'http://localhost').searchParams.get('snapshotId')).promise,
    normalizeReport: value => value, render: () => tree = view.view(before), navigate: (r, target) => navigations.push({ report: r, target }), downloadFile: downloadFile ?? (file => downloads.push(file)), yieldSummary });
  await view.refresh(before);
  const select = (label, value) => { const control = find(tree, node => node.attrs['aria-label'] === label); assert.ok(control); control.attrs.onchange({ target: { value } }); };
  const click = label => { const control = find(tree, node => node.tag === 'button' && text(node) === label); assert.ok(control, label); return control.attrs.onclick(); };
  select('对照前快照', 'before'); select('对照后快照', 'old-after');
  return { before, oldAfter, latest, pending, navigations, downloads, view, select, click, tree: () => tree };
}

test('changing comparison selection rejects late success and late error while keeping the accepted pair', async () => {
  for (const lateFailure of [false, true]) {
    const h = await harness(), old = deferred(), latest = deferred();
    h.pending.set('old-after', old); h.pending.set('latest', latest);
    const first = h.click('开始对照');
    h.select('对照后快照', 'latest');
    const second = h.click('开始对照'); latest.resolve(h.latest); await second;
    assert.match(text(h.tree()), /对照后：latest/);
    if (lateFailure) old.reject(new Error('stale error')); else old.resolve(h.oldAfter);
    await first;
    assert.match(text(h.tree()), /对照后：latest/);
    assert.doesNotMatch(text(h.tree()), /对照后：old-after|stale error/);
    await h.view.refresh(h.before);
    assert.match(text(h.tree()), /对照后：latest/);
  }
});

test('freshness shortcut fixes the reading and published snapshots and replaces pending comparisons', async () => {
  const h = await harness(), old = deferred(), latest = deferred();
  h.pending.set('old-after', old); h.pending.set('latest', latest);
  const first = h.click('开始对照');
  const second = h.view.compareWith(h.before, 'latest'); latest.resolve(h.latest); await second;
  old.resolve(h.oldAfter); await first;
  assert.match(text(h.tree()), /对照前：before/); assert.match(text(h.tree()), /对照后：latest/);
  assert.doesNotMatch(text(h.tree()), /对照后：old-after/);
});

function summaryReport(value) {
  value.projects.push({ id: 'ui', name: 'frontend', root: '/frontend' });
  value.files = [...Array.from({ length: 7 }, (_, n) => ({ id: `${value.snapshotId}/source-${n}`, path: `source-${n}.js`, projectId: 'p', hash: value.snapshotId, text: value.snapshotId })),
    { id: `${value.snapshotId}/screen`, path: 'screen.js', projectId: 'ui', text: 'stable consumer', hash: 'stable' }];
  value.nodes = value.files.map((file, n) => ({ id: `${value.snapshotId}/node-${n}`, fileId: file.id, projectId: file.projectId, kind: 'function', label: `fact-${n}`, line: 1, endLine: 1 }));
  value.edges = value.nodes.slice(0, 7).map(node => ({ id: `${node.id}-edge`, from: value.nodes[7].id, to: node.id, kind: 'calls', resolution: 'candidate' }));
  value.scenarios = Array.from({ length: 12 }, (_, n) => ({ id: `scene-${String(n).padStart(2, '0')}`, title: `场景 ${n}`, projectId: 'ui', steps: Array.from({ length: n ? 1 : 7 }, (_, k) => ({ id: `step-${n}-${k}`, label: `步骤 ${n}-${k}`, nodeIds: [value.nodes[7].id], trace: [], truncated: false })) }));
}

test('summary stays independent of file filters and publication, paginates groups and evidence, and navigates exact sides', async () => {
  const h = await harness({ prepare: summaryReport, yieldSummary: async () => {} }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
  h.select('文件差异类型', 'added'); h.select('差异文件工程', 'ui');
  await h.click('汇总全部变更影响');
  const panel = side => find(h.tree(), node => node.attrs['aria-label'] === `${side}影响汇总`);
  assert.match(text(panel('对照前')), /已找到 12 个场景 · 18 个步骤/);
  assert.match(text(panel('对照后')), /已查询 7 \/ 7 个此侧捕获的变更文件/);
  assert.doesNotMatch(text(panel('对照前')), /场景 10|步骤 0-6/);
  h.click('再显示关联场景'); h.click('再显示关联步骤'); h.click('再显示文件依据');
  assert.match(text(panel('对照前')), /场景 10/); assert.match(text(panel('对照前')), /步骤 0-6/);
  h.select('汇总结果工程', 'p');
  assert.match(text(panel('对照前')), /当前工程筛选下没有已找到/);
  h.select('汇总结果工程', 'ui');
  assert.match(text(panel('对照前')), /example \/ source-0.js/, 'cross-project proof stays visible under a scene project filter');
  assert.match(text(panel('对照前')), /经候选连接/);
  h.click('阅读对照前步骤：步骤 0-0'); h.click('阅读对照后步骤：步骤 0-0');
  h.click('查看对照后文件影响');
  const fact = find(panel('对照后'), node => node.tag === 'button' && text(node) === 'fact-0'); fact.attrs.onclick();
  assert.equal(h.navigations[0].report, h.before); assert.equal(h.navigations[0].target.stepId, 'step-0-0');
  assert.equal(h.navigations[1].report, h.oldAfter); assert.equal(h.navigations[1].target.stepId, 'step-0-0');
  assert.equal(h.navigations[2].report, h.oldAfter); assert.equal(h.navigations[2].target.impactFileId, 'old-after/source-0');
  assert.equal(h.navigations[3].report, h.oldAfter); assert.equal(h.navigations[3].target.nodeId, 'old-after/node-0');
  h.click('查看文件对照');
  assert.match(text(h.tree()), /文件对照 · source-0.js/);
  await h.view.refresh(h.latest);
  assert.match(text(panel('对照后')), /old-after/); assert.match(text(panel('对照后')), /已找到 12 个场景/);
});

test('cancelled or superseded summaries cannot publish late success or errors into a new pair', async () => {
  for (const lateFailure of [false, true]) {
    let gate = deferred();
    const h = await harness({ prepare: summaryReport, yieldSummary: () => gate ? gate.promise : Promise.resolve() }), request = deferred(); h.pending.set('old-after', request);
    const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
    const pendingSummary = h.click('汇总全部变更影响');
    assert.match(text(h.tree()), /正在准备汇总/);
    h.click('取消汇总'); assert.match(text(h.tree()), /汇总已取消/);
    const oldGate = gate; gate = null; oldGate.resolve(); await pendingSummary;
    assert.doesNotMatch(text(h.tree()), /已找到 12 个场景/);
    gate = deferred(); const replaced = h.click('汇总全部变更影响'), replacedGate = gate;
    h.select('对照后快照', 'latest');
    const nextRequest = deferred(); h.pending.set('latest', nextRequest);
    const next = h.click('开始对照'); nextRequest.resolve(h.latest); await next;
    gate = null; await h.click('汇总全部变更影响');
    if (lateFailure) replacedGate.reject(new Error('late summary failure')); else replacedGate.resolve();
    await replaced;
    const panel = find(h.tree(), node => node.attrs['aria-label'] === '对照后影响汇总');
    assert.match(text(panel), /latest/); assert.doesNotMatch(text(h.tree()), /old-after\/source|late summary failure/);
  }
});

test('summary shows unqueried files separately from queried files with no recorded steps', async () => {
  const h = await harness({ yieldSummary: async () => {}, prepare: value => {
    value.files = Array.from({ length: 101 }, (_, n) => ({ id: `${value.snapshotId}/${n}`, projectId: 'p', path: `${String(n).padStart(3, '0')}.js`, text: value.snapshotId }));
  } }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
  await h.click('汇总全部变更影响');
  const panel = find(h.tree(), node => node.attrs['aria-label'] === '对照后影响汇总');
  assert.match(text(panel), /已查询 100 \/ 101/);
  assert.match(text(panel), /0 个文件查询截断，1 个尚未查询/);
  assert.match(text(panel), /example \/ 100.js 尚未查询（汇总预算用尽）/);
  assert.match(text(panel), /example \/ 000.js 未找到已记录的关联步骤/);
  const file = find(panel, node => node.tag === 'button' && text(node) === 'example / 100.js'); file.attrs.onclick();
  assert.match(text(h.tree()), /文件对照 · 100.js/);
  h.click('查看对照后完整影响');
  assert.equal(h.navigations[0].report, h.oldAfter);
  assert.equal(h.navigations[0].target.impactFileId, 'old-after/100');
});

test('side navigation carries the exact report and file; mismatched response never becomes a comparison', async () => {
  const h = await harness(), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
  h.click('内容修改 example / file.js');
  h.click('阅读对照前源码'); h.click('查看对照后完整影响');
  assert.equal(h.navigations[0].report, h.before); assert.equal(h.navigations[0].target.fileId, 'file-before');
  assert.equal(h.navigations[1].report, h.oldAfter); assert.equal(h.navigations[1].target.impactFileId, 'file-old-after');
  const wrong = deferred(); h.pending.set('old-after', wrong);
  const retry = h.click('开始对照'); wrong.resolve(h.latest); await retry;
  assert.match(text(h.tree()), /返回报告与所选快照不一致/);
  assert.doesNotMatch(text(h.tree()), /对照后：latest|内容修改 example/);
  await h.view.refresh(h.before);
  assert.match(text(h.tree()), /返回报告与所选快照不一致/, 'refreshing the independent snapshot list must not hide a comparison failure');
});

test('line diff navigates separate hunks and exact side coordinates, preserving selection across filters and publication', async () => {
  const h = await harness({ prepare: value => {
    const lines = Array.from({ length: 40 }, (_, n) => `original ${n + 1}\n`);
    if (value.snapshotId !== 'before') { lines[30] = 'replacement\n'; lines.splice(2, 0, 'inserted\n'); }
    value.files[0].text = lines.join('');
  } }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
  h.click('内容修改 example / file.js');
  const panel = () => find(h.tree(), node => node.attrs['aria-label'] === '逐行源码差异');
  assert.match(text(panel()), /新增 2 行 · 删除 1 行/);
  assert.match(text(panel()), /变化块 1 \/ 2/); assert.doesNotMatch(text(panel()), /replacement/);
  const line = (side, n) => find(panel(), node => node.attrs['aria-label'] === `阅读${side}第 ${n} 行`);
  assert.equal(line('对照前', 3) != null, true, 'context line keeps its own original coordinate');
  line('对照后', 3).attrs.onclick();
  assert.deepEqual(h.navigations[0], { report: h.oldAfter, target: { fileId: 'file-old-after', line: 3 } });
  h.click('下一个变化块');
  assert.match(text(panel()), /变化块 2 \/ 2/); assert.match(text(panel()), /对照前 28–34 行 · 对照后 29–35 行/);
  line('对照前', 31).attrs.onclick(); line('对照后', 32).attrs.onclick();
  assert.deepEqual(h.navigations.slice(1).map(nav => [nav.report.snapshotId, nav.target.line]), [['before', 31], ['old-after', 32]]);
  h.select('文件差异类型', 'added'); await h.view.refresh(h.latest);
  assert.match(text(panel()), /变化块 2 \/ 2/); assert.match(text(panel()), /old-after/);
  h.select('跳转变化块', '1'); assert.match(text(panel()), /变化块 1 \/ 2/);
  h.select('跳转变化块', '99'); assert.match(text(panel()), /变化块 1 \/ 2/);
  h.select('对照后快照', 'latest'); assert.equal(panel(), undefined, 'old line diff is cleared with the pair');
});

test('large change blocks paginate without losing later lines or fabricating an empty-side line number', async () => {
  const h = await harness({ prepare: value => { value.files[0].text = value.snapshotId === 'before' ? '' : Array.from({ length: 165 }, (_, n) => `new ${n + 1}\n`).join(''); } }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work; h.click('内容修改 example / file.js');
  const panel = () => find(h.tree(), node => node.attrs['aria-label'] === '逐行源码差异');
  assert.match(text(panel()), /新增 165 行 · 删除 0 行/);
  assert.match(text(panel()), /当前块显示 1–80 \/ 165/); assert.doesNotMatch(text(panel()), /new 81/);
  assert.equal(find(panel(), node => node.attrs['aria-label'] === '阅读对照前第 1 行'), undefined);
  h.click('下一页差异行'); assert.match(text(panel()), /当前块显示 81–160 \/ 165/);
  h.click('下一页差异行'); assert.match(text(panel()), /当前块显示 161–165 \/ 165/);
  find(panel(), node => node.attrs['aria-label'] === '阅读对照后第 165 行').attrs.onclick();
  assert.deepEqual(h.navigations[0].target, { fileId: 'file-old-after', line: 165 }); assert.equal(h.navigations[0].report, h.oldAfter);
  h.click('上一页差异行'); assert.match(text(panel()), /当前块显示 81–160 \/ 165/);
});

test('calculation fallback labels unknown edits and does not color an unchanged interior line as removed', async () => {
  const h = await harness({ prepare: value => {
    const lines = Array.from({ length: 1000 }, (_, n) => `${value.snapshotId} ${n}\n`); lines[10] = 'unchanged interior\n'; value.files[0].text = lines.join('');
  } }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work; h.click('内容修改 example / file.js');
  assert.match(text(h.tree()), /逐行差异未生成：差异回溯空间超过上限/);
  assert.match(text(h.tree()), /仅变化范围片段/); assert.match(text(h.tree()), /unchanged interior/);
  assert.equal(find(h.tree(), node => /diff-added|diff-removed/.test(node.attrs.class || '')), undefined);
  assert.equal(find(h.tree(), node => node.attrs['aria-label'] === '增删行对照'), undefined);
  assert.equal(find(h.tree(), node => node.tag === 'button' && text(node) === '查询此变化块影响'), undefined);
  find(h.tree(), node => node.attrs['aria-label'] === '阅读对照前范围片段第 11 行').attrs.onclick();
  assert.deepEqual(h.navigations[0].target, { fileId: 'file-before', line: 11 });
});

test('captured empty additions and deletions retain absence and never invent a changed line', async () => {
  for (const missing of ['before', 'old-after']) {
    const h = await harness({ prepare: value => { if (value.snapshotId !== missing) value.files.push({ id: `empty-${value.snapshotId}`, projectId: 'p', path: 'empty.js', hash: 'empty', text: '' }); } }), request = deferred(); h.pending.set('old-after', request);
    const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
    h.click(`${missing === 'before' ? '捕获新增' : '捕获删除'} example / empty.js`);
    assert.match(text(h.tree()), /没有增删行；空文件的捕获新增或删除仍记录/);
    assert.match(text(h.tree()), /此侧未捕获该路径/);
    assert.equal(find(h.tree(), node => node.attrs['aria-label'] === '增删行对照'), undefined);
    assert.equal(find(h.tree(), node => node.tag === 'button' && text(node) === '查询此变化块影响'), undefined);
  }
});

test('line ending changes and clipped untrusted text stay visible as plain text with exact line links', async () => {
  const payload = '<img src=x onerror=alert(1)>', h = await harness({ prepare: value => {
    value.files[0].text = value.snapshotId === 'before' ? `same\r\n${payload}${'x'.repeat(1100)}\n` : `same\n${payload}${'y'.repeat(1100)}`;
  } }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work; h.click('内容修改 example / file.js');
  const panel = find(h.tree(), node => node.attrs['aria-label'] === '逐行源码差异');
  assert.match(text(panel), /新增 2 行 · 删除 2 行/); assert.match(text(panel), /CRLF/); assert.match(text(panel), /无行尾换行/);
  assert.ok(text(panel).includes(payload)); assert.match(text(panel), /此行已截短/);
  assert.equal(find(panel, node => node.tag === 'img' || node.attrs.innerHTML), undefined);
  find(panel, node => node.attrs['aria-label'] === '阅读对照后第 2 行').attrs.onclick();
  assert.deepEqual(h.navigations[0].target, { fileId: 'file-old-after', line: 2 });
});

test('export uses the accepted pair and all results beyond filters and pagination after current publication changes', async () => {
  const h = await harness({ prepare: summaryReport, yieldSummary: async () => {} }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
  assert.doesNotMatch(text(h.tree()), /导出影响数据 JSON/);
  await h.click('汇总全部变更影响');
  assert.doesNotMatch(text(h.tree()), /场景 11|步骤 0-6/);
  h.select('文件差异类型', 'added'); h.select('差异文件工程', 'ui'); h.select('汇总结果工程', 'p');
  await h.view.refresh(h.latest);
  h.click('导出影响数据 JSON');
  const json = JSON.parse(h.downloads[0].text);
  assert.equal(json.impact.afterSnapshotId, 'old-after');
  assert.equal(json.comparison.files.length, 7);
  assert.equal(json.impact.after.scenarios.length, 12);
  assert.equal(json.impact.after.scenarios[0].steps.length, 7);
  assert.equal(json.impact.after.scenarios[0].steps[0].contributions.length, 7);
  assert.ok(json.snapshots.after.files.some(file => file.projectId === 'p'));
  h.click('导出影响报告 HTML');
  assert.match(h.downloads[1].text, /场景 11/); assert.match(h.downloads[1].text, /步骤 0-6/);
  assert.match(h.downloads[1].text, /source-6.js/); assert.match(text(h.tree()), /已发起 HTML 下载/);
  h.select('对照后快照', 'latest');
  assert.doesNotMatch(text(h.tree()), /导出影响数据 JSON|已发起 HTML 下载/);
});

test('stale export actions cannot download cancelled or loading summaries, and download failures preserve results', async () => {
  let gate, fail = false;
  const files = [], h = await harness({ prepare: summaryReport, yieldSummary: () => gate?.promise ?? Promise.resolve(), downloadFile: file => { if (fail) throw new Error('download unavailable'); files.push(file); } });
  const request = deferred(); h.pending.set('old-after', request); const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
  await h.click('汇总全部变更影响');
  const action = find(h.tree(), node => node.tag === 'button' && text(node) === '导出影响数据 JSON').attrs.onclick;
  gate = deferred(); const running = h.click('汇总全部变更影响'); action(); assert.equal(files.length, 0);
  h.click('取消汇总'); action(); assert.equal(files.length, 0);
  const pending = gate; gate = null; pending.resolve(); await running;
  assert.doesNotMatch(text(h.tree()), /导出影响数据 JSON/);
  await h.click('汇总全部变更影响'); fail = true; h.click('导出影响数据 JSON');
  assert.match(text(h.tree()), /导出失败：download unavailable/); assert.match(text(h.tree()), /已找到 12 个场景/);
  fail = false; h.click('导出影响数据 JSON'); assert.equal(files.length, 1); assert.doesNotMatch(text(h.tree()), /导出失败/);
});

test('export preserves unqueried file status and supports an empty comparison without declaring no impact', async () => {
  for (const changed of [true, false]) {
    const h = await harness({ yieldSummary: async () => {}, prepare: value => {
      value.files = Array.from({ length: 101 }, (_, n) => ({ id: `${value.snapshotId}/${n}`, projectId: 'p', path: `${String(n).padStart(3, '0')}.js`, text: changed ? value.snapshotId : 'same' }));
    } }), request = deferred(); h.pending.set('old-after', request);
    const work = h.click('开始对照'); request.resolve(h.oldAfter); await work;
    const button = find(h.tree(), node => node.tag === 'button' && text(node) === '汇总全部变更影响'); assert.equal(button.attrs.disabled, false);
    await h.click('汇总全部变更影响'); h.click('导出影响数据 JSON');
    const data = JSON.parse(h.downloads[0].text);
    assert.equal(data.impact.after.summary.unqueriedFiles, changed ? 1 : 0);
    if (changed) assert.equal(data.impact.after.files.at(-1).stepCount, null);
    assert.equal(data.impact.coverage.complete, false);
    assert.equal(data.impact.fileCount, changed ? 101 : 0);
  }
});

function lineImpactReport(value) {
  const fileId = value.files[0].id, lines = Array.from({ length: 40 }, (_, n) => `stable ${n + 1}\n`);
  for (const line of [3, 6, 31]) lines[line - 1] = `${value.snapshotId} ${line}\n`;
  value.files[0].text = lines.join('');
  value.projects.push({ id: 'ui', name: 'frontend', root: '/frontend' });
  value.files.push({ id: 'consumer', projectId: 'ui', path: 'screen.js', text: 'consumer\n', hash: 'stable' });
  value.nodes = [3, 4, 6, 31].map(line => ({ id: `node-${line}`, fileId, projectId: 'p', kind: 'function', label: `${value.snapshotId} fact ${line}`, line, endLine: line }));
  value.nodes.push({ id: 'consumer', fileId: 'consumer', projectId: 'ui', kind: 'call', label: `${value.snapshotId} caller`, line: 1, endLine: 1 });
  value.edges = [{ id: 'candidate', from: 'consumer', to: 'node-3', kind: 'calls', resolution: 'candidate', condition: 'enabled' }];
  value.scenarios = [
    { id: 'changed', title: '改动场景', projectId: 'p', steps: [{ id: 'changed-step', label: `${value.snapshotId} 改动步骤`, nodeIds: ['node-3', 'node-6'], trace: [], truncated: true }] },
    { id: 'gap', title: '未改动间隔', projectId: 'p', steps: [{ id: 'gap-step', label: '间隔步骤', nodeIds: ['node-4'], trace: [] }] },
    { id: 'remote', title: '其他变化块', projectId: 'p', steps: [{ id: 'remote-step', label: '远处步骤', nodeIds: ['node-31'], trace: [] }] },
    { id: 'caller', title: '调用场景', projectId: 'ui', steps: [{ id: 'caller-step', label: `${value.snapshotId} 调用步骤`, nodeIds: ['consumer'], trace: [{ nodeId: 'consumer', conditions: ['ready'], binding: 'limit=20' }] }] }
  ];
}
async function startLineComparison(prepare = lineImpactReport) {
  const h = await harness({ prepare, yieldSummary: async () => {} }), request = deferred(); h.pending.set('old-after', request);
  const work = h.click('开始对照'); request.resolve(h.oldAfter); await work; h.click('内容修改 example / file.js');
  return h;
}
const linePanel = (h, side) => find(h.tree(), node => node.attrs['aria-label'] === `${side}变化行影响`);

test('changed hunk queries only exact edits, deduplicates steps, preserves side proof and leaves file export scope intact', async () => {
  const h = await startLineComparison();
  h.click('查询此变化块影响');
  for (const side of ['对照前', '对照后']) {
    const panel = linePanel(h, side);
    assert.match(text(panel), /查询第 3、6 行 · 共 2 行 · 2 个起点事实/);
    assert.match(text(panel), /已找到 2 个场景 · 2 个步骤/);
    assert.doesNotMatch(text(panel), /间隔步骤|远处步骤/);
    assert.match(text(panel), /原分析步骤截断/); assert.match(text(panel), /经候选连接/);
    assert.match(text(panel), /enabled/); assert.match(text(panel), /limit=20/);
    assert.match(text(panel), /覆盖所选第 3 行/); assert.match(text(panel), /frontend \/ screen.js:1/);
  }
  h.click('阅读对照前变化行关联步骤：before 改动步骤 · 改动场景');
  h.click('阅读对照后变化行关联步骤：old-after 改动步骤 · 改动场景');
  const proof = find(linePanel(h, '对照后'), node => node.tag === 'button' && text(node) === 'old-after fact 3'); proof.attrs.onclick();
  assert.deepEqual(h.navigations.map(nav => [nav.report.snapshotId, nav.target]), [['before', { scenarioId: 'changed', stepId: 'changed-step' }], ['old-after', { scenarioId: 'changed', stepId: 'changed-step' }], ['old-after', { nodeId: 'node-3' }]]);
  h.select('文件差异类型', 'added'); h.select('差异文件工程', 'ui'); await h.view.refresh(h.latest);
  assert.match(text(linePanel(h, '对照后')), /old-after/); assert.match(text(linePanel(h, '对照后')), /已找到 2 个场景/);
  await h.click('汇总全部变更影响'); h.click('导出影响数据 JSON');
  assert.equal(JSON.parse(h.downloads[0].text).impact.after.summary.scenarioCount, 4, 'line selection does not replace the full file summary');
});

test('single changed line queries one side and detached controls cannot restore results after changing hunk, file or pair', async () => {
  const h = await startLineComparison();
  const action = find(h.tree(), node => node.attrs['aria-label'] === '查询对照后第 3 行影响').attrs.onclick;
  assert.equal(find(h.tree(), node => node.attrs['aria-label'] === '查询对照后第 4 行影响'), undefined, 'equal context has no changed-line action');
  action();
  assert.match(text(linePanel(h, '对照后')), /查询第 3 行 · 共 1 行/);
  assert.match(text(linePanel(h, '对照前')), /此侧未查询/); assert.doesNotMatch(text(linePanel(h, '对照前')), /已找到/);
  h.click('清除变化行查询'); assert.equal(linePanel(h, '对照后'), undefined);
  action(); h.click('下一个变化块'); action(); assert.equal(linePanel(h, '对照后'), undefined);
  h.click('查询此变化块影响'); assert.match(text(linePanel(h, '对照后')), /查询第 31 行/);
  h.click('内容修改 example / file.js'); action(); assert.equal(linePanel(h, '对照后'), undefined, 'reselected file has a new diff identity');
  const replaced = find(h.tree(), node => node.tag === 'button' && text(node) === '查询此变化块影响').attrs.onclick;
  h.select('对照后快照', 'latest'); replaced(); assert.equal(linePanel(h, '对照后'), undefined);
  const request = deferred(); h.pending.set('latest', request); const work = h.click('开始对照'); request.resolve(h.latest); await work;
  h.click('内容修改 example / file.js'); replaced(); assert.equal(linePanel(h, '对照后'), undefined);
  h.click('查询此变化块影响'); assert.match(text(linePanel(h, '对照后')), /latest 改动步骤/);
});

test('whole hunk queries include edits beyond the visible page and distinguish no edited lines from an absent side', async () => {
  const h = await startLineComparison(value => {
    value.files[0].text = value.snapshotId === 'before' ? 'kept\n' : 'kept\n' + Array.from({ length: 165 }, (_, n) => `inserted ${n + 2}\n`).join('');
    value.nodes = [{ id: 'context', projectId: 'p', fileId: value.files[0].id, kind: 'function', label: 'context', line: 1, endLine: 1 }];
    value.scenarios = [{ id: 'context', projectId: 'p', title: 'context scene', steps: [{ id: 'context', label: 'context step', nodeIds: ['context'], trace: [] }] }];
    if (value.snapshotId !== 'before') {
      value.nodes.push({ id: 'late', projectId: 'p', fileId: value.files[0].id, kind: 'function', label: 'late fact', line: 166, endLine: 166 });
      value.scenarios.push({ id: 'late', projectId: 'p', title: 'late scene', steps: Array.from({ length: 12 }, (_, n) => ({ id: `late-${n}`, label: `late step ${n}`, nodeIds: ['late'], trace: [] })) });
    }
  });
  assert.equal(find(h.tree(), node => node.attrs['aria-label'] === '查询对照后第 166 行影响'), undefined);
  h.click('查询此变化块影响');
  assert.match(text(linePanel(h, '对照前')), /该侧没有增删行/); assert.doesNotMatch(text(linePanel(h, '对照前')), /context step|已找到/);
  assert.match(text(linePanel(h, '对照后')), /查询第 2–166 行 · 共 165 行/); assert.match(text(linePanel(h, '对照后')), /已找到 1 个场景 · 12 个步骤/);
  assert.match(text(linePanel(h, '对照后')), /展示 10 \/ 12/);
  h.click('再显示对照后变化行关联步骤'); assert.match(text(linePanel(h, '对照后')), /展示 12 \/ 12/);
  h.click('下一页差异行'); assert.match(text(linePanel(h, '对照后')), /查询第 2–166 行/);
  for (const missing of ['before', 'old-after']) {
    const absent = await harness({ prepare: value => { if (value.snapshotId !== missing) value.files.push({ id: `added-${value.snapshotId}`, projectId: 'p', path: 'added.js', text: 'unmodeled\n' }); } });
    const request = deferred(); absent.pending.set('old-after', request); const work = absent.click('开始对照'); request.resolve(absent.oldAfter); await work;
    absent.click(`${missing === 'before' ? '捕获新增' : '捕获删除'} example / added.js`); absent.click('查询此变化块影响');
    assert.match(text(linePanel(absent, missing === 'before' ? '对照前' : '对照后')), /此侧未捕获/);
    assert.match(text(linePanel(absent, missing === 'before' ? '对照后' : '对照前')), /没有覆盖到已记录事实/);
  }
});

test('changed line query truncation is explicit and is not confused with empty modeled steps', async () => {
  const h = await startLineComparison(value => {
    value.nodes = Array.from({ length: 6001 }, (_, n) => ({ id: `fact-${n}`, fileId: value.files[0].id, projectId: 'p', kind: 'call', label: `fact ${n}`, line: 1, endLine: 1 }));
  });
  h.click('查询此变化块影响');
  assert.match(text(linePanel(h, '对照后')), /变化行查询截断：states/);
  assert.match(text(linePanel(h, '对照后')), /6001 个起点事实/);
  assert.match(text(linePanel(h, '对照后')), /未找到已记录的关联步骤/);
  assert.doesNotMatch(text(linePanel(h, '对照后')), /没有覆盖到已记录事实/);
});
