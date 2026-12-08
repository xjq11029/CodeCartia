/** Bounds apply to both sides together. A limited result never contains guessed edits. */
export const SOURCE_DIFF_BUDGET = Object.freeze({ characters: 2097152, lines: 40000, work: 1000000, traceCells: 250000 });

export function diffSourceLines(beforeFile, afterFile, { budget = SOURCE_DIFF_BUDGET, contextLines = 3 } = {}) {
  const invalid = message => { const error = new Error(message); error.code = 'INVALID_SOURCE_DIFF'; throw error; };
  for (const file of [beforeFile, afterFile]) if (file != null && typeof file.text !== 'string') invalid('源码对照需要捕获文本。');
  for (const key of Object.keys(SOURCE_DIFF_BUDGET)) if (!Number.isSafeInteger(budget[key]) || budget[key] < 1 || budget[key] > SOURCE_DIFF_BUDGET[key]) invalid('源码差异预算必须为默认上限内的正整数。');
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > 10) invalid('上下文行数必须为 0–10 的整数。');
  const usage = { characters: (beforeFile?.text.length || 0) + (afterFile?.text.length || 0), lines: 0, work: 0, traceCells: 0 };
  const execution = stoppedBy => ({ complete: !stoppedBy.length, stoppedBy, budget: { ...budget }, usage: { ...usage } });
  const limited = key => ({ summary: null, hunks: [], collapsedEqualLines: null, queryExecution: execution([key]) });
  if (usage.characters > budget.characters) return limited('characters');
  const exhausted = Symbol('budget'), interned = new Map();
  let stoppedBy;
  const spend = key => {
    if (usage[key] >= budget[key]) { stoppedBy = key; throw exhausted; }
    usage[key]++;
  };
  // Keep terminators in the equality key. A trailing newline is not a phantom empty line.
  const tokenize = file => {
    const text = file?.text || '', lines = [];
    for (let start = 0; start < text.length;) {
      spend('lines');
      const next = text.indexOf('\n', start), end = next < 0 ? text.length : next + 1;
      const ending = next < 0 ? 'none' : next > start && text[next - 1] === '\r' ? 'crlf' : 'lf';
      const raw = text.slice(start, end);
      if (!interned.has(raw)) interned.set(raw, interned.size);
      lines.push({ line: lines.length + 1, text: text.slice(start, end - (ending === 'crlf' ? 2 : ending === 'lf' ? 1 : 0)), ending, id: interned.get(raw) });
      start = end;
    }
    return lines;
  };
  try {
    const a = tokenize(beforeFile), b = tokenize(afterFile);
    const same = (left, right) => { spend('work'); return left.id === right.id; };
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && same(a[start], b[start])) start++;
    while (endA > start && endB > start && same(a[endA - 1], b[endB - 1])) { endA--; endB--; }
    const ops = [];
    for (let i = 0; i < start; i++) ops.push({ kind: 'equal', before: a[i], after: b[i] });
    if (start === endA || start === endB) {
      for (let i = start; i < endA; i++) ops.push({ kind: 'remove', before: a[i] });
      for (let i = start; i < endB; i++) ops.push({ kind: 'add', after: b[i] });
    } else {
      // Myers shortest edit path. Compact frontiers bound retained traceback memory.
      const n = endA - start, m = endB - start, trace = [];
      search: for (let d = 0; d <= n + m; d++) {
        if (usage.traceCells + d + 1 > budget.traceCells) return limited('traceCells');
        const frontier = new Int32Array(d + 1), previous = trace[d - 1];
        usage.traceCells += d + 1;
        for (let i = 0; i <= d; i++) {
          spend('work');
          const k = 2 * i - d;
          let x = d === 0 ? 0 : i === 0 || (i < d && previous[i - 1] < previous[i]) ? previous[i] : previous[i - 1] + 1;
          let y = x - k;
          while (x < n && y < m && same(a[start + x], b[start + y])) { x++; y++; }
          frontier[i] = x;
          if (x >= n && y >= m) { trace.push(frontier); break search; }
        }
        trace.push(frontier);
      }
      let x = n, y = m;
      const reverse = [];
      for (let d = trace.length - 1; d > 0; d--) {
        const k = x - y, i = (k + d) / 2, previous = trace[d - 1];
        const down = i === 0 || (i < d && previous[i - 1] < previous[i]);
        const previousK = down ? k + 1 : k - 1, previousX = previous[(previousK + d - 1) / 2], previousY = previousX - previousK;
        while (x > previousX && y > previousY) reverse.push({ kind: 'equal', before: a[start + --x], after: b[start + --y] });
        if (down) reverse.push({ kind: 'add', after: b[start + --y] });
        else reverse.push({ kind: 'remove', before: a[start + --x] });
      }
      while (x > 0 && y > 0) reverse.push({ kind: 'equal', before: a[start + --x], after: b[start + --y] });
      for (let i = reverse.length - 1; i >= 0; i--) ops.push(reverse[i]);
    }
    for (let i = endA, j = endB; i < a.length; i++, j++) ops.push({ kind: 'equal', before: a[i], after: b[j] });
    // Align consecutive removals/additions for display only; this does not pair symbols.
    const rows = [], summary = { added: 0, removed: 0, unchanged: 0 }, intervals = [];
    const publicLine = line => line ? { line: line.line, text: line.text, ending: line.ending } : null;
    for (let i = 0; i < ops.length;) {
      if (ops[i].kind === 'equal') {
        const op = ops[i++]; summary.unchanged++;
        rows.push({ kind: 'equal', before: publicLine(op.before), after: publicLine(op.after) });
      } else {
        const removed = [], added = [], first = rows.length;
        while (i < ops.length && ops[i].kind !== 'equal') { const op = ops[i++]; if (op.kind === 'remove') removed.push(op.before); else added.push(op.after); }
        summary.removed += removed.length; summary.added += added.length;
        for (let j = 0; j < Math.max(removed.length, added.length); j++) rows.push({ kind: 'change', before: publicLine(removed[j]), after: publicLine(added[j]) });
        intervals.push([first, rows.length]);
      }
    }
    const ranges = [];
    for (const [first, last] of intervals) {
      const from = Math.max(0, first - contextLines), to = Math.min(rows.length, last + contextLines), previous = ranges.at(-1);
      if (previous && from <= previous[1]) previous[1] = to;
      else ranges.push([from, to]);
    }
    const hunks = ranges.map(([from, to]) => {
      const slice = rows.slice(from, to), range = side => {
        const lines = slice.filter(row => row[side]).map(row => row[side].line);
        return lines.length ? { startLine: lines[0], endLine: lines.at(-1) } : null;
      };
      return { before: range('before'), after: range('after'), rows: slice };
    });
    return { summary, hunks, collapsedEqualLines: summary.unchanged - hunks.reduce((sum, hunk) => sum + hunk.rows.filter(row => row.kind === 'equal').length, 0), queryExecution: execution([]) };
  } catch (error) {
    if (error !== exhausted) throw error;
    return limited(stoppedBy);
  }
}
