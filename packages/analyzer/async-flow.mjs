// Abstract Promise settlements only. No inspected code or microtasks execute.
export const ASYNC_BUDGET = Object.freeze({ variants: 32, branches: 256, calls: 64, evidence: 80, checks: 16000 });
const literal = value => ({ t: 'literal', value });
const unknown = text => ({ t: 'unknown', text, props: new Map() });
const object = props => ({ t: 'object', props: new Map(Object.entries(props)) });
const unique = values => [...new Set(values)];
export class TraceThrow { constructor(exits) { this.exits = exits; } }

export class AsyncFlow {
  constructor(runtime) { this.runtime = runtime; }
  refs(conditions = []) {
    return conditions.flatMap(condition => (this.runtime.active?.asyncGuards.get(condition) || []).map(({ callId, resultId }) => ({ callId, resultId })));
  }
  limited() { if (this.runtime.active) this.runtime.active.asyncTruncated = true; }
  promise(variants) {
    const flattened = variants.flatMap(item => item.kind === 'fulfilled' && item.value?.t === 'promise'
      ? this.variants(item.value).map(inner => ({ ...inner, conditions: unique([...item.conditions, ...inner.conditions]), refs: unique([...(item.refs || []), ...(inner.refs || [])]) })) : [item]);
    for (const item of flattened) item.refs = [...new Map([...(item.refs || []), ...this.refs(item.conditions)].map(ref => [`${ref.callId}:${ref.resultId}`, ref])).values()];
    if (flattened.length > ASYNC_BUDGET.variants) {
      this.limited();
      return { t: 'promise', variants: [...flattened.slice(0, ASYNC_BUDGET.variants - 2), ...this.uncertain('异步分支超过预算')] };
    }
    return { t: 'promise', variants: flattened };
  }
  uncertain(reason) { return ['fulfilled', 'rejected'].map(kind => ({ kind, value: unknown(reason), conditions: [reason], refs: [] })); }
  variants(value) { return value.variants || [{ kind: 'fulfilled', value: value.value, conditions: [value.condition || 'Promise 正常返回'], refs: [] }]; }
  guard(variants, stage, conditions) {
    const active = this.runtime.active;
    const refs = unique(variants.flatMap(item => item.refs || []));
    const label = `${stage}：${variants.map(item => item.conditions.join('；') || (item.kind === 'fulfilled' ? '正常返回' : '拒绝')).join(' 或 ')}`;
    // Guards are bounded, distinct within the current action and carry exact
    // result occurrence references separately from their human-readable text.
    const guard = `${label.slice(0, 900)} [异步分支 ${active ? ++active.asyncGuardSequence : 0}]`;
    if (active) active.asyncGuards.set(guard, refs.map(ref => ({ ...ref, stage })));
    conditions.push(guard);
    return guard;
  }
  observe(variants, mode, fact) {
    const active = this.runtime.active;
    if (!active) return;
    for (const ref of variants.flatMap(item => item.refs || [])) {
      const result = active.asyncCalls.find(call => call.id === ref.callId)?.results.find(result => result.id === ref.resultId);
      if (result && !result.observers.some(item => item.mode === mode && item.nodeId === fact?.id)) result.observers.push({ mode, nodeId: fact?.id });
    }
  }
  settle(value, conditions, fact) {
    if (value?.t !== 'promise') return value;
    const variants = this.variants(value), success = variants.filter(item => item.kind === 'fulfilled'), failures = variants.filter(item => item.kind === 'rejected');
    this.observe(variants, 'await', fact);
    const exits = failures.map(item => {
      const guards = [...conditions]; this.guard([item], 'await 拒绝，转入异常路径', guards);
      return { kind: 'throw', value: item.value, conditions: guards, refs: item.refs };
    });
    if (!success.length) throw new TraceThrow(exits);
    this.runtime.failureSink?.push(...exits);
    this.guard(success, 'await 正常返回后继续', conditions);
    return success.map(item => item.value).reduce((a, b) => this.runtime.join(a, b));
  }
  chain(value, member, args, conditions, env, depth, fact, awaited = false, clientStage) {
    const runtime = this.runtime, variants = this.variants(value), output = [];
    this.observe(variants, clientStage ? 'response-interceptor' : member, fact);
    const actions = variants.map(item => () => {
      if (runtime.active && ++runtime.active.asyncBranches > ASYNC_BUDGET.branches) { this.limited(); output.push(...this.uncertain('异步回调展开超过预算').map(row => ({ ...row, refs: item.refs }))); return; }
      const handler = member === 'finally' ? args[0] : member === 'catch' ? item.kind === 'rejected' && args[0] : item.kind === 'fulfilled' ? args[0] : args[1];
      if (handler?.t !== 'function') {
        if (handler?.t === 'unknown') {
          runtime.active?.notes.add('Promise 回调绑定未解析；其返回、抛出与字段变换保留未知。');
          output.push(...this.uncertain('Promise 回调绑定未解析').map(row => ({ ...row, refs: item.refs })));
        } else output.push(item);
        return;
      }
      const guards = unique([...conditions, ...item.conditions]);
      this.guard([item], clientStage ? `${clientStage}：${item.kind === 'fulfilled' ? '正常处理' : '拒绝处理'}` : member === 'finally' ? 'finally 收尾处理' : item.kind === 'fulfilled' ? 'then 正常处理' : 'catch/then 拒绝处理', guards);
      const oldSink = runtime.failureSink; runtime.failureSink = [];
      let returned;
      try {
        runtime.record(fact, guards, depth, undefined, 'async-handler');
        const next = runtime.branchValue(runtime.invoke(handler, member === 'finally' ? [] : [item.value], guards, depth + 1, fact));
        const nextVariants = next?.t === 'promise' ? this.variants(next) : [{ kind: 'fulfilled', value: next, conditions: guards, refs: item.refs }];
        output.push(...nextVariants.map(nextItem => member === 'finally' && nextItem.kind === 'fulfilled'
          ? { ...item, conditions: unique([...guards, ...nextItem.conditions]) }
          : { ...nextItem, conditions: unique([...guards, ...nextItem.conditions]), refs: unique([...(item.refs || []), ...(nextItem.refs || [])]) }));
      } catch (error) {
        if (!(error instanceof TraceThrow)) throw error;
        returned = true;
        output.push(...error.exits.map(exit => ({ ...exit, kind: 'rejected', refs: unique([...(item.refs || []), ...(exit.refs || [])]) })));
      } finally {
        output.push(...runtime.failureSink.map(exit => ({ ...exit, kind: 'rejected', refs: unique([...(item.refs || []), ...(exit.refs || [])]) })));
        runtime.failureSink = oldSink;
      }
      return { returned, exits: [] };
    });
    // The caller can continue before an unawaited callback runs. Do not use
    // its candidate writes as definite state for the next synchronous line.
    if (!awaited) actions.push(() => undefined);
    const previousCompletion = runtime.completionUncertain;
    runtime.completionUncertain ||= !awaited;
    try { runtime.alternatives(actions, env); }
    finally { runtime.completionUncertain = previousCompletion; }
    return this.promise(output);
  }
  http(fact, requestNumber, responses, conditions, client, policyKnown) {
    const active = this.runtime.active;
    const call = { id: `${active.evidenceStepId}:async:${requestNumber}`, requestNodeId: fact.id, requestNumber,
      ...this.runtime.frameInfo(), client, policy: policyKnown ? 'axios-default' : 'unknown', conditions: [...conditions], results: [] };
    if (active.asyncCalls.length < ASYNC_BUDGET.calls) active.asyncCalls.push(call); else this.limited();
    const variants = [];
    for (const response of responses.slice(0, ASYNC_BUDGET.variants / 2)) {
      const decisionKnown = policyKnown && ((response.status >= 200 && response.status < 300) || (response.status >= 400 && response.status < 600));
      const kinds = decisionKnown ? [response.status < 300 ? 'fulfilled' : 'rejected'] : ['fulfilled', 'rejected'];
      for (const kind of kinds) {
        const result = { id: `${call.id}:${call.results.length}`, responseNodeId: response.source?.responseNodeId, responseFrameId: response.source?.responseFrameId, status: response.status, settlement: kind,
          conditions: unique([...conditions, ...(response.source?.conditions || []), `请求 #${requestNumber}：HTTP ${response.status ?? '状态未知'}${decisionKnown ? '' : '；客户端策略、状态或重定向未核验'}`]),
          observers: [], continuations: [] };
        call.results.push(result);
        const envelope = object({ data: response.body, status: response.status === undefined ? unknown('HTTP 状态未知') : literal(response.status) });
        let value = client === 'axios' ? kind === 'fulfilled' ? envelope : object({ response: envelope, message: unknown('HTTP 请求被拒绝') })
          : this.runtime.join(response.body, unknown('客户端包装后的结果未核验'));
        if (!policyKnown) value = this.runtime.join(value, unknown('客户端配置、拦截器或返回形状未核验'));
        variants.push({ kind, value, conditions: result.conditions, refs: [{ callId: call.id, resultId: result.id }] });
      }
    }
    if (responses.length > ASYNC_BUDGET.variants / 2) { this.limited(); variants.push(...this.uncertain('接口响应超过异步分支预算')); }
    if (!responses.length) variants.push(...this.uncertain('未取得候选接口响应；网络、异常或包装结果未知'));
    return this.promise(variants);
  }
  finish(result) {
    let checks = 0;
    const byId = new Map(result.asyncCalls.flatMap(call => call.results.map(item => [item.id, item])));
    outer: for (let order = 0; order < result.trace.length; order++) {
      const trace = result.trace[order];
      for (const condition of trace.conditions) {
        if (++checks > ASYNC_BUDGET.checks) { result.asyncTruncated = true; break outer; }
        for (const ref of result.asyncGuards.get(condition) || []) {
          const item = byId.get(ref.resultId);
          if (!item || item.continuations.some(row => row.order === order && row.stage === ref.stage)) continue;
          if (item.continuations.length >= ASYNC_BUDGET.evidence) { result.asyncTruncated = true; continue; }
          item.continuations.push({ nodeId: trace.nodeId, order, frameId: trace.frameId, stage: ref.stage, conditions: trace.conditions });
        }
      }
    }
    return { calls: result.asyncCalls, coverage: { complete: false, truncated: result.truncated || result.asyncTruncated,
      checks: Math.min(checks, ASYNC_BUDGET.checks), branches: Math.min(result.asyncBranches, ASYNC_BUDGET.branches), budget: { ...ASYNC_BUDGET } } };
  }
}
