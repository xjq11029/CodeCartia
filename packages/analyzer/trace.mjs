import ts from 'typescript';
import { describeBusiness } from './business.mjs';
import { httpOutcome } from './outcomes.mjs';
import { CONTINUITY_BUDGET, interactionSequences, describeContinuity, availabilityStatus, describeAvailability, availabilityChanged } from './continuity.mjs';
import { ResultProvenance, buildResultHandoffs } from './handoffs.mjs';
import { ObjectConsumption } from './consumption.mjs';
import { ObjectProcessTrace, buildObjectProcesses, objectHistoryMatters } from './processes.mjs';
import { AsyncFlow, TraceThrow, ASYNC_BUDGET } from './async-flow.mjs';
import { ClientFlow } from './client-flow.mjs';
import { hash } from './workspace.mjs';

// Bounded abstract interpretation of captured ASTs, never JS evaluation.
// Values below are analysis values, not objects from the inspected application.
const literal = value => ({ t: 'literal', value });
const unknown = text => ({ t: 'unknown', text, props: new Map() });
const object = (props = {}, open = false) => ({ t: 'object', props: new Map(Object.entries(props)), open });
const array = items => ({ t: 'array', items });
const undef = () => literal(undefined);
const truth = value => value?.t === 'literal' ? Boolean(value.value) : ['object', 'array', 'function', 'ref', 'model', 'row', 'form', 'namespace', 'promise'].includes(value?.t) ? true : undefined;
const show = (value, depth = 0) => value?.t === 'literal' ? JSON.stringify(value.value) ?? 'undefined' : value?.t === 'unknown' ? value.text : value?.t === 'function' ? value.fact?.label || '回调' : value?.t === 'object' && depth < 1 ? `{ ${[...value.props].slice(0, 8).map(([key, item]) => `${key}: ${show(item, depth + 1)}`).join(', ')}${value.props.size > 8 ? ', …' : ''} }` : value?.t || '未知';
const clean = value => value.replaceAll('?.', '.').replaceAll('!', '').replace(/\s+/g, '');
export const COMPONENT_EVENT_BUDGET = Object.freeze({ events: 32, pathNodes: 160 });
class Environment {
  constructor(parent, record, instance) { this.parent = parent; this.record = record || parent?.record; this.instance = instance || parent?.instance; this.runtime = parent?.runtime; this.values = new Map(); }
  get(name) {
    if (!this.values.has(name)) return this.parent?.get(name) ?? unknown(name);
    this.runtime?.read(this.values, name); return this.values.get(name);
  }
  set(name, value, declare = false, fact) {
    if (declare || this.values.has(name) || !this.parent) {
      if (fact) this.runtime?.markWrite(this.values, name, fact);
      this.runtime ? this.runtime.write(this.values, name, value) : this.values.set(name, value);
    } else this.parent.set(name, value, false, fact);
  }
}

