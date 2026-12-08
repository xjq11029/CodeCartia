// Provenance belongs to abstract values, never to matching names or values.
// It denotes a captured HTTP result occurrence, not a database row identity.
export const HANDOFF_BUDGET = Object.freeze({ origins: 8, depth: 5, values: 256, fields: 40, transfers: 64 });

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
      const key = JSON.stringify([item.source.id, item.path]);
      const previous = unique.get(key);
      if (previous) unique.set(key, { ...previous, conditional: previous.conditional || item.conditional });
      else if (unique.size < HANDOFF_BUDGET.origins) unique.set(key, item);
      else this.limited();
    }
    return [...unique.values()];
  }
  project(value, key, child) {
    if (!value.resultOrigins?.length) return child;
    return { ...child, resultOrigins: value.resultOrigins.map(origin => ({ ...origin, path: [...origin.path, String(key)] })) };
  }
  join(left, right, value) {
    const key = origin => JSON.stringify([origin.source.id, origin.path]);
    const a = left?.resultOrigins || [], b = right?.resultOrigins || [];
    const aKeys = new Set(a.map(key)), bKeys = new Set(b.map(key));
    const origins = this.origins([
      ...a.map(origin => ({ ...origin, conditional: origin.conditional || !bKeys.has(key(origin)) })),
      ...b.map(origin => ({ ...origin, conditional: origin.conditional || !aKeys.has(key(origin)) }))
    ]);
    return origins.length ? { ...value, resultOrigins: origins } : value;
  }
  response(value, source, path = [], seen = new Set(), budget = { left: HANDOFF_BUDGET.values }) {
    if (!value || !['literal', 'object', 'unknown', 'row', 'array'].includes(value.t)) return value;
    if (path.length > HANDOFF_BUDGET.depth || --budget.left < 0 || seen.has(value)) {
      this.limited();
      return { t: 'unknown', text: '结果来源超出展开范围', props: new Map() };
    }
    const visited = new Set(seen).add(value);
    const copy = { ...value, resultOrigins: [{ source, path, conditional: false }] };
    if (value.props) copy.props = new Map([...value.props].map(([key, item]) => [key, this.response(item, source, [...path, key], visited, budget)]));
    if (value.items) copy.items = value.items.map((item, i) => this.response(item, source, [...path, String(i)], visited, budget));
    if (value.item) copy.item = this.response(value.item, source, [...path, '*'], visited, budget);
    return copy;
  }
  consume(value, target, show) {
    const active = this.runtime.active;
    if (!active) return;
    const groups = new Map(), budget = { left: HANDOFF_BUDGET.values, fields: 0 };
    const visit = (item, path, seen) => {
      if (!item || !['literal', 'object', 'unknown', 'row', 'array'].includes(item.t)) return;
      if (path.length > HANDOFF_BUDGET.depth || --budget.left < 0 || seen.has(item)) { this.limited(); return; }
      const children = [...(item.props || []), ...(item.items || []).map((v, i) => [String(i), v]), ...(item.item ? [['*', item.item]] : [])];
      if (children.length) {
        const visited = new Set(seen).add(item);
        for (const [key, child] of children) visit(child, [...path, key], visited);
        return;
      }
      for (const origin of item.resultOrigins || []) {
        if (budget.fields++ >= HANDOFF_BUDGET.fields) { this.limited(); return; }
        if (!groups.has(origin.source.id)) groups.set(origin.source.id, { source: origin.source, target, fields: [] });
        groups.get(origin.source.id).fields.push({ sourcePath: origin.path, targetPath: path, value: show(item), conditional: origin.conditional });
      }
    };
    visit(value, [], new Set());
    for (const transfer of groups.values()) {
      if (active.resultHandoffs.length >= HANDOFF_BUDGET.transfers) { this.limited(); break; }
      active.resultHandoffs.push(transfer);
    }
  }
}

export function buildResultHandoffs(ctx, results) {
  const steps = new Map(ctx.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step }])));
  const routes = new Map(ctx.scenarios.filter(scene => scene.kind === 'route').map(scene => [scene.entryIds[0], scene]));
  const handoffs = [];
  for (const { scene, step } of steps.values()) {
    const result = results.get(step.id);
    step.resultHandoffCoverage = { complete: false, truncated: Boolean(step.truncated || result.handoffTruncated), budget: { ...HANDOFF_BUDGET } };
    for (const transfer of result.resultHandoffs) {
      const sourceStep = steps.get(transfer.source.stepId);
      if (!sourceStep || !sourceStep.step.nodeIds.includes(transfer.source.responseNodeId) || !sourceStep.step.nodeIds.includes(transfer.source.requestNodeId)) {
        step.resultHandoffCoverage.truncated = true;
        continue;
      }
      const sourceRoute = routes.get(transfer.source.routeId), targetRoute = routes.get(transfer.target.routeId);
      const truncated = Boolean(step.truncated || sourceStep.step.truncated || result.handoffTruncated || results.get(sourceStep.step.id)?.handoffTruncated);
      if (truncated) step.resultHandoffCoverage.truncated = true;
      handoffs.push({ id: `handoff:${step.id}:${handoffs.length}`, ...transfer,
        source: { ...transfer.source, scenarioId: sourceStep.scene.id, routeScenarioId: sourceRoute?.id, routeStepId: sourceRoute?.steps[0]?.id },
        target: { ...transfer.target, scenarioId: scene.id, stepId: step.id, routeScenarioId: targetRoute?.id, routeStepId: targetRoute?.steps[0]?.id },
        resolution: 'candidate', complete: false, truncated,
        caveat: '这是同一可选操作上下文中的接口结果字段传递；不证明数据库同一实例、实际执行先后或业务完成。端点、响应分支及客户端异常处理仍需核对。' });
    }
  }
  ctx.resultHandoffs = handoffs;
}
