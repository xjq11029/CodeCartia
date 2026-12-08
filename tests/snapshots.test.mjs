import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createSnapshotStore } from '../packages/snapshots/store.mjs';
import { compareSnapshots, querySnapshotFileImpact, querySnapshotImpactSummary, sourceChangePreview } from '../packages/query/snapshot-diff.mjs';
import { createImpactIndex } from '../packages/query/impact.mjs';
import { createReaderServer } from '../apps/server/index.mjs';
import { analyze } from '../packages/analyzer/index.mjs';

function report(id, files = []) {
  return { schemaVersion: 'codecartia-preview/1', snapshotId: id, origin: 'static', createdAt: `2026-12-07T0${id === 'old' ? 1 : 2}:00:00Z`,
    comparisonScope: { analyzerVersion: 'test/1', entries: [], connections: [], apiPrefix: '' },
    projects: [{ id: 'p', name: 'example', root: '/registered/example' }],
    files: files.map(([name, text]) => ({ id: `${id}/${name}`, projectId: 'p', path: name, text, hash: `hash-${text}` })),
    nodes: [], edges: [], scenarios: [], integrations: [], diagnostics: [], connections: [], coverage: { complete: false, limitations: [] } };
}

test('snapshot comparison enumerates both manifests without pairing facts or treating regenerated IDs as changes', () => {
  const before = report('old', [['same.js', 'same'], ['change.js', 'before'], ['gone.js', 'old']]);
  const after = report('new', [['added.js', 'new'], ['change.js', 'after'], ['same.js', 'same']]);
  after.files.find(f => f.path === 'change.js').hash = before.files.find(f => f.path === 'change.js').hash;
  const saved = JSON.stringify([before, after]);
  const result = compareSnapshots(before, after);
  assert.deepEqual(result.summary, { added: 1, removed: 1, modified: 1, unchanged: 1 });
  assert.deepEqual(result.files.map(f => [f.path, f.kind]), [['added.js', 'added'], ['change.js', 'modified'], ['gone.js', 'removed']]);
  assert.equal(result.files[0].before, null);
  assert.equal(result.files[0].after.snapshotId, 'new');
  assert.equal(result.files[2].after, null);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.scope, 'matched');
  assert.equal(JSON.stringify([before, after]), saved);
  const reordered = structuredClone(after); reordered.files.reverse();
  assert.deepEqual(compareSnapshots(before, reordered), result);
  const identical = report('again', [['same.js', 'same'], ['change.js', 'before'], ['gone.js', 'old']]);
  assert.equal(compareSnapshots(before, identical).files.length, 0);
  const renamed = report('rename', [['renamed.js', 'old']]);
  assert.deepEqual(compareSnapshots(report('base', [['gone.js', 'old']]), renamed).summary, { added: 1, removed: 1, modified: 0, unchanged: 0 });
});

test('comparison rejects incompatible workspaces, schemas, scopes and duplicate file identities; legacy scope stays unknown', () => {
  const before = report('old', [['one.js', 'old']]), after = report('new', [['one.js', 'new']]);
  for (const mutate of [r => r.projects[0].root = '/elsewhere/example', r => r.schemaVersion = 'other', r => r.origin = 'manual', r => r.comparisonScope.entries = ['page.vue'], r => r.projects.push({ id: 'q', root: '/other', name: 'other' }), r => r.comparisonScope.analyzerVersion = 'test/2']) {
    const changed = structuredClone(after); mutate(changed);
    assert.throws(() => compareSnapshots(before, changed), { code: 'IMPACT_CONTEXT_MISMATCH' });
  }
  assert.throws(() => compareSnapshots(before, before), { code: 'INVALID_SNAPSHOT_COMPARISON' });
  const duplicate = structuredClone(after); duplicate.files.push({ ...duplicate.files[0], id: 'another-id' });
  assert.throws(() => compareSnapshots(before, duplicate), { code: 'INVALID_SNAPSHOT' });
  delete before.comparisonScope;
  assert.equal(compareSnapshots(before, after).coverage.scope, 'unknown');
});

