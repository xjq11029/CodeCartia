import ts from 'typescript';

// Bounded abstract interpretation of captured ASTs, never JS evaluation.
// Values below are analysis values, not objects from the inspected application.
const literal = value => ({ t: 'literal', value });
const unknown = text => ({ t: 'unknown', text, props: new Map() });
const object = (props = {}, open = false) => ({ t: 'object', props: new Map(Object.entries(props)), open });
const array = items => ({ t: 'array', items });
const undef = () => literal(undefined);
const truth = value => value?.t === 'literal' ? Boolean(value.value) : ['object', 'array', 'function', 'ref', 'model', 'row', 'form', 'namespace'].includes(value?.t) ? true : undefined;
const show = (value, depth = 0) => value?.t === 'literal' ? JSON.stringify(value.value) ?? 'undefined' : value?.t === 'unknown' ? value.text : value?.t === 'function' ? value.fact?.label || '回调' : value?.t === 'object' && depth < 1 ? `{ ${[...value.props].slice(0, 8).map(([key, item]) => `${key}: ${show(item, depth + 1)}`).join(', ')}${value.props.size > 8 ? ', …' : ''} }` : value?.t || '未知';
const clean = value => value.replaceAll('?.', '.').replaceAll('!', '').replace(/\s+/g, '');
class Environment {
  constructor(parent, record, instance) { this.parent = parent; this.record = record || parent?.record; this.instance = instance || parent?.instance; this.values = new Map(); }
  get(name) { return this.values.has(name) ? this.values.get(name) : this.parent?.get(name) ?? unknown(name); }
  set(name, value, declare = false) {
    if (declare || this.values.has(name) || !this.parent) this.values.set(name, value);
    else this.parent.set(name, value);
  }
}

