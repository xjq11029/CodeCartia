import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots, querySnapshotImpactSummary, SNAPSHOT_IMPACT_BUDGET } from '../packages/query/snapshot-diff.mjs';
import { createImpactIndex } from '../packages/query/impact.mjs';
import { createSnapshotImpactExport, serializeSnapshotImpactExport, IMPACT_EXPORT_LIMITS } from '../packages/query/impact-export.mjs';

const stamp = '2026-12-08T04:00:00.000Z';
const payload = '</pre><img src="https://example.invalid/x" onerror="alert(1)"><script>alert(2)</script>&"';
function report(id) {
  const file = (path, text, projectId = 'core') => ({ id: `${id}/${path}`, projectId, path, text, hash: `${id}:${path}` });
  const node = (key, path, projectId = 'core') => ({ id: key, kind: 'function', label: `${id} ${key} ${payload}`, projectId, fileId: `${id}/${path}`, line: 1, endLine: 2, conditions: [payload] });
  return { schemaVersion: 'codecartia-preview/1', snapshotId: id, createdAt: stamp, origin: 'static', comparisonScope: { analyzerVersion: 'fixture', entries: [], connections: [], apiPrefix: '' },
    projects: [{ id: 'core', name: `服务 ${payload}`, root: '/core', frameworks: {} }, { id: 'ui', name: '页面', root: '/ui', frameworks: {} }],
    files: [file('a.js', `${id}\r\n${payload}\n`), file('b.js', `${id}\nsecond`), file('screen.js', 'screen\nreturn\n', 'ui'), file('empty.js', id), file(id === 'before' ? 'removed.js' : 'added.js', id)],
    nodes: [node('source-a', 'a.js'), node('source-b', 'b.js'), node('consumer', 'screen.js', 'ui')],
    edges: [{ id: 'edge-a', from: 'consumer', to: 'source-a', kind: 'calls', label: 'call a', resolution: 'static', contextId: 'save', evidence: [{ fileId: `${id}/screen.js`, line: 2, endLine: 2 }] },
      { id: 'edge-b', from: 'consumer', to: 'source-b', kind: 'calls', label: payload, resolution: 'candidate', contextId: 'save', condition: 'enabled', evidence: [] }],
    scenarios: [{ id: 'scene', title: `相同场景标题 ${payload}`, projectId: 'ui', kind: 'interaction', steps: [
      { id: 'save', label: '保存', description: 'save items', trigger: 'click', conditions: ['ready'], notes: ['note'], nodeIds: ['consumer'], truncated: id === 'after', trace: [{ nodeId: 'consumer', binding: `status=${id}`, conditions: [`guard-${id}`], role: 'callback' }] }
    ] }], coverage: { complete: false, supported: ['fixture'], limitations: ['fixture scope only'], files: 5, durationMs: 1 }, diagnostics: [{ code: 'FIXTURE', message: payload }] };
}
async function fixture({ prepare = () => {}, budget = SNAPSHOT_IMPACT_BUDGET } = {}) {
  const before = report('before'), after = report('after'); prepare(before, after);
  const comparison = compareSnapshots(before, after), summary = await querySnapshotImpactSummary(createImpactIndex(before), createImpactIndex(after), comparison, { yieldControl: async () => {}, budget });
  return { before, after, comparison, summary };
}
const build = value => createSnapshotImpactExport(value.before, value.after, value.comparison, value.summary, { generatedAt: stamp });

