// Provenance belongs to abstract values, never to matching names or values.
// It denotes a captured HTTP result occurrence, not a database row identity.
import { CONSUMPTION_BUDGET, consumptionKey } from './consumption.mjs';

export const HANDOFF_BUDGET = Object.freeze({ origins: 8, depth: 5, values: 256, fields: 40, transfers: 64 });
const originKey = origin => JSON.stringify([origin.source.id, origin.path, origin.consumer]);

export class ResultProvenance {
  constructor(runtime) { this.runtime = runtime; }
  limited() {
    if (!this.runtime.active) return;
    this.runtime.active.handoffTruncated = true;
    this.runtime.active.notes.add('结果交接超过来源、字段或展开预算；未取得的交接保持未知。');
  }
  origins(items) {
    const unique = new Map();
    for (const item of items) {
      const key = originKey(item);
      const previous = unique.get(key);
      if (previous) unique.set(key, { ...previous, conditional: previous.conditional || item.conditional });
      else if (unique.size < HANDOFF_BUDGET.origins) unique.set(key, item);
      else this.limited();
    }
    return [...unique.values()];
  }
  project(value, key, child) {
    child = this.recordField(value, key, child);
    if (!value.resultOrigins?.length) return value.resultIncomplete ? { ...child, resultIncomplete: true } : child;
    const origins = value.resultOrigins.filter(origin => {
      if (origin.path.length < HANDOFF_BUDGET.depth) return true;
      this.limited(); return false;
    });
    return origins.length ? { ...child, resultOrigins: origins.map(origin => ({ ...origin, path: [...origin.path, String(key)],
      ...(origin.record ? { record: { ...origin.record, path: [...origin.record.path, String(key)] } } : {}),
      ...(origin.consumer ? { consumer: { ...origin.consumer, path: [...origin.consumer.path, String(key)] } } : {}) })) } : { ...child, resultIncomplete: true };
  }
  recordField(value, key, child) {
    return value.recordOrigin ? { ...child, recordOrigin: { ...value.recordOrigin, ...(value.identityChanged ? { identityChanged: true } : {}), ...(value.identityDeleted ? { identityDeleted: true } : {}), path: [...value.recordOrigin.path, String(key)] } } : child;
  }
  join(left, right, value) {
    const key = originKey;
    const a = left?.resultOrigins || [], b = right?.resultOrigins || [];
    const aKeys = new Set(a.map(key)), bKeys = new Set(b.map(key));
    const origins = this.origins([
      ...a.map(origin => ({ ...origin, conditional: origin.conditional || !bKeys.has(key(origin)) })),
      ...b.map(origin => ({ ...origin, conditional: origin.conditional || !aKeys.has(key(origin)) }))
    ]);
    const structured = item => ['object', 'row', 'array'].includes(item?.t) || item?.resultStructured || Boolean(item?.item);
    const resultIncomplete = left?.resultIncomplete || right?.resultIncomplete || new Set([...a, ...b].map(key)).size > origins.length;
    if (left?.recordOrigin && JSON.stringify(left.recordOrigin) === JSON.stringify(right?.recordOrigin)) value.recordOrigin = left.recordOrigin;
    return origins.length || resultIncomplete ? { ...value, resultOrigins: origins, resultStructured: structured(left) || structured(right), resultIncomplete: Boolean(resultIncomplete) } : value;
  }
  response(value, source, path = [], seen = new Set(), budget = { left: HANDOFF_BUDGET.values }) {
    if (!value || !['literal', 'object', 'unknown', 'row', 'array'].includes(value.t)) return value;
    if (path.length > HANDOFF_BUDGET.depth || --budget.left < 0 || seen.has(value)) {
      this.limited();
      return { t: 'unknown', text: '结果来源超出展开范围', props: new Map(), resultIncomplete: true };
    }
    const visited = new Set(seen).add(value);
    const copy = { ...value, ...(value.t === 'row' ? { t: 'object' } : {}), selection: undefined, resultOrigins: [{ source, path, conditional: false, ...(value.recordOrigin ? { record: { ...value.recordOrigin, ...(value.identityChanged ? { identityChanged: true } : {}), ...(value.identityDeleted ? { identityDeleted: true } : {}) } } : {}) }],
      resultStructured: ['object', 'row', 'array'].includes(value.t) || value.resultStructured || Boolean(value.item) };
    if (value.props) copy.props = new Map([...value.props].map(([key, item]) => [key, this.response(this.recordField(value, key, item), source, [...path, key], visited, budget)]));
    if (value.items) copy.items = value.items.map((item, i) => this.response(item, source, [...path, String(i)], visited, budget));
    if (value.item) copy.item = this.response(value.item, source, [...path, '*'], visited, budget);
    return copy;
  }
  consume(value, target, show) {
    const active = this.runtime.active;
    if (!active) return value;
    const groups = new Map(), budget = { left: HANDOFF_BUDGET.values, fields: 0 };
    const visit = (item, path, seen) => {
      if (!item || !['literal', 'object', 'unknown', 'row', 'array'].includes(item.t)) return;
      if (item.resultIncomplete) this.limited();
      if (path.length > HANDOFF_BUDGET.depth || --budget.left < 0 || seen.has(item)) { this.limited(); return; }
      // Reading a property of an opaque value (e.g. pageNum.length) does not
      // establish that this property is a transmitted object field.
      const opaque = item.t === 'unknown' && item.resultOrigins?.length && !item.resultStructured;
      const children = opaque ? [] : [...(item.props || []), ...(item.items || []).map((v, i) => [String(i), v]), ...(item.item ? [['*', item.item]] : [])];
      if (children.length) {
        const visited = new Set(seen).add(item);
        for (const [key, child] of children) visit(child, [...path, key], visited);
        return;
      }
      for (const origin of item.resultOrigins || []) {
        if (budget.fields++ >= HANDOFF_BUDGET.fields) { this.limited(); return; }
        if (!groups.has(origin.source.id)) groups.set(origin.source.id, { source: origin.source, target, fields: [] });
        groups.get(origin.source.id).fields.push({ sourcePath: origin.path, targetPath: path, value: show(item), known: item.t === 'literal', conditional: origin.conditional,
          ...(origin.record ? { sourceObject: origin.record } : {}) });
      }
    };
    visit(value, [], new Set());
    for (const transfer of groups.values()) {
      if (active.resultHandoffs.length >= HANDOFF_BUDGET.transfers) { this.limited(); break; }
      transfer.consumption = { uses: [], complete: false, truncated: false, budget: { ...CONSUMPTION_BUDGET } };
      active.resultHandoffs.push(transfer);
      active.consumptionIndex.set(consumptionKey(target.requestNumber, transfer.source.id), transfer);
    }
    return groups.size ? this.request(value, target) : value;
  }
  request(value, target, path = [], seen = new Set(), budget = { left: HANDOFF_BUDGET.values }) {
    if (!value || !['literal', 'object', 'unknown', 'row', 'array'].includes(value.t)) return value;
    if (path.length > HANDOFF_BUDGET.depth || --budget.left < 0 || seen.has(value)) {
      this.limited(); return { t: 'unknown', text: '请求字段超出展开范围', props: new Map(), resultIncomplete: true };
    }
    const visited = new Set(seen).add(value), copy = { ...value, ...(value.t === 'row' ? { t: 'object' } : {}), recordOrigin: undefined, selection: undefined };
    if (value.resultOrigins) copy.resultOrigins = value.resultOrigins.map(origin => ({ ...origin,
      consumer: { requestNumber: target.requestNumber, stepId: this.runtime.active.evidenceStepId, path } }));
    if (value.props) copy.props = new Map([...value.props].map(([key, item]) => [key, this.request(item, target, [...path, key], visited, budget)]));
    if (value.items) copy.items = value.items.map((item, i) => this.request(item, target, [...path, String(i)], visited, budget));
    if (value.item) copy.item = this.request(value.item, target, [...path, '*'], visited, budget);
    return copy;
  }
}