export class ReaderTrace {
  constructor(ctx) {
    this.ctx = ctx; this.modules = new Map(); this.instances = []; this.active = null; this.setupBudget = 0;
    this.valueIds = new WeakMap(); this.valueSequence = 0; this.readSet = null;
    this.journal = null; this.frame = null; this.frameSequence = 0; this.requestContext = null;
    this.provenance = new ResultProvenance(this);
    this.consumption = new ObjectConsumption(this);
    this.objectProcess = new ObjectProcessTrace(this);
    this.asyncFlow = new AsyncFlow(this); this.failureSink = null; this.deferredWrites = null;
    this.clientFlow = new ClientFlow(this);
    this.completionUncertain = false;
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
    const candidates = (this.factByStart.get(`${env.record.file.id}:${node.getStart(env.record.ast)}`) || []).filter(n => !kind || n.kind === kind);
    return candidates.find(n => n.end === node.getEnd()) || candidates[0];
  }
  text(node, env) { return node?.getText(env.record.ast) || ''; }
  record(fact, conditions = [], depth = 0, binding, role, value) {
    if (!this.active || !fact) return;
    if (this.active.trace.length >= 1800) { this.active.truncated = true; return; }
    const conditionsAll = [...new Set([...conditions])];
    this.active.trace.push({ nodeId: fact.id, depth, conditions: conditionsAll, binding, role: role || fact.kind, ...(value === undefined ? {} : { value }), ...this.frameInfo() });
    this.active.nodeIds.add(fact.id);
  }
  frameInfo() {
    return this.frame ? { frameId: this.frame.id, framePath: this.frame.path, scopeNodeId: this.frame.nodeId } : {};
  }
  keyAttributes(modelNodeId) {
    this.ctx.keyAttributeIndex ||= new Map();
    if (!this.ctx.keyAttributeIndex.has(modelNodeId)) this.ctx.keyAttributeIndex.set(modelNodeId,
      [...new Set((this.ctx.nodeMap.get(modelNodeId)?.meta.keyConstraints?.keys || []).flatMap(key => key.fields.map(field => field.attribute)))]);
    return this.ctx.keyAttributeIndex.get(modelNodeId);
  }
  business(item) {
    if (!this.active || this.active.truncated) return;
    this.active.business.push({ ...this.frameInfo(), order: Math.max(0, this.active.trace.length - 1), ...item, conditions: [...item.conditions] });
  }
  dynamicFact(node, env, kind, label, meta) {
    const loc = this.ctx.script.location(env.record, node);
    return this.ctx.addNode({ ...loc, kind, label, meta, detail: this.text(node, env), conditions: [] });
  }
  get(value, key, conditions = [], depth = 0) {
    if (!value) return unknown(String(key));
    this.read(value, key);
    if (['axios-client', 'axios-interceptors', 'axios-manager'].includes(value.t)) return this.clientFlow.get(value, key);
    if (value.t === 'namespace') return this.export(value.record, key);
    if (value.t === 'external') return { ...value, name: `${value.name}.${key}` };
    if (value.t === 'ref' && key === 'value') return value.value;
    if (value.t === 'computed' && key === 'value') return this.invoke(value.fn, [], conditions, depth + 1);
    if (value.t === 'field-ref' && key === 'value') return this.get(value.object, value.key, conditions, depth);
    if (value.t === 'array') return key === 'length' ? literal(value.items.length) : value.items[Number(key)] ?? unknown(`数组[${key}]`);
    if (value.t === 'row' && key === 'dataValues') return value;
    if (value.props) {
      if (value.props.has(key)) return this.provenance.recordField(value, key, value.props.get(key));
      if (value.t === 'unknown' || value.open) { const child = this.provenance.project(value, key, unknown(`${value.recordOrigin ? `${value.recordOrigin.resource}记录` : show(value)}.${key}`)); this.write(value.props, key, child); return child; }
      return undef();
    }
    if (value.t === 'literal' && value.value != null && key === 'length') return literal(String(value.value).length);
    return unknown(`${show(value)}.${key}`);
  }
  put(value, key, next, fact, conditions = [], dynamic = false) {
    if (!value) return;
    this.objectProcess.assignment(value, key, next, fact, conditions, show, dynamic);
    if (value.t === 'row' && (dynamic || this.keyAttributes(value.modelNodeId).includes(key))) {
      this.write(value, 'identityChanged', literal(true));
    }
    this.markWrite(value, key, fact);
    if (value.t === 'response' && key === 'statusCode') this.write(value, 'status', next);
    else if (value.t === 'ref' && key === 'value') this.write(value, 'value', next);
    else if (value.t === 'field-ref' && key === 'value') this.put(value.object, value.key, next, fact, conditions, dynamic);
    else if (value.props) this.write(value.props, key, next);
  }
  markWrite(value, key, fact) {
    this.active?.changed.add(this.valueKey(value, key));
    this.active?.written.add(this.valueKey(value, key));
    if (fact && this.active) {
      const slot = this.valueKey(value, key);
      if (!this.active.writeEvidence.has(slot)) this.active.writeEvidence.set(slot, new Set());
      this.active.writeEvidence.get(slot).add(fact.id);
    }
  }
  write(owner, key, value) {
    if (this.deferredWrites?.yielded && this.deferredWrites.allowed.has(owner)) {
      let slots = this.deferredWrites.changes.get(owner);
      if (!slots) this.deferredWrites.changes.set(owner, slots = new Map());
      if (!slots.has(key)) slots.set(key, owner instanceof Map ? owner.get(key) : owner[key]);
    }
    if (this.journal?.allowed.has(owner)) {
      let slots = this.journal.get(owner);
      if (!slots) this.journal.set(owner, slots = new Map());
      if (!slots.has(key)) slots.set(key, { had: owner instanceof Map ? owner.has(key) : Object.hasOwn(owner, key), before: owner instanceof Map ? owner.get(key) : owner[key] });
    }
    if (owner instanceof Map) owner.set(key, value); else owner[key] = value;
  }
  // Explore alternatives from the same state. A conditional write must not
  // silently become the definite input of a later user action.
  mutableOwners(env) {
    const owners = new Set(), visited = new Set();
    const visit = value => {
      if (!value || typeof value !== 'object' || visited.has(value)) return;
      visited.add(value);
      if (value instanceof Environment) { owners.add(value.values); for (const item of value.values.values()) visit(item); visit(value.parent); return; }
      if (value.props instanceof Map) { owners.add(value.props); for (const item of value.props.values()) visit(item); }
      if (['ref', 'response', 'row'].includes(value.t)) owners.add(value);
      if (value.t === 'literal') return;
      for (const key of ['value', 'body', 'object', 'item', 'fn', 'env', 'client', 'manager']) visit(value[key]);
      for (const item of value.items || []) visit(item);
    };
    for (const root of [env, ...this.modules.values(), ...this.instances.map(instance => instance.env)]) visit(root);
    return owners;
  }
  alternatives(actions, env) {
    const outer = this.journal, branches = [];
    const allowed = this.mutableOwners(env);
    const active = this.active, written = active && new Set(active.written);
    for (const action of actions) {
      const journal = new Map(); journal.allowed = allowed; this.journal = journal;
      if (active) active.written = new Set(written);
      let result;
      try { result = action(); }
      catch (error) { if (!(error instanceof TraceThrow)) throw error; result = { returned: true, exits: error.exits }; }
      finally {
        // Returned objects may point into the state about to be restored.
        // Preserve each branch's value before undoing its mutable writes.
        if (result?.exits) result.exits = result.exits.map(exit => ({ ...exit, value: this.branchValue(exit.value) }));
        for (const [owner, slots] of journal) for (const [key, change] of slots) {
          change.after = owner instanceof Map ? owner.get(key) : owner[key];
          if (change.had) { if (owner instanceof Map) owner.set(key, change.before); else owner[key] = change.before; }
          else if (owner instanceof Map) owner.delete(key); else delete owner[key];
        }
        this.journal = outer;
      }
      branches.push({ journal, result, written: active && new Set(active.written) });
    }
    const continuing = branches.filter(branch => !branch.result?.returned);
    const joined = continuing.length ? continuing : branches;
    if (active) active.written = new Set([...joined[0].written].filter(key => joined.every(branch => branch.written.has(key))));
    const owners = new Set(joined.flatMap(branch => [...branch.journal.keys()]));
    for (const owner of owners) {
      const keys = new Set(joined.flatMap(branch => [...(branch.journal.get(owner)?.keys() || [])]));
      for (const key of keys) {
        const original = owner instanceof Map ? owner.get(key) : owner[key];
        const values = joined.map(branch => branch.journal.get(owner)?.get(key)?.after ?? original ?? undef());
        this.write(owner, key, values.reduce((a, b) => this.join(a, b)));
      }
    }
    return branches.map(branch => branch.result);
  }
  branchValue(value, seen = new Map(), budget = { left: 256 }, depth = 0) {
    if (!value || !['object', 'row', 'unknown', 'array', 'ref', 'promise'].includes(value.t)) return value;
    if (seen.has(value)) return seen.get(value);
    if (depth > 5 || --budget.left < 0) {
      this.active?.notes.add('分支返回值摘录超过 5 层或 256 个对象；更深取值保留未知。');
      return unknown('分支返回值超出展开范围');
    }
    const copy = { ...value }; seen.set(value, copy);
    if (value.props) copy.props = new Map([...value.props].map(([key, item]) => [key, this.branchValue(item, seen, budget, depth + 1)]));
    if (value.items) copy.items = value.items.map(item => this.branchValue(item, seen, budget, depth + 1));
    if (value.t === 'ref') copy.value = this.branchValue(value.value, seen, budget, depth + 1);
    if (value.t === 'promise') copy.variants = this.asyncFlow.variants(value).map(item => ({ ...item, value: this.branchValue(item.value, seen, budget, depth + 1) }));
    return copy;
  }
  join(left, right, depth = 0) {
    if (left === right) return left;
    if (left?.t === 'promise' || right?.t === 'promise') return this.asyncFlow.promise([left, right].flatMap(value => value?.t === 'promise'
      ? this.asyncFlow.variants(value) : [{ kind: 'fulfilled', value, conditions: [], refs: [] }]));
    if (left?.t === 'literal' && right?.t === 'literal' && left.value === right.value) return this.provenance.join(left, right, { t: 'literal', value: left.value });
    const value = unknown('取决于分支');
    if (depth < 3) {
      const keys = new Set([...(left?.props?.keys() || []), ...(right?.props?.keys() || [])]);
      const field = (item, key) => item?.props?.get(key) || (item?.open || item?.t === 'unknown' ? this.provenance.project(item, key, unknown(key)) : undef());
      if (keys.size > 64 && (left?.resultOrigins?.length || right?.resultOrigins?.length)) this.provenance.limited();
      for (const key of [...keys].slice(0, 64)) value.props.set(key, this.join(field(left, key), field(right, key), depth + 1));
    } else if ((left?.props?.size || right?.props?.size) && (left?.resultOrigins?.length || right?.resultOrigins?.length)) {
      this.provenance.limited();
    }
    return this.provenance.join(left, right, value);
  }
  values(value, depth = 0, seen = new Set(), budget = { left: 40 }) {
    if (!value?.props || depth > 2 || seen.has(value)) return [];
    seen.add(value);
    return [...value.props].flatMap(([field, item]) => {
      if (budget.left-- <= 0) { this.active?.notes.add('字段摘录最多保留 40 项；其余字段未在业务说明中展开。'); return []; }
      this.read(value, field);
      const nested = this.values(item, depth + 1, seen, budget);
      return [{ field, value: show(item) }, ...nested.map(child => ({ field: `${field}.${child.field}`, value: child.value }))];
    });
  }
  read(value, key) {
    const slot = this.valueKey(value, key);
    this.readSet?.add(slot);
    if (this.active && !this.active.written.has(slot)) this.active.reads.add(slot);
  }
  fieldState(fields, instance) {
    const previous = this.active, readSet = this.readSet;
    this.active = null;
    try {
      return fields.map(field => {
        const reads = new Set(); this.readSet = reads;
        const value = this.expression(field.meta.model, instance.env);
        return { fieldId: field.id, label: field.label, value: show(value), reads, slot: [...reads].at(-1) };
      });
    } finally { this.active = previous; this.readSet = readSet; }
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
    env.runtime = this;
    if (!instance) this.modules.set(record.file.id, env);
    if (instance) instance.env = env;
    const active = this.active;
    if (!instance) this.active = null;
    for (const statement of record.ast.statements) if (ts.isFunctionDeclaration(statement) && statement.name) env.set(statement.name.text, this.function(statement, env), true);
    for (const statement of record.ast.statements) {
      if (ts.isImportDeclaration(statement)) {
        const target = this.ctx.resolveFile(record.file.id, statement.moduleSpecifier.text), targetRecord = target && this.ctx.script.records.get(target.id);
        const load = imported => targetRecord && !target?.path.endsWith('.vue') ? this.export(targetRecord, imported) : this.clientFlow.external(statement.moduleSpecifier.text, imported, record);
        const clause = statement.importClause;
        if (clause?.name) env.set(clause.name.text, load('default'), true);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const binding of clause.namedBindings.elements) env.set(binding.name.text, load(binding.propertyName?.text || binding.name.text), true);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) env.set(clause.namedBindings.name.text, targetRecord ? { t: 'namespace', record: targetRecord } : this.clientFlow.external(statement.moduleSpecifier.text, '*', record), true);
      } else if (ts.isVariableStatement(statement)) this.statement(statement, env, [], 0);
      else if (ts.isExpressionStatement(statement)) {
        const expression = statement.expression;
        if (instance && ts.isCallExpression(expression) && /^(defineExpose|onMounted|onBeforeMount|onActivated|watch|watchEffect)$/.test(this.text(expression.expression, env))) this.eval(expression, env);
        else if (this.clientFlow.setup(expression)) this.eval(expression, env);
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
    if (!binding.init) return unknown(name);
    const value = this.eval(binding.init, env);
    if (value?.t === 'axios-client') env.values.set(binding.name, value);
    return value;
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
    const fact = this.fact(node.parent, env, 'assignment') || this.ctx.nodeMap.get(this.active?.trace[0]?.nodeId);
    if (ts.isIdentifier(node)) {
      const previous = env.get(node.text);
      if (env.record.synthetic && previous.t === 'ref') this.put(previous, 'value', value, fact, conditions);
      else env.set(node.text, value, false, fact);
    }
    else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const receiver = this.eval(node.expression, env, conditions, depth);
      const key = ts.isPropertyAccessExpression(node) ? literal(node.name.text) : this.eval(node.argumentExpression, env);
      this.put(receiver, show(key).replace(/^"|"$/g, ''), value, fact, conditions, key.t !== 'literal');
    }
  }
  eval(node, env, conditions = [], depth = 0) {
    if (!node) return undef();
    if (depth > 30 || (!this.active && ++this.setupBudget > 14000)) {
      if (this.active) this.active.truncated = true;
      else if (!this.ctx.diagnostics.some(d => d.code === 'SETUP_BUDGET' && d.fileId === env.record.file.id)) this.ctx.diagnostic('SETUP_BUDGET', '局部初始化超过抽象解释预算，部分绑定保持未知。', env.record.file.id);
      return unknown('分析预算');
    }
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
    if (ts.isAwaitExpression(node)) {
      const value = this.eval(node.expression, env, conditions, depth + 1);
      if (this.deferredWrites) this.deferredWrites.yielded = true;
      const fact = this.fact(this.ctx.script.unwrap(node.expression), env);
      if (value?.t !== 'promise' && value?.t !== 'literal') this.failureSink?.push({ kind: 'throw', value: unknown('已等待调用可能抛出异常'), conditions: [...conditions, '已等待调用异常；错误内容未解析'] });
      return this.asyncFlow.settle(value, conditions, fact);
    }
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
        if (ts.isSpreadAssignment(property)) {
          const spread = this.eval(property.expression, env, conditions, depth + 1);
          if (spread.t === 'unknown' || spread.open) {
            for (const [key, previous] of value.props) if (!spread.props?.has(key)) value.props.set(key, this.join(previous, unknown('展开对象可能覆盖此字段')));
            value.open = true;
          }
          if (spread.props) for (const [key] of spread.props) value.props.set(key, this.get(spread, key));
        }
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
        const value = this.eval(node.right, env, conditions, depth + 1); this.record(this.fact(node, env, 'assignment'), conditions, depth, `${this.text(node.left, env)} ← ${this.text(node.right, env)}`, undefined, show(value)); this.assign(node.left, value, env, conditions, depth); return value;
      }
      const left = this.eval(node.left, env, conditions, depth + 1);
      if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(op)) {
        const condition = op === ts.SyntaxKind.QuestionQuestionToken ? left.t === 'literal' ? left.value == null : left.t === 'unknown' ? undefined : false : truth(left);
        const useRight = op === ts.SyntaxKind.BarBarToken ? condition === false : condition === true;
      if (condition !== undefined) return useRight ? this.eval(node.right, env, conditions, depth + 1) : left;
        const right = this.eval(node.right, env, [...conditions, op === ts.SyntaxKind.AmpersandAmpersandToken ? this.text(node.left, env) : `候选分支：${this.text(node.left, env)}`], depth + 1);
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) return this.join(left, right);
        // Both operands remain possible. In particular, an uncertain response
        // wrapper must not make data ?? response select only the fallback.
        const joined = this.join(left, right);
        joined.item = left.item || right?.item;
        return joined;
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
    if (ts.isNewExpression(node) && ['Error', 'TypeError'].includes(this.text(node.expression, env))
      && !this.ctx.script.resolve(node.expression, this.ctx.script.scopes.get(node) || env.record.scope)) {
      return object({ message: node.arguments?.[0] ? this.eval(node.arguments[0], env, conditions, depth + 1) : literal(''), name: literal(this.text(node.expression, env)) });
    }
    if (ts.isNewExpression(node) && this.text(node.expression, env) === 'Promise') {
      const executor = this.eval(node.arguments?.[0], env, conditions, depth);
      this.invoke(executor, [{ t: 'external', name: 'resolve' }, { t: 'external', name: 'reject' }], conditions, depth + 1);
      return this.asyncFlow.promise(this.asyncFlow.uncertain('Promise executor 的完成与拒绝尚未求解'));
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
    const member = ts.isPropertyAccessExpression(expression) ? expression.name.text
      : ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression) ? expression.argumentExpression.text : undefined;
    const receiver = member ? this.eval(expression.expression, env, conditions, depth + 1) : null;
    const fn = member ? this.get(receiver, member) : this.eval(expression, env, conditions, depth + 1);
    const fact = this.fact(node, env);
    const args = node.arguments.map(arg => this.eval(arg, env, conditions, depth + 1));
    this.record(fact, conditions, depth);
    if (fn?.t === 'vue-emitter') return this.emitComponentEvent(fn, args, conditions, depth, fact);
    if (receiver?.t === 'axios-manager') return this.clientFlow.registration(receiver, member, args, node, env, fact);
    if ((receiver?.t === 'axios-client' && member === 'create') || fn?.client && fn.name === 'create') {
      const keyNode = ts.isVariableDeclaration(node.parent) ? node.parent.name : node;
      return this.clientFlow.create(args[0], this.clientFlow.binding(keyNode, env.record), receiver?.t === 'axios-client' ? receiver : fn.client);
    }
    if (fact?.kind === 'http-request') {
      const client = receiver?.t === 'axios-client' ? receiver : fn?.t === 'axios-client' ? fn : fn?.client;
      const axios = Boolean(client);
      const configCall = axios && (member === 'request' || (!member && !['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(fn?.name)));
      const requestConfig = configCall ? args[0] : args[/^(POST|PUT|PATCH)$/i.test(fact.meta.method) ? 2 : 1];
      if (configCall) args[1] = args[0]?.props?.get('data') || unknown('请求配置中的 data 未解析');
      this.business({ kind: 'request', label: `请求 ${fact.meta.method || ''} ${fact.meta.path || fact.label}`, nodeIds: [fact.id], conditions, values: this.values(args[1]), resolution: 'candidate' });
      const matches = this.ctx.httpMatches.get(fact.id) || [];
      const requestNumber = this.active ? ++this.active.httpRequests : 0;
      if (/^(POST|PUT|PATCH)$/i.test(fact.meta.method || '')) args[1] = this.provenance.consume(args[1], {
        requestNodeId: fact.id, routeId: matches.length === 1 ? matches[0].id : undefined,
        conditions: [...conditions], requestNumber
      }, show);
      if (this.active && matches.length === 1) {
        const route = matches[0], entry = this.entries.get(route.meta.handlerId), response = { t: 'response', body: unknown('HTTP 响应'), responses: [],
          resultSource: { stepId: this.active.evidenceStepId, requestNodeId: fact.id, routeId: route.id, requestNumber } };
        this.record(route, [...conditions, '端点候选：未完整验证有序中间件'], depth + 1);
        const previousRequest = this.requestContext, previousCompletion = this.completionUncertain;
        this.completionUncertain ||= !ts.isAwaitExpression(node.parent);
        this.requestContext = { requestNumber, stepId: this.active.evidenceStepId };
        try {
          if (entry) this.invoke(this.function(entry.node, this.module(entry.record)), [object({ body: args[1] || unknown('请求体'), params: unknown('路径参数'), query: unknown('查询参数') }), response, unknown('next')], [...conditions, '端点候选：未完整验证有序中间件'], depth + 2);
        } catch (error) {
          if (!(error instanceof TraceThrow)) throw error;
          this.active.notes.add('候选服务端异常不直接作为客户端同步抛出；HTTP 错误映射仍未知。');
        } finally { this.requestContext = previousRequest; this.completionUncertain = previousCompletion; }
        const policy = this.clientFlow.policy(client, requestConfig, node, env);
        return this.clientFlow.apply(this.asyncFlow.http(fact, requestNumber, response.responses, conditions, axios ? 'axios' : 'unverified', policy.known), policy, conditions, env, depth, show);
      }
      return this.active ? this.asyncFlow.http(fact, requestNumber, [], conditions, 'unverified', false) : unknown(`响应(${fact.meta.path || fact.label})`);
    }
    if (fact?.kind === 'storage-model') return { t: 'model', resource: fact.meta.resource, modelNodeId: fact.id, props: new Map() };
    const storage = ['create', 'bulkCreate', 'findAll', 'findOne', 'findByPk', 'findAndCountAll', 'update', 'destroy', 'save', 'count'];
    if (fact?.kind === 'storage' || (['model', 'row'].includes(receiver?.t) && storage.includes(member))) {
      const resource = fact?.meta.resource || receiver.resource;
      const operation = fact?.meta.operation || member;
      const modelNodeId = receiver?.modelNodeId || fact?.meta.modelNodeId;
      const storageFact = fact?.kind === 'storage' ? fact : this.active ? this.dynamicFact(node, env, 'storage', `${resource}.${operation}`, { resource, operation, contextId: this.active.evidenceStepId }) : undefined;
      if (fact?.kind !== 'storage' && storageFact) this.record(storageFact, conditions, depth);
      if (this.active && storageFact) {
        const isWrite = /^(create|bulkCreate|update|destroy|save|upsert)$/.test(operation);
        const fields = value => [...(value?.props || [])].filter(([, v]) => v.t === 'literal' && v.value !== undefined).map(([field, value]) => ({ field, value: value.value }));
        const input = isWrite ? args[0] : operation === 'findByPk' ? object({ '<primary-key>': args[0] }) : args[0]?.props?.get('where');
        this.active.effects.push({ nodeId: storageFact.id, resource, projectId: storageFact.projectId, operation, write: isWrite, fields: fields(input), conditions: [...conditions] });
        this.business({ kind: isWrite ? 'write' : 'read', label: `${isWrite ? operation === 'destroy' ? '删除' : /create/i.test(operation) ? '创建' : '更新' : '读取'} ${resource} 记录`, nodeIds: [storageFact.id], conditions, values: this.values(input), resolution: conditions.some(c => c.includes('端点候选')) ? 'candidate' : 'static' });
      }
      const model = this.ctx.nodeMap.get(modelNodeId);
      this.record(model, conditions, depth, undefined, 'model-declaration');
      if (storageFact && model && storageFact.meta.modelNodeId !== model.id) this.ctx.addEdge(storageFact.id, model.id, 'uses-model', '使用此模型声明', [{ fileId: storageFact.fileId, line: storageFact.line, endLine: storageFact.endLine }], undefined, 'static', this.active?.id);
      for (const key of this.ctx.nodeMap.get(modelNodeId)?.meta.keyConstraints?.keys || []) for (const nodeId of key.nodeIds) {
        this.record(this.ctx.nodeMap.get(nodeId), conditions, depth, undefined, 'key-declaration');
      }
      const processEvent = this.objectProcess.storage(storageFact, receiver, args, conditions, show, modelNodeId, ts.isAwaitExpression(node.parent));
      const selection = this.consumption.storage(storageFact, receiver, args, conditions, show, modelNodeId, processEvent?.id);
      const recordOrigin = storageFact && this.active && /^(create|findOne|findByPk|findAll|findAndCountAll)$/.test(operation)
        ? { id: `${this.active.evidenceStepId}:storage:${++this.active.storageCalls}`, stepId: this.active.evidenceStepId, nodeId: storageFact.id, projectId: storageFact.projectId, resource, operation, path: [], modelNodeId,
          operationId: processEvent?.id,
          collection: /^(findAll|findAndCountAll)$/.test(operation), keyValues: this.keyAttributes(modelNodeId).map(attribute => {
            const value = operation === 'create' ? args[0]?.props?.get(attribute) : undefined;
            return { attribute, value: show(value), known: value?.t === 'literal' && value.value !== undefined };
          }) }
        : receiver?.recordOrigin;
      if (processEvent && /^(create|findOne|findByPk|findAll|findAndCountAll)$/.test(operation)) processEvent.recordId = recordOrigin?.id;
      if (receiver?.t === 'row' && operation === 'update' && (args[0]?.t === 'unknown' || args[0]?.open || this.keyAttributes(modelNodeId).some(key => args[0]?.props?.has(key)))) {
        this.write(receiver, 'identityChanged', literal(true));
      }
      if (receiver?.t === 'row' && operation === 'destroy') this.write(receiver, 'identityDeleted', literal(true));
      const row = { t: 'row', resource, modelNodeId, identityChanged: receiver?.identityChanged, identityDeleted: receiver?.identityDeleted, open: true, props: new Map(/^(create|bulkCreate)$/.test(operation) ? args[0]?.props || [] : []),
        recordOrigin: receiver?.identityChanged && recordOrigin ? { ...recordOrigin, identityChanged: true } : recordOrigin, selection };
      if (operation === 'findAll') return { t: 'unknown', text: `${resource} 查询结果集合`, props: new Map(), item: row };
      if (operation === 'findAndCountAll') return object({ count: unknown('总数'), rows: { t: 'unknown', text: `${resource} 查询结果集合`, props: new Map(), item: row } });
      return row;
    }
    if (receiver?.t === 'response' && ['send', 'json', 'end', 'sendStatus'].includes(member)) {
      if (member === 'sendStatus') this.write(receiver, 'status', args[0]);
      const statusValue = receiver.status || literal(200);
      const status = statusValue.t === 'literal' && Number.isInteger(statusValue.value) ? statusValue.value : undefined;
      const body = member === 'sendStatus' ? unknown('HTTP 状态文本') : args[0] || undef();
      if (fact) this.business({ kind: 'response', label: status === undefined ? '返回处理结果（HTTP 状态未确定）' : `返回 HTTP ${status}`, detail: show(body), branch: typeof status === 'number' && status >= 400 ? 'exception' : 'conditional', nodeIds: [fact.id], conditions, values: this.values(body), status, ...httpOutcome(status) });
      if (receiver.responses && fact) {
        const source = { ...receiver.resultSource, responseNodeId: fact.id, responseFrameId: this.frame?.id, conditions: [...conditions], status,
          id: `${receiver.resultSource.stepId}:http:${receiver.resultSource.requestNumber}:response:${receiver.responses.length}` };
        receiver.responses.push({ body: this.provenance.response(body, source), status, source });
      }
      this.write(receiver, 'body', body); return receiver;
    }
    if (receiver?.t === 'response' && member === 'status') this.write(receiver, 'status', args[0] || unknown('HTTP 状态'));
    if (receiver?.t === 'response') return receiver;
    if (receiver?.t === 'external' && receiver.library === 'element-plus' && receiver.name === 'ElMessageBox' && member === 'confirm') return { t: 'promise', value: literal(true), condition: '用户确认；取消不调用成功回调' };
    if (receiver?.t === 'promise' && ['then', 'catch', 'finally'].includes(member)) {
      let current = node;
      while (current.parent && (ts.isParenthesizedExpression(current.parent) || ts.isAsExpression(current.parent) || ts.isNonNullExpression(current.parent)
        || (ts.isPropertyAccessExpression(current.parent) && ['then', 'catch', 'finally'].includes(current.parent.name.text))
        || (ts.isCallExpression(current.parent) && current.parent.expression === current))) current = current.parent;
      return this.asyncFlow.chain(receiver, member, args, conditions, env, depth, fact, ts.isAwaitExpression(current.parent));
    }
    if (callee === 'require' && args[0]?.t === 'literal') {
      const target = this.ctx.resolveFile(env.record.file.id, args[0].value), record = target && this.ctx.script.records.get(target.id);
      return record ? record.exports.has('default') ? this.export(record, 'default') : { t: 'namespace', record } : this.clientFlow.external(args[0].value, 'default', env.record);
    }
    const builtin = fn.t === 'external' && fn.library === 'vue' ? fn.name : ['defineProps', 'defineEmits', 'withDefaults', 'defineExpose'].includes(callee) && env.instance ? callee : '';
    if (builtin === 'defineProps') return env.instance?.props || object({}, true);
    if (builtin === 'defineEmits') {
      const declared = args[0]?.t === 'array'
        ? args[0].items.every(item => item.t === 'literal' && typeof item.value === 'string') ? args[0].items.map(item => item.value) : null
        : args[0]?.t === 'object' && !args[0].open ? [...args[0].props.keys()] : null;
      return { t: 'vue-emitter', instance: env.instance, declarationFact: fact, declaredEvents: declared };
    }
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
    if (callee === 'Object.assign') {
      for (const source of args.slice(1)) {
        if (args[0]?.t === 'row' && (source?.t === 'unknown' || source?.open)) {
          this.objectProcess.assignment(args[0], '<未确定字段>', unknown('合并对象可能覆盖键字段'), fact, conditions, show, true);
          this.write(args[0], 'identityChanged', literal(true));
        }
        if (source?.t === 'unknown' || source?.open) for (const [key, previous] of args[0]?.props || []) {
          if (!source.props?.has(key)) this.put(args[0], key, this.join(previous, unknown('合并对象可能覆盖此字段')), fact, conditions);
        }
        for (const [key] of source?.props || []) this.put(args[0], key, this.get(source, key), fact, conditions);
      }
      return args[0];
    }
    if (callee === 'Object.keys') return args[0]?.t === 'object' && !args[0].open ? array([...args[0].props.keys()].map(literal)) : unknown('对象字段集合');
    if (callee === 'Object.entries') return unknown('对象条目集合');
    if (callee === 'Array.isArray') return args[0]?.t === 'array' ? literal(true) : args[0]?.t === 'unknown' ? unknown(callee) : literal(false);
    if (callee === 'JSON.stringify') return { t: 'json', source: args[0] };
    if (callee === 'JSON.parse') return args[0]?.t === 'json' ? args[0].source : unknown('JSON 解析结果');
    if (callee === 'Promise.all') return args[0] || unknown('并行结果');
    if (['Promise.resolve', 'Promise.reject'].includes(callee)) return this.asyncFlow.promise([{ kind: callee === 'Promise.resolve' ? 'fulfilled' : 'rejected', value: args[0] || undef(), conditions: [...conditions], refs: [] }]);
    if (['String', 'Number', 'Boolean'].includes(callee)) return args[0]?.t === 'literal' ? literal(callee === 'String' ? String(args[0].value) : callee === 'Number' ? Number(args[0].value) : Boolean(args[0].value)) : unknown(this.text(node, env));
    if (receiver?.t === 'form' && member === 'validate') {
      if (this.active) this.active.notes.add('校验通过与未通过分别展开；是否停止提交以回调中的实际控制流为准。');
      const definition = receiver.instance.descriptor.refs.find(ref => ref.name === receiver.name);
      if (definition?.rules && this.active) {
        const rules = this.expression(definition.rules, receiver.instance.env);
        const required = [...(rules.props || [])].filter(([, items]) => items.items?.some(item => truth(this.get(item, 'required')) === true)).map(([key]) => receiver.instance.descriptor.fields.find(field => clean(field.meta.model).split('.').at(-1) === key)?.label || key);
        if (required.length) this.active.notes.add(`表单必填：${required.join('、')}。`);
        const source = this.ctx.nodes.find(n => n.fileId === receiver.instance.descriptor.file.id && n.kind === 'assignment' && n.meta.target === definition.rules);
        this.record(source, [...conditions, '表单规则声明'], depth + 1);
        if (fact) this.business({ kind: 'validation', label: required.length ? `校验必填项：${required.join('、')}` : '校验表单规则', nodeIds: [fact.id, source?.id].filter(Boolean), conditions });
      }
      if (this.active && fact && !definition?.rules) this.business({ kind: 'validation', label: '校验表单', nodeIds: [fact.id], conditions });
      if (args[0]?.t !== 'function') {
        this.active?.notes.add('此校验调用没有可解析的回调；Promise 校验结果尚未求解。');
        return unknown('表单校验结果');
      }
      const outcomes = this.alternatives([true, false].map(valid => () => {
        const result = this.invoke(args[0], [literal(valid)], [...conditions, valid ? '表单校验通过' : '表单校验未通过'], depth + 1);
        return { returned: false, value: result };
      }), env);
      return this.join(outcomes[0].value, outcomes[1].value);
    }
    if (['map', 'filter', 'find', 'forEach', 'some', 'every'].includes(member) && args[0]?.t === 'function') {
      const item = receiver?.items?.[0] || receiver?.item || unknown(`${this.text(expression.expression, env)} 中的元素`);
      const result = this.invoke(args[0], [item, unknown('索引')], [...conditions, '集合中存在匹配元素；按单个元素展开'], depth + 1);
      return member === 'find' ? item : member === 'map' ? { t: 'unknown', text: '映射结果集合', props: new Map(), item: result } : member === 'forEach' ? undef() : unknown(this.text(node, env));
    }
    if (member === 'includes' && receiver?.t === 'array' && args[0]?.t === 'literal' && receiver.items.every(v => v.t === 'literal')) return literal(receiver.items.some(v => v.value === args[0].value));
    if (fn?.t === 'function') {
      let parent = node.parent;
      while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent))) parent = parent.parent;
      const isAsync = fn.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
      const awaited = ts.isAwaitExpression(parent);
      const previousCompletion = this.completionUncertain;
      this.completionUncertain ||= isAsync && !awaited;
      try {
        if (isAsync && !awaited) {
          const previous = this.deferredWrites;
          const deferred = { allowed: this.mutableOwners(env), changes: new Map(), yielded: false };
          this.deferredWrites = deferred;
          try { return this.branchValue(this.invoke(fn, args, [...conditions], depth + 1, fact)); }
          finally {
            this.deferredWrites = previous;
            // Async functions run their prefix synchronously. Only writes
            // after a suspension are uncertain when the caller did not wait.
            for (const [owner, slots] of deferred.changes) for (const [key, before] of slots) {
              const after = owner instanceof Map ? owner.get(key) : owner[key];
              this.write(owner, key, this.join(before || undef(), after || undef()));
            }
          }
        }
        return this.invoke(fn, args, conditions, depth + 1, fact);
      }
      finally { this.completionUncertain = previousCompletion; }
    }
    if (this.active && ['setInterval', 'setTimeout'].includes(callee)) this.active.notes.add(`${callee} 注册后等待独立触发，不在当前调用中立即执行回调。`);
    return unknown(this.text(node, env).slice(0, 180));
  }
  emitComponentEvent(emitter, args, conditions, depth, fact) {
    const eventName = args[0];
    if (eventName?.t !== 'literal' || typeof eventName.value !== 'string') {
      this.active?.notes.add('子组件通过 defineEmits 发出的事件名不是静态字符串；父级监听和处理结果保留未知。');
      return undef();
    }
    const child = emitter.instance, parent = child?.parent, component = child?.component;
    if (!this.active || !parent || !component) return undef();
    if (emitter.declarationFact) this.record(emitter.declarationFact, conditions, depth, '此组件通过 defineEmits 声明事件发送入口', 'component-event-source');
    if (emitter.declaredEvents && !emitter.declaredEvents.includes(eventName.value)) {
      this.active.notes.add('事件「' + eventName.value + '」不在当前组件可静态确认的 defineEmits 声明中；不连接父级监听。');
      return undef();
    }
    const listeners = parent.descriptor.events.filter(listener => listener.meta.componentNodeId === component.id && listener.meta.event === eventName.value);
    if (listeners.length !== 1) {
      this.active.notes.add(listeners.length ? '子组件发出的「' + eventName.value + '」在当前使用位置对应多个父级监听；不展开有歧义的处理器。'
        : '子组件发出的「' + eventName.value + '」在当前使用位置没有静态同名父级监听。');
      return undef();
    }
    const listener = listeners[0];
    const declaration = emitter.declaredEvents ? '' : ' defineEmits 声明未静态列出';
    const guard = '组件事件候选：子组件发出「' + eventName.value + '」时连接到此使用位置的父级监听；' + declaration + '框架运行时调用与完整次序未核验';
    const eventConditions = [...conditions, guard];
    if (this.active.componentEventHandoffs.length >= COMPONENT_EVENT_BUDGET.events) {
      this.active.truncated = true;
      this.active.notes.add('组件事件交接达到有界展开上限；未展开的事件结果保持未知。');
      return undef();
    }
    const componentEventId = `${this.active.evidenceStepId}:component-event:${++this.active.componentEventSequence}`;
    const traceStart = this.active.trace.length;
    const businessStart = this.active.business.length;
    this.record(listener, eventConditions, depth + 1, '接收子组件事件「' + eventName.value + '」', 'component-event-listener');
    if (fact) this.ctx.addEdge(fact.id, listener.id, 'emits', '子组件事件「' + eventName.value + '」连接到此使用位置的监听', [
      { fileId: fact.fileId, line: fact.line, endLine: fact.endLine },
      { fileId: listener.fileId, line: listener.line, endLine: listener.endLine }
    ], guard, 'candidate', this.active.evidenceStepId);
    const payload = args.slice(1);
    this.business({ kind: 'field', label: '向父组件发出事件「' + eventName.value + '」', detail: '父级监听按当前组件使用位置匹配；事件传递及处理顺序仍是静态候选。',
      nodeIds: [fact?.id, listener.id].filter(Boolean), eventHandoff: fact ? { sourceNodeId: fact.id, listenerNodeId: listener.id } : undefined, componentEventId,
      conditions: eventConditions, values: payload.flatMap(value => this.values(value)), resolution: 'candidate' });
    const handoff = { id: componentEventId, event: eventName.value, sourceNodeId: fact?.id, listenerNodeId: listener.id,
      useNodeId: component.id, sourceComponentFileId: child.descriptor.file.id, listenerComponentFileId: parent.descriptor.file.id,
      conditions: eventConditions, payload: payload.flatMap(value => this.values(value)), targetNodeIds: [], truncated: false };
    this.active.componentEventHandoffs.push(handoff);
    if (!listener.meta.expression) {
      this.active.notes.add('父级存在「' + eventName.value + '」监听，但没有可解析的处理表达式。');
      handoff.truncated = true;
      return undef();
    }
    const handlerEnv = new Environment(parent.env);
    handlerEnv.set('$event', payload.length ? payload[0] : undef(), true);
    const handler = this.expression(listener.meta.expression, handlerEnv, eventConditions, depth + 1);
    if (handler?.t === 'function') {
      const isAsync = handler.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
      const awaited = false;
      const previousCompletion = this.completionUncertain;
      this.completionUncertain ||= isAsync && !awaited;
      try {
        if (isAsync && !awaited) {
          const previousDeferred = this.deferredWrites;
          const deferred = { allowed: this.mutableOwners(handlerEnv), changes: new Map(), yielded: false };
          this.deferredWrites = deferred;
          try { this.branchValue(this.invoke(handler, payload, eventConditions, depth + 1, listener)); }
          finally {
            this.deferredWrites = previousDeferred;
            for (const [owner, slots] of deferred.changes) for (const [key, beforeValue] of slots) {
              const afterValue = owner instanceof Map ? owner.get(key) : owner[key];
              this.write(owner, key, this.join(beforeValue || undef(), afterValue || undef()));
            }
          }
        } else this.invoke(handler, payload, eventConditions, depth + 1, listener);
      }
      finally { this.completionUncertain = previousCompletion; }
    }
    for (const item of this.active.business.slice(businessStart)) {
      if (!item.componentEventId) item.componentEventId = componentEventId;
      item.resolution = 'candidate';
      item.conditions = [...new Set([...item.conditions, guard])];
    }
    const pathNodeIds = [...new Set(this.active.trace.slice(traceStart).map(item => item.nodeId).filter(Boolean))];
    handoff.targetNodeIds = pathNodeIds.filter(id => id !== listener.id).slice(0, COMPONENT_EVENT_BUDGET.pathNodes);
    const targetPathNodeIds = pathNodeIds.filter(id => id !== listener.id);
    handoff.truncated = targetPathNodeIds.length > handoff.targetNodeIds.length || this.active.truncated;
    if (targetPathNodeIds.length > handoff.targetNodeIds.length) this.active.notes.add('组件事件后续处理事实达到路径预算；未取得的去向保持未知。');
    return undef();
  }
  invoke(fn, args = [], conditions = [], depth = 0, callsite) {
    if (fn?.t !== 'function') return unknown('未解析回调');
    if (depth > 30 || (this.active && ++this.active.calls > 450)) { if (this.active) this.active.truncated = true; return unknown('展开深度或调用预算'); }
    const previousFrame = this.frame;
    const previousSink = this.failureSink; this.failureSink = [];
    const isAsync = fn.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
    const frameId = `call:${++this.frameSequence}`;
    this.frame = { id: frameId, path: [...(previousFrame?.path || []), frameId], nodeId: fn.fact?.id };
    this.record(fn.fact, conditions, depth, fn.node.parameters.map((p, i) => `${p.name.getText(fn.env.record.ast)} ← ${show(args[i])}`).join('；'));
    if (callsite && fn.fact && this.active?.id.startsWith('scenario:')) this.ctx.addEdge(callsite.id, fn.fact.id, 'context-call', '当前入口的回调/函数绑定', [{ fileId: callsite.fileId, line: callsite.line, endLine: callsite.endLine }], conditions.join('；'), 'static', this.active.id);
    const env = new Environment(fn.env);
    for (let i = 0; i < fn.node.parameters.length; i++) {
      const p = fn.node.parameters[i]; let arg = args[i] || undef();
      if (arg.t === 'literal' && arg.value === undefined && p.initializer) arg = this.eval(p.initializer, env, conditions, depth);
      this.bind(p.name, arg, env);
    }
    try {
      const flow = ts.isBlock(fn.node.body) ? this.block(fn.node.body.statements, env, conditions, depth)
        : { returned: true, exits: [{ kind: 'return', value: this.eval(fn.node.body, env, conditions, depth), conditions: [...conditions] }] };
      const exits = [...(flow.exits || []), ...this.failureSink];
      for (const exit of exits.filter(exit => exit.kind === 'return' && exit.nodeId && exit.value?.t !== 'response')) {
        const rejected = exit.empty && exit.conditions.includes('表单校验未通过');
        this.business({ kind: exit.empty ? 'stop' : 'return', label: rejected ? '校验未通过，结束当前函数' : exit.empty ? '结束当前函数' : '返回函数结果',
          detail: exit.detail, values: exit.values, nodeIds: [exit.nodeId], conditions: exit.conditions, order: exit.order,
          outcome: rejected ? 'rejected' : 'returned', outcomeDetail: '这是当前函数的返回；调用方仍可能继续处理，不代表整个场景已结束。' });
      }
      const thrown = exits.filter(exit => exit.kind === 'throw');
      const values = exits.filter(exit => exit.kind === 'return').map(exit => exit.value || undef());
      if (!flow.returned) values.push(undef());
      if (isAsync) return this.asyncFlow.promise([
        ...exits.filter(exit => exit.kind === 'return').map(exit => ({ kind: 'fulfilled', value: exit.value || undef(), conditions: exit.conditions, refs: exit.refs || [] })),
        ...(!flow.returned ? [{ kind: 'fulfilled', value: undef(), conditions: [...conditions, ...(flow.guards || [])], refs: [] }] : []),
        ...thrown.map(exit => ({ ...exit, kind: 'rejected', refs: exit.refs || [] }))
      ]);
      if (!values.length && thrown.length) throw new TraceThrow(thrown);
      if (thrown.length) {
        // Continuing the caller is conditional on this invocation returning.
        // Keep a visible guard instead of treating a thrown value as a return.
        conditions.push(`调用 ${fn.fact?.label || '函数'} 正常返回；抛出异常的分支不继续`);
        previousSink?.push(...thrown);
      }
      return values.length ? values.reduce((a, b) => this.join(a, b)) : undef();
    } catch (error) {
      if (!(error instanceof TraceThrow) || !isAsync) throw error;
      return this.asyncFlow.promise(error.exits.map(exit => ({ ...exit, kind: 'rejected', refs: exit.refs || [] })));
    } finally { this.frame = previousFrame; this.failureSink = previousSink; }
  }
  block(statements, env, conditions, depth) {
    const active = [...conditions], exits = [], previousSink = this.failureSink;
    this.failureSink = exits;
    try {
    for (const s of statements) if (ts.isFunctionDeclaration(s) && s.name) env.set(s.name.text, this.function(s, env), true);
    for (const statement of statements) {
      let result;
      try { result = this.statement(statement, env, active, depth); }
      catch (error) { if (!(error instanceof TraceThrow)) throw error; result = { returned: true, exits: error.exits }; }
      exits.push(...(result?.exits || []));
      if (result?.returned) return { returned: true, exits };
      active.push(...(result?.guards || []));
    }
    return { returned: false, exits, guards: active.slice(conditions.length) };
    } finally { this.failureSink = previousSink; }
  }
  statement(node, env, conditions, depth) {
    if (!node || this.active?.truncated) return;
    if (ts.isBlock(node)) return this.block(node.statements, new Environment(env), conditions, depth);
    if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) {
      const value = declaration.initializer ? this.eval(declaration.initializer, env, conditions, depth) : undef();
      this.bind(declaration.name, value, env); this.record(this.fact(declaration, env, 'assignment'), conditions, depth);
    }
    else if (ts.isExpressionStatement(node)) this.eval(node.expression, env, conditions, depth);
    else if (ts.isReturnStatement(node)) {
      const value = this.eval(node.expression, env, conditions, depth), fact = this.fact(node, env, 'return');
      this.record(fact, conditions, depth, undefined, undefined, show(value));
      return { returned: true, exits: [{ kind: 'return', value, conditions: [...conditions], nodeId: fact?.id, order: (this.active?.trace.length || 1) - 1, empty: !node.expression, detail: show(value), values: this.values(value) }] };
    }
    else if (ts.isThrowStatement(node)) {
      const value = this.eval(node.expression, env, conditions, depth);
      this.record(this.fact(node, env, 'error'), conditions, depth);
      return { returned: true, exits: [{ kind: 'throw', value, conditions: [...conditions], nodeId: this.fact(node, env, 'error')?.id }] };
    }
    else if (ts.isIfStatement(node)) {
      const value = truth(this.eval(node.expression, env, conditions, depth)); const text = this.text(node.expression, env);
      this.record(this.fact(node.expression, env, 'condition'), conditions, depth, value === undefined ? '条件未确定；分别展开两侧' : value ? '当前上下文条件成立' : '当前上下文条件不成立');
      if (value !== undefined) {
        const guard = value ? text : `!(${text})`;
        const result = this.statement(value ? node.thenStatement : node.elseStatement, env, [...conditions, guard], depth);
        return { ...result, guards: [guard, ...(result?.guards || [])] };
      }
      const [yes, no] = this.alternatives([
        () => this.statement(node.thenStatement, env, [...conditions, text], depth),
        () => node.elseStatement && this.statement(node.elseStatement, env, [...conditions, `!(${text})`], depth)
      ], env);
      const exits = [...(yes?.exits || []), ...(no?.exits || [])];
      if (yes?.returned && no?.returned) return { returned: true, exits };
      if (yes?.returned) return { exits, guards: [`!(${text})`, ...(no?.guards || [])] };
      if (no?.returned) return { exits, guards: [text, ...(yes?.guards || [])] };
      const continued = (guard, branch) => [guard, ...(branch?.guards || [])].map(value => `(${value})`).join(' && ');
      return { exits, guards: yes?.guards?.length || no?.guards?.length ? [`(${continued(text, yes)}) || (${continued(`!(${text})`, no)})`] : [] };
    } else if (ts.isTryStatement(node)) {
      let tried;
      const [result, caught] = this.alternatives([
        () => tried = this.statement(node.tryBlock, env, [...conditions], depth),
        () => {
          const failures = (tried?.exits || []).filter(exit => exit.kind === 'throw');
          if (!failures.length || !node.catchClause) return { returned: true, exits: failures };
          const paths = this.alternatives(failures.slice(0, ASYNC_BUDGET.variants).map(exit => () => {
            if (this.active && ++this.active.asyncBranches > ASYNC_BUDGET.branches) { this.asyncFlow.limited(); return { returned: true, exits: [exit] }; }
            const catchEnv = new Environment(env);
            if (node.catchClause.variableDeclaration) this.bind(node.catchClause.variableDeclaration.name, exit.value, catchEnv);
            const guards = [...exit.conditions, '异常分支；失败前局部写入状态未重建'];
            const fact = this.dynamicFact(node.catchClause, env, 'async-handler', '捕获异常并处理', {});
            this.record(fact, guards, depth, undefined, 'async-handler');
            this.asyncFlow.observe([{ refs: exit.refs || [] }], 'catch', fact);
            return this.statement(node.catchClause.block, catchEnv, guards, depth);
          }), env);
          if (failures.length > ASYNC_BUDGET.variants) { this.asyncFlow.limited(); paths.push({ returned: true, exits: failures.slice(ASYNC_BUDGET.variants) }); }
          return { returned: paths.every(path => path?.returned), exits: paths.flatMap(path => path?.exits || []),
            guards: paths.length === 1 ? paths[0]?.guards || [] : ['捕获后的继续路径仍取决于异常分支'] };
        }
      ], env);
      const normalExits = (result?.exits || []).filter(exit => exit.kind !== 'throw');
      const exits = [...normalExits, ...(caught?.exits || [])];
      const guards = result?.returned ? ['异常分支继续；正常路径已结束', ...(caught?.guards || [])] : caught?.returned ? ['正常路径继续；异常路径已结束', ...(result?.guards || [])] : [];
      let final;
      const finalGuards = [...conditions];
      if (node.finallyBlock) {
        const refs = this.asyncFlow.refs([...(result?.guards || []), ...(result?.exits || []).flatMap(exit => exit.conditions), ...(caught?.guards || []), ...(caught?.exits || []).flatMap(exit => exit.conditions)]);
        if (refs.length) this.asyncFlow.guard([{ conditions: ['try/catch 的已展开路径进入收尾'], refs }], 'finally 收尾处理', finalGuards);
      }
      try { final = node.finallyBlock && this.statement(node.finallyBlock, env, finalGuards, depth); }
      catch (error) { if (!(error instanceof TraceThrow)) throw error; final = { returned: true, exits: error.exits }; }
      if (final?.returned) return final;
      const carried = exits.map(exit => {
        // A reference returned before finally can be mutated there. Branch
        // snapshots do not model that alias continuity, so never expose their
        // stale fields as the final returned object.
        const uncertainObject = node.finallyBlock?.statements.length && exit.kind === 'return' && ['object', 'row', 'array', 'ref'].includes(exit.value?.t);
        if (uncertainObject) this.active?.notes.add('finally 之后的返回对象别名与字段变化尚未求解；该返回对象保留未知。');
        return { ...exit, ...(uncertainObject ? { value: unknown('finally 后的返回对象取值未确定'), detail: 'finally 后的返回对象取值未确定', values: [] } : {}), conditions: [...exit.conditions, ...(final?.guards || [])] };
      });
      return { returned: Boolean(result?.returned && caught?.returned), exits: [...carried, ...(final?.exits || [])], guards: [...guards, ...(final?.guards || [])] };
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const list = this.eval(node.expression, env, conditions, depth); const inner = new Environment(env);
      const declaration = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0].name : node.initializer;
      this.bind(declaration, list.items?.[0] || list.item || unknown('集合元素'), inner);
      this.statement(node.statement, inner, [...conditions, `循环：${this.text(node.expression, env)} 中的每个元素`], depth + 1);
    }
  }
  start(id, action, evidenceStepId = id) {
    const previous = this.active;
    this.active = { id, evidenceStepId, trace: [], nodeIds: new Set(), notes: new Set(), effects: [], business: [], resultHandoffs: [], componentEventHandoffs: [], componentEventSequence: 0, httpRequests: 0, handoffTruncated: false,
      consumptionIndex: new Map(), consumptionChecks: 0, consumptionTruncated: false, storageCalls: 0, keyChecks: 0,
      objectEvents: [], objectProcessTruncated: false,
      asyncCalls: [], asyncGuards: new Map(), asyncGuardSequence: 0, asyncBranches: 0, asyncTruncated: false,
      changed: new Set(), written: new Set(), reads: new Set(), writeEvidence: new Map(), calls: 0, truncated: false };
    try { action(); } catch (error) {
      if (error instanceof TraceThrow) this.active.notes.add('此入口的已展开路径抛出异常；外层处理与失败前写入是否回滚仍需核对。');
      else { this.active.notes.add(`局部展开中断：${error.message}`); this.active.truncated = true; }
    }
    const result = this.active;
    if (id.startsWith('scenario:')) {
      result.fieldWrites = [];
      for (const instance of this.instances) for (const field of this.fieldState(instance.descriptor.fields, instance)) {
        const nodeIds = [...new Set([...field.reads].flatMap(key => [...(result.writeEvidence.get(key) || [])]))];
        if (nodeIds.length) result.fieldWrites.push({ fieldId: field.fieldId, nodeIds });
      }
    }
    this.objectProcess.finish(result);
    result.asyncFlow = this.asyncFlow.finish(result);
    this.active = previous; return result;
  }
  mounted() {
    for (const instance of this.instances) for (const lifecycle of instance.lifecycles) {
      this.record(lifecycle.fact, [], 0); this.invoke(lifecycle.fn, [], ['组件挂载；不同组件的加载可并行'], 1);
    }
    for (const instance of this.instances) for (const binding of instance.descriptor.bindings) {
      this.expression(binding.meta.expression, instance.env); this.record(binding, ['响应状态通过模板绑定显示'], 0);
    }
  }
  event(event, instance, availability) {
    const conditions = [...new Set([...event.conditions, ...(availability?.checks || []).map(check => check.kind === 'enabled' ? `!(${check.expression})` : check.expression)])];
    this.record(event, conditions, 0);
    for (const source of event.meta.labelEvidence?.sources || []) this.record(this.ctx.nodeMap.get(source.nodeId), conditions, 0, '配置中的界面文案；运行时语言可能不同', 'label-evidence');
    for (const check of availability?.checks || []) if (check.nodeId !== event.id) this.record(this.ctx.nodeMap.get(check.nodeId), conditions, 0, check.expression, 'event-availability', check.value);
    const input = unknown(`事件参数：${event.label}`);
    const env = new Environment(instance.env);
    env.set('$event', input, true);
    // A repeated selection has a fresh input. Reusing the preceding v-model
    // value would manufacture a definite branch on the second change.
    if (event.meta.event === 'change' && event.meta.model) this.input(event.meta.model, input, instance);
    const value = this.expression(event.meta.expression, env, conditions, 1);
    if (value?.t === 'function') this.invoke(value, [input], conditions, 1, event);
    this.renderChanges();
  }
  renderChanges() {
    const active = this.active;
    if (!active?.changed.size) return;
    for (const instance of this.instances) for (const binding of [...instance.descriptor.bindings, ...instance.descriptor.fields, ...instance.descriptor.containers]) {
      const expression = binding.meta.expression || binding.meta.model;
      if (!expression) continue;
      const reads = new Set(); this.readSet = reads;
      let displayed;
      this.start('render:dependency', () => { displayed = this.expression(expression, instance.env); });
      this.readSet = null;
      if ([...reads].some(key => active.changed.has(key))) this.record(binding, [...binding.conditions, '本步骤更新的状态参与此界面绑定；实际渲染由框架安排'], 0, expression, 'render-update', show(displayed));
    }
  }
  visible(event, instance) {
    return this.availability(event, instance).status !== 'blocked';
  }
  availability(event, instance, container) {
    const previous = this.active, readSet = this.readSet;
    this.active = null;
    try {
      const sources = [];
      const collect = (item, owner, boundary) => sources.push(...[
        ...(item.meta.guardSources || [
          ...(item.conditions || []).filter(c => !c.startsWith('重复项：')).map(expression => ({ kind: 'visible', expression, nodeId: item.id })),
          ...(item.meta.disabled || []).map(expression => ({ kind: 'enabled', expression, nodeId: item.id }))
        ]),
        ...(boundary ? [{ kind: 'container-open', expression: boundary.meta.model, nodeId: boundary.id }] : [])
      ].map(check => ({ check, owner })));
      collect(event, instance, container);
      for (let child = instance; child.parent; child = child.parent) collect(child.component, child.parent, child.parent.descriptor.containers.find(item => item.id === child.component.meta.containerId));
      const checks = sources.map(({ check, owner }) => {
        const reads = new Set(); this.readSet = reads;
        let value;
        try { value = this.expression(check.expression, owner.env); } catch { value = unknown('条件求值中断'); }
        const known = truth(value);
        return { ...check, value: show(value), reads, status: known === undefined ? 'unknown' : known === (check.kind !== 'enabled') ? 'satisfied' : 'blocked' };
      });
      return { checks, status: availabilityStatus(checks) };
    } finally { this.active = previous; this.readSet = readSet; }
  }
  openContainers() {
    // An async opener may not have completed yet. Keep a conditional form
    // context; availability rechecks its open condition before every action.
    return this.instances.flatMap(instance => instance.descriptor.containers.filter(container => truth(this.expression(container.meta.model, instance.env)) !== false).map(container => ({ instance, container })));
  }
  edit(fields, instance) {
    for (const field of fields) {
      this.record(field, field.conditions, 0);
      for (const source of field.meta.labelEvidence?.sources || []) this.record(this.ctx.nodeMap.get(source.nodeId), [], 0, '配置中的字段文案', 'label-evidence');
      this.input(field.meta.model, unknown(`用户输入：${field.label}`), instance);
    }
  }
  input(model, value, instance) {
    const ast = ts.createSourceFile('input.ts', `(${model})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const env = new Environment(instance.env, { ...instance.env.record, ast, synthetic: true });
    this.assign(ast.statements[0].expression, value, env, [], 0);
  }
}

export function buildScenarios(ctx, options) {
  const scenarios = [];
  const results = new Map();
  const used = new Set([...ctx.vue.values()].flatMap(d => d.components.map(n => n.meta.componentFileId)));
  const roots = [...ctx.vue.values()].filter(d => options.entries?.length ? options.entries.some(entry => entry === d.file.path || entry === `${ctx.projects.find(p => p.id === d.file.projectId).name}:${d.file.path}`) : !used.has(d.file.id) && /(^|\/)(views|pages)\//.test(d.file.path));
  if (options.entries?.length && !roots.length) throw new Error('--entry 未匹配到已加载 Vue 页面。');
  const makeStep = (id, label, trigger, result, fallback, after = []) => {
    results.set(id, result);
    const business = describeBusiness(ctx, result);
    return { id, label, trigger, nodeIds: [...result.nodeIds], conditions: result.trace[0]?.conditions || [], description: [fallback, business.summary].filter(Boolean).join('\n'), business, asyncFlow: result.asyncFlow, componentEventHandoffs: result.componentEventHandoffs, trace: result.trace, notes: [...result.notes], effects: result.effects, truncated: result.truncated, after };
  };
  for (const descriptor of roots) {
    const discovery = new ReaderTrace(ctx);
    if (!discovery.createInstance(descriptor.file.id)) continue;
    const topEvents = discovery.instances.flatMap(instance => {
      const path = [];
      for (let child = instance; child.parent; child = child.parent) {
        if (child.component.meta.containerId) return [];
        path.unshift(child.component.id);
      }
      return instance.descriptor.events.filter(e => !e.meta.containerId && ['click', 'submit'].includes(e.meta.event)).map(entry => ({ entry, instanceId: instance.id, path }));
    });
    if (topEvents.length > 30) ctx.diagnostic('ENTRY_BUDGET', `页面有 ${topEvents.length} 个点击入口，本预览展开前 30 个，其余保留模板事实。`, descriptor.file.id);
    for (const { entry, instanceId, path: componentPath } of topEvents.slice(0, 30)) {
      const runtime = new ReaderTrace(ctx), root = runtime.createInstance(descriptor.file.id);
      if (!root) continue;
      const owner = runtime.instances.find(instance => instance.id === instanceId);
      const id = 'scenario:' + entry.id + (componentPath.length ? ':use:' + hash(JSON.stringify([descriptor.file.id, componentPath])).slice(0, 16) : ''), steps = [];
      const init = runtime.start(`${id}:init`, () => runtime.mounted());
      steps.push(makeStep(init.id, '进入页面，加载并显示数据', '组件挂载', init, '列表及表单选项按各组件挂载逻辑加载；并行请求不强排先后。'));
      const inputFields = owner.descriptor.fields.filter(field => !field.meta.containerId && runtime.visible(field, owner) && !('readonly' in field.meta.attrs));
      let inputStep;
      if (inputFields.length) {
        const input = runtime.start(id + ':input', () => runtime.edit(inputFields, owner));
        inputStep = makeStep(input.id, '填写输入：' + inputFields.map(f => f.label).join('、'), '用户输入', input, '输入值来自用户，保持未知；其他选择事件不会自动触发。', [init.id]);
        steps.push(inputStep);
      }
      const availability = runtime.availability(entry, owner);
      if (availability.status === 'blocked') continue;
      const opened = runtime.start(`${id}:entry`, () => {
        for (const componentId of componentPath) runtime.record(ctx.nodeMap.get(componentId), [], 0, '此页面中的组件使用位置', 'component-entry');
        runtime.event(entry, owner, availability);
      });
      const actionStep = makeStep(opened.id, entry.label, entry.meta.event === 'submit' ? '用户提交' : '用户点击', opened, `触发「${entry.label}」，展开当前使用位置实际绑定的处理逻辑。`, [inputStep?.id || init.id]);
      actionStep.availability = describeAvailability(entry.id, availability, availability);
      steps.push(actionStep);
      const containers = runtime.openContainers();
      const continuityCoverage = { complete: false, budget: { ...CONTINUITY_BUDGET }, checked: 0, truncated: false };
      for (const { instance, container } of containers) {
        const fields = instance.descriptor.fields.filter(f => f.meta.containerId === container.id);
        const editable = fields.filter(field => runtime.visible(field, instance));
        if (editable.length) {
          const form = runtime.start(`${id}:fields:${container.id}`, () => runtime.edit(editable, instance));
          steps.push(makeStep(form.id, `填写表单：${editable.slice(0, 5).map(f => f.label).join('、')}${editable.length > 5 ? '等' : ''}`, '用户输入', form, '这些字段可由用户编辑；字段显隐和必填规则以对应源码为依据。', [opened.id]));
        }
        const events = instance.descriptor.events.filter(e => e.meta.containerId === container.id);
        const eventId = event => `${id}:event:${event.id}`;
        const eventLabel = event => event.meta.event === 'change' ? `选择${event.label}` : event.label;
        const eventTrigger = event => event.meta.event === 'change' ? '用户选择（可选）' : '用户点击';
        const retain = step => {
          if (steps.some(item => item.id === step.id)) return;
          const base = steps.find(item => item.eventId === step.eventId && !item.alternativeOf);
          if (base) step.alternativeOf = base.id;
          steps.push(step);
        };
        for (const event of events.sort((a, b) => (a.meta.event === 'change' ? -1 : 0) - (b.meta.event === 'change' ? -1 : 0))) {
          // Each alternative starts from the same entry state: save/edit callbacks must not leak across cases.
          const branch = new ReaderTrace(ctx), branchRoot = branch.createInstance(descriptor.file.id);
          branch.start('preparation:init', () => branch.mounted(), init.id);
          const branchOwner = branch.instances.find(item => item.id === instanceId);
          if (inputStep) branch.start('preparation:input', () => branch.edit(inputFields, branchOwner), inputStep.id);
          branch.start('preparation:entry', () => branch.event(entry, branchOwner, branch.availability(entry, branchOwner)), opened.id);
          const branchInstance = branch.instances.find(i => i.id === instance.id);
          if (!branchInstance) continue;
          branch.start('preparation:fields', () => branch.edit(editable, branchInstance));
          const availability = branch.availability(event, branchInstance, container);
          if (availability.status === 'blocked') continue;
          const result = branch.start(eventId(event), () => branch.event(event, branchInstance, availability));
          const step = makeStep(result.id, eventLabel(event), eventTrigger(event), result, event.meta.event === 'change' ? '从已加载选项取值并应用字段变化；具体取值取决于用户选择。' : `在当前弹窗上下文中点击「${event.label}」。`, [opened.id]);
          step.eventId = event.id;
          step.availability = describeAvailability(event.id, availability, availability);
          steps.push(step);
        }
        const choices = events.filter(event => event.meta.event === 'change');
        const availableChoices = choices.filter(event => steps.some(step => step.id === eventId(event)));
        for (const sequence of interactionSequences(choices, events.filter(event => event.meta.event === 'click'), availableChoices)) {
          if (continuityCoverage.checked >= CONTINUITY_BUDGET.sequences) { continuityCoverage.truncated = true; break; }
          continuityCoverage.checked++;
          const { choices, target } = sequence;
          const branch = new ReaderTrace(ctx), branchRoot = branch.createInstance(descriptor.file.id);
          branch.start('preparation:init', () => branch.mounted(), init.id);
          const branchOwner = branch.instances.find(item => item.id === instanceId);
          if (inputStep) branch.start('preparation:input', () => branch.edit(inputFields, branchOwner), inputStep.id);
          branch.start('preparation:entry', () => branch.event(entry, branchOwner, branch.availability(entry, branchOwner)), opened.id);
          const branchInstance = branch.instances.find(item => item.id === instance.id);
          if (!branchInstance) continue;
          branch.start('preparation:fields', () => branch.edit(editable, branchInstance));
          const history = [], pending = [], contexts = new Set();
          const observedEvents = [...new Set([...choices, target])];
          const observe = () => new Map(observedEvents.map(event => [event.id, branch.availability(event, branchInstance, container)]));
          const initialAvailability = observe();
          let currentAvailability = initialAvailability;
          const cleanup = () => {
            const discard = new Set([...contexts].filter(context => !steps.some(step => step.id === context)));
            const unused = new Set(ctx.nodes.filter(node => discard.has(node.meta?.contextId)).map(node => node.id));
            ctx.nodes = ctx.nodes.filter(node => !unused.has(node.id));
            for (const nodeId of unused) ctx.nodeMap.delete(nodeId);
            ctx.edges = ctx.edges.filter(edge => {
              if (!discard.has(edge.contextId) && !unused.has(edge.from) && !unused.has(edge.to)) return true;
              ctx.edgeIds.delete(edge.id); return false;
            });
          };
          for (const choice of choices) {
            const availability = currentAvailability.get(choice.id);
            if (availability.status === 'blocked') break;
            const context = `${eventId(choice)}${history.length ? `:after:${choices.slice(0, history.length).map(event => event.id).join(':')}` : ''}`;
            contexts.add(context);
            const before = branch.fieldState(fields, branchInstance);
            const beforeAvailability = currentAvailability;
            const result = branch.start(context, () => branch.event(choice, branchInstance, availability));
            if (history.length) {
              if (history.some(action => action.result.truncated)) { result.truncated = true; result.notes.add('此前操作的分析已截断，当前衔接亦不完整。'); }
              const step = makeStep(context, eventLabel(choice), eventTrigger(choice), result, '在此前选择的状态上继续本次选择。', [history.at(-1).result.id]);
              step.eventId = choice.id;
              step.availability = describeAvailability(choice.id, initialAvailability.get(choice.id), availability, history);
              step.continuity = describeContinuity(history, result);
              pending.push(step);
            }
            currentAvailability = observe();
            history.push({ result, before, after: branch.fieldState(fields, branchInstance), beforeAvailability, afterAvailability: currentAvailability });
          }
          if (history.length !== choices.length || currentAvailability.get(target.id).status === 'blocked') { cleanup(); continue; }
          const availability = describeAvailability(target.id, initialAvailability.get(target.id), currentAvailability.get(target.id), history);
          const context = `${eventId(target)}:after:${choices.map(event => event.id).join(':')}`;
          contexts.add(context);
          const next = branch.start(context, () => branch.event(target, branchInstance, currentAvailability.get(target.id)));
          const continuity = describeContinuity(history, next);
          const resultHandoff = next.resultHandoffs.some(item => history.some(action => action.result.id === item.source.stepId));
          if (!continuity.fields.length && !resultHandoff && !objectHistoryMatters(history, next) && !next.handoffTruncated && !availabilityChanged(availability) && availability.initial !== 'blocked') { cleanup(); continue; }
          const labels = choices.map(event => `「选择${event.label}」`).join(' → ');
          if (history.some(action => action.result.truncated)) { next.truncated = true; next.notes.add('此前操作的分析已截断，当前衔接亦不完整。'); }
          const step = makeStep(next.id, eventLabel(target), eventTrigger(target), next, `若依次 ${labels}，期间没有其他操作，再「${eventLabel(target)}」。`, [history.at(-1).result.id]);
          step.eventId = target.id;
          step.availability = availability;
          step.continuity = continuity;
          for (const previous of pending) retain(previous);
          retain(step);
        }
      }
      actionStep.notes.push(`操作衔接最多包含 ${CONTINUITY_BUDGET.priorEvents} 次选择；每个入口最多检查 ${CONTINUITY_BUDGET.sequences} 组。本入口已检查 ${continuityCoverage.checked} 组${continuityCoverage.truncated ? '，其余组合未展开' : ''}。`);
      scenarios.push({ id, title: entry.label, projectId: descriptor.file.projectId, fileId: descriptor.file.id, entryFileId: entry.fileId, pageFileId: descriptor.file.id, componentPath, entryIds: [entry.id], primaryStepId: actionStep.id, steps, relatedIds: [], kind: 'interaction', continuityCoverage });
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
  buildResultHandoffs(ctx, results);
  buildObjectProcesses(ctx, results);
  ctx.integrations = [];
  const routeScenes = new Map(scenarios.filter(s => s.kind === 'route').map(s => [s.entryIds[0], s]));
  for (const scene of scenarios) for (const step of scene.steps) {
    const ids = new Set(step.nodeIds);
    for (const [routeId, target] of routeScenes) if (target.id !== scene.id && ids.has(routeId)) ctx.integrations.push({ from: scene.id, fromStepId: step.id, to: target.id, toStepId: target.steps[0]?.id, kind: 'request', label: '此步骤中请求的接口（端点候选）', nodeIds: [routeId] });
    for (const target of scenarios.filter(s => ['trigger', 'event-listener'].includes(s.kind))) if (target.id !== scene.id && ids.has(target.entryIds[0])) ctx.integrations.push({ from: scene.id, fromStepId: step.id, to: target.id, toStepId: target.steps[0]?.id, kind: 'registers', label: '注册后等待独立触发', nodeIds: target.entryIds });
  }
  const integrationsSeen = new Set();
  for (const scene of scenarios) for (const step of scene.steps) for (const write of step.effects.filter(e => e.write && e.fields.length)) {
    for (const target of scenarios.filter(s => s.kind === 'trigger')) for (const read of target.steps.flatMap(s => s.effects).filter(e => !e.write && e.resource === write.resource && e.projectId === write.projectId)) {
      const common = write.fields.filter(field => read.fields.some(other => field.field === other.field && field.value === other.value));
      const conflict = write.fields.some(field => read.fields.some(other => field.field === other.field && field.value !== other.value));
      if (!common.length || conflict || scene.id === target.id) continue;
      const key = `${scene.id}:${target.id}:${write.resource}:${JSON.stringify(common)}`;
      if (integrationsSeen.has(`${key}:${step.id}`)) continue;
      integrationsSeen.add(`${key}:${step.id}`);
      ctx.integrations.push({ from: scene.id, fromStepId: step.id, to: target.id, toStepId: target.steps.find(item => item.effects.includes(read))?.id, kind: 'state-condition', label: `${write.resource}：写入与扫描条件相容（${common.map(f => `${f.field}=${JSON.stringify(f.value)}`).join('，')}）`, nodeIds: [write.nodeId, read.nodeId], conditions: [...write.conditions, ...read.conditions], caveat: '这是同类对象的状态筛选衔接；还需满足时间/设备等其余条件，不证明同一次运行或自动执行。' });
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
