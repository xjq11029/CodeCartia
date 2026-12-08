// A projection of the actual context trace. No domain names or workflow answers
// are used as extraction input. Every displayed action retains source facts.
import { describeOutcomes } from './outcomes.mjs';
const normalized = value => String(value || '').replaceAll('?.', '.').replace(/\s+/g, '').replace(/\.value\b/g, '');
const clip = value => String(value ?? '').slice(0, 600);

export function describeBusiness(ctx, result) {
  const fields = [...ctx.vue.values()].flatMap(descriptor => descriptor.fields);
  const containers = [...ctx.vue.values()].flatMap(descriptor => descriptor.containers);
  const fieldFor = node => {
    const tracked = result.fieldWrites?.filter(item => item.nodeIds.includes(node.id)) || [];
    return tracked.map(item => fields.find(field => field.id === item.fieldId)).filter(Boolean);
  };
  const items = (result.business || []).map(item => ({ ...item, order: item.order ?? result.trace.findIndex(trace => trace.nodeId === item.nodeIds[0]) }));
  result.trace.forEach((trace, order) => {
    const node = ctx.nodeMap.get(trace.nodeId);
    if (!node) return;
    const base = { nodeIds: [node.id], conditions: trace.conditions, order, frameId: trace.frameId, framePath: trace.framePath, scopeNodeId: trace.scopeNodeId, resolution: trace.conditions.some(c => c.includes('端点候选')) ? 'candidate' : 'static' };
    if (node.kind === 'form-field' && trace.role !== 'render-update') items.push({ ...base, kind: 'input', label: node.label, detail: node.meta.model });
    if (node.kind === 'assignment' && !node.meta.declaration) {
      const assignedFields = fieldFor(node);
      const container = containers.find(item => item.fileId === node.fileId && normalized(item.meta.model) === normalized(node.meta.target));
      if (container && ['true', 'false'].includes(trace.value)) items.push({ ...base, kind: trace.value === 'true' ? 'open' : 'close', label: trace.value === 'true' ? '打开表单' : '关闭表单', detail: node.meta.target, nodeIds: [node.id, container.id] });
      else for (const field of assignedFields) items.push({ ...base, kind: 'field', label: `更新「${field.label}」`, detail: `${node.meta.target} ← ${node.meta.value}`, values: [{ field: field.label, value: trace.value || '取值未确定' }], nodeIds: [node.id, field.id] });
    }
    if (node.kind === 'render-binding') items.push({ ...base, kind: 'display', label: '显示更新后的数据', detail: node.meta.expression || node.label });
    if (node.kind === 'ui-container' && trace.role === 'render-update' && ['true', 'false'].includes(trace.value) && !items.some(item => ['open', 'close'].includes(item.kind) && item.nodeIds.includes(node.id))) items.push({ ...base, kind: trace.value === 'true' ? 'open' : 'close', label: trace.value === 'true' ? '打开表单' : '关闭表单', detail: `${node.meta.model} ← ${trace.value}` });
    if (node.kind === 'error') items.push({ ...base, kind: 'error', label: '抛出异常', detail: node.meta.expression || node.label, outcome: 'exception', outcomeDetail: '当前函数在此抛出；上层可能捕获，不能据此断言整个场景失败或写入回滚。' });
    if (node.kind === 'condition' && trace.role !== 'event-availability' && trace.depth <= 6) items.push({ ...base, kind: 'rule', label: `判断 ${node.meta.expression || node.label}`, detail: trace.binding });
    if (node.kind === 'message') items.push({ ...base, kind: 'message', label: '发送消息', detail: node.label });
    if (['trigger', 'event-listener'].includes(node.kind)) items.push({ ...base, kind: 'wait', label: order === 0 ? node.kind === 'trigger' ? '由定时条件触发' : '收到消息后处理' : node.kind === 'trigger' ? '登记定时处理' : '登记消息处理', detail: node.label, ...(order > 0 ? { outcome: 'waiting', outcomeDetail: '这里只登记后续回调，需等待独立触发；不表示回调已经执行。' } : {}) });
    // Known UI message APIs describe an observable outcome, never infer success
    // from arbitrary function names such as saveSuccess().
    if (node.kind === 'call' && /^(ElMessage|message|notification)\.(success|error|warning|info)$/.test(node.meta.callee || '')) items.push({ ...base, kind: 'notice', label: '显示处理提示', detail: node.meta.args?.[0] || node.label });
  });
  const seen = new Set(), unique = [];
  for (const item of items.sort((a, b) => a.order - b.order)) {
    const key = JSON.stringify([item.kind, item.frameId, item.nodeIds, item.conditions, item.values, item.detail]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...item, id: `${result.id}:business:${unique.length}`, label: clip(item.label), detail: clip(item.detail), resolution: item.resolution || (item.conditions.some(c => c.includes('端点候选')) ? 'candidate' : 'static'), branch: item.branch === 'exception' || item.conditions.some(c => /异常分支|校验未通过/.test(c)) ? 'exception' : 'conditional' });
  }
  const principal = unique.filter(item => ['validation', 'write', 'close', 'message', 'error'].includes(item.kind));
  const fallback = unique.filter(item => ['field', 'input', 'read', 'display', 'request', 'open', 'wait'].includes(item.kind));
  const labels = [...new Set((principal.length ? principal : fallback).map(item => item.label))];
  return { items: unique, summary: labels.slice(0, 5).join('；') + (labels.length > 5 ? `；另有 ${labels.length - 5} 项作用` : ''), ...describeOutcomes(unique, result.truncated), complete: false };
}
