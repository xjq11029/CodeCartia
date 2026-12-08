import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createImpactIndex, queryImpact, IMPACT_BUDGET, IMPACT_LINE_LIMIT } from '../packages/query/impact.mjs';
import { diffSourceLines } from '../packages/query/source-diff.mjs';
import { analyze } from '../packages/analyzer/index.mjs';

function fixture() {
  const fact = (id, line, endLine = line, kind = 'function', meta = {}) => ({ id, label: id, fileId: 'source', projectId: 'core', kind, line, endLine, meta });
  const scene = (id, nodeIds) => ({ id, projectId: 'ui', steps: [{ id, nodeIds, trace: [{ nodeId: 'caller', conditions: ['enabled'], binding: 'value=42' }] }] });
  return { snapshotId: 'fixed', files: [{ id: 'source', text: 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight\r\n' }],
    nodes: [fact('left', 2), fact('right', 6, 6, 'assignment', { contextId: 'a' }), fact('gap', 4), fact('module', 1, 8, 'module'), fact('page', 1, 8, 'page'), { ...fact('caller', 1), fileId: 'ui', projectId: 'ui' }],
    edges: [{ id: 'a-edge', from: 'caller', to: 'right', kind: 'context-call', contextId: 'a', resolution: 'candidate', condition: 'candidate guard' },
      { id: 'b-edge', from: 'caller', to: 'right', kind: 'context-call', contextId: 'b', resolution: 'static' }],
    scenarios: [scene('a', ['caller']), scene('b', ['caller']), scene('direct', ['left']), scene('unrelated', ['gap'])] };
}
const run = (report, lines, budget) => queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'lines', fileId: 'source', lines } }, budget);

test('exact line unions exclude gaps and lexical containers while preserving candidate and callback context proof', () => {
  const report = fixture(), original = JSON.stringify(report), lines = [6, 2, 6];
  const result = run(report, lines);
  assert.deepEqual(result.target.lines, [2, 6]); assert.deepEqual(lines, [6, 2, 6]);
  assert.equal(result.seedCount, 2); assert.deepEqual(result.steps.map(step => step.scenarioId), ['a', 'direct']);
  assert.equal(result.dependentFiles.length, 0);
  const reason = result.steps[0].reasons[0];
  assert.deepEqual(reason.nodeIds, ['caller', 'right']); assert.equal(reason.contextId, 'a'); assert.equal(reason.candidate, true);
  assert.deepEqual(reason.conditions, ['candidate guard']); assert.equal(reason.occurrences[0].binding, 'value=42');
  assert.equal(JSON.stringify(report), original);
  lines.push(4); assert.deepEqual(result.target.lines, [2, 6]);
  assert.deepEqual(run({ ...report, nodes: [...report.nodes].reverse(), edges: [...report.edges].reverse(), scenarios: [...report.scenarios].reverse() }, [2, 6]), result);
});

test('line unions keep enclosing function scope, deduplicate steps and consume one shared traversal budget', () => {
  const report = fixture();
  report.nodes.push({ id: 'outer', fileId: 'source', kind: 'function', line: 1, endLine: 7 });
  report.scenarios.push({ id: 'outer-scene', steps: [{ id: 'outer-step', nodeIds: ['outer', 'left'], trace: [], truncated: true }] });
  const result = run(report, [2, 6]);
  assert.equal(result.steps.filter(step => step.scenarioId === 'outer-scene').length, 1);
  assert.equal(result.coverage.analysisTruncatedSteps, 1);
  assert.ok(result.steps.some(step => step.scenarioId === 'outer-scene'));
  const limited = run(report, [2, 6], { ...IMPACT_BUDGET, states: 1 });
  assert.equal(limited.seedCount, 3); assert.equal(limited.queryExecution.usage.states, 1);
  assert.equal(limited.queryExecution.complete, false); assert.deepEqual(limited.queryExecution.stoppedBy, ['states']);
  assert.equal(limited.coverage.complete, false);
});

test('unmodeled lines stay empty and invalid selections cannot include a phantom trailing line or escape a snapshot', () => {
  const report = fixture(), empty = run(report, [8]);
  assert.equal(empty.seedCount, 0); assert.deepEqual(empty.steps, []); assert.equal(empty.coverage.complete, false);
  for (const lines of [[], null, Array(2), [0], [-1], [1.5], ['2'], [9], [Infinity], Array(IMPACT_LINE_LIMIT + 1).fill(2)]) {
    assert.throws(() => run(report, lines), { code: 'INVALID_IMPACT_QUERY' });
  }
  assert.throws(() => run({ ...report, files: [{ id: 'source', text: '' }] }, [1]), { code: 'INVALID_IMPACT_QUERY' });
  assert.throws(() => queryImpact(createImpactIndex(report), { snapshotId: 'another', target: { kind: 'lines', fileId: 'source', lines: [2] } }), { code: 'IMPACT_SNAPSHOT_MISMATCH' });
  assert.throws(() => queryImpact(createImpactIndex(report), { snapshotId: 'fixed', target: { kind: 'lines', fileId: 'missing', lines: [2] } }), { code: 'IMPACT_TARGET_NOT_FOUND' });
});

test('real analyzer and exact diff connect changed function lines to the correct route without including context-only functions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-change-lines-'));
  try {
    await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"express":"4"}}');
    await fs.writeFile(path.join(root, 'routes.js'), "import express from 'express';\nimport { selected, untouched } from './logic.js';\nconst router = express.Router();\nrouter.get('/selected', (req, res) => res.send(selected()));\nrouter.get('/untouched', (req, res) => res.send(untouched()));\nthrow new Error('never execute');\n");
    const source = value => `export function selected() {\n  return '${value}';\n}\nexport function untouched() { return 'same'; }\n`;
    await fs.writeFile(path.join(root, 'logic.js'), source('before'));
    const before = await analyze({ projects: [root] });
    await fs.writeFile(path.join(root, 'logic.js'), source('after'));
    const after = await analyze({ projects: [root] });
    const files = [before, after].map(report => report.files.find(file => file.path === 'logic.js'));
    const diff = diffSourceLines(...files); assert.equal(diff.hunks.length, 1);
    for (const [i, side] of ['before', 'after'].entries()) {
      const report = [before, after][i], lines = diff.hunks[0].rows.filter(row => row.kind === 'change' && row[side]).map(row => row[side].line);
      assert.deepEqual(lines, [2]);
      const result = queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'lines', fileId: files[i].id, lines } });
      const names = result.steps.map(hit => report.scenarios.find(scene => scene.id === hit.scenarioId).title);
      assert.ok(names.length > 0); assert.ok(names.every(name => name.includes('/selected')), JSON.stringify(names));
      assert.equal(result.snapshotId, report.snapshotId); assert.equal(result.queryExecution.complete, true);
    }
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-change-lines-'));
    await fs.rm(root, { recursive: true, force: true });
  }
});
