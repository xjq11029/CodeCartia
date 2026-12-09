// Only value provenance establishes a request-field use. Resource names and
// equal literals never establish object identity or a missing data-flow edge.
import { checkObjectKeys, KEY_BUDGET } from './keys.mjs';
export const CONSUMPTION_BUDGET = Object.freeze({ uses: 32, fields: 40, depth: 5, values: 256, checks: 16000 });

const samePath = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const consumptionKey = (requestNumber, sourceId) => JSON.stringify([requestNumber, sourceId]);

export function describeIdentity(source, field, selectors, fact, role) {
  if (!source) return { status: 'unverified', detail: '未取得来源字段所属的持久对象依据；对象身份未核验。' };
  if (source.projectId !== fact.projectId || source.resource !== fact.meta.resource) {
    return { status: 'different-resource', detail: '来源与接收操作的资源不同；字段传递不证明它们是同一对象。' };
  }
  if (field.known && selectors.some(selector => selector.known && samePath(selector.path, source.path) && selector.value !== field.value)) {
    return { status: 'conflicting-constraints', detail: '来源对象字段与接收筛选的已知值不相容；不能串为同一对象的生命周期。' };
  }
  if (role === 'selector' || role === 'receiver') return { status: 'same-resource-candidate', detail: '来源字段参与同类资源的筛选；主键、唯一性、数据库实例及其他条件尚未核验。' };
  return { status: 'unverified', detail: '该字段用作写入内容，不能据此确定被写入的对象身份。' };
}

