import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseReaderLocation, serializeReaderLocation, resolveReaderLocation, createLocationLoader } from '../apps/web/location.js';
import { createReaderServer } from '../apps/server/index.mjs';
import { createSnapshotStore } from '../packages/snapshots/store.mjs';

function report(snapshotId = 'old') {
  return { snapshotId, schemaVersion: 'codecartia-preview/1', origin: 'static', createdAt: '2026-12-08T01:00:00Z',
    projects: [{ id: 'p', root: '/example', name: 'example' }],
    files: [{ id: 'source/中文?#&=+%', projectId: 'p', path: 'logic.js', hash: snapshotId, text: `// ${snapshotId}\r\nwork();\nlast` }, { id: 'empty', projectId: 'p', path: 'empty.js', text: '' }],
    nodes: [{ id: 'shared', fileId: 'source/中文?#&=+%', projectId: 'p', label: 'same function', kind: 'function', line: 2, endLine: 3 }],
    edges: [], scenarios: ['create', 'edit'].map(id => ({ id, title: id, projectId: 'p', fileId: 'source/中文?#&=+%', entryIds: ['shared'], steps: [{ id: `${id}:save`, nodeIds: ['shared'] }] })), diagnostics: [] };
}
const source = { snapshotId: 'old', view: 'technical', fileId: 'source/中文?#&=+%', line: 2, endLine: 3 };
const parse = value => parseReaderLocation(serializeReaderLocation(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test('locations encode exact snapshot/file IDs and restore captured line ranges without mutating reports', () => {
  const original = report(), saved = JSON.stringify(original), location = parse(source);
  assert.deepEqual(location, source);
  const { selection } = resolveReaderLocation(original, location);
  assert.deepEqual(selection, { view: 'technical', scenario: '', step: '', node: '', file: source.fileId, line: 2, endLine: 3 });
  assert.equal(JSON.stringify(original), saved);
  const special = { snapshotId: '时间 空格/?#&=+%', view: 'overview' };
  assert.deepEqual(parse(special), special);
  assert.deepEqual(resolveReaderLocation(original, parse({ snapshotId: 'old', view: 'technical', fileId: 'empty' })).selection.file, 'empty');
});

test('step locations preserve the selected scene even when facts are shared; independent facts have no arbitrary scene', () => {
  const original = report();
  for (const id of ['create', 'edit']) {
    const result = resolveReaderLocation(original, parse({ snapshotId: 'old', view: 'code', scenarioId: id, stepId: `${id}:save` }));
    assert.equal(result.selection.scenario, id); assert.equal(result.selection.step, `${id}:save`); assert.equal(result.selection.node, 'shared');
  }
  assert.throws(() => resolveReaderLocation(original, parse({ snapshotId: 'old', view: 'code', scenarioId: 'create', stepId: 'edit:save' })), /场景步骤/);
  const { selection } = resolveReaderLocation(original, parse({ snapshotId: 'old', view: 'technical', nodeId: 'shared' }));
  assert.equal(selection.scenario, ''); assert.equal(selection.step, ''); assert.equal(selection.node, 'shared'); assert.equal(selection.line, 2);
});

test('scenario links open the primary user operation when initialization is recorded first', () => {
  const original = report();
  original.scenarios[0].primaryStepId = 'create:save';
  original.scenarios[0].steps.push({ id: 'create:save', nodeIds: ['shared'] });
  const { selection } = resolveReaderLocation(original, parse({ snapshotId: 'old', view: 'scenarios', scenarioId: 'create' }));
  assert.equal(selection.step, 'create:save');
});

test('ambiguous or malformed link parameters cannot silently fall back to a current/default target', () => {
  const invalid = [
    '?snapshotId=old&snapshotId=new', '?snapshotId=old&file=a&file=b', '?snapshotId=', '?snapshotId=old&view=impact', '?file=a',
    '?snapshotId=old&step=x', '?snapshotId=old&line=2', '?snapshotId=old&endLine=2', '?snapshotId=old&file=x&node=y',
    '?snapshotId=old&view=code', '?snapshotId=old&scene=create', '?snapshotId=old&view=code&scene=create&node=shared',
    '?snapshotId=old&view=technical&file=x&line=2&endLine=1', '?snapshotId=old&view=technical&file=x&endLine=2',
    '?snapshotId=old&scene=%00', '?snapshotId=old&root=C:/secret', '?scene=create&scene=edit', '?snapshotId=' + 'x'.repeat(201), '?' + 'x'.repeat(8192)
  ];
  for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', '01', '1e2', '9007199254740992']) invalid.push(`?snapshotId=old&view=technical&file=x&line=${value}`);
  for (const value of invalid) assert.throws(() => parseReaderLocation(value), /阅读定位无效/, value);
  assert.equal(parseReaderLocation(''), null);
});

test('missing, duplicate, corrupt and wrong-snapshot references fail before selecting any evidence', () => {
  const original = report();
  for (const value of [{ ...source, snapshotId: 'new' }, { ...source, fileId: 'missing' }, { ...source, endLine: 4 },
    { snapshotId: 'old', view: 'technical', nodeId: 'missing' }, { snapshotId: 'old', view: 'scenarios', scenarioId: 'missing' }]) assert.throws(() => resolveReaderLocation(original, value), /阅读定位无效/);
  for (const collection of ['files', 'nodes', 'scenarios']) {
    const copy = structuredClone(original); copy[collection].push(copy[collection][0]);
    const target = collection === 'files' ? source : collection === 'nodes' ? { snapshotId: 'old', view: 'technical', nodeId: 'shared' } : { snapshotId: 'old', view: 'code', scenarioId: 'create' };
    assert.throws(() => resolveReaderLocation(copy, target), /唯一定位/);
  }
  const corrupt = structuredClone(original); corrupt.nodes[0].endLine = 100;
  assert.throws(() => resolveReaderLocation(corrupt, { snapshotId: 'old', view: 'technical', nodeId: 'shared' }), /源码行范围/);
  corrupt.nodes[0].fileId = 'missing';
  assert.throws(() => resolveReaderLocation(corrupt, { snapshotId: 'old', view: 'technical', nodeId: 'shared' }), /捕获文件/);
});

test('legacy scene bookmarks are explicitly unpinned and can be replaced with a validated snapshot link', () => {
  const legacy = parseReaderLocation('?scene=edit'), resolved = resolveReaderLocation(report(), legacy);
  assert.match(resolved.notice, /未绑定快照/); assert.equal(resolved.selection.scenario, 'edit');
  assert.deepEqual(parse(resolved.location), { snapshotId: 'old', view: 'scenarios', scenarioId: 'edit' });
  assert.throws(() => resolveReaderLocation(report(), parseReaderLocation('?scene=missing')), /场景/);
});

function loaderHarness(fetchJSON) {
  const accepted = [], errors = [], starts = [], finishes = [];
  const loader = createLocationLoader({ fetchJSON, normalizeReport: value => value.report || value,
    start: () => starts.push(true), accept: (...args) => accepted.push(args), reject: error => errors.push(error.message), finish: () => finishes.push(true) });
  return { loader, accepted, errors, starts, finishes };
}

test('switching links rejects stale successes and errors even when transport ignores cancellation', async () => {
  for (const fail of [false, true]) {
    const requests = [];
    const h = loaderHarness((url, options) => { const pending = deferred(); requests.push({ url, options, ...pending }); return pending.promise; });
    const old = h.loader.load(source), next = h.loader.load({ snapshotId: 'new', view: 'overview' });
    assert.equal(requests[0].options.signal.aborted, true);
    requests[1].resolve(report('new')); await next;
    if (fail) requests[0].reject(new Error('old failure')); else requests[0].resolve(report());
    await old;
    assert.deepEqual(h.accepted.map(([r]) => r.snapshotId), ['new']); assert.deepEqual(h.errors, []); assert.equal(h.finishes.length, 1);
    const cancelled = h.loader.load(source); h.loader.cancel(); requests[2].resolve(report()); await cancelled;
    assert.equal(h.accepted.length, 1); assert.equal(h.finishes.length, 1);
  }
});

test('invalid address and failed exact reads never fetch current as an implicit retry', async () => {
  const requests = [], h = loaderHarness(async url => { requests.push(url); throw new Error('snapshot missing'); });
  await h.loader.load(() => parseReaderLocation('?snapshotId=old&line=0'));
  assert.equal(requests.length, 0);
  await h.loader.load(source);
  assert.deepEqual(requests, ['/api/report?snapshotId=old']); assert.equal(h.accepted.length, 0); assert.match(h.errors.at(-1), /snapshot missing/);
  const mismatch = loaderHarness(async () => report('new')); await mismatch.loader.load(source);
  assert.equal(mismatch.accepted.length, 0); assert.match(mismatch.errors[0], /快照不一致/);
});

test('real HTTP and reopened history restore old source after publication, while absent/corrupt snapshots stay errors', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-location-'));
  const reportPath = path.join(root, 'report.json'); let reader;
  try {
    const store = createSnapshotStore(reportPath);
    await store.save(report('old')); await store.save(report('new'));
    reader = await createReaderServer({ report: report('new'), options: { port: 0 }, analyze: async () => { throw new Error('must not analyze'); }, snapshotStore: createSnapshotStore(reportPath) });
    const base = `http://127.0.0.1:${reader.port}`, requests = [];
    const h = loaderHarness(async (url, options) => {
      requests.push(url); const response = await fetch(base + url, options), data = await response.json();
      if (!response.ok) throw new Error(data.error); return data;
    });
    await h.loader.load(parse(source));
    assert.equal(h.accepted[0][0].files[0].text, '// old\r\nwork();\nlast'); assert.equal(h.accepted[0][1].selection.line, 2);
    await h.loader.load({ snapshotId: '../unknown', view: 'overview' });
    assert.equal(h.accepted.length, 1); assert.match(h.errors.at(-1), /没有该快照/);
    const archive = (await fs.readdir(`${reportPath}.snapshots`)).find(file => file !== 'index.json');
    await fs.writeFile(path.join(`${reportPath}.snapshots`, archive), '{ corrupt');
    await h.loader.load(parse(source)); assert.equal(h.accepted.length, 1); assert.match(h.errors.at(-1), /无法读取/);
    assert.ok(requests.every(url => url.startsWith('/api/report?snapshotId=')));
    const asset = await fetch(`${base}/location.js`); assert.equal(asset.status, 200); assert.match(asset.headers.get('content-type'), /javascript/);
    const page = await fetch(base + serializeReaderLocation(source)); assert.equal(page.status, 200); assert.match(await page.text(), /app.js/);
    await h.loader.load(null); assert.equal(h.accepted.at(-1)[0].snapshotId, 'new', 'current is loaded only when explicitly requested');
  } finally { await reader?.close(); await fs.rm(root, { recursive: true, force: true }); }
});