test('portable export preserves full side-specific proof, labels, source coordinates and limits without mutating or aliasing inputs', async () => {
  const input = await fixture(), saved = JSON.stringify(input), data = build(input);
  assert.equal(JSON.stringify(input), saved);
  assert.deepEqual(data.impact, input.summary);
  assert.equal(data.comparison.files.length, 5);
  assert.equal(data.impact.before.summary.stepCount, 1);
  assert.equal(data.impact.after.summary.stepCount, 1);
  for (const side of ['before', 'after']) {
    const snapshot = data.snapshots[side], nodes = new Map(snapshot.nodes.map(node => [node.id, node]));
    assert.equal(snapshot.scenarios[0].id, 'scene');
    assert.ok(nodes.get('source-a').label.startsWith(side));
    assert.equal(nodes.get('source-a').excerpt.lines[0].ending, 'crlf');
    assert.equal(nodes.get('source-a').excerpt.lines[1].line, 2);
    assert.equal(nodes.get('source-a').excerpt.lines[1].text, payload);
    assert.equal(nodes.get('source-b').excerpt.lines[1].ending, 'none');
    const hit = data.impact[side].scenarios[0].steps[0];
    assert.equal(hit.contributions.length, 2);
    assert.ok(hit.contributions.some(row => row.reasons.some(reason => reason.candidate && reason.contextId === 'save' && reason.conditions.includes('enabled'))));
    assert.equal(hit.contributions[0].reasons[0].occurrences[0].binding, `status=${side}`);
    assert.deepEqual(snapshot.edges.find(edge => edge.id === 'edge-a').evidence[0].lines.map(line => [line.line, line.text]), [[2, 'return']]);
    assert.ok(snapshot.files.every(file => !('text' in file)));
  }
  const json = serializeSnapshotImpactExport(data, 'json');
  assert.deepEqual(JSON.parse(json.text), data);
  assert.equal(json.filename, 'codecartia-impact-before--after.json');
  input.after.nodes[0].label = 'mutated'; input.summary.after.scenarios[0].steps[0].contributions[0].reasons[0].conditions.push('mutated');
  assert.ok(!JSON.stringify(data).includes('mutated'));
  assert.deepEqual(build(await fixture()), data, 'fixed inputs and export time are deterministic');
});

test('portable export distinguishes absent, unqueried, zero matches and truncated queries including legacy scope', async () => {
  for (const budget of [SNAPSHOT_IMPACT_BUDGET, { ...SNAPSHOT_IMPACT_BUDGET, files: 1 }, { ...SNAPSHOT_IMPACT_BUDGET, states: 1 }]) {
    const input = await fixture({ prepare: before => { delete before.comparisonScope; }, budget }), data = build(input), html = serializeSnapshotImpactExport(data, 'html').text;
    assert.equal(data.comparison.coverage.scope, 'unknown');
    assert.equal(data.snapshots.before.comparisonScope, null);
    assert.match(html, /未知，旧报告范围待核验/);
    for (const side of ['before', 'after']) {
      assert.deepEqual(data.impact[side].queryExecution, input.summary[side].queryExecution);
      assert.ok(data.impact[side].files.filter(row => ['absent', 'not-queried'].includes(row.status)).every(row => row.stepCount === null));
    }
    assert.match(html, /此侧未捕获（步骤数未知）/);
    if (budget.files === 1) assert.match(html, /尚未查询（步骤数未知）/);
    else if (budget.states === 1) assert.match(html, /查询截断/);
    else assert.match(html, /未找到已记录步骤，不等于无影响/);
    assert.equal(data.impact.coverage.complete, false);
  }
});

test('export rejects swapped snapshots, filtered changes, stale summary and corrupt proof references', async () => {
  const input = await fixture();
  const reject = alter => { const value = structuredClone(input); alter(value); assert.throws(() => build(value), { code: 'INVALID_IMPACT_EXPORT' }); };
  reject(value => { value.summary.afterSnapshotId = 'latest'; });
  reject(value => { value.comparison.files.pop(); });
  reject(value => { value.summary.after.files.pop(); });
  reject(value => { value.summary.after.files[0].fileId = 'before/a.js'; });
  reject(value => { value.summary.after.summary.stepCount++; });
  reject(value => { value.summary.after.files.find(file => file.fileId === 'after/a.js').stepCount++; });
  reject(value => { value.summary.after.scenarios[0].steps[0].contributions[0].matchedNodeIds.push('missing'); });
  reject(value => { value.summary.after.scenarios[0].steps[0].contributions[0].reasons[0].edgeIds[0] = 'edge-b'; });
  reject(value => { value.summary.after.scenarios[0].steps[0].stepId = 'missing'; });
  assert.throws(() => createSnapshotImpactExport(input.after, input.before, input.comparison, input.summary), { code: 'INVALID_IMPACT_EXPORT' });
});

