import { compareSnapshots } from './snapshot-diff.mjs';

export const IMPACT_EXPORT_LIMITS = Object.freeze({ characters: 16777216, excerptLines: 12, lineCharacters: 1000, excerptCharacters: 2097152 });
const sides = ['before', 'after'];
const sideLabels = { before: '对照前', after: '对照后' };
const changeLabels = { added: '捕获新增', removed: '捕获删除', modified: '内容修改' };
const fail = message => { const error = new Error(message); error.code = 'INVALID_IMPACT_EXPORT'; throw error; };
const canonical = value => JSON.stringify(value, (_, item) => item && !Array.isArray(item) && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
const same = (a, b) => canonical(a) === canonical(b);
const required = (map, key, label) => { if (!map.has(key)) fail(`${label}引用不属于对应快照。`); return map.get(key); };
function uniqueMap(items, key, label) {
  const map = new Map();
  for (const item of items) { const id = key(item); if (map.has(id)) fail(`${label}身份重复。`); map.set(id, item); }
  return map;
}

/** Materialize only the accepted, complete input set; never query or read current/disk. */
export function createSnapshotImpactExport(before, after, comparison, summary, { generatedAt = new Date().toISOString() } = {}) {
  const actual = compareSnapshots(before, after);
  const ordered = value => ({ ...value, files: [...value.files].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0) });
  if (!comparison || !same(ordered(actual), ordered(comparison))) fail('导出必须使用这两份快照的全部文件对照，不能使用筛选后的文件。');
  if (!summary || summary.beforeSnapshotId !== before.snapshotId || summary.afterSnapshotId !== after.snapshotId || summary.fileCount !== actual.files.length || summary.changeKind !== 'potentially-affected' || summary.coverage?.complete !== false || summary.coverage.scope !== actual.coverage.scope) fail('汇总与所选快照或变更集合不一致，请重新汇总。');
  if (typeof generatedAt !== 'string' || !Number.isFinite(Date.parse(generatedAt))) fail('导出时间无效。');
  const changes = new Map(actual.files.map(change => [change.key, change]));
  const output = { schemaVersion: 'codecartia-impact-export/1', generatedAt, changeKind: 'potentially-affected',
    scope: 'all-comparison-files', comparison: actual, impact: summary, snapshots: {},
    evidencePolicy: { ...IMPACT_EXPORT_LIMITS, excerptCharactersUsed: 0, limitedExcerpts: 0 },
    limitations: ['导出固定的两份快照及全部已取得汇总，不受页面筛选、折叠或分页影响；导出不继续查询。',
      '两侧独立列出潜在影响，不建立跨快照场景或步骤身份映射，不证明业务结果变化。',
      '源码依据只附有限片段，保留准确侧别、文件哈希、原始范围和片段截短状态；完整捕获源码仍在原报告。',
      '查询完成仅表示声明范围内遍历结束；未查询、未捕获和未找到步骤不能解释为没有影响。'] };
  for (const [side, report] of [['before', before], ['after', after]]) {
    const result = summary[side];
    if (!result || result.snapshotId !== report.snapshotId || result.files.length !== changes.size) fail('汇总侧别或文件集合不完整。');
    const projects = uniqueMap(report.projects, item => item.id, '工程'), files = uniqueMap(report.files, item => item.id, '文件');
    const nodes = uniqueMap(report.nodes, item => item.id, '事实'), edges = uniqueMap(report.edges, item => item.id, '关系');
    const scenarios = uniqueMap(report.scenarios, item => item.id, '场景'), statuses = uniqueMap(result.files, item => item.key, '查询文件');
    for (const change of changes.values()) {
      const row = required(statuses, change.key, '查询文件'), ref = change[side];
      if (row.fileId !== (ref?.fileId ?? null) || (!ref && (row.status !== 'absent' || row.stepCount !== null || row.queryExecution !== null)) ||
          (ref && !['not-queried', 'complete', 'partial'].includes(row.status)) ||
          (row.status === 'not-queried' && (row.stepCount !== null || row.queryExecution !== null)) ||
          (['complete', 'partial'].includes(row.status) && (!Number.isSafeInteger(row.stepCount) || row.stepCount < 0 || row.queryExecution?.complete !== (row.status === 'complete')))) fail('查询文件的侧别、状态或计数不一致。');
    }
    const exportedFiles = new Map(), exportedNodes = new Map(), exportedEdges = new Map(), lineCache = new Map();
    const addFile = id => {
      const file = required(files, id, '源码文件'); required(projects, file.projectId, '源码工程');
      exportedFiles.set(id, { id, projectId: file.projectId, path: file.path, hash: file.hash ?? null }); return file;
    };
    const excerpt = evidence => {
      const file = addFile(evidence.fileId), start = evidence.line, end = evidence.endLine ?? start;
      const value = { fileId: file.id, line: start, endLine: end, lines: [], limitedBy: [] };
      if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) { value.limitedBy.push('unavailable'); output.evidencePolicy.limitedExcerpts++; return value; }
      if (output.evidencePolicy.excerptCharactersUsed >= IMPACT_EXPORT_LIMITS.excerptCharacters) { value.limitedBy.push('excerpt-budget'); output.evidencePolicy.limitedExcerpts++; return value; }
      if (!lineCache.has(file.id)) {
        const lines = file.text ? file.text.split('\n') : [];
        if (file.text.endsWith('\n')) lines.pop();
        lineCache.set(file.id, lines);
      }
      const source = lineCache.get(file.id);
      if (start > source.length || end > source.length) { value.limitedBy.push('unavailable'); output.evidencePolicy.limitedExcerpts++; }
      if (end - start + 1 > IMPACT_EXPORT_LIMITS.excerptLines) value.limitedBy.push('lines');
      const last = Math.min(end, source.length, start + IMPACT_EXPORT_LIMITS.excerptLines - 1);
      for (let line = start; line <= last; line++) {
        const raw = source[line - 1], hasLF = line < source.length || file.text.endsWith('\n');
        const ending = hasLF ? raw.endsWith('\r') ? 'crlf' : 'lf' : 'none', text = ending === 'crlf' ? raw.slice(0, -1) : raw;
        const remaining = IMPACT_EXPORT_LIMITS.excerptCharacters - output.evidencePolicy.excerptCharactersUsed;
        if (!remaining) { value.limitedBy.push('excerpt-budget'); break; }
        const length = Math.min(text.length, IMPACT_EXPORT_LIMITS.lineCharacters, remaining);
        value.lines.push({ line, text: text.slice(0, length), ending, clipped: length < text.length });
        output.evidencePolicy.excerptCharactersUsed += length;
        if (length < text.length) value.limitedBy.push(remaining < Math.min(text.length, IMPACT_EXPORT_LIMITS.lineCharacters) ? 'excerpt-budget' : 'line-characters');
      }
      value.limitedBy = [...new Set(value.limitedBy)];
      if (value.limitedBy.length && !value.limitedBy.includes('unavailable')) output.evidencePolicy.limitedExcerpts++;
      return value;
    };
    const addNode = id => {
      if (exportedNodes.has(id)) return;
      const node = required(nodes, id, '事实');
      exportedNodes.set(id, { id, kind: node.kind, label: node.label, detail: node.detail ?? '', projectId: node.projectId, fileId: node.fileId,
        line: node.line, endLine: node.endLine ?? node.line, conditions: node.conditions ?? [], excerpt: excerpt(node) });
    };
    const addEdge = id => {
      if (exportedEdges.has(id)) return;
      const edge = required(edges, id, '关系'); addNode(edge.from); addNode(edge.to);
      exportedEdges.set(id, { id, from: edge.from, to: edge.to, kind: edge.kind, label: edge.label ?? '', resolution: edge.resolution ?? 'static',
        contextId: edge.contextId ?? null, condition: edge.condition ?? null, evidence: (edge.evidence ?? []).map(excerpt) });
    };
    for (const change of changes.values()) if (change[side]) addFile(change[side].fileId);
    uniqueMap(result.scenarios, group => group.scenarioId, '汇总场景');
    const groups = result.scenarios.map(group => {
      const scenario = required(scenarios, group.scenarioId, '场景'), steps = uniqueMap(scenario.steps, step => step.id, '步骤');
      if (scenario.projectId !== group.projectId) fail('汇总场景工程不一致。');
      required(projects, scenario.projectId, '场景工程'); uniqueMap(group.steps, hit => hit.stepId, '汇总步骤');
      const contributedKeys = new Set();
      const exportedSteps = group.steps.map(hit => {
        const step = required(steps, hit.stepId, '步骤');
        if (Boolean(step.truncated) !== hit.analysisTruncated || !hit.contributions.length) fail('步骤截断状态或文件依据无效。');
        uniqueMap(hit.contributions, contribution => contribution.key, '步骤文件依据');
        for (const contribution of hit.contributions) {
          const status = required(statuses, contribution.key, '文件依据'); contributedKeys.add(contribution.key);
          if (!['complete', 'partial'].includes(status.status) || status.fileId !== contribution.fileId || contribution.queryComplete !== status.queryExecution.complete) fail('文件依据不属于该侧已查询结果。');
          contribution.matchedNodeIds.forEach(addNode);
          for (const reason of contribution.reasons) {
            if (!reason.nodeIds.length || reason.nodeIds[0] !== reason.nodeId || reason.nodeIds.at(-1) !== reason.seedNodeId || reason.edgeIds.length !== reason.nodeIds.length - 1) fail('依赖路径引用不完整。');
            reason.nodeIds.forEach(addNode); reason.edgeIds.forEach(addEdge);
            reason.edgeIds.forEach((id, i) => { const edge = edges.get(id); if (edge.from !== reason.nodeIds[i] || edge.to !== reason.nodeIds[i + 1]) fail('关系与路径节点不一致。'); });
          }
        }
        return { id: step.id, label: step.label, description: step.description ?? '', trigger: step.trigger ?? '', conditions: step.conditions ?? [], notes: step.notes ?? [] };
      });
      if (!same([...contributedKeys].sort(), [...group.changeKeys].sort())) fail('场景文件依据集合不一致。');
      return { id: scenario.id, title: scenario.title, projectId: scenario.projectId, kind: scenario.kind ?? null, steps: exportedSteps };
    });
    const count = status => result.files.filter(file => file.status === status).length;
    const counts = { scenarioCount: groups.length, stepCount: groups.reduce((sum, group) => sum + group.steps.length, 0), capturedFiles: changes.size - count('absent'),
      queriedFiles: count('complete') + count('partial'), completedFiles: count('complete'), partialFiles: count('partial'), unqueriedFiles: count('not-queried'), absentFiles: count('absent'),
      analysisTruncatedSteps: result.scenarios.reduce((sum, group) => sum + group.steps.filter(step => step.analysisTruncated).length, 0) };
    if (!same(counts, result.summary) || result.queryExecution?.complete !== (!counts.partialFiles && !counts.unqueriedFiles)) fail('汇总计数或查询完整性不一致。');
    const stepCounts = new Map();
    for (const group of result.scenarios) for (const hit of group.steps) for (const contribution of hit.contributions) stepCounts.set(contribution.key, (stepCounts.get(contribution.key) ?? 0) + 1);
    for (const row of result.files) if (['complete', 'partial'].includes(row.status) && row.stepCount !== (stepCounts.get(row.key) ?? 0)) fail('逐文件步骤数与汇总依据不一致。');
    output.snapshots[side] = { snapshotId: report.snapshotId, createdAt: report.createdAt ?? null, schemaVersion: report.schemaVersion, origin: report.origin,
      comparisonScope: report.comparisonScope ?? null, projects: report.projects, analysisCoverage: report.coverage ?? null, diagnostics: report.diagnostics ?? [],
      files: [...exportedFiles.values()], nodes: [...exportedNodes.values()], edges: [...exportedEdges.values()], scenarios: groups };
  }
  // The exported value is a detached record, never a mutable alias of a reading result.
  return structuredClone(output);
}

