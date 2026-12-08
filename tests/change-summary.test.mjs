import test from 'node:test';
import assert from 'node:assert/strict';
import { createImpactIndex } from '../packages/query/impact.mjs';
import { compareSnapshots, querySnapshotImpactSummary, SNAPSHOT_IMPACT_BUDGET } from '../packages/query/snapshot-diff.mjs';

function fixture(id) {
  const paths = ['a.js', 'b.js', 'empty.js', id === 'before' ? 'removed.js' : 'added.js', 'screen.js'];
  const files = paths.map(path => ({ id: `${id}/${path}`, path, projectId: path === 'screen.js' ? 'ui' : 'core', text: path === 'screen.js' ? 'unchanged consumer' : id }));
  const node = (name, path, kind = 'function', meta = {}) => ({ id: `${id}/${name}`, label: name, kind, meta, projectId: path === 'screen.js' ? 'ui' : 'core', fileId: `${id}/${path}`, line: 1, endLine: 1 });
  const edge = (name, target, contextId, resolution = 'static') => ({ id: name, from: `${id}/consumer`, to: `${id}/${target}`, kind: 'context-call', contextId, resolution, condition: `guard:${name}` });
  const scene = (sceneId, stepId) => ({ id: sceneId, title: '同名场景', projectId: 'ui', steps: [{ id: stepId, label: stepId, nodeIds: [`${id}/consumer`], truncated: stepId === 'save', trace: [{ nodeId: `${id}/consumer`, conditions: [`condition:${stepId}`], binding: stepId }] }] });
  return { schemaVersion: 'codecartia-preview/1', snapshotId: id, origin: 'static', comparisonScope: { analyzerVersion: 'test/1' },
    projects: [{ id: 'core', name: 'core', root: '/core' }, { id: 'ui', name: 'ui', root: '/ui' }], files,
    nodes: [node('a', 'a.js'), node('b', 'b.js'), node('consumer', 'screen.js'), node('import', 'screen.js', 'import', { targetFileId: `${id}/empty.js` })],
    edges: [edge('a-save', 'a', 'save'), edge('b-save', 'b', 'save', 'candidate'), edge('a-preview', 'a', 'preview')],
    scenarios: [scene('flow', 'save'), scene('other', 'preview'), scene('unrelated', 'unrelated-step')] };
}
const setup = () => { const before = fixture('before'), after = fixture('after'); return { before, after, comparison: compareSnapshots(before, after) }; };
const run = (value, options = {}) => querySnapshotImpactSummary(createImpactIndex(value.before), createImpactIndex(value.after), value.comparison, { yieldControl: async () => {}, ...options });

test('summary deduplicates scenarios and steps per side while retaining each file, candidate and context-specific proof', async () => {
  const input = setup(), saved = JSON.stringify(input), result = await run(input);
  assert.equal(result.fileCount, 5);
  assert.equal(result.coverage.complete, false);
  for (const side of ['before', 'after']) {
    const value = result[side];
    assert.equal(value.snapshotId, side);
    assert.deepEqual(value.summary, { scenarioCount: 2, stepCount: 2, capturedFiles: 4, queriedFiles: 4, completedFiles: 4, partialFiles: 0, unqueriedFiles: 0, absentFiles: 1, analysisTruncatedSteps: 1 });
    assert.deepEqual(value.scenarios.map(group => group.scenarioId), ['flow', 'other'], 'same titles must not merge distinct scenarios or include another context');
    const contributions = value.scenarios[0].steps[0].contributions;
    assert.deepEqual(contributions.map(file => file.fileId), [`${side}/a.js`, `${side}/b.js`]);
    assert.deepEqual(contributions[0].reasons[0].nodeIds, [`${side}/consumer`, `${side}/a`]);
    assert.equal(contributions[0].reasons[0].contextId, 'save');
    assert.equal(contributions[1].reasons[0].candidate, true);
    assert.deepEqual(contributions[1].reasons[0].conditions, ['guard:b-save']);
    assert.equal(contributions[1].reasons[0].occurrences[0].binding, 'save');
    assert.equal(value.files.find(row => row.fileId === `${side}/empty.js`).stepCount, 0, 'imports do not invent affected steps');
    assert.equal(value.files.find(row => row.status === 'absent').stepCount, null);
    assert.equal(value.queryExecution.complete, true);
  }
  assert.equal(JSON.stringify(input), saved);
  input.before.nodes.reverse(); input.before.edges.reverse(); input.before.scenarios.reverse(); input.after.nodes.reverse(); input.after.edges.reverse(); input.comparison.files.reverse();
  assert.deepEqual(await run(input), result, 'enumeration and report order cannot alter proofs or budget scheduling');
});

