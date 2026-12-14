import ts from 'typescript';

// These are analysis values only. Registration never installs or runs a real
// Axios interceptor. Each captured client has its own immutable handler list.
export const CLIENT_BUDGET = Object.freeze({ interceptors: 24 });
const literal = value => ({ t: 'literal', value });
const unknown = text => ({ t: 'unknown', text, props: new Map() });
const object = props => ({ t: 'object', props: new Map(Object.entries(props)) });
const unique = values => [...new Set(values)];
const memberName = node => ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;

export class ClientFlow {
  constructor(runtime) { this.runtime = runtime; this.defaults = new Map(); this.sequence = 0; this.handled = new Set(); }
  binding(node, record) {
    const script = this.runtime.ctx.script;
    const binding = script.resolve(node, script.scopes.get(node) || record.scope);
    if (binding?.specifier === 'axios') return `axios:${record.file.projectId}`;
    return script.bindingIdentity(binding);
  }
  mutations() {
    const ctx = this.runtime.ctx;
    if (ctx.clientMutations) return ctx.clientMutations;
    const rows = [];
    for (const record of ctx.script.records.values()) {
      const visit = node => {
        if (['interceptors', 'defaults'].includes(memberName(node))) {
          // One audit entry for the complete call/write. Reads are harmless.
          let outer = node;
          while (outer.parent && (ts.isPropertyAccessExpression(outer.parent) || ts.isElementAccessExpression(outer.parent))) outer = outer.parent;
          const operation = outer.parent;
          if ((ts.isCallExpression(operation) && operation.expression === outer)
            || (ts.isBinaryExpression(operation) && operation.left === outer && operation.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && operation.operatorToken.kind <= ts.SyntaxKind.LastAssignment)) {
            rows.push({ key: this.binding(node.expression, record), projectId: record.file.projectId,
              token: `${record.file.id}:${operation.getStart(record.ast)}`, node: operation, record });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(record.ast);
    }
    ctx.clientMutations = rows;
    return rows;
  }
  setup(node) {
    let found = false;
    const visit = child => {
      if (['interceptors', 'defaults'].includes(memberName(child))) found = true;
      if (!ts.isFunctionLike(child)) ts.forEachChild(child, visit);
    };
    visit(node); return found;
  }
  handledAt(node, env) { this.handled.add(`${env.record.file.id}:${node.getStart(env.record.ast)}`); }
  external(library, name, record) {
    if (library !== 'axios') return { t: 'external', library, name };
    const key = `axios:${record.file.projectId}`;
    if (!this.defaults.has(key)) this.defaults.set(key, this.create(undefined, key));
    const client = this.defaults.get(key);
    return ['default', '*'].includes(name) ? client : this.get(client, name);
  }
  create(config, key, base) {
    const defaults = object(Object.fromEntries(base?.props.get('defaults')?.props || []));
    if (config?.props) for (const [name, value] of config.props) defaults.props.set(name, value);
    defaults.open = Boolean(config && (config.t !== 'object' || config.open)) || Boolean(base?.props.get('defaults')?.open);
    return { t: 'axios-client', library: 'axios', key, props: new Map([
      ['defaults', defaults], ['response', { t: 'array', items: [] }], ['request', { t: 'array', items: [] }]
    ]) };
  }
  get(value, key) {
    if (value.t === 'axios-client') {
      if (key === 'defaults') return value.props.get('defaults');
      if (key === 'interceptors') return { t: 'axios-interceptors', client: value };
      return { t: 'external', library: 'axios', name: key, client: value };
    }
    if (value.t === 'axios-interceptors') return { t: 'axios-manager', client: value.client, kind: key };
    if (value.t === 'axios-manager') return { t: 'external', name: key, manager: value };
  }
  registration(receiver, member, args, node, env, fact) {
    if (receiver?.t !== 'axios-manager') return;
    const runtime = this.runtime, client = receiver.client, kind = receiver.kind, previous = client.props.get(kind);
    this.handledAt(node, env);
    if (!['request', 'response'].includes(kind) || !['use', 'eject', 'clear'].includes(member)) {
      runtime.write(client.props, 'unknown', literal(true)); return unknown('拦截器操作未解析');
    }
    if (member === 'clear') { runtime.write(client.props, kind, { t: 'array', items: [] }); return literal(undefined); }
    if (previous?.t !== 'array') return unknown('拦截器注册顺序未确定');
    if (member === 'eject') {
      runtime.write(client.props, kind, args[0]?.t === 'literal'
        ? { t: 'array', items: previous.items.filter(item => item.id !== args[0].value) } : unknown('移除的拦截器未确定'));
      return literal(undefined);
    }
    if (previous.items.length >= CLIENT_BUDGET.interceptors) {
      runtime.write(client.props, kind, unknown('拦截器数量超过预算'));
      runtime.write(client.props, 'truncated', literal(true)); runtime.asyncFlow.limited();
      return unknown('拦截器登记预算');
    }
    const id = `interceptor:${++this.sequence}`;
    runtime.write(client.props, kind, { t: 'array', items: [...previous.items, { id, args: args.slice(0, 2), fact, env }] });
    return literal(id);
  }
  policy(client, config, node, env) {
    const reasons = [];
    if (!client) return { known: false, reasons: ['客户端包装或实例绑定尚未解析'], handlers: [] };
    for (const source of [client.props.get('defaults'), config].filter(Boolean)) {
      if (source.t !== 'object' || source.open) reasons.push('客户端配置包含未解析字段');
      for (const key of ['validateStatus', 'transformResponse', 'transformRequest', 'adapter']) {
        if (source.props?.has(key)) reasons.push(`自定义 ${key} 尚未核验`);
      }
    }
    const responses = client.props.get('response'), requests = client.props.get('request');
    if (requests?.t !== 'array' || requests.items.length) reasons.push('请求拦截器可能改变请求与状态策略，尚未核验');
    if (responses?.t !== 'array') reasons.push('响应拦截器的登记或移除顺序未确定');
    if (responses?.t === 'array' && responses.items.length > 1) reasons.push('多个响应拦截器的执行顺序尚未核验');
    if (client.props.has('unknown')) reasons.push('存在未解析的客户端变更');
    // Unvisited mutations are not silently ignored. Unknown targets remain a
    // conservative project boundary; resolved unrelated instances stay separate.
    for (const row of this.mutations()) {
      if (row.projectId !== env.record.file.projectId || (row.key && row.key !== client.key) || this.handled.has(row.token)) continue;
      // A later statement in this same invocation cannot change this request.
      const scope = this.runtime.ctx.script.scopes.get(row.node), current = this.runtime.ctx.script.scopes.get(node);
      if (row.record === env.record && scope?.owner === current?.owner && row.node.getStart(row.record.ast) > node.getStart(env.record.ast)) continue;
      reasons.push('客户端存在未展开的条件、函数或动态配置登记');
    }
    if (client.props.has('truncated')) this.runtime.asyncFlow.limited();
    return { known: !reasons.length, reasons: unique(reasons), handlers: responses?.t === 'array' ? responses.items : [] };
  }
  apply(promise, policy, conditions, env, depth, show) {
    const runtime = this.runtime, initialRefs = runtime.asyncFlow.variants(promise).flatMap(item => item.refs || []);
    const call = runtime.active?.asyncCalls.find(call => initialRefs.some(ref => ref.callId === call.id));
    if (call) call.clientProcessing = { status: policy.known ? 'modeled' : 'unknown', reasons: policy.reasons,
      registrations: policy.handlers.map((handler, index) => ({ registrationOrder: index + 1, nodeId: handler.fact?.id,
        fulfilledNodeId: handler.args[0]?.fact?.id, rejectedNodeId: handler.args[1]?.fact?.id })), budget: { ...CLIENT_BUDGET } };
    if (!policy.known) return promise;
    let output = promise;
    for (const [index, handler] of policy.handlers.entries()) {
      runtime.record(handler.fact, conditions, depth, undefined, 'client-registration');
      output = runtime.asyncFlow.chain(output, 'then', handler.args, conditions, env, depth + 1, handler.fact, false,
        `响应拦截器 #${index + 1}`);
    }
    if (call && policy.handlers.length) for (const result of call.results) result.clientResults = runtime.asyncFlow.variants(output)
      .filter(item => item.refs?.some(ref => ref.resultId === result.id))
      .map(item => ({ settlement: item.kind, value: show(item.value), conditions: item.conditions }));
    return output;
  }
}
