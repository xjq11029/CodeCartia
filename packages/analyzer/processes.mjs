// Ordered evidence inside one replayed interaction history. Never compute a
// transitive closure of resource names or of independent scenario alternatives.
export const PROCESS_BUDGET = Object.freeze({ events: 96, fields: 40, processes: 16, items: 48, checks: 16000 });
const reads = /^(findOne|findByPk|findAll|findAndCountAll)$/;
const writes = /^(create|bulkCreate|update|upsert|save|destroy)$/;

export function objectHistoryMatters(history, next) {
  const models = new Set(next.resultHandoffs.flatMap(transfer => transfer.fields.map(field => field.sourceObject?.modelNodeId)).filter(Boolean));
  return history.some(action => action.result.objectEvents.some(event => models.has(event.modelNodeId) && (writes.test(event.operation) || event.operation === 'assign')));
}

export class ObjectProcessTrace {
  constructor(runtime) { this.runtime = runtime; this.history = []; }
  add(fact, data, conditions) {
    const active = this.runtime.active;
    if (!active || !fact) return;
    if (active.objectEvents.length >= PROCESS_BUDGET.events) {
      active.objectProcessTruncated = true;
      active.notes.add('对象过程超过每步骤 96 项操作依据，后续过程与断点保持未知。');
      return;
    }
    const event = { id: `${active.evidenceStepId}:object:${active.objectEvents.length + 1}`, stepId: active.evidenceStepId,
      nodeId: fact.id, projectId: fact.projectId, conditions: [...conditions], ...this.runtime.frameInfo(), ...data };
    active.objectEvents.push(event);
    return event;
  }
  fields(value, show) {
    return [...(value?.props || [])].slice(0, PROCESS_BUDGET.fields).map(([field, item]) => ({ field, value: show(item), known: item.t === 'literal' && item.value !== undefined }));
  }
  storage(fact, receiver, args, conditions, show, modelNodeId, awaited) {
    if (!fact) return;
    const operation = fact.meta.operation, instance = receiver?.t === 'row';
    // save() persists dirty instance fields. The abstract row also caches
    // property/method reads, which must never be presented as written fields.
    // Explicit assignments already have their own events and source locations.
    const patch = /^(create|bulkCreate|update|upsert)$/.test(operation) ? args[0] : undefined;
    const unknown = Boolean(patch && (patch.t === 'unknown' || patch.open || [...(patch.props?.keys() || [])].some(key => key.startsWith('['))));
    const changed = operation === 'save' ? Boolean(receiver?.identityChanged)
      : /^(update|upsert)$/.test(operation) && (unknown || this.runtime.keyAttributes(modelNodeId).some(key => patch?.props?.has(key)));
    const truncated = (patch?.props?.size || 0) > PROCESS_BUDGET.fields;
    if (truncated && this.runtime.active) this.runtime.active.objectProcessTruncated = true;
    return this.add(fact, { operation, modelNodeId, resource: fact.meta.resource, awaited: awaited && !this.runtime.completionUncertain,
      receiverId: instance ? receiver.recordOrigin?.id : undefined,
      changesKey: changed, writesUnknown: unknown, writes: this.fields(patch, show), truncated }, conditions);
  }
  assignment(receiver, key, value, fact, conditions, show, dynamic = false) {
    if (receiver?.t !== 'row') return;
    this.add(fact, { operation: 'assign', resource: receiver.resource, modelNodeId: receiver.modelNodeId,
      receiverId: receiver.recordOrigin?.id, awaited: true, changesKey: dynamic || this.runtime.keyAttributes(receiver.modelNodeId).includes(key),
      writesUnknown: dynamic, writes: [{ field: key, value: show(value), known: value.t === 'literal' && value.value !== undefined }] }, conditions);
  }
  finish(result) {
    result.objectHistory = this.history.slice();
    this.history.push(result);
  }
}

const explanations = {
  origin: '此处取得对象结果；它是本段的来源，数据库实例与记录存在性未核验。',
  candidate: '完整键沿此来源传递，保留本次操作候选；不证明写入成功或数据库同一实例。',
  instance: '沿本段已取得的查询结果操作实例；仍需核对条件、记录存在性与实际执行结果。',
  requery: '重新查询取得新的结果观察；保留键传递依据，不把新旧查询结果视为同一数据库实例。',
  'key-change': '对象键被赋值或可能被改写，原键依据在此中断；新键值不自动续接旧对象。',
  delete: '此处尝试删除对象；后续不能继续假定原记录存在，删除是否生效仍未知。',
  'unknown-write': '同一模型存在尚不能排除影响此对象的写入；没有足够筛选依据确定是否命中原记录。',
  'condition-gap': '相邻操作的条件未建立顺序可达依据；不把分支遍历顺序拼成连续过程。',
  unordered: '调用未直接等待完成，未建立与后续操作的完成顺序。',
  'after-break': '前段已中断，当前操作仍保留为代码依据，但不能沿用原对象身份。',
  'requery-after-break': '断点后重新查询；这是新的结果观察，不能恢复此前的对象身份或记录存在性。',
  unlinked: '本次没有取得完整、无条件的同源键依据，不能续接前段对象。',
  truncated: '过程、字段或前后分析依据已截断；未显示的操作可能改变对象，连续性保持未知。'
};