test('file impact stays on its own snapshot, including newly captured consumers and explicit budgets', () => {
  const before = report('old', [['source.js', 'old']]), after = report('new', [['source.js', 'new'], ['consumer.js', 'consume']]);
  const node = (r, id, name, kind = 'function') => ({ id, fileId: r.files.find(f => f.path === name).id, projectId: 'p', kind, label: id, line: 1, endLine: 1 });
  const scene = (id, ids) => ({ id, projectId: 'p', title: id, steps: [{ id: `step-${id}`, nodeIds: ids, trace: [], truncated: false }] });
  before.nodes.push(node(before, 'old-fact', 'source.js'));
  before.scenarios.push(scene('old-scene', ['old-fact']));
  after.nodes.push(node(after, 'new-fact', 'source.js'), node(after, 'consumer', 'consumer.js'));
  after.edges.push({ id: 'new-edge', from: 'consumer', to: 'new-fact', kind: 'calls', resolution: 'candidate' });
  after.scenarios.push(scene('new-scene', ['consumer']));
  const left = createImpactIndex(before), right = createImpactIndex(after), diff = compareSnapshots(before, after), key = diff.files.find(f => f.path === 'source.js').key;
  const result = querySnapshotFileImpact(left, right, diff, key);
  assert.deepEqual(result.before.steps.map(s => s.scenarioId), ['old-scene']);
  assert.deepEqual(result.after.steps.map(s => s.scenarioId), ['new-scene']);
  assert.equal(result.after.steps[0].reasons[0].candidate, true);
  assert.deepEqual(result.after.steps[0].reasons[0].nodeIds, ['consumer', 'new-fact']);
  assert.equal(result.before.snapshotId, 'old'); assert.equal(result.after.snapshotId, 'new');
  const added = querySnapshotFileImpact(left, right, diff, diff.files.find(f => f.kind === 'added').key);
  assert.equal(added.before, null); assert.equal(added.after.steps[0].scenarioId, 'new-scene');
  const limited = querySnapshotFileImpact(left, right, diff, key, { states: 1, edges: 1, matches: 1, depth: 1 });
  assert.equal(limited.after.queryExecution.complete, false);
  assert.throws(() => querySnapshotFileImpact(right, left, diff, key), { code: 'IMPACT_SNAPSHOT_MISMATCH' });
  assert.throws(() => querySnapshotFileImpact(left, right, diff, 'unregistered'), { code: 'IMPACT_TARGET_NOT_FOUND' });
});

test('source excerpts preserve side coordinates, pure insertion/deletion, CRLF changes and bounded output', () => {
  const preview = sourceChangePreview({ text: 'a\nb\nc' }, { text: 'a\ninserted\nb\nc' });
  assert.equal(preview.before.changedStartLine, 2); assert.equal(preview.before.changedEndLine, 1);
  assert.equal(preview.after.changedStartLine, 2); assert.equal(preview.after.changedEndLine, 2);
  const deletion = sourceChangePreview({ text: 'a\nb' }, null);
  assert.equal(deletion.after, null); assert.equal(deletion.before.changedEndLine, 2);
  const crlf = sourceChangePreview({ text: 'a\r\nb' }, { text: 'a\nb' });
  assert.equal(crlf.before.changedEndLine, 1); assert.equal(crlf.before.lines[0], 'a\r');
  const large = sourceChangePreview(null, { text: Array.from({ length: 100 }, (_, i) => String(i)).join('\n') });
  assert.equal(large.after.lines.length, 40); assert.equal(large.after.omittedLines, 60);
  assert.throws(() => sourceChangePreview(null, { text: '' }, 0));
});

