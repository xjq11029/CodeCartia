import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { analyze } from '../packages/analyzer/index.mjs';
import { checkSourceFreshness, FRESHNESS_BUDGET } from '../packages/analyzer/freshness.mjs';
import { createReaderServer } from '../apps/server/index.mjs';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-freshness-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project'); await fs.mkdir(root);
  const write = async (relative, text) => { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
  await write('keep.js', 'export const keep = 1;\r\n');
  await write('edit.ts', 'export const edit = 1;\n');
  await write('nested/remove.vue', '<template><p>hello</p></template>');
  await write('package.json', '{"private":true}');
  const options = { projects: [root], port: 0 };
  const report = await analyze(options), roots = report.projects.map(project => project.root);
  return { base, root, write, options, report, roots, check: options => checkSourceFreshness(report, { roots, ...options }) };
}

test('freshness compares exact captured text, discovers scoped inputs and never mutates the report', async t => {
  const f = await fixture(t), original = JSON.stringify(f.report);
  const initial = await f.check();
  assert.equal(initial.status, 'unchanged'); assert.equal(initial.scope, 'matched'); assert.equal(initial.checkExecution.complete, true);
  assert.deepEqual(initial.summary, { added: 0, modified: 0, deleted: 0, unchanged: 4, unknown: 0 });
  await fs.utimes(path.join(f.root, 'keep.js'), new Date(), new Date());
  await f.write('edit.ts', 'export const edit = 2;\n');
  await fs.unlink(path.join(f.root, 'nested/remove.vue'));
  await f.write('src/added.js', 'throw new Error("NEVER EXECUTE");');
  await f.write('bin/worker', '#!/usr/bin/env node\nconsole.log(1)');
  for (const name of ['node_modules/dep.js', '.secret.js', '.env', 'public/ignored.js', 'dist/ignored.js', 'notes.txt', 'script.py']) await f.write(name, 'not scanned');
  const result = await f.check();
  assert.equal(result.status, 'changed'); assert.equal(result.checkExecution.complete, true);
  assert.deepEqual(result.summary, { added: 2, modified: 1, deleted: 1, unchanged: 2, unknown: 0 });
  const rows = new Map(result.files.map(row => [row.path, row]));
  assert.equal(rows.get('keep.js').status, 'unchanged', 'timestamps are not content');
  assert.equal(rows.get('nested/remove.vue').status, 'deleted');
  assert.equal(rows.get('src/added.js').fileId, null);
  assert.notEqual(rows.get('edit.ts').snapshotHash, rows.get('edit.ts').diskHash);
  assert.ok(result.files.every(row => !('text' in row)), 'new disk text must not become evidence');
  assert.equal(JSON.stringify(f.report), original);
  await f.write('keep.js', 'export const keep = 1;\n');
  assert.equal((await f.check()).files.find(row => row.path === 'keep.js').status, 'modified', 'CRLF changes are detected');
});

test('file budgets, binary content, changed types and missing roots remain unknown', async t => {
  const f = await fixture(t);
  await f.write('keep.js', Buffer.alloc(1024 * 1024 + 1, 65));
  await f.write('edit.ts', Buffer.from([65, 0, 66]));
  await fs.unlink(path.join(f.root, 'nested/remove.vue')); await fs.mkdir(path.join(f.root, 'nested/remove.vue'));
  const partial = await f.check();
  assert.equal(partial.status, 'unknown'); assert.equal(partial.checkExecution.complete, false);
  assert.equal(partial.summary.unknown, 3); assert.equal(partial.summary.deleted, 0);
  assert.match(partial.files.find(row => row.path === 'keep.js').reason, /1 MiB/);
  await fs.rename(f.root, path.join(f.base, 'moved'));
  const absent = await f.check();
  assert.equal(absent.summary.deleted, 0); assert.equal(absent.summary.unknown, 4); assert.equal(absent.status, 'unknown');
});

test('traversal budgets share work and do not turn unvisited files into deletions', async t => {
  const f = await fixture(t);
  for (const [name, value] of [['files', 1], ['entries', 1], ['bytes', 1], ['depth', 1]]) {
    if (name === 'depth') await f.write('a/b/c/deep.js', 'deep');
    const result = await f.check({ budget: { [name]: value } });
    assert.equal(result.checkExecution.complete, false, name); assert.ok(result.checkExecution.stoppedBy.includes(name), name);
    assert.equal(result.summary.deleted, 0, name);
    if (name !== 'depth') assert.ok(result.summary.unknown > 0, name);
    if (name !== 'depth') assert.ok(result.checkExecution.usage[name] <= value, name);
  }
  await assert.rejects(f.check({ budget: { files: FRESHNESS_BUDGET.files + 1 } }), /预算/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.check({ signal: controller.signal }), { name: 'AbortError' });
});