export class ReaderTrace {
  constructor(ctx) {
    this.ctx = ctx; this.modules = new Map(); this.instances = []; this.active = null; this.setupBudget = 0;
    this.valueIds = new WeakMap(); this.valueSequence = 0; this.readSet = null;
    if (!ctx.traceIndex) {
      const factByStart = new Map();
      for (const node of ctx.nodes) if (node.start !== undefined) {
        const key = `${node.fileId}:${node.start}`;
        if (!factByStart.has(key)) factByStart.set(key, []);
        factByStart.get(key).push(node);
      }
      ctx.traceIndex = { factByStart, entries: new Map(ctx.script.functionEntries.map(entry => [entry.fn.id, entry])) };
    }
    this.factByStart = ctx.traceIndex.factByStart; this.entries = ctx.traceIndex.entries;
  }
  fact(node, env, kind) {
    if (env.record.synthetic || !node) return;
    return (this.factByStart.get(`${env.record.file.id}:${node.getStart(env.record.ast)}`) || []).find(n => !kind || n.kind === kind);
  }
  text(node, env) { return node?.getText(env.record.ast) || ''; }
  record(fact, conditions = [], depth = 0, binding, role) {
    if (!this.active || !fact) return;
    if (this.active.trace.length >= 1800) { this.active.truncated = true; return; }
    const conditionsAll = [...new Set([...conditions])];
    this.active.trace.push({ nodeId: fact.id, depth, conditions: conditionsAll, binding, role: role || fact.kind });
    this.active.nodeIds.add(fact.id);
  }
  dynamicFact(node, env, kind, label, meta) {
    const loc = this.ctx.script.location(env.record, node);
    return this.ctx.addNode({ ...loc, kind, label, meta, detail: this.text(node, env), conditions: [] });
  }
  get(value, key, conditions = [], depth = 0) {
    if (!value) return unknown(String(key));
    if (this.readSet) this.readSet.add(this.valueKey(value, key));
    if (value.t === 'namespace') return this.export(value.record, key);
    if (value.t === 'external') return { ...value, name: `${value.name}.${key}` };
    if (value.t === 'ref' && key === 'value') return value.value;
    if (value.t === 'computed' && key === 'value') return this.invoke(value.fn, [], conditions, depth + 1);
    if (value.t === 'field-ref' && key === 'value') return this.get(value.object, value.key, conditions, depth);
    if (value.t === 'array') return key === 'length' ? literal(value.items.length) : value.items[Number(key)] ?? unknown(`数组[${key}]`);
    if (value.t === 'row' && key === 'dataValues') return value;
    if (value.props) {
      if (value.props.has(key)) return value.props.get(key);
      if (value.t === 'unknown' || value.open) { const child = unknown(`${show(value)}.${key}`); value.props.set(key, child); return child; }
      return undef();
    }
    if (value.t === 'literal' && value.value != null && key === 'length') return literal(String(value.value).length);
    return unknown(`${show(value)}.${key}`);
  }
  put(value, key, next) {
    if (!value) return;
    this.active?.changed.add(this.valueKey(value, key));
    if (value.t === 'ref' && key === 'value') value.value = next;
    else if (value.t === 'field-ref' && key === 'value') this.put(value.object, value.key, next);
    else if (value.props) value.props.set(key, next);
  }
  valueKey(value, key) {
    if (!this.valueIds.has(value)) this.valueIds.set(value, ++this.valueSequence);
    return `${this.valueIds.get(value)}:${key}`;
  }
  bind(name, value, env, declare = true) {
    if (ts.isIdentifier(name)) env.set(name.text, value, declare);
    else if (ts.isObjectBindingPattern(name)) for (const element of name.elements) {
      let item = element.dotDotDotToken ? value : this.get(value, (element.propertyName || element.name).getText(env.record.ast).replace(/['"]/g, ''));
      if (item.t === 'literal' && item.value === undefined && element.initializer) item = this.eval(element.initializer, env);
      this.bind(element.name, item, env, declare);
    }
    else if (ts.isArrayBindingPattern(name)) name.elements.forEach((element, i) => { if (ts.isBindingElement(element)) this.bind(element.name, this.get(value, String(i)), env, declare); });
  }
  function(node, env) {
    const entry = this.ctx.script.functions.get(node);
    return { t: 'function', node, env, fact: entry?.fn };
  }
  module(record, instance) {
    if (!record) return null;
    if (!instance && this.modules.has(record.file.id)) return this.modules.get(record.file.id);
    const env = new Environment(null, record, instance);
    if (!instance) this.modules.set(record.file.id, env);
    if (instance) instance.env = env;
    const active = this.active;
    if (!instance) this.active = null;
    for (const statement of record.ast.statements) if (ts.isFunctionDeclaration(statement) && statement.name) env.set(statement.name.text, this.function(statement, env), true);
    for (const statement of record.ast.statements) {
      if (ts.isImportDeclaration(statement)) {
        const target = this.ctx.resolveFile(record.file.id, statement.moduleSpecifier.text), targetRecord = target && this.ctx.script.records.get(target.id);
        const load = imported => targetRecord && !target?.path.endsWith('.vue') ? this.export(targetRecord, imported) : { t: 'external', name: imported, library: statement.moduleSpecifier.text };
        const clause = statement.importClause;
        if (clause?.name) env.set(clause.name.text, load('default'), true);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const binding of clause.namedBindings.elements) env.set(binding.name.text, load(binding.propertyName?.text || binding.name.text), true);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) env.set(clause.namedBindings.name.text, targetRecord ? { t: 'namespace', record: targetRecord } : { t: 'external', name: '*', library: statement.moduleSpecifier.text }, true);
      } else if (ts.isVariableStatement(statement)) this.statement(statement, env, [], 0);
      else if (ts.isExpressionStatement(statement)) {
        const expression = statement.expression;
        if (instance && ts.isCallExpression(expression) && /^(defineExpose|onMounted|onBeforeMount|onActivated|watch|watchEffect)$/.test(this.text(expression.expression, env))) this.eval(expression, env);
        if (ts.isBinaryExpression(expression) && /^(module\.)?exports/.test(this.text(expression.left, env))) this.eval(expression.right, env);
      }
    }
    if (!instance) this.active = active;
    return env;
  }
  export(record, name) {
    if (!record) return unknown(`导出 ${name}`);
    const env = this.module(record), binding = record.exports.get(name);
    if (!binding) return unknown(`${record.file.path}:${name}`);
    if (binding.fn) { const entry = this.entries.get(binding.fn.id); return entry ? this.function(entry.node, env) : unknown(name); }
    if (binding.import) return this.export(this.ctx.script.records.get(binding.targetFileId), binding.imported);
    const existing = env.values.get(binding.name);
    if (existing) return existing;
    return binding.init ? this.eval(binding.init, env) : unknown(name);
  }
  createInstance(fileId, props = object(), parent, component) {
    if (this.instances.length >= 45 || parent?.ancestry.includes(fileId)) {
      if (!this.ctx.diagnostics.some(d => d.code === 'COMPONENT_BOUNDARY' && d.fileId === fileId)) this.ctx.diagnostic('COMPONENT_BOUNDARY', '组件数量或递归边界：此使用位置未继续展开。', fileId);
      return null;
    }
    const descriptor = this.ctx.vue.get(fileId), record = this.ctx.script.records.get(fileId);
    if (!descriptor || !record) return null;
    const instance = { id: `i${this.instances.length}`, descriptor, props, parent, component, ancestry: [...(parent?.ancestry || []), fileId], lifecycles: [], exposed: object() };
    this.instances.push(instance); this.module(record, instance);
    for (const ref of descriptor.refs) {
      const value = instance.env.get(ref.name);
      if (value.t === 'ref' && ['el-form', 'form'].includes(ref.tag)) value.value = { t: 'form', instance, name: ref.name };
    }
    for (const child of descriptor.components) {
      const childProps = object(Object.fromEntries(Object.entries(child.meta.attrs).map(([key, val]) => [key, literal(val)])));
      for (const [name, expression] of Object.entries(child.meta.props)) childProps.props.set(name, this.expression(expression, instance.env));
      const nested = this.createInstance(child.meta.componentFileId, childProps, instance, child);
      if (nested && child.meta.ref) { const ref = instance.env.get(child.meta.ref); if (ref.t === 'ref') ref.value = nested.exposed; }
    }
    return instance;
  }
  expression(source, env, conditions = [], depth = 0) {
    if (!source) return undef();
    const ast = ts.createSourceFile('expression.ts', `(${source})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const expressionEnv = new Environment(env, { ...env.record, ast, synthetic: true });
    return this.eval(ast.statements[0]?.expression, expressionEnv, conditions, depth);
  }
  assign(node, value, env, conditions, depth) {
    node = this.ctx.script.unwrap(node);
    if (ts.isIdentifier(node)) {
      const previous = env.get(node.text);
      if (env.record.synthetic && previous.t === 'ref') this.put(previous, 'value', value);
      else env.set(node.text, value);
    }
    else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) this.put(this.eval(node.expression, env, conditions, depth), ts.isPropertyAccessExpression(node) ? node.name.text : show(this.eval(node.argumentExpression, env)).replace(/^"|"$/g, ''), value);
  }
  eval(node, env, conditions = [], depth = 0) {
    if (!node) return undef();
    if (depth > 30 || (!this.active && ++this.setupBudget > 14000)) {
      if (this.active) this.active.truncated = true;
      else if (!this.ctx.diagnostics.some(d => d.code === 'SETUP_BUDGET' && d.fileId === env.record.file.id)) this.ctx.diagnostic('SETUP_BUDGET', '局部初始化超过抽象解释预算，部分绑定保持未知。', env.record.file.id);
      return unknown('分析预算');
    }
    node = this.ctx.script.unwrap(node);
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return literal(ts.isNumericLiteral(node) ? Number(node.text) : node.text);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return literal(true);
    if (node.kind === ts.SyntaxKind.FalseKeyword) return literal(false);
    if (node.kind === ts.SyntaxKind.NullKeyword) return literal(null);
    if (ts.isIdentifier(node)) {
      const value = node.text === 'undefined' ? undef() : env.get(node.text);
      return env.record.synthetic && ['ref', 'computed', 'field-ref'].includes(value?.t) ? this.get(value, 'value', conditions, depth) : value;
    }
    if (ts.isFunctionLike(node)) return this.function(node, env);
    if (ts.isObjectLiteralExpression(node)) {
      const value = object();
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) { const spread = this.eval(property.expression, env, conditions, depth + 1); if (spread.props) for (const [key, item] of spread.props) value.props.set(key, item); if (spread.t === 'unknown' || spread.open) value.open = true; }
        else { const key = property.name?.getText(env.record.ast).replace(/^['"]|['"]$/g, ''); if (key) value.props.set(key, ts.isMethodDeclaration(property) ? this.function(property, env) : this.eval(ts.isShorthandPropertyAssignment(property) ? property.name : property.initializer, env, conditions, depth + 1)); }
      }
      return value;
    }
    if (ts.isArrayLiteralExpression(node)) return array(node.elements.map(el => this.eval(el, env, conditions, depth + 1)));
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return this.get(this.eval(node.expression, env, conditions, depth + 1), ts.isPropertyAccessExpression(node) ? node.name.text : show(this.eval(node.argumentExpression, env)).replace(/^"|"$/g, ''), conditions, depth);
    if (ts.isConditionalExpression(node)) {
      const test = truth(this.eval(node.condition, env, conditions, depth + 1));
      if (test !== undefined) return this.eval(test ? node.whenTrue : node.whenFalse, env, conditions, depth + 1);
      return unknown(this.text(node, env));
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const value = this.eval(node.operand, env, conditions, depth + 1);
      if (node.operator === ts.SyntaxKind.ExclamationToken) return truth(value) === undefined ? unknown(this.text(node, env)) : literal(!truth(value));
      return unknown(this.text(node, env));
    }
    if (ts.isTypeOfExpression(node)) { const value = this.eval(node.expression, env, conditions, depth + 1); return value.t === 'literal' ? literal(typeof value.value) : value.t === 'function' ? literal('function') : unknown(this.text(node, env)); }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) {
        const value = this.eval(node.right, env, conditions, depth + 1); this.record(this.fact(node, env, 'assignment'), conditions, depth, `${this.text(node.left, env)} ← ${this.text(node.right, env)}`); this.assign(node.left, value, env, conditions, depth); return value;
      }
      const left = this.eval(node.left, env, conditions, depth + 1);
      if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(op)) {
        const condition = op === ts.SyntaxKind.QuestionQuestionToken ? left.t === 'literal' ? left.value == null : left.t === 'unknown' ? undefined : false : truth(left);
        const useRight = op === ts.SyntaxKind.BarBarToken ? condition === false : condition === true;
      if (condition !== undefined) return useRight ? this.eval(node.right, env, conditions, depth + 1) : left;
        const right = this.eval(node.right, env, [...conditions, op === ts.SyntaxKind.AmpersandAmpersandToken ? this.text(node.left, env) : `候选分支：${this.text(node.left, env)}`], depth + 1);
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) return right;
        // Unknown || fallback is not the fallback alone: preserve possible loaded fields.
        return { t: 'unknown', text: this.text(node, env), props: new Map(right?.props || []), item: left.item || right?.item };
      }
      const right = this.eval(node.right, env, conditions, depth + 1);
      if (left.t === 'literal' && right.t === 'literal') {
        if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(op)) return literal(left.value === right.value);
        if ([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(op)) return literal(left.value !== right.value);
        if (op === ts.SyntaxKind.PlusToken) return literal(left.value + right.value);
      }
      return unknown(this.text(node, env));
    }
    if (ts.isCallExpression(node)) return this.call(node, env, conditions, depth);
    if (ts.isNewExpression(node) && this.text(node.expression, env) === 'Promise') {
      const executor = this.eval(node.arguments?.[0], env, conditions, depth);
      this.invoke(executor, [{ t: 'external', name: 'resolve' }, { t: 'external', name: 'reject' }], conditions, depth + 1);
      return { t: 'promise', value: unknown('Promise 结果') };
    }
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) text += show(this.eval(span.expression, env, conditions, depth + 1)).replace(/^"|"$/g, '') + span.literal.text;
      return literal(text);
    }
    return unknown(this.text(node, env).slice(0, 150));
  }
  call(node, env, conditions, depth) {
    const expression = this.ctx.script.unwrap(node.expression), callee = clean(this.text(expression, env));
    const member = ts.isPropertyAccessExpression(expression) ? expression.name.text : undefined;
    const receiver = member ? this.eval(expression.expression, env, conditions, depth + 1) : null;
    const fn = member ? this.get(receiver, member) : this.eval(expression, env, conditions, depth + 1);
    const fact = this.fact(node, env);
    const args = node.arguments.map(arg => this.eval(arg, env, conditions, depth + 1));
    this.record(fact, conditions, depth);
    if (fact?.kind === 'http-request') {
      const matches = this.ctx.httpMatches.get(fact.id) || [];
      if (this.active && matches.length === 1) {
        const route = matches[0], entry = this.entries.get(route.meta.handlerId), response = { t: 'response', body: unknown('HTTP 响应') };
        this.record(route, [...conditions, '端点候选：未完整验证有序中间件'], depth + 1);
        if (entry) this.invoke(this.function(entry.node, this.module(entry.record)), [object({ body: args[1] || unknown('请求体'), params: unknown('路径参数'), query: unknown('查询参数') }), response, unknown('next')], conditions, depth + 2);
        return response.body;
      }
      return unknown(`响应(${fact.meta.path || fact.label})`);
    }
    if (fact?.kind === 'storage-model') return { t: 'model', resource: fact.meta.resource, props: new Map() };
    const storage = ['create', 'bulkCreate', 'findAll', 'findOne', 'findByPk', 'findAndCountAll', 'update', 'destroy', 'save', 'count'];
    if (fact?.kind === 'storage' || (['model', 'row'].includes(receiver?.t) && storage.includes(member))) {
      const resource = fact?.meta.resource || receiver.resource;
      const operation = fact?.meta.operation || member;
      const storageFact = fact?.kind === 'storage' ? fact : this.active ? this.dynamicFact(node, env, 'storage', `${resource}.${operation}`, { resource, operation, contextId: this.active.id }) : undefined;
      if (fact?.kind !== 'storage' && storageFact) this.record(storageFact, conditions, depth);
      if (this.active && storageFact) {
        const isWrite = /^(create|bulkCreate|update|destroy|save|upsert)$/.test(operation);
        const fields = value => [...(value?.props || [])].filter(([, v]) => v.t === 'literal' && v.value !== undefined).map(([field, value]) => ({ field, value: value.value }));
        this.active.effects.push({ nodeId: storageFact.id, resource, projectId: storageFact.projectId, operation, write: isWrite, fields: fields(isWrite ? args[0] : this.get(args[0], 'where')), conditions: [...conditions] });
      }
      const row = { t: 'row', resource, open: true, props: new Map(/^(create|bulkCreate)$/.test(operation) ? args[0]?.props || [] : []) };
      if (operation === 'findAll') return { t: 'unknown', text: `${resource} 查询结果集合`, props: new Map(), item: row };
      if (operation === 'findAndCountAll') return object({ count: unknown('总数'), rows: { t: 'unknown', text: `${resource} 查询结果集合`, props: new Map(), item: row } });
      return row;
    }
    if (receiver?.t === 'response' && ['send', 'json'].includes(member)) { receiver.body = args[0]; return args[0]; }
    if (receiver?.t === 'response') return receiver;
    if (receiver?.t === 'external' && receiver.library === 'element-plus' && receiver.name === 'ElMessageBox' && member === 'confirm') return { t: 'promise', value: literal(true), condition: '用户确认；取消不调用成功回调' };
    if (receiver?.t === 'promise' && member === 'then') return this.invoke(args[0], [receiver.value], [...conditions, receiver.condition || 'Promise 成功返回'], depth + 1);
    if (callee === 'require' && args[0]?.t === 'literal') {
      const target = this.ctx.resolveFile(env.record.file.id, args[0].value), record = target && this.ctx.script.records.get(target.id);
      return record ? record.exports.has('default') ? this.export(record, 'default') : { t: 'namespace', record } : { t: 'external', library: args[0].value, name: 'default' };
    }
    const builtin = fn.t === 'external' && fn.library === 'vue' ? fn.name : ['defineProps', 'withDefaults', 'defineExpose'].includes(callee) && env.instance ? callee : '';
    if (builtin === 'defineProps') return env.instance?.props || object({}, true);
    if (builtin === 'withDefaults') { const result = object(Object.fromEntries(args[1]?.props || [])); for (const [key, value] of args[0]?.props || []) result.props.set(key, value); return result; }
    if (['ref', 'shallowRef'].includes(builtin)) return { t: 'ref', value: args[0] || undef() };
    if (['reactive', 'shallowReactive', 'readonly'].includes(builtin)) return args[0] || object();
    if (builtin === 'computed') return { t: 'computed', fn: args[0]?.t === 'function' ? args[0] : this.get(args[0], 'get') };
    if (builtin === 'toRefs') return object(Object.fromEntries([...(args[0]?.props || [])].map(([key]) => [key, { t: 'field-ref', object: args[0], key }])));
    if (builtin === 'unref') return args[0]?.t === 'ref' ? args[0].value : args[0];
    if (builtin === 'defineExpose') { if (env.instance && args[0]?.props) env.instance.exposed = args[0]; return undef(); }
    if (['onMounted', 'onBeforeMount', 'onActivated', 'watch', 'watchEffect'].includes(builtin)) {
      if (env.instance && builtin === 'onMounted') env.instance.lifecycles.push({ fn: args[0], fact });
      return undef();
    }
    if (callee === 'Object.assign') { for (const source of args.slice(1)) for (const [key, value] of source?.props || []) this.put(args[0], key, value); return args[0]; }
    if (callee === 'Object.keys') return args[0]?.t === 'object' && !args[0].open ? array([...args[0].props.keys()].map(literal)) : unknown('对象字段集合');
    if (callee === 'Object.entries') return unknown('对象条目集合');
    if (callee === 'Array.isArray') return args[0]?.t === 'array' ? literal(true) : args[0]?.t === 'unknown' ? unknown(callee) : literal(false);
    if (callee === 'JSON.stringify') return { t: 'json', source: args[0] };
    if (callee === 'JSON.parse') return args[0]?.t === 'json' ? args[0].source : unknown('JSON 解析结果');
    if (callee === 'Promise.all') return args[0] || unknown('并行结果');
    if (['String', 'Number', 'Boolean'].includes(callee)) return args[0]?.t === 'literal' ? literal(callee === 'String' ? String(args[0].value) : callee === 'Number' ? Number(args[0].value) : Boolean(args[0].value)) : unknown(this.text(node, env));
    if (receiver?.t === 'form' && member === 'validate') {
      if (this.active) this.active.notes.add('表单校验失败会停止提交；以下提交链以校验通过为条件。');
      const definition = receiver.instance.descriptor.refs.find(ref => ref.name === receiver.name);
      if (definition?.rules && this.active) {
        const rules = this.expression(definition.rules, receiver.instance.env);
        const required = [...(rules.props || [])].filter(([, items]) => items.items?.some(item => truth(this.get(item, 'required')) === true)).map(([key]) => receiver.instance.descriptor.fields.find(field => clean(field.meta.model).split('.').at(-1) === key)?.label || key);
        if (required.length) this.active.notes.add(`表单必填：${required.join('、')}。`);
        const source = this.ctx.nodes.find(n => n.fileId === receiver.instance.descriptor.file.id && n.kind === 'assignment' && n.meta.target === definition.rules);
        this.record(source, [...conditions, '表单规则声明'], depth + 1);
      }
      return this.invoke(args[0], [literal(true)], [...conditions, '表单校验通过'], depth + 1);
    }
    if (['map', 'filter', 'find', 'forEach', 'some', 'every'].includes(member) && args[0]?.t === 'function') {
      const item = receiver?.items?.[0] || receiver?.item || unknown(`${this.text(expression.expression, env)} 中的元素`);
      const result = this.invoke(args[0], [item, unknown('索引')], [...conditions, '集合中存在匹配元素；按单个元素展开'], depth + 1);
      return member === 'find' ? item : member === 'map' ? { t: 'unknown', text: '映射结果集合', props: new Map(), item: result } : member === 'forEach' ? undef() : unknown(this.text(node, env));
    }
    if (member === 'includes' && receiver?.t === 'array' && args[0]?.t === 'literal' && receiver.items.every(v => v.t === 'literal')) return literal(receiver.items.some(v => v.value === args[0].value));
    if (fn?.t === 'function') return this.invoke(fn, args, conditions, depth + 1, fact);
    if (this.active && ['setInterval', 'setTimeout'].includes(callee)) this.active.notes.add(`${callee} 注册后等待独立触发，不在当前调用中立即执行回调。`);
    return unknown(this.text(node, env).slice(0, 180));
  }
  invoke(fn, args = [], conditions = [], depth = 0, callsite) {
    if (fn?.t !== 'function') return unknown('未解析回调');
    if (depth > 30 || (this.active && ++this.active.calls > 450)) { if (this.active) this.active.truncated = true; return unknown('展开深度或调用预算'); }
    this.record(fn.fact, conditions, depth, fn.node.parameters.map((p, i) => `${p.name.getText(fn.env.record.ast)} ← ${show(args[i])}`).join('；'));
    if (callsite && fn.fact && this.active?.id.startsWith('scenario:')) this.ctx.addEdge(callsite.id, fn.fact.id, 'context-call', '当前入口的回调/函数绑定', [{ fileId: callsite.fileId, line: callsite.line, endLine: callsite.endLine }], conditions.join('；'), 'static', this.active.id);
    const env = new Environment(fn.env);
    for (let i = 0; i < fn.node.parameters.length; i++) {
      const p = fn.node.parameters[i]; let arg = args[i] || undef();
      if (arg.t === 'literal' && arg.value === undefined && p.initializer) arg = this.eval(p.initializer, env, conditions, depth);
      this.bind(p.name, arg, env);
    }
    if (ts.isBlock(fn.node.body)) return this.block(fn.node.body.statements, env, conditions, depth)?.value || undef();
    return this.eval(fn.node.body, env, conditions, depth);
  }
  block(statements, env, conditions, depth) {
    let active = [...conditions];
    for (const s of statements) if (ts.isFunctionDeclaration(s) && s.name) env.set(s.name.text, this.function(s, env), true);
    for (const statement of statements) {
      const result = this.statement(statement, env, active, depth);
      if (result?.returned) return result;
      if (result?.guard) active.push(result.guard);
    }
  }
  statement(node, env, conditions, depth) {
    if (!node || this.active?.truncated) return;
    if (ts.isBlock(node)) return this.block(node.statements, new Environment(env), conditions, depth);
    if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) {
      const value = declaration.initializer ? this.eval(declaration.initializer, env, conditions, depth) : undef();
      this.bind(declaration.name, value, env); this.record(this.fact(declaration, env, 'assignment'), conditions, depth);
    }
    else if (ts.isExpressionStatement(node)) this.eval(node.expression, env, conditions, depth);
    else if (ts.isReturnStatement(node)) { const value = this.eval(node.expression, env, conditions, depth); this.record(this.fact(node, env, 'return'), conditions, depth); return { returned: true, value }; }
    else if (ts.isThrowStatement(node)) { this.record(this.fact(node, env, 'error'), conditions, depth); return { returned: true, value: unknown('异常终止') }; }
    else if (ts.isIfStatement(node)) {
      const value = truth(this.eval(node.expression, env, conditions, depth)); const text = this.text(node.expression, env);
      this.record(this.fact(node.expression, env, 'condition'), conditions, depth);
      if (value !== undefined) return this.statement(value ? node.thenStatement : node.elseStatement, env, [...conditions, value ? text : `!(${text})`], depth);
      const yes = this.statement(node.thenStatement, env, [...conditions, text], depth);
      const no = node.elseStatement && this.statement(node.elseStatement, env, [...conditions, `!(${text})`], depth);
      if (yes?.returned && no?.returned) return { returned: true, value: unknown(`分支结果：${text}`) };
      if (yes?.returned) return { guard: `!(${text})` };
      if (no?.returned) return { guard: text };
    } else if (ts.isTryStatement(node)) {
      const result = this.statement(node.tryBlock, env, [...conditions, '正常路径；前置调用返回成功'], depth);
      if (node.catchClause) {
        const catchEnv = new Environment(env); if (node.catchClause.variableDeclaration) this.bind(node.catchClause.variableDeclaration.name, unknown('捕获异常'), catchEnv);
        this.statement(node.catchClause.block, catchEnv, [...conditions, '异常分支；不与正常路径串行'], depth);
      }
      if (node.finallyBlock) this.statement(node.finallyBlock, env, conditions, depth);
      return result;
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const list = this.eval(node.expression, env, conditions, depth); const inner = new Environment(env);
      const declaration = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0].name : node.initializer;
      this.bind(declaration, list.items?.[0] || list.item || unknown('集合元素'), inner);
      this.statement(node.statement, inner, [...conditions, `循环：${this.text(node.expression, env)} 中的每个元素`], depth + 1);
    }
  }
  start(id, action) {
    const previous = this.active;
    this.active = { id, trace: [], nodeIds: new Set(), notes: new Set(), effects: [], changed: new Set(), calls: 0, truncated: false };
    try { action(); } catch (error) { this.active.notes.add(`局部展开中断：${error.message}`); this.active.truncated = true; }
    const result = this.active; this.active = previous; return result;
  }
  mounted() {
    for (const instance of this.instances) for (const lifecycle of instance.lifecycles) {
      this.record(lifecycle.fact, [], 0); this.invoke(lifecycle.fn, [], ['组件挂载；不同组件的加载可并行'], 1);
    }
    for (const instance of this.instances) for (const binding of instance.descriptor.bindings) {
      this.expression(binding.meta.expression, instance.env); this.record(binding, ['响应状态通过模板绑定显示'], 0);
    }
  }
  event(event, instance) {
    this.record(event, event.conditions, 0);
    const value = this.expression(event.meta.expression, instance.env, event.conditions, 1);
    if (value?.t === 'function') this.invoke(value, [unknown(`事件参数：${event.label}`)], event.conditions, 1, event);
    this.renderChanges();
  }
  renderChanges() {
    const active = this.active;
    if (!active?.changed.size) return;
    for (const instance of this.instances) for (const binding of [...instance.descriptor.bindings, ...instance.descriptor.fields, ...instance.descriptor.containers]) {
      const expression = binding.meta.expression || binding.meta.model;
      if (!expression) continue;
      const reads = new Set(); this.readSet = reads;
      this.start('render:dependency', () => this.expression(expression, instance.env));
      this.readSet = null;
      if ([...reads].some(key => active.changed.has(key))) this.record(binding, [...binding.conditions, '本步骤更新的状态参与此界面绑定；实际渲染由框架安排'], 0, expression, 'render-update');
    }
  }
  visible(event, instance) {
    return (event.conditions || []).filter(c => !c.startsWith('重复项：')).every(c => truth(this.expression(c, instance.env)) !== false)
      && (event.meta.disabled || []).every(c => truth(this.expression(c, instance.env)) !== true);
  }
  openContainers() {
    return this.instances.flatMap(instance => instance.descriptor.containers.filter(container => truth(this.expression(container.meta.model, instance.env)) === true).map(container => ({ instance, container })));
  }
  edit(fields, instance) {
    for (const field of fields) {
      this.record(field, field.conditions, 0);
      const ast = ts.createSourceFile('input.ts', `(${field.meta.model})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const env = new Environment(instance.env, { ...instance.env.record, ast, synthetic: true });
      this.assign(ast.statements[0].expression, unknown(`用户输入：${field.label}`), env, [], 0);
    }
  }
}

function description(ctx, result, fallback) {
  const nodes = [...result.nodeIds].map(id => ctx.nodeMap.get(id));
  const requests = [...new Set(nodes.filter(n => n.kind === 'http-request').map(n => n.label))];
  const fieldNames = new Map([...ctx.vue.values()].flatMap(d => d.fields).map(f => [`${f.fileId}:${clean(f.meta.model).split('.').at(-1)}`, f.label]));
  const changed = [...new Set(nodes.filter(n => n.kind === 'assignment' && !n.meta.declaration).map(n => fieldNames.get(`${n.fileId}:${clean(n.meta.target).split('.').at(-1)}`)).filter(Boolean))];
  const writes = nodes.filter(n => n.kind === 'storage' && /create|update|destroy|save/.test(n.meta.operation));
  return [fallback, changed.length && `按代码中的条件回填或更新：${changed.join('、')}。`, writes.length && '涉及持久化记录的创建或更新，可在代码视图查看具体对象与条件。', requests.length > 0 && `包含 ${requests.length} 类接口请求；请求地址、参数与返回处理可在代码视图展开。`].filter(Boolean).join('\n');
}
export function buildScenarios(ctx, options) {
  const scenarios = [];
  const used = new Set([...ctx.vue.values()].flatMap(d => d.components.map(n => n.meta.componentFileId)));
  const roots = [...ctx.vue.values()].filter(d => options.entries?.length ? options.entries.some(entry => entry === d.file.path || entry === `${ctx.projects.find(p => p.id === d.file.projectId).name}:${d.file.path}`) : !used.has(d.file.id) && /(^|\/)(views|pages)\//.test(d.file.path));
  if (options.entries?.length && !roots.length) throw new Error('--entry 未匹配到已加载 Vue 页面。');
  const makeStep = (id, label, trigger, result, fallback, after = []) => ({ id, label, trigger, nodeIds: [...result.nodeIds], conditions: [], description: description(ctx, result, fallback), trace: result.trace, notes: [...result.notes], effects: result.effects, truncated: result.truncated, after });
  for (const descriptor of roots) {
    const topEvents = descriptor.events.filter(e => !e.meta.containerId && e.meta.event === 'click');
    if (topEvents.length > 30) ctx.diagnostic('ENTRY_BUDGET', `页面有 ${topEvents.length} 个点击入口，本预览展开前 30 个，其余保留模板事实。`, descriptor.file.id);
    for (const entry of topEvents.slice(0, 30)) {
      const runtime = new ReaderTrace(ctx), root = runtime.createInstance(descriptor.file.id);
      if (!root) continue;
      const id = `scenario:${entry.id}`, steps = [];
      const init = runtime.start(`${id}:init`, () => runtime.mounted());
      steps.push(makeStep(init.id, '进入页面，加载并显示数据', '组件挂载', init, '列表及表单选项按各组件挂载逻辑加载；并行请求不强排先后。'));
      const opened = runtime.start(`${id}:entry`, () => runtime.event(entry, root));
      steps.push(makeStep(opened.id, entry.label, '用户点击', opened, `点击「${entry.label}」，展开当前事件实际绑定的处理逻辑。`, [init.id]));
      const containers = runtime.openContainers();
      for (const { instance, container } of containers) {
        const fields = instance.descriptor.fields.filter(f => f.meta.containerId === container.id && (f.meta.disabled || []).every(c => truth(runtime.expression(c, instance.env)) !== true));
        if (fields.length) {
          const form = runtime.start(`${id}:fields:${container.id}`, () => runtime.edit(fields, instance));
          steps.push(makeStep(form.id, `填写表单：${fields.slice(0, 5).map(f => f.label).join('、')}${fields.length > 5 ? '等' : ''}`, '用户输入', form, '这些字段可由用户编辑；字段显隐和必填规则以对应源码为依据。', [opened.id]));
        }
        const events = instance.descriptor.events.filter(e => e.meta.containerId === container.id);
        for (const event of events.sort((a, b) => (a.meta.event === 'change' ? -1 : 0) - (b.meta.event === 'change' ? -1 : 0))) {
          // Each alternative starts from the same entry state: save/edit callbacks must not leak across cases.
          const branch = new ReaderTrace(ctx), branchRoot = branch.createInstance(descriptor.file.id);
          branch.start('preparation:init', () => branch.mounted());
          branch.start('preparation:entry', () => branch.event(entry, branchRoot));
          const branchInstance = branch.instances.find(i => i.id === instance.id);
          if (!branchInstance || !branch.visible(event, branchInstance)) continue;
          branch.start('preparation:fields', () => branch.edit(fields, branchInstance));
          const result = branch.start(`${id}:event:${event.id}`, () => branch.event(event, branchInstance));
          steps.push(makeStep(result.id, event.meta.event === 'change' ? `选择${event.label}` : event.label, event.meta.event === 'change' ? '用户选择（可选）' : '用户点击', result, event.meta.event === 'change' ? '从已加载选项取值并应用字段变化；具体取值取决于用户选择。' : `在当前弹窗上下文中点击「${event.label}」。`, [opened.id]));
        }
      }
      scenarios.push({ id, title: `${entry.label} · ${descriptor.file.path.split('/').slice(-3, -1).join('/')}`, projectId: descriptor.file.projectId, fileId: descriptor.file.id, entryIds: [entry.id], steps, relatedIds: [], kind: 'interaction' });
    }
  }
  // Independent API and scheduler entries retain their own trigger identity.
  const backendEntries = ctx.nodes.filter(n => ['route', 'trigger', 'event-listener'].includes(n.kind));
  if (backendEntries.length > 650) ctx.diagnostic('ENTRY_BUDGET', `有 ${backendEntries.length} 个接口/异步入口，本预览展开前 650 个，其余保留事实。`);
  for (const entry of backendEntries.slice(0, 650)) {
    const runtime = new ReaderTrace(ctx), target = runtime.entries.get(entry.meta.handlerId);
    if (!target) continue;
    const id = `scenario:${entry.id}`, result = runtime.start(`${id}:entry`, () => {
      runtime.record(entry, [], 0);
      const env = runtime.module(target.record);
      let parent = target.fn.meta.ownerId;
      while (parent) {
        const owner = runtime.entries.get(parent);
        if (!owner) break;
        for (const parameter of owner.node.parameters) runtime.bind(parameter.name, unknown(`异步注册时捕获：${parameter.name.getText(owner.record.ast)}`), env);
        parent = owner.fn.meta.ownerId;
      }
      runtime.invoke(runtime.function(target.node, env), entry.kind === 'route' ? [object({ body: unknown('请求体'), query: unknown('查询参数') }), { t: 'response' }, unknown('next')] : [unknown('消息/回调参数')], [...entry.conditions, '独立入口；具体参数与运行条件待定'], 1);
    });
    scenarios.push({ id, title: entry.kind === 'route' ? `${entry.meta.method} ${entry.meta.fullPaths?.[0] || entry.meta.path}` : `${entry.label} · ${ctx.files.find(f => f.id === entry.fileId)?.path}`, projectId: entry.projectId, fileId: entry.fileId, entryIds: [entry.id], steps: [makeStep(result.id, entry.kind === 'route' ? '处理接口请求' : entry.kind === 'event-listener' ? '收到消息后处理' : '按时间与条件触发', entry.kind === 'route' ? 'HTTP 请求' : entry.kind === 'event-listener' ? '消息触发' : '定时触发', result, '保留条件、数据操作和后续调用；独立入口不表示先前操作自动调用它。')], relatedIds: [], kind: entry.kind });
  }
  ctx.scenarios = scenarios;
  ctx.integrations = [];
  const routeScenes = new Map(scenarios.filter(s => s.kind === 'route').map(s => [s.entryIds[0], s]));
  for (const scene of scenarios) {
    const ids = new Set(scene.steps.flatMap(s => s.nodeIds));
    for (const [routeId, target] of routeScenes) if (target.id !== scene.id && ids.has(routeId)) ctx.integrations.push({ from: scene.id, to: target.id, kind: 'request', label: scene.kind === 'interaction' ? '操作中请求此接口' : '调用接口', nodeIds: [routeId] });
    for (const target of scenarios.filter(s => ['trigger', 'event-listener'].includes(s.kind))) if (target.id !== scene.id && ids.has(target.entryIds[0])) ctx.integrations.push({ from: scene.id, to: target.id, kind: 'registers', label: '注册后等待独立触发', nodeIds: target.entryIds });
  }
  const integrationsSeen = new Set();
  for (const scene of scenarios) for (const step of scene.steps) for (const write of step.effects.filter(e => e.write && e.fields.length)) {
    for (const target of scenarios.filter(s => s.kind === 'trigger')) for (const read of target.steps.flatMap(s => s.effects).filter(e => !e.write && e.resource === write.resource && e.projectId === write.projectId)) {
      const common = write.fields.filter(field => read.fields.some(other => field.field === other.field && field.value === other.value));
      const conflict = write.fields.some(field => read.fields.some(other => field.field === other.field && field.value !== other.value));
      if (!common.length || conflict || scene.id === target.id) continue;
      const key = `${scene.id}:${target.id}:${write.resource}:${JSON.stringify(common)}`;
      if (integrationsSeen.has(key)) continue;
      integrationsSeen.add(key);
      ctx.integrations.push({ from: scene.id, to: target.id, kind: 'state-condition', label: `${write.resource}：写入与扫描条件相容（${common.map(f => `${f.field}=${JSON.stringify(f.value)}`).join('，')}）`, nodeIds: [write.nodeId, read.nodeId], conditions: [...write.conditions, ...read.conditions], caveat: '这是同类对象的状态筛选衔接；还需满足时间/设备等其余条件，不证明同一次运行或自动执行。' });
    }
  }
  const resources = new Map();
  for (const scene of scenarios) for (const id of new Set(scene.steps.flatMap(s => s.nodeIds))) {
    const node = ctx.nodeMap.get(id);
    if (node?.kind !== 'storage') continue;
    const key = `${node.projectId}:${node.meta.resource}`;
    if (!resources.has(key)) resources.set(key, { resource: node.meta.resource, projectId: node.projectId, readers: new Map(), writers: new Map() });
    const group = resources.get(key), write = /create|update|destroy|save|upsert/i.test(node.meta.operation);
    const map = write ? group.writers : group.readers;
    if (!map.has(scene.id)) map.set(scene.id, []);
    map.get(scene.id).push(id);
  }
  ctx.resources = [...resources.values()].map(group => ({ ...group, readers: [...group.readers].map(([scenarioId, nodeIds]) => ({ scenarioId, nodeIds })), writers: [...group.writers].map(([scenarioId, nodeIds]) => ({ scenarioId, nodeIds })) }));
}