export class ObjectConsumption {
  constructor(runtime) { this.runtime = runtime; }
  limited(transfer) {
    const active = this.runtime.active;
    if (!active) return;
    if (transfer) transfer.consumption.truncated = true;
    active.consumptionTruncated = true;
    active.notes.add('接收端对象消费超过展开预算；未取得的用途和身份约束保持未知。');
  }
  flatten(value, show) {
    const rows = [], budget = { values: 0 }, active = this.runtime.active;
    let truncated = false;
    const visit = (item, path, seen) => {
      if (!item) return;
      if (++active.consumptionChecks > CONSUMPTION_BUDGET.checks || ++budget.values > CONSUMPTION_BUDGET.values
        || path.length > CONSUMPTION_BUDGET.depth || seen.has(item) || rows.length >= CONSUMPTION_BUDGET.fields) { truncated = true; return; }
      if (item.resultIncomplete) truncated = true;
      const opaque = item.t === 'unknown' && item.resultOrigins?.length && !item.resultStructured;
      const children = opaque ? [] : [...(item.props || []), ...(item.items || []).map((value, i) => [String(i), value]), ...(item.item ? [['*', item.item]] : [])];
      if (children.length) {
        const visited = new Set(seen).add(item);
        for (const [key, child] of children) {
          if (rows.length >= CONSUMPTION_BUDGET.fields || budget.values >= CONSUMPTION_BUDGET.values || active.consumptionChecks >= CONSUMPTION_BUDGET.checks) { truncated = true; break; }
          visit(child, [...path, key], visited);
        }
      } else if (!['object', 'array'].includes(item.t)) rows.push({ path, value: show(item), known: item.t === 'literal' && item.value !== undefined, origins: item.resultOrigins || [] });
    };
    visit(value, [], new Set());
    return { rows, truncated };
  }
  storage(fact, receiver, args, conditions, show, modelNodeId, operationId) {
    const runtime = this.runtime, active = runtime.active;
    if (!active || !fact) return;
    const operation = fact.meta.operation, instance = receiver?.t === 'row';
    let selector, writes, viaNodeId;
    if (instance && receiver.selection) { selector = receiver.selection.value; viaNodeId = receiver.selection.nodeId; }
    else if (operation === 'findByPk') {
      const schema = runtime.ctx.nodeMap.get(modelNodeId)?.meta.keyConstraints;
      const primary = !schema?.truncated && schema?.keys.find(key => key.kind === 'primary' && key.usable);
      selector = { t: 'object', props: new Map([[primary?.fields.length === 1 ? primary.fields[0].attribute : '<primary-key>', args[0]]]) };
    }
    else if (operation === 'update' || operation === 'destroy' || /^(findOne|findAll|findAndCountAll|count)$/.test(operation)) {
      const options = operation === 'update' ? args[1] : args[0];
      selector = options?.props?.get('where');
    }
    if (/^(create|bulkCreate|update|upsert)$/.test(operation)) writes = args[0];
    else if (operation === 'save' && instance) writes = { t: 'object', props: receiver.props };
    // Preserve the query operand for an ensuing instance update/save/destroy.
    // It remains a query candidate, never a guarantee that a row exists.
    const selection = !instance && /^(findByPk|findOne|findAll|findAndCountAll)$/.test(operation) && selector
      ? { value: runtime.branchValue(selector), nodeId: fact.id } : receiver?.selection;
    if (!runtime.requestContext || !active.resultHandoffs.length || active.consumptionChecks >= CONSUMPTION_BUDGET.checks) {
      if (runtime.requestContext && active.resultHandoffs.length) this.limited();
      return selection;
    }
    const selected = this.flatten(selector, show), written = this.flatten(writes, show);
    const selectors = selected.rows.map(({ path, value, known }) => ({ path, value, known }));
    const groups = new Map();
    for (const [role, rows] of [[viaNodeId ? 'receiver' : 'selector', selected.rows], ['write', written.rows]]) for (const row of rows) for (const origin of row.origins) {
      if (++active.consumptionChecks > CONSUMPTION_BUDGET.checks) { this.limited(); break; }
      if (origin.consumer?.stepId !== active.evidenceStepId || origin.consumer.requestNumber !== runtime.requestContext.requestNumber) continue;
      const transfer = active.consumptionIndex.get(consumptionKey(origin.consumer.requestNumber, origin.source.id));
      if (!transfer) continue;
      // An omitted handoff field cannot acquire a fabricated consumption proof.
      if (!transfer.fields.some(field => samePath(field.sourcePath, origin.path) && samePath(field.targetPath, origin.consumer.path))) continue;
      if (!groups.has(transfer)) groups.set(transfer, []);
      const fields = groups.get(transfer);
      if (fields.length >= CONSUMPTION_BUDGET.fields) { this.limited(transfer); continue; }
      const field = { sourcePath: origin.path, targetPath: origin.consumer.path, storagePath: row.path,
        role, value: row.value, known: row.known, conditional: Boolean(origin.conditional), ...(origin.record ? { sourceObject: origin.record } : {}) };
      field.identity = describeIdentity(origin.record, field, selectors, fact, role);
      fields.push(field);
    }
    if (selected.truncated || written.truncated) this.limited();
    for (const [transfer, fields] of groups) {
      if (transfer.consumption.uses.length >= CONSUMPTION_BUDGET.uses) { this.limited(transfer); continue; }
      const use = { nodeId: fact.id, projectId: fact.projectId, resource: fact.meta.resource, operation, operationId,
        ...runtime.frameInfo(), conditions: [...conditions], selectors, fields, ...(viaNodeId ? { viaNodeId } : {}),
        truncated: selected.truncated || written.truncated };
      use.objectLinks = checkObjectKeys(runtime.ctx, use, modelNodeId, {
        selectorIncomplete: selector?.open || selector?.t === 'unknown' || selectors.some(item => item.path.some(part => part.startsWith('['))), identityChanged: Boolean(receiver?.identityChanged || receiver?.identityDeleted),
        spend: () => {
          if (++active.keyChecks <= KEY_BUDGET.checks) return true;
          active.notes.add('对象键核验超过每步骤 16000 次字段检查预算，完整键衔接保持未知。');
          this.limited(transfer); return false;
        }
      });
      transfer.consumption.keyBudget = { ...KEY_BUDGET };
      transfer.consumption.uses.push(use);
    }
    return selection;
  }
}