test('snapshot storage archives replaced reports, reopens them and rejects mutable IDs, arbitrary IDs and write collisions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-snapshots-'));
  try {
    const target = path.join(root, 'report.json'), store = createSnapshotStore(target), old = report('old', [['one.js', 'old']]), next = report('new', [['one.js', 'new']]);
    await store.save(old); assert.deepEqual(await store.list(), []);
    await store.save(next);
    const reopened = createSnapshotStore(target);
    assert.deepEqual(await reopened.get('old'), old);
    assert.equal((await reopened.list()).length, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), next);
    assert.equal(await reopened.get('../report.json'), null);
    await assert.rejects(reopened.save({ ...old, files: [] }), /不能覆盖/);
    await assert.rejects(reopened.save({ ...next, files: [] }), /不能覆盖/);
    await fs.writeFile(`${target}.lock`, 'held');
    await assert.rejects(reopened.save(report('third')), /写入锁/);
    assert.equal(JSON.parse(await fs.readFile(target, 'utf8')).snapshotId, 'new');
    await fs.unlink(`${target}.lock`);
    await fs.writeFile(path.join(`${target}.snapshots`, 'index.json'), 'invalid');
    await assert.rejects(reopened.save(report('third')));
    assert.equal(JSON.parse(await fs.readFile(target, 'utf8')).snapshotId, 'new');
    await assert.rejects(fs.stat(`${target}.lock`), { code: 'ENOENT' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

async function waitIdle(base) {
  for (let i = 0; i < 100; i++) { const status = await (await fetch(`${base}/api/status`)).json(); if (!status.running) return status; await delay(10); }
  throw new Error('analysis did not finish');
}

test('reader exposes registered historical snapshots and publishes only after successful saving', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-history-api-'));
  let reader;
  try {
    const store = createSnapshotStore(path.join(root, 'report.json')), before = report('old'), after = report('new');
    const foreign = report('foreign'); foreign.projects[0].root = '/not-registered';
    await store.save(foreign); await store.save(before);
    let failSaving = false, resolveAnalysis;
    reader = await createReaderServer({ report: before, options: { port: 0 }, snapshotStore: store,
      analyze: () => new Promise(resolve => { resolveAnalysis = resolve; }), saveReport: async value => { if (failSaving) throw new Error('disk unavailable'); await store.save(value); } });
    const base = `http://127.0.0.1:${reader.port}`;
    const start = () => fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal((await start()).status, 202);
    assert.equal((await start()).status, 409);
    assert.equal((await (await fetch(`${base}/api/report`)).json()).snapshotId, 'old');
    assert.equal((await fetch(`${base}/api/report?snapshotId=new`)).status, 404);
    resolveAnalysis(after); assert.equal((await waitIdle(base)).snapshotId, 'new');
    assert.equal((await (await fetch(`${base}/api/report?snapshotId=old`)).json()).snapshotId, 'old');
    const listing = await (await fetch(`${base}/api/snapshots`)).json();
    assert.equal(listing.currentSnapshotId, 'new'); assert.deepEqual(new Set(listing.snapshots.map(s => s.snapshotId)), new Set(['old', 'new']));
    assert.equal((await fetch(`${base}/api/report?snapshotId=foreign`)).status, 404);
    assert.equal((await fetch(`${base}/api/report?snapshotId=..%2Freport.json`)).status, 404);
    assert.equal((await fetch(`${base}/api/report?snapshotId=`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?snapshotId=old&snapshotId=new`)).status, 400);
    assert.equal((await fetch(`${base}/api/snapshots`, { headers: { Origin: 'https://elsewhere.example' } })).status, 403);
    for (const asset of ['comparison.js', 'snapshot-diff.mjs', 'source-diff.mjs', 'impact-export.mjs']) assert.equal((await fetch(`${base}/${asset}`)).status, 200);
    failSaving = true; assert.equal((await start()).status, 202); resolveAnalysis(report('failed'));
    assert.match((await waitIdle(base)).error, /disk unavailable/);
    assert.equal((await (await fetch(`${base}/api/report`)).json()).snapshotId, 'new');
    assert.equal((await fetch(`${base}/api/report?snapshotId=failed`)).status, 404);
    await reader.close();
    reader = await createReaderServer({ report: after, options: { port: 0 }, snapshotStore: createSnapshotStore(path.join(root, 'report.json')), analyze: async () => after });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${reader.port}/api/report?snapshotId=old`)).json(), before);
  } finally { if (reader) await reader.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('real analyzer comparison finds newly added route consumers and excludes nonsemantic port/output settings from scope', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-diff-input-'));
  try {
    await fs.writeFile(path.join(root, 'model.js'), `export function load(){ return 1; }`);
    const before = await analyze({ projects: [root], port: 0, out: 'old.json' });
    await fs.writeFile(path.join(root, 'model.js'), `export function load(){ return 2; }`);
    await fs.writeFile(path.join(root, 'routes.js'), `import express from 'express'; import {load} from './model.js'; const router=express.Router(); router.get('/new', (req,res)=>res.send(load())); throw new Error('DO NOT EXECUTE');`);
    const after = await analyze({ projects: [root], port: 5000, out: 'new.json' });
    const diff = compareSnapshots(before, after);
    assert.deepEqual(diff.files.map(f => [f.path, f.kind]), [['model.js', 'modified'], ['routes.js', 'added']]);
    const result = querySnapshotFileImpact(createImpactIndex(before), createImpactIndex(after), diff, diff.files[0].key);
    assert.equal(result.before.steps.length, 0);
    assert.ok(result.after.steps.some(row => after.scenarios.find(s => s.id === row.scenarioId)?.title.includes('/new')));
    const summary = await querySnapshotImpactSummary(createImpactIndex(before), createImpactIndex(after), diff);
    assert.equal(summary.before.summary.stepCount, 0);
    const newRoute = summary.after.scenarios.find(row => after.scenarios.find(s => s.id === row.scenarioId)?.title.includes('/new'));
    assert.ok(newRoute);
    assert.deepEqual(newRoute.changeKeys.sort(), diff.files.map(row => row.key).sort());
    assert.ok(newRoute.steps.some(step => step.contributions.length === 2), 'both the modified model and added consumer contribute to one step');
    const changedScope = await analyze({ projects: [root], apiPrefix: '/changed' });
    assert.throws(() => compareSnapshots(after, changedScope), { code: 'IMPACT_CONTEXT_MISMATCH' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('overlapping request bodies cannot start concurrent analysis or publish competing snapshots', async () => {
  let finish, calls = 0;
  const reader = await createReaderServer({ report: report('old'), options: { port: 0 }, analyze: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  const base = `http://127.0.0.1:${reader.port}`;
  try {
    const received = new Promise(resolve => reader.server.once('request', resolve));
    let slow;
    const response = new Promise((resolve, reject) => {
      slow = http.request(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode); });
      slow.on('error', reject); slow.flushHeaders();
    });
    await received;
    assert.equal((await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 202);
    slow.end('{}'); assert.equal(await response, 409); assert.equal(calls, 1);
    finish(report('new')); assert.equal((await waitIdle(base)).snapshotId, 'new');
  } finally { if (finish) finish(report('new')); await reader.close(); }
});
