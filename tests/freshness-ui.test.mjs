import test from 'node:test';
import assert from 'node:assert/strict';
import { createFreshnessView } from '../apps/web/freshness.js';

const element = (tag, attrs = {}, ...children) => {
  const node = { tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) };
  // DOM append coerces non-nodes: flag accidental false/null output in render code.
  node.append = (...items) => { assert.ok(items.every(item => item && typeof item === 'object')); node.children.push(...items); };
  return node;
};
const text = item => typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
const find = (tree, predicate) => typeof tree === 'object' && (predicate(tree) ? tree : tree.children.map(child => find(child, predicate)).find(Boolean));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const report = snapshotId => ({ snapshotId, projects: [{ id: 'p', name: '<script>unsafe</script>' }] });
const result = snapshotId => ({ snapshotId, startedAt: '2026-12-08T01:00:00Z', checkedAt: '2026-12-08T01:00:01Z', scope: 'matched', status: 'changed',
  files: Array.from({ length: 35 }, (_, n) => ({ projectId: 'p', path: `<img>${n}.js`, fileId: n ? `file-${n}` : null, status: n ? 'modified' : 'added', reason: null, snapshotHash: 'old', diskHash: 'new' })),
  summary: { added: 1, modified: 34, deleted: 0, unchanged: 0, unknown: 0 }, issues: [], limitations: ['limited'], checkExecution: { complete: true, stoppedBy: [], usage: { files: 35, entries: 35, bytes: 100 } } });

function harness() {
  let active = report('before'), pendingSnapshot = '', tree;
  const requests = [], navigations = [], comparisons = [];
  const view = createFreshnessView({ el: element, button: (label, action, cls, attrs) => element('button', { ...attrs, onclick: action }, label), badge: label => element('badge', {}, label),
    title: (...items) => element('title', {}, items), section: (...items) => element('section', {}, items), empty: (...items) => element('empty', {}, items),
    render, fetchJSON: (url, options) => { const pending = deferred(); requests.push({ ...pending, url, options }); return pending.promise; }, navigate: (r, target) => navigations.push({ report: r, target }),
    analyze: () => {}, compare: (r, id) => comparisons.push({ report: r, id }) });
  function render() { tree = view.view(active, { pendingSnapshot }); }
  function click(label) { const control = find(tree, node => node.tag === 'button' && text(node) === label); assert.ok(control, label); return control.attrs.onclick(); }
  render();
  return { view, requests, navigations, comparisons, click, tree: () => tree,
    activate(id) { active = report(id); view.activate(active); render(); }, publish(id) { pendingSnapshot = id; render(); },
    select(value) { find(tree, node => node.attrs['aria-label'] === '源码检查状态').attrs.onchange({ target: { value } }); } };
}

test('freshness rejects late results and errors after switching snapshots or cancelling', async () => {
  for (const fails of [false, true]) {
    const h = harness(), first = h.click('检查磁盘源码');
    assert.deepEqual(JSON.parse(h.requests[0].options.body), { snapshotId: 'before' });
    h.activate('after'); assert.equal(h.requests[0].options.signal.aborted, true);
    const second = h.click('检查磁盘源码'); h.requests[1].resolve(result('after')); await second;
    if (fails) h.requests[0].reject(new Error('stale failure')); else h.requests[0].resolve(result('before'));
    await first;
    assert.match(text(h.tree()), /检查基准：after/); assert.doesNotMatch(text(h.tree()), /before|stale failure/);
    const third = h.click('检查磁盘源码'); h.click('取消检查'); h.requests[2].resolve(result('after')); await third;
    assert.match(text(h.tree()), /检查已取消/); assert.doesNotMatch(text(h.tree()), /发现与快照不同/);
  }
});

test('freshness paginates safely, keeps published result pinned and navigates captured evidence only', async () => {
  const h = harness(), request = h.click('检查磁盘源码'); h.requests[0].resolve(result('before')); await request;
  assert.match(text(h.tree()), /显示 30 \/ 35/); assert.doesNotMatch(text(h.tree()), /<img>34.js/);
  h.click('再显示 30 个检查文件'); assert.match(text(h.tree()), /<img>34.js/);
  assert.equal(find(h.tree(), node => ['img', 'script'].includes(node.tag)), undefined);
  h.select('added'); assert.match(text(h.tree()), /需重新分析后查询/);
  assert.equal(find(h.tree(), node => node.tag === 'button' && text(node) === '阅读快照源码'), undefined);
  h.select('modified'); h.click('阅读快照源码'); h.click('查询快照中的潜在影响');
  assert.equal(h.navigations[0].report.snapshotId, 'before'); assert.equal(h.navigations[0].target.fileId, 'file-1');
  assert.equal(h.navigations[1].target.impactFileId, 'file-1');
  h.publish('latest'); assert.match(text(h.tree()), /检查基准：before/); assert.match(text(h.tree()), /发现与快照不同/);
  h.click('与当前发布快照对照'); assert.equal(h.comparisons[0].id, 'latest'); assert.equal(h.comparisons[0].report.snapshotId, 'before');
});

test('mismatched responses and partial/legacy scope never render an all-clear claim', async () => {
  const h = harness(), wrong = h.click('检查磁盘源码'); h.requests[0].resolve(result('elsewhere')); await wrong;
  assert.match(text(h.tree()), /检查结果与当前阅读快照不一致/); assert.doesNotMatch(text(h.tree()), /发现与快照不同/);
  const work = h.click('检查磁盘源码'), partial = result('before');
  partial.scope = 'unknown'; partial.status = 'unknown'; partial.checkExecution.complete = false; partial.checkExecution.stoppedBy = ['files'];
  h.requests[1].resolve(partial); await work;
  assert.match(text(h.tree()), /旧快照扫描规则版本未匹配/); assert.match(text(h.tree()), /未覆盖全部扫描范围/); assert.match(text(h.tree()), /文件数/);
  assert.doesNotMatch(text(h.tree()), /检查范围内未发现变化/);
});