test('root authorization and captured paths cannot escape registered scope', async t => {
  const f = await fixture(t), external = path.join(f.base, 'external'); await fs.mkdir(external);
  await fs.writeFile(path.join(external, 'secret.js'), 'PRIVATE OUTSIDE CONTENT');
  const malicious = structuredClone(f.report), project = malicious.projects[0];
  malicious.files.push({ id: 'escape', projectId: project.id, path: '../external/secret.js', text: 'captured' },
    { id: 'absolute', projectId: project.id, path: path.join(external, 'secret.js'), text: 'captured' });
  const checked = await checkSourceFreshness(malicious, { roots: f.roots });
  for (const id of ['escape', 'absolute']) { const row = checked.files.find(row => row.fileId === id); assert.equal(row.status, 'unknown'); assert.equal(row.diskHash, null); }
  malicious.projects[0].root = external;
  await assert.rejects(checkSourceFreshness(malicious, { roots: f.roots }), /登记目录/);
  // Junctions work without symlink privilege on Windows; directories are never followed.
  await fs.rename(path.join(f.root, 'nested'), path.join(f.base, 'old-nested'));
  await fs.symlink(external, path.join(f.root, 'nested'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = await f.check();
  assert.equal(linked.files.find(row => row.path === 'nested/remove.vue').status, 'unknown');
  assert.ok(!linked.files.some(row => row.path.includes('secret')));
  await fs.rename(f.root, path.join(f.base, 'original-project'));
  await fs.symlink(external, f.root, process.platform === 'win32' ? 'junction' : 'dir');
  const movedRoot = await f.check();
  assert.equal(movedRoot.summary.unknown, 4); assert.equal(movedRoot.summary.deleted, 0);
});

test('older scan scope remains unknown even if all captured text matches', async t => {
  const f = await fixture(t); delete f.report.sourceScanVersion;
  const result = await f.check();
  assert.equal(result.scope, 'unknown'); assert.equal(result.status, 'unknown'); assert.equal(result.summary.unchanged, 4);
  assert.equal(result.checkExecution.complete, true, 'scan completion and historical scope are separate');
});

test('multiple projects share the scan budget and a replaced parent never becomes a deletion', async t => {
  const f = await fixture(t), other = path.join(f.base, 'other'); await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'keep.js'), 'export const keep = 99;');
  const report = await analyze({ projects: [f.root, other] }), roots = report.projects.map(project => project.root);
  await fs.rename(path.join(f.root, 'nested'), path.join(f.base, 'original-nested'));
  await fs.writeFile(path.join(f.root, 'nested'), 'now a regular file');
  const changedType = await checkSourceFreshness(report, { roots });
  assert.equal(changedType.summary.deleted, 0); assert.equal(changedType.summary.unknown, 1);
  assert.equal(changedType.files.filter(row => row.path === 'keep.js' && row.status === 'unchanged').length, 2);
  const limited = await checkSourceFreshness(report, { roots, budget: { files: 1 } });
  assert.equal(limited.checkExecution.usage.files, 1); assert.equal(limited.summary.deleted, 0);
  assert.ok(limited.files.some(row => row.projectId === report.projects[1].id && row.status === 'unknown'));
});

test('freshness API pins the requested historical snapshot and rejects paths, invalid input and foreign origins', async t => {
  const f = await fixture(t), reader = await createReaderServer({ report: f.report, options: f.options, analyze });
  t.after(() => reader.close());
  const base = `http://127.0.0.1:${reader.port}`;
  const post = (body, headers = {}) => fetch(`${base}/api/freshness`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert.equal((await post({ snapshotId: f.report.snapshotId }, { Origin: 'https://foreign.invalid' })).status, 403);
  for (const body of ['{', 'null', '[]', '{}', '{"snapshotId":12}', { snapshotId: f.report.snapshotId, path: f.root }]) assert.equal((await post(body)).status, 400);
  assert.equal((await post('x'.repeat(4097))).status, 413);
  assert.equal((await post({ snapshotId: '../../unknown' })).status, 404);
  assert.equal((await fetch(`${base}/api/freshness?snapshotId=x`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
  assert.equal((await fetch(`${base}/api/freshness`)).status, 404);
  await f.write('edit.ts', 'export const edit = 42;');
  assert.equal((await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 202);
  let status;
  for (let attempt = 0; attempt < 100; attempt++) { status = await (await fetch(`${base}/api/status`)).json(); if (!status.running) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.notEqual(status.snapshotId, f.report.snapshotId);
  const old = await (await post({ snapshotId: f.report.snapshotId })).json();
  assert.equal(old.snapshotId, f.report.snapshotId); assert.equal(old.summary.modified, 1);
  const current = await (await post({ snapshotId: status.snapshotId })).json();
  assert.equal(current.status, 'unchanged');
  assert.equal((await (await fetch(`${base}/api/report`)).json()).snapshotId, status.snapshotId, 'checks cannot publish reports');
  const module = await fetch(`${base}/freshness.js`); assert.equal(module.status, 200); assert.match(await module.text(), /createFreshnessView/);
});

test('freshness API serializes overlapping requests and releases cancelled checks', async t => {
  const f = await fixture(t), reader = await createReaderServer({ report: f.report, options: f.options, analyze });
  t.after(() => reader.close());
  const base = `http://127.0.0.1:${reader.port}`;
  const held = http.request(`${base}/api/freshness`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } });
  held.on('error', () => {}); t.after(() => held.destroy());
  const received = new Promise(resolve => reader.server.once('request', resolve));
  held.write('{'); await received;
  const post = () => fetch(`${base}/api/freshness`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snapshotId: f.report.snapshotId }) });
  assert.equal((await post()).status, 409);
  held.destroy();
  let response;
  for (let attempt = 0; attempt < 100; attempt++) { response = await post(); if (response.status !== 409) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(response.status, 200); assert.equal((await response.json()).status, 'unchanged');
});