test('summary keeps absent, empty, partial and unqueried files distinct and shares budgets across files', async () => {
  const input = setup();
  const limited = await run(input, { budget: { ...SNAPSHOT_IMPACT_BUDGET, files: 1 } });
  for (const side of ['before', 'after']) {
    assert.equal(limited[side].summary.queriedFiles, 1);
    assert.equal(limited[side].summary.unqueriedFiles, 3);
    assert.equal(limited[side].summary.absentFiles, 1);
    assert.deepEqual(limited[side].queryExecution.stoppedBy, ['files']);
    assert.ok(limited[side].files.filter(row => row.status === 'not-queried').every(row => row.stepCount === null));
  }
  for (const dimension of ['states', 'edges', 'matches', 'depth']) {
    const value = setup();
    // Add a two-hop chain so that depth=1 is also exhausted.
    for (const r of [value.before, value.after]) {
      r.nodes.push({ ...r.nodes[2], id: `${r.snapshotId}/outer` });
      r.edges.push({ id: 'outer-edge', from: `${r.snapshotId}/outer`, to: `${r.snapshotId}/consumer`, kind: 'calls' });
    }
    const result = await run(value, { budget: { ...SNAPSHOT_IMPACT_BUDGET, [dimension]: 1 } });
    for (const side of ['before', 'after']) {
      assert.equal(result[side].queryExecution.complete, false, dimension);
      assert.ok(result[side].queryExecution.stoppedBy.includes(dimension), dimension);
      assert.ok(result[side].summary.partialFiles > 0, dimension);
      if (dimension !== 'depth') assert.ok(result[side].queryExecution.usage[dimension] <= 1, dimension);
    }
  }
});

test('per-file truncation remains explicit even when the overall summary budget has room', async () => {
  const input = setup();
  for (const r of [input.before, input.after]) {
    for (let n = 0; n < 6050; n++) r.nodes.push({ ...r.nodes[0], id: `bulk-${n}` });
  }
  const result = await run(input);
  assert.equal(result.after.summary.unqueriedFiles, 0);
  assert.equal(result.after.summary.partialFiles, 1);
  assert.equal(result.after.queryExecution.complete, false);
  assert.ok(result.after.queryExecution.usage.states < SNAPSHOT_IMPACT_BUDGET.states);
  assert.equal(result.after.files.find(row => row.fileId === 'after/a.js').queryExecution.budget.states, 6000);
});

test('summary rejects mismatched and invalid references before work, including files beyond the budget', async () => {
  const input = setup();
  await assert.rejects(querySnapshotImpactSummary(createImpactIndex(input.after), createImpactIndex(input.before), input.comparison), { code: 'IMPACT_SNAPSHOT_MISMATCH' });
  for (const value of [0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(run(input, { budget: { ...SNAPSHOT_IMPACT_BUDGET, files: value } }), { code: 'INVALID_IMPACT_QUERY' });
  const corrupted = structuredClone(input); corrupted.comparison.files.at(-1).before.fileId = 'not-in-snapshot';
  await assert.rejects(run(corrupted, { budget: { ...SNAPSHOT_IMPACT_BUDGET, files: 1 } }), { code: 'IMPACT_SNAPSHOT_MISMATCH' });
  const duplicate = structuredClone(input); duplicate.comparison.files.push(duplicate.comparison.files[0]);
  await assert.rejects(run(duplicate), { code: 'INVALID_SNAPSHOT_COMPARISON' });
});

test('summary cancellation yields between queries and never returns a completed result', async () => {
  const controller = new AbortController(), progress = [];
  await assert.rejects(run(setup(), { signal: controller.signal, onProgress: value => progress.push(value), yieldControl: async () => { if (progress.length) controller.abort(); } }), { name: 'AbortError' });
  assert.equal(progress.length, 1);
  await assert.rejects(run(setup(), { signal: controller.signal }), { name: 'AbortError' });
});

test('no textual changes leaves coverage incomplete; unknown legacy analysis scope is preserved', async () => {
  const input = setup(); delete input.before.comparisonScope;
  input.after.files = structuredClone(input.before.files);
  input.comparison = compareSnapshots(input.before, input.after);
  const result = await run(input);
  assert.equal(result.fileCount, 0);
  assert.equal(result.coverage.scope, 'unknown'); assert.equal(result.coverage.complete, false);
  assert.equal(result.after.summary.stepCount, 0); assert.equal(result.after.queryExecution.complete, true);
});
