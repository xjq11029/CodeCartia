import test from 'node:test';
import assert from 'node:assert/strict';
import { createImpactIndex, queryImpact, IMPACT_BUDGET } from '../packages/query/impact.mjs';

function fixture() {
  const file = (id, projectId) => ({ id, path: id, projectId, hash: `hash-${id}`, text: Array(12).fill('// captured source').join('\n') });
  const node = (id, fileId, kind = 'function', meta = {}, line = 2, endLine = 6) => ({ id, label: id, kind, fileId, projectId: fileId === 'core.ts' ? 'core' : 'ui', line, endLine, meta, conditions: [] });
  const edge = (id, from, to, kind = 'calls', contextId, resolution = 'static', condition) => ({ id, from, to, kind, contextId, resolution, condition, label: id, evidence: [{ fileId: 'core.ts', line: 3, endLine: 3 }] });
  const scenario = (id, nodeIds, truncated = false) => ({ id, title: id, projectId: id === 'direct' ? 'core' : 'ui', fileId: id === 'direct' ? 'core.ts' : 'ui.vue', entryIds: [nodeIds[0]], steps: [{ id: `${id}:step`, label: id, nodeIds, trace: nodeIds.map(nodeId => ({ nodeId, conditions: [`condition:${id}`], binding: `binding:${id}` })), truncated }] });
  return {
    snapshotId: 'snapshot-one', projects: [{ id: 'ui', name: 'ui' }, { id: 'core', name: 'core' }],
    files: [file('ui.vue', 'ui'), file('adapter.ts', 'ui'), file('core.ts', 'core'), file('unused.ts', 'ui')],
    nodes: [node('entry-a', 'ui.vue'), node('entry-b', 'ui.vue'), node('shared-callsite', 'adapter.ts', 'call'), node('core-function', 'core.ts'), node('write', 'core.ts', 'storage', {}, 3, 3), node('module', 'core.ts', 'module', {}, 1, 12), node('unused', 'core.ts'), node('http-client', 'ui.vue', 'http-request'), node('endpoint', 'core.ts', 'route'),
      node('import-ui', 'ui.vue', 'import', { targetFileId: 'adapter.ts' }), node('import-adapter', 'adapter.ts', 'import', { targetFileId: 'core.ts' }), node('import-cycle', 'core.ts', 'import', { targetFileId: 'adapter.ts' })],
    edges: [edge('inner', 'core-function', 'write', 'contains'), edge('call-a', 'shared-callsite', 'core-function', 'context-call', 'a:step'), edge('entry-call-a', 'entry-a', 'shared-callsite', 'context-call', 'a:step'), edge('entry-call-b', 'entry-b', 'shared-callsite', 'context-call', 'b:step'),
      edge('lexical-function', 'module', 'core-function', 'contains'), edge('lexical-unused', 'module', 'unused', 'contains'), edge('handler', 'endpoint', 'core-function', 'handles'), edge('http', 'http-client', 'endpoint', 'http-match', undefined, 'candidate', 'deployment mapping requires verification')],
    scenarios: [scenario('a', ['entry-a', 'shared-callsite']), scenario('b', ['entry-b', 'shared-callsite']), scenario('direct', ['write'], true), scenario('request', ['http-client']), scenario('unrelated', ['unused'])]
  };
}
const run = (report, target, budget) => queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target }, budget);
const ids = result => result.steps.map(row => row.scenarioId).sort();

test('impact follows reverse dependencies without mixing shared callback contexts or lexical siblings', () => {
  const report = fixture(), before = JSON.stringify(report);
  const result = run(report, { kind: 'node', nodeId: 'write' });
  assert.deepEqual(ids(result), ['a', 'direct', 'request']);
  const a = result.steps.find(row => row.scenarioId === 'a');
  assert.deepEqual(a.reasons[0].edgeIds, ['call-a', 'inner']);
  assert.equal(a.reasons[0].contextId, 'a:step');
  assert.deepEqual(a.reasons[0].occurrences[0].conditions, ['condition:a']);
  assert.equal(a.reasons[0].occurrences[0].binding, 'binding:a');
  assert.ok(!result.dependencies.some(row => ['module', 'unused', 'entry-b'].includes(row.nodeId)));
  assert.equal(result.coverage.analysisTruncatedSteps, 1);
  assert.equal(result.queryExecution.complete, true);
  assert.equal(result.coverage.complete, false);
  assert.equal(JSON.stringify(report), before);
});

test('candidate paths remain candidate, including when another static path reaches the same fact', () => {
  const report = fixture();
  report.edges.push({ id: 'also-static', from: 'http-client', to: 'core-function', kind: 'calls', resolution: 'static', evidence: [] });
  const row = run(report, { kind: 'node', nodeId: 'write' }).steps.find(item => item.scenarioId === 'request');
  assert.deepEqual(new Set(row.reasons.map(reason => reason.kind)), new Set(['dependency', 'candidate-dependency']));
  const candidate = row.reasons.find(reason => reason.candidate);
  assert.deepEqual(candidate.nodeIds, ['http-client', 'endpoint', 'core-function', 'write']);
  assert.ok(candidate.conditions.includes('deployment mapping requires verification'));
});