export function buildObjectProcesses(ctx, results) {
  const owners = new Map(ctx.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step }])));
  const processes = [];
  for (const [stepId, { scene, step }] of owners) {
    const result = results.get(stepId), history = [...result.objectHistory, result];
    const coverage = step.objectProcessCoverage = { complete: false, truncated: Boolean(result.objectProcessTruncated), checks: 0, budget: { ...PROCESS_BUDGET } };
    const sources = new Map(), uses = new Map(), current = [];
    const spend = () => {
      if (coverage.checks < PROCESS_BUDGET.checks) { coverage.checks++; return true; }
      coverage.truncated = true; return false;
    };
    // Only sources actually consumed in this terminal step create processes.
    // Earlier steps come from this runtime's replay, never from Step.after.
    sourcesLoop: for (const transfer of result.resultHandoffs) for (const use of transfer.consumption.uses) for (const link of use.objectLinks || []) {
      if (!spend()) break sourcesLoop;
      if (!sources.has(link.source.id) && sources.size >= PROCESS_BUDGET.processes) { coverage.truncated = true; continue; }
      sources.set(link.source.id, link.source);
    }
    if (!sources.size) continue;
    let partial = history.some(item => item.truncated || item.handoffTruncated || item.consumptionTruncated || item.objectProcessTruncated);
    usesLoop: for (const item of history) for (const transfer of item.resultHandoffs) for (const use of transfer.consumption.uses) for (const link of use.objectLinks || []) {
      if (!spend()) break usesLoop;
      if (!sources.has(link.source.id)) continue;
      const key = JSON.stringify([link.source.id, use.operationId]);
      const previous = uses.get(key);
      // Multiple responses may describe the same invocation. A weaker proof
      // must not disappear merely because the other response matches a key.
      if (!previous || previous.link.status === 'key-matched-candidate') uses.set(key, { use, link });
      partial ||= transfer.consumption.truncated || link.truncated;
    }
    const events = history.flatMap(item => item.objectEvents);
    for (const source of sources.values()) {
      const originIndex = events.findIndex(event => event.recordId === source.id);
      const process = { id: `process:${stepId}:${processes.length}`, scenarioId: scene.id, stepId,
        source, items: [], complete: false, databaseIdentity: 'unverified', truncated: partial || originIndex < 0 };
      let broken = false, previous, sourceConditions;
      const receivers = new Set(source.collection ? [] : [source.id]);
      for (const event of originIndex < 0 ? [] : events.slice(originIndex)) {
        if (!spend()) { process.truncated = true; break; }
        const match = uses.get(JSON.stringify([source.id, event.id]));
        const origin = event.recordId === source.id;
        const receiver = event.receiverId && receivers.has(event.receiverId);
        const sameModel = event.modelNodeId && event.modelNodeId === source.modelNodeId && event.projectId === source.projectId;
        const uncertainWrite = sameModel && writes.test(event.operation) && !origin && !match && !receiver;
        if (!origin && !match && !receiver && !uncertainWrite) continue;
        const owner = owners.get(event.stepId);
        if (!owner?.step.nodeIds.includes(event.nodeId)) { process.truncated = true; broken = true; continue; }
        if (process.items.length >= PROCESS_BUDGET.items) { process.truncated = true; break; }
        const isQuery = reads.test(event.operation);
        const keyed = match?.link.status === 'key-matched-candidate';
        const compatible = !previous || previous.conditions.every(condition => event.conditions.includes(condition));
        const inherited = !sourceConditions || sourceConditions.every(condition => event.conditions.includes(condition));
        const status = origin ? 'origin' : broken ? isQuery ? 'requery-after-break' : 'after-break'
          : !compatible || !inherited ? 'condition-gap'
            : uncertainWrite ? 'unknown-write'
              : !keyed && !receiver ? 'unlinked'
                : isQuery ? 'requery' : receiver ? 'instance' : 'candidate';
        const boundary = sameModel && event.changesKey ? 'key-change' : sameModel && event.operation === 'destroy' ? 'delete' : !event.awaited ? 'unordered' : undefined;
        if (origin) sourceConditions = event.conditions;
        const canLink = !origin && !broken && compatible && inherited && (keyed || receiver) && !uncertainWrite;
        process.items.push({ ...event, scenarioId: owner.scene.id, status, detail: explanations[status],
          ...(canLink && previous ? { fromEventId: previous.id } : {}),
          ...(boundary ? { boundary, boundaryDetail: explanations[boundary] } : {}),
          ...(match ? { keyStatus: match.link.status, keyDetail: match.link.detail, selectors: match.use.selectors } : {}) });
        // Keep assignments to newly observed rows visible even after a break.
        // The sticky broken state prevents this from restoring continuity.
        if (event.recordId && isQuery && match) receivers.add(event.recordId);
        if (boundary || ['condition-gap', 'unlinked', 'unknown-write'].includes(status)) broken = true;
        previous = event;
      }
      processes.push(process);
      current.push(process);
    }
    coverage.truncated ||= current.some(process => process.truncated);
    if (coverage.truncated) for (const process of current) {
      process.truncated = true;
      for (const item of process.items) { delete item.fromEventId; item.status = 'truncated'; item.detail = explanations.truncated; }
    }
  }
  ctx.objectProcesses = processes;
}
