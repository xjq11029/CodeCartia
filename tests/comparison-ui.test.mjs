import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

// Exercise the real view controller with deferred transport and a small render tree.
const source = (await fs.readFile(new URL('../apps/web/comparison.js', import.meta.url), 'utf8'))
  .replace("'/snapshot-diff.mjs'", JSON.stringify(new URL('../packages/query/snapshot-diff.mjs', import.meta.url).href))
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

async function harness() {
  const before = report('before'), oldAfter = report('old-after'), latest = report('latest'), pending = new Map(), navigations = [];
  let tree;
  const view = createComparisonView({ el: element, button: (label, action, cls, attrs) => element('button', { ...attrs, onclick: action }, label),
    badge: label => element('badge', {}, label), title: (...items) => element('title', {}, items), section: (...items) => element('section', {}, items), empty: (...items) => element('empty', {}, items),
    fetchJSON: async url => url === '/api/snapshots' ? { currentSnapshotId: 'latest', snapshots: [latest, oldAfter, before].map(r => ({ ...r, fileCount: 1 })) } : pending.get(new URL(url, 'http://localhost').searchParams.get('snapshotId')).promise,
    normalizeReport: value => value, render: () => tree = view.view(before), navigate: (r, target) => navigations.push({ report: r, target }) });
  await view.refresh(before);
  const select = (label, value) => { const control = find(tree, node => node.attrs['aria-label'] === label); assert.ok(control); control.attrs.onchange({ target: { value } }); };
  const click = label => { const control = find(tree, node => node.tag === 'button' && text(node) === label); assert.ok(control, label); return control.attrs.onclick(); };
  select('对照前快照', 'before'); select('对照后快照', 'old-after');
  return { before, oldAfter, latest, pending, navigations, view, select, click, tree: () => tree };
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
