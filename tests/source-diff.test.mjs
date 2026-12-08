import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSourceLines, SOURCE_DIFF_BUDGET } from '../packages/query/source-diff.mjs';

const file = text => ({ text });
const ending = { lf: '\n', crlf: '\r\n', none: '' };
const rawLines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
const cost = (a, b) => {
  const table = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i ? j ? 0 : i : j));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) table[i][j] = a[i - 1] === b[j - 1] ? table[i - 1][j - 1] : 1 + Math.min(table[i - 1][j], table[i][j - 1]);
  return table[a.length][b.length];
};

test('line edits reconstruct exact inputs and match an independent minimum edit oracle with repeated lines', () => {
  let seed = 1847;
  const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const atoms = ['a\n', 'b\n', '\n', '同一行😀\r\n', ' \t\n'];
  const sample = () => Array.from({ length: random(9) }, () => atoms[random(atoms.length)]).join('') + (random(2) ? 'tail' : '');
  for (let i = 0; i < 400; i++) {
    const a = sample(), b = sample(), inputs = [file(a), file(b)], copy = structuredClone(inputs);
    const result = diffSourceLines(...inputs, { contextLines: 10 });
    assert.equal(result.queryExecution.complete, true);
    assert.equal(result.summary.added + result.summary.removed, cost(rawLines(a), rawLines(b)), `minimum cost: ${JSON.stringify([a, b])}`);
    assert.deepEqual(inputs, copy);
    assert.deepEqual(diffSourceLines(...inputs, { contextLines: 10 }), result, 'tie breaking is deterministic');
    if (a === b) { assert.deepEqual(result.hunks, []); continue; }
    for (const [side, original] of [['before', a], ['after', b]]) {
      const lines = result.hunks.flatMap(hunk => hunk.rows.map(row => row[side]).filter(Boolean));
      assert.equal(lines.map(line => line.text + ending[line.ending]).join(''), original);
      assert.deepEqual(lines.map(line => line.line), rawLines(original).map((_, n) => n + 1));
    }
    for (const row of result.hunks.flatMap(hunk => hunk.rows)) if (row.kind === 'equal') {
      assert.equal(row.before.text + ending[row.before.ending], row.after.text + ending[row.after.ending]);
    }
  }
});

test('separate changes form navigable hunks with exact shifted coordinates and omitted equal lines', () => {
  const a = Array.from({ length: 40 }, (_, n) => `original ${n + 1}\n`), b = [...a];
  b.splice(30, 1, 'replacement\n'); b.splice(2, 0, 'inserted\n');
  const result = diffSourceLines(file(a.join('')), file(b.join('')));
  assert.deepEqual(result.summary, { added: 2, removed: 1, unchanged: 39 });
  assert.equal(result.hunks.length, 2);
  assert.deepEqual(result.hunks[1].before, { startLine: 28, endLine: 34 });
  assert.deepEqual(result.hunks[1].after, { startLine: 29, endLine: 35 });
  assert.equal(result.collapsedEqualLines, 28);
  const changed = result.hunks.flatMap(hunk => hunk.rows.filter(row => row.kind === 'change'));
  assert.deepEqual(changed.map(row => [row.before?.line || null, row.after?.line || null]), [[null, 3], [31, 32]]);
  const adjoining = diffSourceLines(file('a\nb\nc\nd\ne\nf\ng\nh\n'), file('a\nB\nc\nd\ne\nf\nG\nh\n'));
  assert.equal(adjoining.hunks.length, 1, 'overlapping context is not repeated');
});

test('empty files, absent sides, whitespace, CRLF and final newline changes retain exact meaning', () => {
  for (const [a, b] of [[null, file('')], [file(''), null], [null, null]]) {
    const result = diffSourceLines(a, b); assert.deepEqual(result.summary, { added: 0, removed: 0, unchanged: 0 }); assert.deepEqual(result.hunks, []);
  }
  const added = diffSourceLines(null, file('one\n\n'));
  assert.deepEqual(added.summary, { added: 2, removed: 0, unchanged: 0 });
  assert.equal(added.hunks[0].before, null); assert.deepEqual(added.hunks[0].after, { startLine: 1, endLine: 2 });
  const removed = diffSourceLines(file('one'), null);
  assert.equal(removed.hunks[0].rows[0].before.ending, 'none'); assert.equal(removed.hunks[0].after, null);
  for (const [a, b, endings] of [['x\r\n', 'x\n', ['crlf', 'lf']], ['x\n', 'x', ['lf', 'none']], [' x\t\n', 'x\n', ['lf', 'lf']]]) {
    const result = diffSourceLines(file(a), file(b));
    assert.deepEqual(result.summary, { added: 1, removed: 1, unchanged: 0 });
    assert.deepEqual([result.hunks[0].rows[0].before.ending, result.hunks[0].rows[0].after.ending], endings);
  }
});

test('every calculation limit returns no invented line edits and input/options errors fail explicitly', () => {
  const cases = [
    ['characters', { characters: 2 }, 'abcd', 'efgh'], ['lines', { lines: 2 }, 'a\nb\n', 'c\nd\n'],
    ['work', { work: 1 }, 'a\nb\nc\n', 'd\nb\ne\n'], ['traceCells', { traceCells: 1 }, 'a\nb\nc\n', 'd\nb\ne\n']
  ];
  for (const [key, budget, a, b] of cases) {
    const result = diffSourceLines(file(a), file(b), { budget: { ...SOURCE_DIFF_BUDGET, ...budget } });
    assert.equal(result.queryExecution.complete, false); assert.deepEqual(result.queryExecution.stoppedBy, [key]);
    assert.equal(result.summary, null); assert.equal(result.collapsedEqualLines, null); assert.deepEqual(result.hunks, []);
    for (const bounded of ['lines', 'work', 'traceCells']) assert.ok(result.queryExecution.usage[bounded] <= result.queryExecution.budget[bounded]);
  }
  assert.throws(() => diffSourceLines(file(3), null), { code: 'INVALID_SOURCE_DIFF' });
  for (const contextLines of [-1, 11, 1.1, NaN]) assert.throws(() => diffSourceLines(null, null, { contextLines }), { code: 'INVALID_SOURCE_DIFF' });
  assert.throws(() => diffSourceLines(null, null, { budget: { ...SOURCE_DIFF_BUDGET, work: Infinity } }), { code: 'INVALID_SOURCE_DIFF' });
});

test('large sparse edits remain exact while a large rewrite stops within retained traceback bounds', () => {
  const lines = Array.from({ length: 18000 }, (_, n) => `line ${n}\n`), next = [...lines]; next[1] = 'changed first\n'; next[17998] = 'changed last\n';
  const sparse = diffSourceLines(file(lines.join('')), file(next.join('')));
  assert.equal(sparse.queryExecution.complete, true); assert.equal(sparse.hunks.length, 2);
  assert.deepEqual(sparse.summary, { added: 2, removed: 2, unchanged: 17998 });
  const dense = diffSourceLines(file(lines.slice(0, 1000).join('')), file(lines.slice(1000, 2000).join('')));
  assert.equal(dense.queryExecution.complete, false); assert.deepEqual(dense.queryExecution.stoppedBy, ['traceCells']);
  assert.equal(dense.summary, null);
});