export function buildResultHandoffs(ctx, results) {
  const steps = new Map(ctx.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step }])));
  const routes = new Map(ctx.scenarios.filter(scene => scene.kind === 'route').map(scene => [scene.entryIds[0], scene]));
  const handoffs = [];
  for (const { scene, step } of steps.values()) {
    const result = results.get(step.id);
    step.resultHandoffCoverage = { complete: false, truncated: Boolean(step.truncated || result.handoffTruncated || result.consumptionTruncated), budget: { ...HANDOFF_BUDGET } };
    for (const transfer of result.resultHandoffs) {
      const sourceStep = steps.get(transfer.source.stepId);
      if (!sourceStep || !sourceStep.step.nodeIds.includes(transfer.source.responseNodeId) || !sourceStep.step.nodeIds.includes(transfer.source.requestNodeId)) {
        step.resultHandoffCoverage.truncated = true;
        continue;
      }
      const sourceRoute = routes.get(transfer.source.routeId), targetRoute = routes.get(transfer.target.routeId);
      const sourceResult = results.get(sourceStep.step.id);
      const truncated = Boolean(step.truncated || sourceStep.step.truncated || result.handoffTruncated || result.consumptionTruncated || sourceResult?.handoffTruncated || sourceResult?.consumptionTruncated);
      if (truncated) step.resultHandoffCoverage.truncated = true;
      transfer.consumption.truncated ||= truncated;
      if (truncated) for (const use of transfer.consumption.uses) for (const link of use.objectLinks || []) {
        if (['key-matched-candidate', 'conditional-key'].includes(link.status)) {
          link.status = 'unverified'; link.detail = '来源或接收分析已截断；键传递与对象过程未完整核验。';
        }
        link.truncated = true;
        for (const key of link.keys) if (['key-matched-candidate', 'conditional-key'].includes(key.status)) key.status = 'unverified';
      }
      // Evidence must belong to the actual consuming operation, not an
      // independent route expansion with unknown arguments.
      transfer.consumption.uses = transfer.consumption.uses.filter(use => {
        const valid = step.nodeIds.includes(use.nodeId) && (!use.viaNodeId || step.nodeIds.includes(use.viaNodeId));
        if (!valid) transfer.consumption.truncated = step.resultHandoffCoverage.truncated = true;
        return valid;
      });
      handoffs.push({ id: `handoff:${step.id}:${handoffs.length}`, ...transfer,
        source: { ...transfer.source, scenarioId: sourceStep.scene.id, routeScenarioId: sourceRoute?.id, routeStepId: sourceRoute?.steps[0]?.id },
        target: { ...transfer.target, scenarioId: scene.id, stepId: step.id, routeScenarioId: targetRoute?.id, routeStepId: targetRoute?.steps[0]?.id },
        resolution: 'candidate', complete: false, truncated,
        caveat: '这是同一可选操作上下文中的接口结果字段传递；不证明数据库同一实例、实际执行先后或业务完成。端点、响应分支及客户端异常处理仍需核对。' });
    }
  }
  ctx.resultHandoffs = handoffs;
}