test('HTML escapes untrusted source and metadata, uses local opaque anchors and contains no active or external content', async () => {
  const data = build(await fixture()), html = serializeSnapshotImpactExport(data, 'html').text;
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<(script|img|iframe|object|embed|link|form)\b/i);
  assert.match(html, /default-src 'none'/);
  assert.ok([...html.matchAll(/href="([^"]+)"/g)].every(match => match[1].startsWith('#')));
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const match of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(match[1]), `broken anchor ${match[1]}`);
  assert.match(html, /status=before/); assert.match(html, /status=after/); assert.match(html, /经候选连接，需核对/);
  assert.match(html, /原分析步骤截断/); assert.match(html, /fixture scope only/);
});

test('shared excerpt budget keeps all result identities and records exhausted excerpts explicitly', async () => {
  const input = await fixture({ prepare: (before, after) => {
    for (const report of [before, after]) {
      report.files[0].text = Array.from({ length: 12 }, () => 'x'.repeat(1000) + '\n').join('') + report.snapshotId;
      for (let i = 0; i < 180; i++) {
        const nodeId = `bulk-${i}`;
        report.nodes.push({ ...report.nodes[0], id: nodeId, endLine: 12 });
        report.scenarios[0].steps.push({ ...report.scenarios[0].steps[0], id: nodeId, nodeIds: [nodeId], trace: [] });
      }
    }
  } }), data = build(input);
  assert.equal(data.evidencePolicy.excerptCharactersUsed, IMPACT_EXPORT_LIMITS.excerptCharacters);
  assert.equal(data.impact.before.summary.stepCount, 181);
  assert.equal(data.impact.after.summary.stepCount, 181);
  assert.equal(data.snapshots.after.nodes.length, 183);
  assert.ok(data.snapshots.after.nodes.some(node => node.excerpt.limitedBy.includes('excerpt-budget')));
  assert.ok(data.evidencePolicy.limitedExcerpts > 0);
});

test('bounded excerpts mark line, character and unavailable ranges; serialization refuses oversized files without truncating results', async () => {
  const input = await fixture({ prepare: (before, after) => {
    for (const report of [before, after]) {
      report.files[0].text = 'x'.repeat(1100) + '\n' + Array.from({ length: 20 }, (_, i) => `${report.snapshotId}${i}\n`).join('');
      report.nodes[0].endLine = 20; report.nodes[1].line = 999; report.nodes[1].endLine = 1000;
    }
  } }), data = build(input);
  const excerpt = data.snapshots.after.nodes.find(node => node.id === 'source-a').excerpt;
  assert.equal(excerpt.lines.length, 12); assert.equal(excerpt.lines[0].text.length, 1000); assert.equal(excerpt.lines[0].clipped, true);
  assert.deepEqual(excerpt.limitedBy, ['lines', 'line-characters']);
  assert.deepEqual(data.snapshots.after.nodes.find(node => node.id === 'source-b').excerpt.limitedBy, ['unavailable']);
  assert.ok(data.evidencePolicy.limitedExcerpts >= 4);
  for (const format of ['html', 'json']) assert.throws(() => serializeSnapshotImpactExport(data, format, { maxCharacters: 100 }), { code: 'IMPACT_EXPORT_TOO_LARGE' });
  assert.throws(() => serializeSnapshotImpactExport(data, 'csv'), { code: 'INVALID_IMPACT_EXPORT' });
  assert.throws(() => serializeSnapshotImpactExport(data, 'json', { maxCharacters: IMPACT_EXPORT_LIMITS.characters + 1 }), { code: 'INVALID_IMPACT_EXPORT' });
  const malicious = structuredClone(data); malicious.impact.beforeSnapshotId = '../bad/\\name:<img>';
  assert.match(serializeSnapshotImpactExport(malicious, 'html').filename, /^[a-zA-Z0-9_.-]+$/);
});

test('empty change set can be exported but never claims business equivalence or complete coverage', async () => {
  const input = await fixture({ prepare: (before, after) => { after.files = structuredClone(before.files); } }), data = build(input);
  assert.equal(data.comparison.files.length, 0);
  assert.equal(data.impact.after.queryExecution.complete, true);
  assert.equal(data.impact.after.summary.stepCount, 0);
  assert.equal(data.impact.coverage.complete, false);
  const html = serializeSnapshotImpactExport(data, 'html').text;
  assert.match(html, /不能据此判断没有影响/); assert.match(html, /文本一致不代表分析事实或业务行为一致/);
});