const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const p = text => `<p>${escapeHTML(text)}</p>`;
const list = items => `<ul>${items.map(item => `<li>${escapeHTML(item)}</li>`).join('')}</ul>`;
const jsonBlock = value => `<pre>${escapeHTML(JSON.stringify(value, null, 2))}</pre>`;

function renderHTML(data, append) {
  append(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>CodeCartia · 变更影响报告</title><style>
    :root{color-scheme:light;font-family:system-ui,'Microsoft YaHei',sans-serif;color:#173345;background:#edf2f5;line-height:1.65}*{box-sizing:border-box}body{max-width:1160px;margin:auto;padding:28px}h1,h2,h3,h4{line-height:1.35}h1{font-size:30px}h2{border-bottom:2px solid #cadbe3;padding-bottom:10px}a{color:#086585;overflow-wrap:anywhere}p,li,td,th,summary{overflow-wrap:anywhere}nav{display:flex;flex-wrap:wrap;gap:18px}.card,article{padding:20px;margin:18px 0;background:white;border:1px solid #cbdce4;border-radius:10px}.notice{border-left:4px solid #b87416;background:#fff7e7;padding:14px}.muted{color:#506875}table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{border:1px solid #cbdce4;padding:9px;text-align:left;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f1f5f7;padding:12px;border-radius:6px;font:13px/1.6 ui-monospace,Consolas,monospace}details{margin:12px 0}summary{cursor:pointer;font-weight:600}.proof{border-top:1px solid #d7e2e7;padding:12px 0}.badge{display:inline-block;background:#e4eff3;padding:3px 8px;border-radius:5px;margin-right:7px}@media(max-width:600px){body{padding:12px}.card,article{padding:12px}h1{font-size:25px}th,td{padding:5px;font-size:13px}}@media print{body{max-width:none;background:white;padding:0}article,.card{break-inside:auto}a{color:inherit}nav{display:none}}
  </style></head><body id="top"><header><p class="muted">CodeCartia（源图） · 独立开发预览</p><h1>变更影响报告</h1>${p(`导出时间：${data.generatedAt}`)}<div class="notice">潜在影响，需核验。两侧计数独立，不能相减判断业务新增、删除或结果变化。</div><nav><a href="#files">变更文件</a><a href="#before">对照前</a><a href="#after">对照后</a><a href="#limits">范围与限制</a></nav></header>`);
  const counts = data.comparison.summary;
  append(`<section class="card" id="files"><h2>全部捕获文件变化</h2>${p(`捕获新增 ${counts.added} · 内容修改 ${counts.modified} · 捕获删除 ${counts.removed} · 文本未变化 ${counts.unchanged}`)}${p(`分析范围：${data.comparison.coverage.scope === 'matched' ? '匹配' : '未知，旧报告范围待核验'}`)}<table><thead><tr><th>工程 / 路径</th><th>捕获变化</th><th>对照前查询</th><th>对照后查询</th></tr></thead><tbody>`);
  const statusMaps = Object.fromEntries(sides.map(side => [side, new Map(data.impact[side].files.map(row => [row.key, row]))]));
  const changeMap = new Map(data.comparison.files.map(change => [change.key, change]));
  const statusText = row => row.status === 'absent' ? '此侧未捕获（步骤数未知）' : row.status === 'not-queried' ? '尚未查询（步骤数未知）' : `${row.status === 'partial' ? '查询截断' : '声明范围内查询完成'} · ${row.stepCount ? `找到 ${row.stepCount} 个步骤` : '未找到已记录步骤，不等于无影响'}`;
  const projects = new Map(data.snapshots.before.projects.map(project => [project.id, project]));
  for (const change of data.comparison.files) append(`<tr><td>${escapeHTML(`${projects.get(change.projectId).name} / ${change.path}`)}</td><td>${changeLabels[change.kind]}</td>${sides.map(side => `<td>${escapeHTML(statusText(statusMaps[side].get(change.key)))}</td>`).join('')}</tr>`);
  append('</tbody></table></section>');
  const excerptHTML = excerpt => {
    const limits = { unavailable: '部分或全部坐标不可取得', lines: '片段行数上限', 'line-characters': '单行字符上限', 'excerpt-budget': '共享片段字符上限' };
    return p(`原始依据范围 ${excerpt.line}–${excerpt.endLine} 行${excerpt.limitedBy.length ? `；片段受限：${excerpt.limitedBy.map(key => limits[key]).join('、')}` : ''}`) +
      `<pre>${escapeHTML(excerpt.lines.map(line => `${line.line} | ${line.text}${line.clipped ? ' …［此行截短］' : ''} ［${{ lf: 'LF', crlf: 'CRLF', none: '无行尾换行' }[line.ending]}］`).join('\n') || '没有可展示的源码片段')}</pre>`;
  };
  for (const side of sides) {
    const snapshot = data.snapshots[side], result = data.impact[side], counts = result.summary;
    const scenes = new Map(snapshot.scenarios.map(scene => [scene.id, scene])), nodeMap = new Map(snapshot.nodes.map(node => [node.id, node]));
    const fileMap = new Map(snapshot.files.map(file => [file.id, file])), projectMap = new Map(snapshot.projects.map(project => [project.id, project]));
    const anchors = new Map(snapshot.nodes.map((node, index) => [node.id, `${side}-fact-${index}`]));
    const fileLabel = id => { const file = fileMap.get(id); return `${projectMap.get(file.projectId).name} / ${file.path}`; };
    append(`<section id="${side}"><h2>${sideLabels[side]}影响汇总</h2><div class="card">${p(`快照：${snapshot.snapshotId}`)}${p(`分析时间：${snapshot.createdAt ?? '未记录'}`)}${p(`已找到 ${counts.scenarioCount} 个场景 · ${counts.stepCount} 个步骤；已查询 ${counts.queriedFiles} / ${counts.capturedFiles} 个此侧捕获文件`)}${p(`查询截断 ${counts.partialFiles} 个 · 尚未查询 ${counts.unqueriedFiles} 个 · 此侧未捕获 ${counts.absentFiles} 个 · 原分析截断步骤 ${counts.analysisTruncatedSteps} 个`)}${p(result.queryExecution.complete ? '声明范围内查询完成，分析覆盖仍不完整。' : '汇总未查完：当前计数仅为已取得结果。')}<details><summary>查询预算与已用量</summary>${jsonBlock(result.queryExecution)}</details></div>`);
    if (!result.scenarios.length) append(p('尚未找到已记录的关联场景，不能据此判断没有影响。'));
    for (const group of result.scenarios) {
      const scene = scenes.get(group.scenarioId), steps = new Map(scene.steps.map(step => [step.id, step]));
      append(`<article><h3>${escapeHTML(scene.title)}</h3>${p(`${projectMap.get(scene.projectId).name} · 场景 ${scene.id} · ${group.steps.length} 步骤`)}`);
      for (const hit of group.steps) {
        const step = steps.get(hit.stepId);
        append(`<h4>${escapeHTML(step.label)}</h4>${p(`步骤：${step.id}${hit.analysisTruncated ? ' · 原分析步骤截断' : ''}`)}${p(step.description)}${p(`触发：${step.trigger || '未记录'}`)}${list(step.conditions)}${list(step.notes)}`);
        for (const contribution of hit.contributions) {
          const change = changeMap.get(contribution.key);
          append(`<div class="proof"><p><span class="badge">${changeLabels[change.kind]}</span>${escapeHTML(fileLabel(contribution.fileId))}</p>${p(contribution.queryComplete ? '该文件声明范围内查询完成。' : '该文件查询截断，依据不完整。')}<p>命中事实：${contribution.matchedNodeIds.map(id => `<a href="#${anchors.get(id)}">${escapeHTML(nodeMap.get(id).label)}</a>`).join('、')}</p>`);
          for (const reason of contribution.reasons) {
            append(p(reason.candidate ? '经候选连接，需核对' : reason.kind === 'membership' ? '步骤包含该文件事实' : '沿已记录依赖关联') + p(`上下文：${reason.contextId ?? '未限定'}`) +
              `<ol>${reason.nodeIds.map(id => { const node = nodeMap.get(id); return `<li><a href="#${anchors.get(id)}">${escapeHTML(node.label)}</a> · ${escapeHTML(`${fileLabel(node.fileId)}:${node.line}`)}</li>`; }).join('')}</ol>` + list(reason.conditions));
            for (const occurrence of reason.occurrences) append(p(`步骤内参数绑定：${occurrence.binding || '未记录'}；调用记录类型：${occurrence.role || '未记录'}`) + list(occurrence.conditions));
            if (reason.edgeIds.length) append(p(`关系依据：${reason.edgeIds.join(' → ')}`));
          }
          append('</div>');
        }
      }
      append('</article>');
    }
    append('<div class="card"><h3>全部变更文件的查询记录</h3>');
    for (const row of result.files) append(p(`${projects.get(changeMap.get(row.key).projectId).name} / ${changeMap.get(row.key).path} · ${statusText(row)}`) + (row.queryExecution ? `<details><summary>文件查询预算与已用量</summary>${jsonBlock(row.queryExecution)}</details>` : ''));
    append('</div><div class="card"><h3>源码事实与关系依据</h3>');
    for (const node of snapshot.nodes) append(`<div id="${anchors.get(node.id)}"><h4>${escapeHTML(node.label)}</h4>${p(`事实：${node.id} · ${node.kind}`)}${p(`${fileLabel(node.fileId)}:${node.line}–${node.endLine} · SHA-256：${fileMap.get(node.fileId).hash ?? '未记录'}`)}${p(node.detail)}${list(node.conditions)}${excerptHTML(node.excerpt)}</div>`);
    for (const edge of snapshot.edges) {
      append(`<h4>关系：${escapeHTML(edge.id)}</h4>${p(`${edge.kind} · ${edge.resolution === 'candidate' ? '候选' : '静态记录'} · ${edge.label}`)}${p(`${edge.from} → ${edge.to}`)}${p(`上下文：${edge.contextId ?? '未限定'}；条件：${edge.condition ?? '未记录'}`)}`);
      for (const evidence of edge.evidence) append(p(fileLabel(evidence.fileId)) + excerptHTML(evidence));
    }
    append(`</div><div class="card"><h3>原分析范围、覆盖与诊断</h3>${list(snapshot.analysisCoverage?.limitations ?? ['原报告未记录分析覆盖信息。'])}<details><summary>工程、分析配置与诊断明细</summary>${jsonBlock({ schemaVersion: snapshot.schemaVersion, origin: snapshot.origin, projects: snapshot.projects, comparisonScope: snapshot.comparisonScope, analysisCoverage: snapshot.analysisCoverage, diagnostics: snapshot.diagnostics })}</details></div></section>`);
  }
  append(`<section class="card" id="limits"><h2>范围与限制</h2>${list([...data.limitations, ...data.comparison.coverage.limitations, ...data.impact.coverage.limitations])}${p(`源码片段每处最多 ${data.evidencePolicy.excerptLines} 行，每行最多 ${data.evidencePolicy.lineCharacters} 字符，两侧共享 ${data.evidencePolicy.excerptCharacters} 字符；${data.evidencePolicy.limitedExcerpts} 处片段受限。`)}${p('本报告不包含完整源码、逐行差异或业务重验结果；开发预览不替代 M1/G1 验收。')}</section><footer>${p(`报告格式：${data.schemaVersion}`)}<a href="#top">返回顶部</a></footer></body></html>`);
}

export function serializeSnapshotImpactExport(data, format, { maxCharacters = IMPACT_EXPORT_LIMITS.characters } = {}) {
  if (data?.schemaVersion !== 'codecartia-impact-export/1' || !['json', 'html'].includes(format)) fail('导出格式无效。');
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 1 || maxCharacters > IMPACT_EXPORT_LIMITS.characters) fail('导出大小上限无效。');
  const chunks = []; let size = 0;
  const append = text => { size += text.length; if (size > maxCharacters) { const error = new Error('导出内容超过大小上限，未生成不完整文件。'); error.code = 'IMPACT_EXPORT_TOO_LARGE'; throw error; } chunks.push(text); };
  if (format === 'json') append(JSON.stringify(data, null, 2) + '\n'); else renderHTML(data, append);
  const safe = value => String(value).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'snapshot';
  return { filename: `codecartia-impact-${safe(data.impact.beforeSnapshotId)}--${safe(data.impact.afterSnapshotId)}.${format}`,
    mimeType: `${format === 'json' ? 'application/json' : 'text/html'};charset=utf-8`, text: chunks.join('') };
}