test('shared symbols retain every applicable step while context-specific facts stay isolated', () => {
  const report = fixture();
  report.edges.push({ id: 'call-b', from: 'shared-callsite', to: 'core-function', kind: 'context-call', contextId: 'b:step', resolution: 'static', evidence: [] });
  assert.deepEqual(ids(run(report, { kind: 'node', nodeId: 'write' })), ['a', 'b', 'direct', 'request']);
  report.nodes.find(node => node.id === 'write').meta.contextId = 'a:step';
  assert.deepEqual(ids(run(report, { kind: 'node', nodeId: 'write' })), ['a']);
});

test('file imports are transitive and cycle-safe without inventing affected steps in importers', () => {
  const report = fixture();
  report.nodes.push({ id: 'unused-ui', label: 'unused-ui', fileId: 'ui.vue', projectId: 'ui', kind: 'function', line: 1, endLine: 1 });
  report.scenarios.find(row => row.id === 'unrelated').steps[0].nodeIds = ['unused-ui'];
  const result = run(report, { kind: 'file', fileId: 'core.ts' });
  assert.deepEqual(result.dependentFiles.map(item => item.fileId), ['adapter.ts', 'ui.vue']);
  assert.deepEqual(result.dependentFiles[1].path.map(link => link.nodeId), ['import-ui', 'import-adapter']);
  assert.ok(!ids(result).includes('unrelated'));
  assert.equal(result.queryExecution.complete, true);
});

test('line queries keep enclosing facts but blank/unmodeled lines never fall back to the entire file', () => {
  const report = fixture();
  assert.ok(ids(run(report, { kind: 'line', fileId: 'core.ts', line: 3 })).includes('direct'));
  const empty = run(report, { kind: 'line', fileId: 'core.ts', line: 12 });
  assert.equal(empty.seedCount, 0);
  assert.deepEqual(empty.steps, []);
  assert.equal(empty.coverage.complete, false);
  assert.equal(empty.changeKind, 'potentially-affected');
});

test('invalid targets and snapshot mismatches are rejected without changing selection scope', () => {
  const report = fixture(), index = createImpactIndex(report);
  const query = target => queryImpact(index, { snapshotId: report.snapshotId, target });
  for (const target of [{ kind: 'node', nodeId: 'missing' }, { kind: 'file', fileId: 'missing' }]) assert.throws(() => query(target), { code: 'IMPACT_TARGET_NOT_FOUND' });
  for (const target of [{ kind: 'line', fileId: 'core.ts', line: 0 }, { kind: 'line', fileId: 'core.ts', line: 13 }, { kind: 'line', fileId: 'core.ts', line: 1.5 }, { kind: 'all' }]) assert.throws(() => query(target), { code: 'INVALID_IMPACT_QUERY' });
  assert.throws(() => queryImpact(createImpactIndex({ ...report, snapshotId: 'snapshot-two' }), { snapshotId: 'snapshot-one', target: { kind: 'node', nodeId: 'write' } }), { code: 'IMPACT_SNAPSHOT_MISMATCH' });
});

test('cycles terminate, results are deterministic and every exhausted query budget is explicit', () => {
  const report = fixture();
  report.edges.push({ id: 'cycle', from: 'write', to: 'core-function', kind: 'calls', resolution: 'static' });
  const target = { kind: 'node', nodeId: 'write' }, full = run(report, target);
  assert.equal(full.queryExecution.complete, true);
  assert.deepEqual(run({ ...report, nodes: [...report.nodes].reverse(), edges: [...report.edges].reverse(), scenarios: [...report.scenarios].reverse() }, target), full);
  for (const key of ['states', 'edges', 'matches', 'depth']) {
    const partial = run(report, target, { ...IMPACT_BUDGET, [key]: 1 });
    assert.equal(partial.queryExecution.complete, false, key);
    assert.ok(partial.queryExecution.stoppedBy.includes(key), key);
    assert.equal(partial.coverage.complete, false);
  }
  const reordered = { ...report, scenarios: [...report.scenarios].reverse() };
  const limited = { ...IMPACT_BUDGET, matches: 1 }, shared = { kind: 'node', nodeId: 'shared-callsite' };
  assert.deepEqual(run(report, shared, limited), run(reordered, shared, limited), 'budgeted membership selection must not depend on scenario discovery order');
});

test('query traversal keeps cross-project intermediate evidence for later display filtering', () => {
  const report = fixture();
  report.nodes.find(node => node.id === 'shared-callsite').projectId = 'intermediate';
  const result = run(report, { kind: 'node', nodeId: 'write' });
  const displayed = result.steps.filter(row => row.projectId === 'ui');
  assert.deepEqual(displayed.map(row => row.scenarioId), ['a', 'request']);
  assert.ok(displayed.find(row => row.scenarioId === 'a').reasons.some(reason => reason.nodeIds.includes('shared-callsite') && reason.nodeIds.includes('write')));
});
