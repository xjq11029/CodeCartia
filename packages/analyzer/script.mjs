import tsLibrary from 'typescript';
import { parse as parseSfc } from '@vue/compiler-sfc';
import { extractKeys } from './keys.mjs';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const STORAGE_METHODS = new Set(['create', 'bulkCreate', 'findAll', 'findOne', 'findByPk', 'findAndCountAll', 'findOrCreate', 'count', 'sum', 'max', 'min', 'update', 'upsert', 'destroy', 'increment', 'decrement', 'save', 'reload']);
const VUE_LIFECYCLES = new Set(['onMounted', 'onBeforeMount', 'onUnmounted', 'onBeforeUnmount', 'onUpdated', 'onActivated', 'onDeactivated', 'watch', 'watchEffect']);
const compact = (value, limit = 120) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

/** Read captured source only. No source module, config, plugin, or expression is executed. */
export function extract(ctx) {
  const ts = ctx.ts ?? tsLibrary;
  const records = new Map();
  const scopes = new WeakMap();
  const functions = new WeakMap();
  const functionEntries = [];
  const diagnosticCounts = new Map();
  const modelDeclarations = new Map();
  const flag = (code, record, node, message) => {
    const key = `${code}:${record.file.id}`;
    if (!diagnosticCounts.has(key)) ctx.diagnostic(code, message, record.file.id, location(record, node).line);
    diagnosticCounts.set(key, (diagnosticCounts.get(key) ?? 0) + 1);
  };
  const text = (record, node) => node ? node.getText(record.ast) : '';
  const unwrap = node => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
    return node;
  };
  const nameOf = node => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) ? node.text : undefined;
  const member = node => {
    node = unwrap(node);
    if (ts.isPropertyAccessExpression(node)) return { receiver: node.expression, name: node.name.text };
    if (ts.isElementAccessExpression(node)) return { receiver: node.expression, name: node.argumentExpression && (ts.isStringLiteralLike(node.argumentExpression) || ts.isNumericLiteral(node.argumentExpression)) ? node.argumentExpression.text : undefined };
    return {};
  };
  function location(record, node) {
    const start = node?.getStart(record.ast) ?? 0;
    const end = node?.getEnd() ?? record.file.text.length;
    return { fileId: record.file.id, line: record.ast.getLineAndCharacterOfPosition(start).line + 1, endLine: record.ast.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1, start, end };
  }
  function add(record, node, kind, label, meta = {}, conditions = [], owner) {
    const loc = location(record, node);
    const result = ctx.addNode({ kind, label: compact(label), ...loc, detail: text(record, node).slice(0, 16000), conditions: [...conditions], meta: { sourceOwnerId: owner?.id, ...meta } });
    if (owner && owner.id !== result.id) ctx.addEdge(owner.id, result.id, 'contains', '包含源码动作', [loc]);
    return result;
  }
  function scope(parent, node, record, owner, thisBinding) {
    return { parent, node, record, owner: owner ?? parent?.owner, thisBinding: thisBinding ?? parent?.thisBinding, bindings: new Map(), id: `${record.file.id}:${node.pos}` };
  }
  function lookup(current, name) {
    for (let s = current; s; s = s.parent) if (s.bindings.has(name)) return s.bindings.get(name);
    return undefined;
  }
  function bind(current, name, data = {}) {
    const binding = { name, scope: current, record: current.record, ...data };
    current.bindings.set(name, binding);
    return binding;
  }
  function bindingNames(node, current, data = {}) {
    if (ts.isIdentifier(node)) return [bind(current, node.text, data)];
    if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) return node.elements.flatMap(el => ts.isBindingElement(el) ? bindingNames(el.name, current, { ...data, imported: nameOf(el.propertyName ?? el.name), destructured: true }) : []);
    return [];
  }
  function resolve(node, current, seen = new Set()) {
    node = unwrap(node);
    if (!node) return undefined;
    if (functions.has(node)) return functions.get(node).binding;
    if (ts.isIdentifier(node)) {
      const binding = lookup(current, node.text);
      if (!binding || seen.has(binding)) return binding;
      if (binding.reassigned) return { name: binding.name, scope: binding.scope, record: binding.record, unresolved: true };
      if (binding.init && !binding.import && !binding.fn && !binding.members) {
        seen.add(binding);
        const target = resolve(binding.init, binding.scope, seen);
        if (target && target !== binding) return target;
      }
      return binding;
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) return current?.thisBinding;
    const part = member(node);
    if (part.name) {
      const receiver = resolve(part.receiver, current, seen);
      if (receiver?.members?.has(part.name)) return receiver.members.get(part.name);
      if (receiver?.import) return { ...receiver, namespace: false, imported: receiver.imported === 'default' || receiver.imported === '*' ? part.name : `${receiver.imported}.${part.name}` };
    }
    return undefined;
  }
  function rootBinding(node, current) {
    node = unwrap(node);
    while (node && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) node = node.expression;
    return node && ts.isIdentifier(node) ? lookup(current, node.text) : undefined;
  }
  function importBinding(record, node, current, local, imported, specifier, namespace = false) {
    const target = ctx.resolveFile(record.file.id, specifier);
    const importNode = add(record, node, 'import', `${local ?? '副作用'} ← ${specifier}`, { local, imported, specifier, namespace, targetFileId: target?.id, scopeId: current.id });
    const data = { import: importNode, imported, specifier, namespace, targetFileId: target?.id };
    if (local) return bind(current, local, data);
    return data;
  }
  function requireInfo(node) {
    node = unwrap(node);
    let imported;
    const part = node && member(node);
    if (part?.name && ts.isCallExpression(unwrap(part.receiver))) { imported = part.name; node = unwrap(part.receiver); }
    if (node && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) return { specifier: node.arguments[0].text, imported };
    return undefined;
  }
  for (const file of ctx.files) {
    if (!/\.(?:[cm]?[jt]sx?|vue)$/i.test(file.path) && !(!/\.[^/\\]+$/.test(file.path) && /^(?:#![^\n]*node|['"]use strict['"]|\s*(?:var|const|let|import|require)\b)/.test(file.text))) continue;
    let source = file.text;
    let language = /tsx$/i.test(file.path) ? ts.ScriptKind.TSX : /jsx$/i.test(file.path) ? ts.ScriptKind.JSX : /\.[cm]?ts$/i.test(file.path) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    if (/\.vue$/i.test(file.path)) {
      try {
        const parsed = parseSfc(file.text, { filename: file.path });
        const blocks = [parsed.descriptor.script, parsed.descriptor.scriptSetup].filter(Boolean);
        if (!blocks.length) continue;
        source = file.text.replace(/[^\r\n]/g, ' ');
        for (const block of blocks) {
          if (block.src) { ctx.diagnostic('SCRIPT_EXTERNAL_SFC', 'script src 仅记录引用，不内联或执行外部脚本。', file.id, block.loc.start.line); continue; }
          source = source.slice(0, block.loc.start.offset) + block.content + source.slice(block.loc.start.offset + block.content.length);
          if (block.lang === 'tsx') language = ts.ScriptKind.TSX;
          else if (block.lang === 'ts') language = ts.ScriptKind.TS;
        }
        for (const err of parsed.errors) ctx.diagnostic('SCRIPT_SFC_PARSE', String(err.message ?? err), file.id);
      } catch (error) { ctx.diagnostic('SCRIPT_SFC_PARSE', error.message, file.id); continue; }
    }
    const ast = ts.createSourceFile(file.path, source, ts.ScriptTarget.Latest, true, language);
    const record = { file, ast, exports: new Map(), functions: [], assignments: [], classes: [], source };
    record.module = add(record, ast, 'module', file.path, { symbol: '<module>', calls: [] });
    record.scope = scope(undefined, ast, record, record.module);
    records.set(file.id, record);
    for (const error of ast.parseDiagnostics) ctx.diagnostic('SCRIPT_PARSE', ts.flattenDiagnosticMessageText(error.messageText, '\n'), file.id, ast.getLineAndCharacterOfPosition(error.start ?? 0).line + 1);
  }

  function functionSymbol(record, node, current) {
    if (node.name && nameOf(node.name)) {
      const own = nameOf(node.name);
      if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
        const parent = node.parent;
        const prefix = parent.name ? nameOf(parent.name) : ts.isVariableDeclaration(parent.parent) ? nameOf(parent.parent.name) : undefined;
        return prefix ? `${prefix}.${own}` : own;
      }
      return own;
    }
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) return text(record, parent.name);
    if (ts.isBinaryExpression(parent) && parent.right === node) return text(record, parent.left).replace(/^(?:module\.exports\.|exports\.)/, '').replace(/^module\.exports$/, 'default');
    if (ts.isExportAssignment(parent)) return 'default';
    if (ts.isConstructorDeclaration(node)) return `${current.thisBinding?.name ?? 'class'}.constructor`;
    if (ts.isCallExpression(parent)) return `${compact(text(record, parent.expression), 60)}#callback@${location(record, node).line}:${node.pos}`;
    return `<anonymous@${location(record, node).line}:${node.pos}>`;
  }
  function index(node, current, record) {
    scopes.set(node, current);
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (!clause) importBinding(record, node, current, undefined, '*', specifier);
      if (clause?.name) importBinding(record, node, current, clause.name.text, 'default', specifier);
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) importBinding(record, node, current, clause.namedBindings.name.text, '*', specifier, true);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const el of clause.namedBindings.elements) importBinding(record, el, current, el.name.text, el.propertyName?.text ?? el.name.text, specifier);
      return;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const className = nameOf(node.name) ?? (ts.isVariableDeclaration(node.parent) ? nameOf(node.parent.name) : `<class@${node.pos}>`);
      const classBinding = bind(current, className, { members: new Map(), classNode: node });
      record.classes.push(classBinding);
      const inner = scope(current, node, record, undefined, classBinding);
      scopes.set(node, inner);
      for (const child of node.members) index(child, inner, record);
      return;
    }
    if (ts.isFunctionLike(node) && node.body) {
      const symbol = functionSymbol(record, node, current);
      const fn = add(record, node, 'function', symbol, { symbol, exports: [], calls: [], scopeId: current.id, ownerId: current.owner?.kind === 'function' ? current.owner.id : undefined, parameters: node.parameters.map(p => text(record, p.name)), async: !!node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) }, [], current.owner);
      const binding = { name: symbol, fn, scope: current, record };
      if (ts.isFunctionDeclaration(node) && node.name) current.bindings.set(node.name.text, binding);
      if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && current.thisBinding && (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent))) current.thisBinding.members.set(nameOf(node.name), binding);
      const inner = scope(current, node, record, fn);
      if (!ts.isArrowFunction(node) && !ts.isMethodDeclaration(node) && !ts.isConstructorDeclaration(node)) inner.thisBinding = undefined;
      if (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)) inner.thisBinding = undefined;
      if (node.name && ts.isIdentifier(node.name)) inner.bindings.set(node.name.text, binding);
      for (const p of node.parameters) bindingNames(p.name, inner, { parameter: true, init: p.initializer });
      const entry = { node, fn, binding, scope: inner, record };
      functions.set(node, entry); functionEntries.push(entry); record.functions.push(entry);
      for (const p of node.parameters) if (p.initializer) index(p.initializer, inner, record);
      index(node.body, inner, record);
      return;
    }
    if (ts.isBlock(node) || ts.isCatchClause(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const inner = scope(current, node, record);
      scopes.set(node, inner);
      if (ts.isCatchClause(node) && node.variableDeclaration) bindingNames(node.variableDeclaration.name, inner, { parameter: true });
      ts.forEachChild(node, child => index(child, inner, record));
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      // var belongs to the nearest function/module, let/const to their block.
      let targetScope = current;
      if (ts.isVariableDeclarationList(node.parent) && !(node.parent.flags & ts.NodeFlags.BlockScoped)) while (targetScope.parent && targetScope.owner === targetScope.parent.owner) targetScope = targetScope.parent;
      const info = requireInfo(node.initializer);
      if (info && !lookup(current, 'require')) {
        if (ts.isIdentifier(node.name)) importBinding(record, node, targetScope, node.name.text, info.imported ?? 'default', info.specifier, !info.imported);
        else if (ts.isObjectBindingPattern(node.name)) for (const el of node.name.elements) if (ts.isIdentifier(el.name)) importBinding(record, el, targetScope, el.name.text, nameOf(el.propertyName ?? el.name), info.specifier);
      } else bindingNames(node.name, targetScope, { init: node.initializer });
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) record.assignments.push({ node, scope: current });
    if (ts.isPropertyDeclaration(node) && current.thisBinding && nameOf(node.name)) current.thisBinding.members.set(nameOf(node.name), { name: nameOf(node.name), init: node.initializer, scope: current, record });
    ts.forEachChild(node, child => index(child, current, record));
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const binding = lookup(current, node.name.text);
      const init = unwrap(node.initializer);
      if (functions.has(init)) binding.fn = functions.get(init).fn;
      if (ts.isObjectLiteralExpression(init)) {
        binding.members = new Map();
        for (const prop of init.properties) {
          const key = nameOf(prop.name);
          if (key) binding.members.set(key, functions.get(prop)?.binding ?? { name: key, init: ts.isPropertyAssignment(prop) ? prop.initializer : ts.isShorthandPropertyAssignment(prop) ? prop.name : undefined, scope: current, record });
        }
      }
    }
  }
  for (const record of records.values()) index(record.ast, record.scope, record);

  function exportBinding(record, name, expression, current) {
    const binding = resolve(expression, current) ?? { name, init: expression, scope: current, record };
    record.exports.set(name, binding);
    if (binding.fn) binding.fn.meta.exports = [...new Set([...binding.fn.meta.exports, name])];
    const expr = unwrap(expression);
    if (expr && ts.isObjectLiteralExpression(expr)) for (const prop of expr.properties) {
      const key = nameOf(prop.name);
      const value = ts.isPropertyAssignment(prop) ? prop.initializer : ts.isShorthandPropertyAssignment(prop) ? prop.name : functions.has(prop) ? prop : undefined;
      if (key && value) exportBinding(record, key, value, current);
    }
    if (binding.members) for (const [key, value] of binding.members) {
      record.exports.set(key, value);
      const target = value.fn ? value : value.init ? resolve(value.init, value.scope) : undefined;
      if (target?.fn) target.fn.meta.exports = [...new Set([...target.fn.meta.exports, key])];
    }
  }
  for (const record of records.values()) {
    for (const assignment of record.assignments) {
      const left = assignment.node.left;
      if (ts.isIdentifier(left)) {
        const assigned = lookup(assignment.scope, left.text);
        if (assigned) assigned.reassigned = true;
      }
      const part = member(left);
      const recv = part.receiver && resolve(part.receiver, assignment.scope);
      if (recv?.members && part.name) {
        const previous = recv.members.get(part.name);
        if (previous?.init || previous?.fn) previous.reassigned = true;
        else recv.members.set(part.name, functions.get(unwrap(assignment.node.right))?.binding ?? { name: part.name, init: assignment.node.right, scope: assignment.scope, record });
      }
      const lhs = text(record, left);
      if (assignment.scope.owner === record.module && /^((module\.)?exports)(\.[\w$]+)?$/.test(lhs)) exportBinding(record, lhs === 'module.exports' ? 'default' : lhs.split('.').at(-1), assignment.node.right, assignment.scope);
    }
    for (const statement of record.ast.statements) {
      if (ts.isExportAssignment(statement)) exportBinding(record, 'default', statement.expression, record.scope);
      if (statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
          const name = statement.modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ? 'default' : nameOf(statement.name);
          if (name) exportBinding(record, name, statement.name ?? statement, record.scope);
        } else if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) exportBinding(record, declaration.name.text, declaration.name, record.scope);
      }
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
            const b = importBinding(record, element, record.scope, undefined, element.propertyName?.text ?? element.name.text, statement.moduleSpecifier.text);
            record.exports.set(element.name.text, { ...b, record, scope: record.scope });
          } else exportBinding(record, element.name.text, element.propertyName ?? element.name, record.scope);
        }
      }
      if (ts.isExportDeclaration(statement) && !statement.exportClause) flag('SCRIPT_EXPORT_STAR', record, statement, 'export * 未展开为完整导出集合；跨文件连接不猜测冲突与循环重导出。');
    }
  }

  function importedTarget(binding) {
    const record = records.get(binding?.targetFileId);
    return record?.exports.get(binding.imported === '*' ? 'default' : binding.imported) ?? (binding.imported === 'default' ? record?.exports.get('default') : undefined);
  }
  function bindingIdentity(binding, seen = new Set()) {
    if (!binding || seen.has(binding)) return undefined;
    seen.add(binding);
    if (binding.import) return bindingIdentity(importedTarget(binding), seen);
    return `${binding.record?.file.id}:${binding.scope?.id}:${binding.name}`;
  }
  function staticValue(node, current, seen = new Set()) {
    node = unwrap(node);
    if (!node) return undefined;
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return ts.isNumericLiteral(node) ? Number(node.text) : node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      const binding = resolve(node, current);
      if (!binding || seen.has(binding) || binding.parameter) return undefined;
      seen.add(binding);
      const target = binding.import ? importedTarget(binding) : binding;
      if (target?.init) return staticValue(target.init, target.scope, seen);
      return undefined;
    }
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) { const part = staticValue(span.expression, current, new Set(seen)); if (part === undefined) return undefined; value += String(part) + span.literal.text; }
      return value;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticValue(node.left, current, new Set(seen)), right = staticValue(node.right, current, new Set(seen));
      if (left !== undefined && right !== undefined) return left + right;
    }
    return undefined;
  }
  function kindOfBinding(binding, seen) {
    if (!binding || seen.has(binding) || binding.reassigned) return undefined;
    if (binding.httpRole) return { kind: binding.httpRole };
    if (binding.parameter) return undefined;
    seen.add(binding);
    if (binding.import) {
      const specifier = binding.specifier.replace(/^node:/, '');
      if (specifier === 'express') return { kind: binding.imported === 'Router' ? 'router-factory' : 'express' };
      if (specifier === 'axios') return { kind: 'http' };
      if (specifier === 'http' || specifier === 'https') return { kind: 'http-native' };
      if (specifier === 'node-cron') return { kind: 'cron' };
      if (specifier === 'events') return { kind: 'event-constructor' };
      if (specifier === 'sequelize') return { kind: binding.imported === 'Model' ? 'model-base' : 'sequelize-constructor' };
      const target = importedTarget(binding);
      return target ? kindOfBinding(target, seen) : undefined;
    }
    if (binding.classNode) {
      for (const clause of binding.classNode.heritageClauses ?? []) for (const type of clause.types) {
        const base = kindOf(type.expression, binding.scope, new Set(seen));
        if (base?.kind === 'event-constructor') return { kind: 'event-constructor' };
        if (base?.kind === 'model-base') return { kind: 'model', resource: binding.name };
      }
      const methods = {};
      for (const [name, field] of binding.members) {
        if (field.init && kindOf(field.init, field.scope, new Set(seen))?.kind === 'http') {
          for (const [methodName, methodBinding] of binding.members) if (methodBinding.fn) {
            const entry = functionEntries.find(f => f.fn === methodBinding.fn);
            const inspect = n => {
              if (ts.isCallExpression(n)) { const part = member(n.expression); const recv = part.receiver && member(part.receiver); if (HTTP_METHODS.has(part.name) && recv?.receiver?.kind === ts.SyntaxKind.ThisKeyword && recv.name === name) methods[methodName] = part.name.toUpperCase(); }
              if (!ts.isFunctionLike(n) || n === entry?.node) ts.forEachChild(n, inspect);
            };
            if (entry) inspect(entry.node);
          }
        }
      }
      if (Object.keys(methods).length) return { kind: 'http-wrapper-class', methods };
    }
    return binding.init ? kindOf(binding.init, binding.scope, seen) : undefined;
  }
  function kindOf(node, current, seen = new Set()) {
    node = unwrap(node);
    if (!node) return undefined;
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return kindOfBinding(resolve(node, current), seen);
    if (ts.isNewExpression(node)) {
      const ctor = kindOf(node.expression, current, new Set(seen));
      if (ctor?.kind === 'sequelize-constructor') return { kind: 'sequelize' };
      if (ctor?.kind === 'event-constructor') return { kind: 'event-bus' };
      if (ctor?.kind === 'http-wrapper-class') return { kind: 'http', methods: ctor.methods };
    }
    if (ts.isCallExpression(node)) {
      const info = requireInfo(node);
      if (info && !lookup(current, 'require')) return kindOfBinding({ ...info, import: true, imported: info.imported ?? 'default', targetFileId: ctx.resolveFile(current.record.file.id, info.specifier)?.id }, seen);
      const part = member(node.expression);
      const receiver = part.receiver ? kindOf(part.receiver, current, new Set(seen)) : undefined;
      const callable = kindOf(node.expression, current, new Set(seen));
      if (callable?.kind === 'express' || callable?.kind === 'router-factory' || (receiver?.kind === 'express' && part.name === 'Router')) return { kind: 'router' };
      if (receiver?.kind === 'router' && part.name === 'route') return { kind: 'route-builder', pathExpression: node.arguments[0], path: staticValue(node.arguments[0], current), routerExpression: part.receiver };
      if (receiver?.kind === 'route-builder' && (HTTP_METHODS.has(part.name) || part.name === 'all')) return receiver;
      if (receiver?.kind === 'http' && part.name === 'create') return { kind: 'http' };
      if (receiver?.kind === 'http-response' && ['status', 'set', 'header', 'type', 'cookie', 'clearCookie'].includes(part.name)) return receiver;
      if (receiver?.kind === 'sequelize' && part.name === 'define') return { kind: 'model', resource: staticValue(node.arguments[0], current) ?? text(current.record, node.arguments[0]), modelKey: `${current.record.file.id}:${node.getStart(current.record.ast)}` };
      if (receiver?.kind === 'model' && ['create', 'findOne', 'findByPk', 'save', 'reload'].includes(part.name)) return { ...receiver, instance: true };
    }
    return undefined;
  }
  function targetFunction(node, current) {
    node = unwrap(node);
    const entry = node && functions.get(node);
    if (entry) return entry.fn;
    const binding = resolve(node, current);
    if (binding?.fn && !binding.reassigned) return binding.fn;
    if (binding?.import) {
      const target = importedTarget(binding);
      if (target?.fn && !target.reassigned) return target.fn;
    }
    return undefined;
  }
  // Response identity comes from Express's documented handler parameter position.
  // Mark before walking bodies, so a separately declared handler is treated identically to an inline one.
  for (const record of records.values()) {
    const markHandlers = node => {
      if (ts.isCallExpression(node)) {
        const current = scopes.get(node) ?? record.scope;
        const part = member(node.expression);
        if (part.receiver && ['router', 'route-builder'].includes(kindOf(part.receiver, current)?.kind) && (HTTP_METHODS.has(part.name) || ['all', 'use'].includes(part.name))) {
          for (const arg of node.arguments) {
            const binding = resolve(arg, current);
            const fn = targetFunction(arg, current) ?? (binding?.import ? importedTarget(binding)?.fn : undefined);
            const entry = fn && functionEntries.find(f => f.fn.id === fn.id);
            if (!entry) continue;
            const responseIndex = entry.node.parameters.length === 4 ? 2 : 1;
            const parameter = entry.node.parameters[responseIndex];
            if (parameter && ts.isIdentifier(parameter.name)) {
              const response = lookup(entry.scope, parameter.name.text);
              if (response) response.httpRole = 'http-response';
            }
          }
        }
      }
      ts.forEachChild(node, markHandlers);
    };
    markHandlers(record.ast);
  }
  function conditionText(record, node) { return compact(text(record, node), 900); }
  function terminates(node) {
    if (!node) return false;
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node) || ts.isContinueStatement(node) || ts.isBreakStatement(node)) return true;
    if (ts.isBlock(node)) return node.statements.some(terminates);
    if (ts.isIfStatement(node)) return !!node.elseStatement && terminates(node.thenStatement) && terminates(node.elseStatement);
    return false;
  }
  const negate = value => `!(${value})`;
  function walkStatements(statements, record, owner, conditions) {
    let active = [...conditions];
    for (const statement of statements) {
      walk(statement, record, owner, active);
      if (ts.isIfStatement(statement)) {
        const test = conditionText(record, statement.expression);
        if (terminates(statement.thenStatement) && !terminates(statement.elseStatement)) active = [...active, negate(test)];
        else if (statement.elseStatement && terminates(statement.elseStatement) && !terminates(statement.thenStatement)) active = [...active, test];
      }
    }
  }
  function callAction(node, record, owner, conditions) {
    const current = scopes.get(node) ?? record.scope;
    const callee = compact(text(record, node.expression), 180);
    const args = node.arguments.map(arg => text(record, arg).slice(0, 8000));
    const part = member(node.expression);
    const receiverKind = part.receiver ? kindOf(part.receiver, current) : undefined;
    const callableKind = kindOf(node.expression, current);
    const binding = resolve(node.expression, current);
    const root = rootBinding(node.expression, current);
    const target = targetFunction(node.expression, current);
    const imported = binding?.import ? binding : root?.import && !root.reassigned ? root : undefined;
    const callMeta = { callee, args, ...location(record, node), importId: imported?.import?.id, imported: imported?.imported, targetId: target?.id, bindingKind: imported ? 'import' : root?.parameter ? 'parameter' : root ? 'local' : 'unresolved', conditions: [...conditions] };
    owner.meta.calls ??= [];
    owner.meta.calls.push(callMeta);
    const loc = location(record, node);
    const addAction = (kind, label, meta = {}) => add(record, node, kind, label, { ...callMeta, ...meta }, conditions, owner);
    let action;
    const methodName = part.name?.toLowerCase();
    const routeReceiver = ['router', 'route-builder'].includes(receiverKind?.kind);
    if (routeReceiver && (HTTP_METHODS.has(methodName) || methodName === 'all')) {
      const chained = receiverKind?.kind === 'route-builder';
      const path = chained ? receiverKind.path : staticValue(node.arguments[0], current);
      const pathExpression = chained ? text(record, receiverKind.pathExpression) : args[0];
      const routerExpression = chained ? receiverKind.routerExpression : part.receiver;
      const callbacks = node.arguments.slice(chained ? 0 : 1);
      const handler = callbacks.length ? targetFunction(callbacks.at(-1), current) : undefined;
      action = addAction('route', `${methodName.toUpperCase()} ${typeof path === 'string' ? path : compact(pathExpression)}`, { method: methodName.toUpperCase(), path: typeof path === 'string' ? path : undefined, pathExpression, routerSymbol: text(record, routerExpression), routerKey: bindingIdentity(resolve(routerExpression, current)), handlerId: handler?.id, handlerExpressions: callbacks.map(n => text(record, n)), middleware: callbacks.slice(0, -1).map(n => text(record, n)) });
      for (const callback of callbacks) { const fn = targetFunction(callback, current); if (fn) ctx.addEdge(action.id, fn.id, 'handles', '请求处理函数', [loc], conditions.join(' && ') || undefined); }
      if (typeof path !== 'string') flag('SCRIPT_DYNAMIC_ROUTE', record, node, '动态路由路径保留表达式，未推断运行时 URL。');
    } else if (routeReceiver && methodName === 'use') {
      const prefix = staticValue(node.arguments[0], current);
      const start = typeof prefix === 'string' ? 1 : 0;
      for (const arg of node.arguments.slice(start)) {
        const imported = resolve(arg, current);
        const required = requireInfo(arg);
        const targetFileId = imported?.targetFileId ?? (required && ctx.resolveFile(record.file.id, required.specifier)?.id);
        if (targetFileId && kindOf(arg, current)?.kind === 'router') {
          const first = node.arguments[0];
          const pathKnown = typeof prefix === 'string' || kindOf(first, current)?.kind === 'router' || !!targetFunction(first, current);
          const mountPath = typeof prefix === 'string' ? prefix : pathKnown ? '/' : undefined;
          const targetBinding = imported ? importedTarget(imported) : records.get(targetFileId)?.exports.get(required.imported ?? 'default');
          action = addAction('mount', `挂载 ${mountPath ?? compact(args[0], 35)} → ${compact(text(record, arg), 55)}`, { path: mountPath, pathExpression: typeof prefix === 'string' ? args[0] : pathKnown ? undefined : args[0], targetFileId, routerSymbol: text(record, part.receiver), routerKey: bindingIdentity(resolve(part.receiver, current)), targetSymbol: text(record, arg), targetRouterKey: bindingIdentity(targetBinding), imported: imported?.imported ?? required?.imported ?? 'default' });
          if (!pathKnown) flag('SCRIPT_DYNAMIC_MOUNT', record, node, '挂载前缀无法静态确定，保留表达式，未默认拼接根路径。');
        }
      }
    } else if ((receiverKind?.kind === 'http' && (HTTP_METHODS.has(methodName) || methodName === 'request' || receiverKind.methods?.[part.name])) || (callableKind?.kind === 'http' && !part.name) || (receiverKind?.kind === 'http-native' && ['request', 'get'].includes(methodName)) || (ts.isIdentifier(node.expression) && node.expression.text === 'fetch' && !root)) {
      let method = receiverKind?.methods?.[part.name] ?? (HTTP_METHODS.has(methodName) ? methodName.toUpperCase() : HTTP_METHODS.has(binding?.imported) ? binding.imported.toUpperCase() : 'GET');
      let pathExpr = node.arguments[0];
      const config = pathExpr && ts.isObjectLiteralExpression(unwrap(pathExpr)) ? unwrap(pathExpr) : (callee === 'fetch' ? unwrap(node.arguments[1]) : undefined);
      if (config && ts.isObjectLiteralExpression(config)) {
        for (const p of config.properties) if (ts.isPropertyAssignment(p)) { if (nameOf(p.name) === 'url') pathExpr = p.initializer; if (nameOf(p.name) === 'method') method = String(staticValue(p.initializer, current) ?? '?').toUpperCase(); }
      }
      const path = staticValue(pathExpr, current);
      action = addAction('http-request', `${method} ${typeof path === 'string' ? path : compact(text(record, pathExpr), 90)}`, { method, path: typeof path === 'string' ? path : undefined, pathExpression: text(record, pathExpr), transport: receiverKind?.kind === 'http-native' ? 'node-http' : 'http', dynamicPath: typeof path !== 'string' });
      if (typeof path !== 'string') flag('SCRIPT_DYNAMIC_HTTP', record, node, 'HTTP 动态地址保留源码表达式；未执行环境变量、配置或运行时参数。');
    } else if (receiverKind?.kind === 'model' && STORAGE_METHODS.has(part.name)) {
      action = addAction('storage', `${receiverKind.resource}.${part.name}`, { resource: receiverKind.resource, operation: part.name, receiver: text(record, part.receiver), input: args[0], where: args[1], framework: 'sequelize', modelKey: receiverKind.modelKey });
    } else if (receiverKind?.kind === 'sequelize' && part.name === 'define') {
      const resource = staticValue(node.arguments[0], current);
      action = addAction('storage-model', `模型 ${resource ?? compact(args[0])}`, { resource, framework: 'sequelize' });
      modelDeclarations.set(`${record.file.id}:${node.getStart(record.ast)}`, action.id);
      action.meta.keyConstraints = extractKeys({ ts, attributes: node.arguments[1], options: node.arguments[2], unwrap, nameOf,
        evidence: (source, key) => {
          const fact = add(record, source, 'storage-key', `${resource} ${key.kind === 'primary' ? '主键' : '唯一键'} (${key.fields.map(field => field.attribute).join(', ')})`, { modelNodeId: action.id, resource, keyKind: key.kind }, conditions, owner);
          ctx.addEdge(action.id, fact.id, 'declares-key', '声明对象键', [location(record, source)]);
          return fact.id;
        } });
    } else if ((['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask'].includes(callee) && !root) || (receiverKind?.kind === 'cron' && ['schedule', 'createTask'].includes(part.name))) {
      const isCron = receiverKind?.kind === 'cron';
      const callback = node.arguments[isCron ? 1 : 0];
      const fn = callback && targetFunction(callback, current);
      action = addAction('trigger', isCron ? `cron ${compact(args[0], 70)}` : `${callee} ${compact(args[1] ?? '', 70)}`, { triggerType: isCron ? 'cron' : 'timer', schedule: args[isCron ? 0 : 1], handler: text(record, callback), handlerId: fn?.id });
      ctx.addEdge(owner.id, action.id, 'registers', '注册异步触发', [loc], conditions.join(' && ') || undefined);
      if (fn) ctx.addEdge(action.id, fn.id, 'triggers', isCron ? '到时触发' : '异步触发', [loc], conditions.join(' && ') || undefined);
    } else if (binding?.import && binding.specifier === 'vue' && VUE_LIFECYCLES.has(binding.imported)) {
      const callback = node.arguments[binding.imported === 'watch' ? 1 : 0];
      const fn = callback && targetFunction(callback, current);
      action = addAction('lifecycle', binding.imported, { triggerType: 'vue-lifecycle', handler: text(record, callback), handlerId: fn?.id });
      ctx.addEdge(owner.id, action.id, 'registers', '注册生命周期', [loc]);
      if (fn) ctx.addEdge(action.id, fn.id, 'triggers', '生命周期触发', [loc]);
    } else if (['on', 'once', 'addListener', 'addEventListener'].includes(part.name) && node.arguments.length >= 2 && (typeof staticValue(node.arguments[0], current) === 'string')) {
      const event = staticValue(node.arguments[0], current);
      const fn = targetFunction(node.arguments[1], current);
      action = addAction('event-listener', `${compact(text(record, part.receiver), 45)} 监听 ${event}`, { event, receiver: text(record, part.receiver), receiverFileId: root?.targetFileId, receiverKey: bindingIdentity(resolve(part.receiver, current)), handler: text(record, node.arguments[1]), handlerId: fn?.id, triggerType: 'event', emitterVerified: receiverKind?.kind === 'event-bus' });
      ctx.addEdge(owner.id, action.id, 'registers', '注册事件监听', [loc], conditions.join(' && ') || undefined);
      if (fn) ctx.addEdge(action.id, fn.id, 'triggers', `收到 ${event}`, [loc], conditions.join(' && ') || undefined, receiverKind?.kind === 'event-bus' ? 'static' : 'candidate');
    } else if (['emit', 'dispatchEvent', 'postMessage', 'send'].includes(part.name)) {
      const responseReceiver = receiverKind?.kind === 'http-response';
      if (part.name === 'send' && responseReceiver) action = addAction('response', compact(callee), { body: args[0] });
      else action = addAction('message', compact(callee), { event: part.name === 'emit' ? staticValue(node.arguments[0], current) : undefined, receiver: text(record, part.receiver), receiverFileId: root?.targetFileId, receiverKey: bindingIdentity(resolve(part.receiver, current)), payload: args[part.name === 'emit' ? 1 : 0], emitterVerified: receiverKind?.kind === 'event-bus' });
    } else if (['json', 'sendStatus', 'end', 'redirect', 'download'].includes(part.name) && receiverKind?.kind === 'http-response') {
      action = addAction('response', compact(callee), { body: args[0] });
    }
    if (!action) action = addAction('call', `${callee}(${node.arguments.length ? '…' : ''})`);
    callMeta.nodeId = action.id;
    if (target) ctx.addEdge(owner.id, target.id, 'calls', compact(callee), [loc], conditions.join(' && ') || undefined);
    if (ts.isIdentifier(node.expression) && ['eval', 'Function'].includes(node.expression.text) && !root) flag('SCRIPT_DYNAMIC_CODE', record, node, '动态生成代码未执行，调用保留为未解析。');
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (callee === 'require' && !requireInfo(node))) flag('SCRIPT_DYNAMIC_IMPORT', record, node, '动态 import/require 未加载或执行，保留调用源码。');
    if (ts.isElementAccessExpression(node.expression) && !member(node.expression).name) flag('SCRIPT_DYNAMIC_CALL', record, node, '动态成员调用未连接到具体函数，保留表达式与条件。');
  }
  function walk(node, record, owner, conditions) {
    const fn = functions.get(node);
    if (fn) {
      fn.fn.conditions = [...conditions];
      for (const parameter of node.parameters) if (parameter.initializer) walk(parameter.initializer, record, fn.fn, conditions);
      walk(node.body, record, fn.fn, conditions);
      return;
    }
    if (ts.isSourceFile(node) || ts.isBlock(node)) { walkStatements(node.statements, record, owner, conditions); return; }
    if (ts.isIfStatement(node)) {
      const test = conditionText(record, node.expression);
      add(record, node.expression, 'condition', test, { expression: text(record, node.expression), branch: 'if' }, conditions, owner);
      walk(node.expression, record, owner, conditions);
      walk(node.thenStatement, record, owner, [...conditions, test]);
      if (node.elseStatement) walk(node.elseStatement, record, owner, [...conditions, negate(test)]);
      return;
    }
    if (ts.isConditionalExpression(node)) {
      const test = conditionText(record, node.condition);
      add(record, node.condition, 'condition', test, { expression: text(record, node.condition), branch: 'ternary' }, conditions, owner);
      walk(node.condition, record, owner, conditions);
      walk(node.whenTrue, record, owner, [...conditions, test]);
      walk(node.whenFalse, record, owner, [...conditions, negate(test)]);
      return;
    }
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      walk(node.left, record, owner, conditions);
      const left = conditionText(record, node.left);
      const test = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? left : node.operatorToken.kind === ts.SyntaxKind.BarBarToken ? negate(left) : `${left} == null`;
      walk(node.right, record, owner, [...conditions, test]);
      return;
    }
    if (ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const expression = node.condition ?? node.expression;
      const test = ts.isForOfStatement(node) || ts.isForInStatement(node) ? `${compact(text(record, node.initializer), 100)} ${ts.isForOfStatement(node) ? 'of' : 'in'} ${conditionText(record, expression)}` : expression ? conditionText(record, expression) : 'loop';
      add(record, node, 'loop', test, { expression: text(record, expression) }, conditions, owner);
      ts.forEachChild(node, child => walk(child, record, owner, child === node.statement ? [...conditions, test] : conditions));
      return;
    }
    if (ts.isSwitchStatement(node)) {
      walk(node.expression, record, owner, conditions);
      const cases = node.caseBlock.clauses.filter(ts.isCaseClause).map(c => `${conditionText(record, node.expression)} === ${conditionText(record, c.expression)}`);
      for (const clause of node.caseBlock.clauses) {
        const test = ts.isCaseClause(clause) ? `${conditionText(record, node.expression)} === ${conditionText(record, clause.expression)}` : cases.map(negate).join(' && ');
        add(record, clause, 'condition', test, { branch: 'switch', expression: test }, conditions, owner);
        walkStatements(clause.statements, record, owner, [...conditions, test]);
      }
      if (node.caseBlock.clauses.some(c => c.statements.length && !terminates(c.statements.at(-1)))) flag('SCRIPT_SWITCH_FALLTHROUGH', record, node, 'switch 分支保留各 case 源码，贯穿执行路径未合并。');
      return;
    }
    if (ts.isTryStatement(node)) {
      walk(node.tryBlock, record, owner, conditions);
      if (node.catchClause) walk(node.catchClause.block, record, owner, [...conditions, `catch(${text(record, node.catchClause.variableDeclaration?.name) || 'error'})`]);
      if (node.finallyBlock) walk(node.finallyBlock, record, owner, conditions);
      return;
    }
    if (ts.isCallExpression(node)) callAction(node, record, owner, conditions);
    else if (ts.isVariableDeclaration(node) && node.initializer && !functions.has(unwrap(node.initializer)) && !requireInfo(node.initializer)) add(record, node, 'assignment', `${compact(text(record, node.name), 50)} = ${compact(text(record, node.initializer), 60)}`, { target: text(record, node.name), value: text(record, node.initializer).slice(0, 8000), declaration: true }, conditions, owner);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && !functions.has(unwrap(node.right))) add(record, node, 'assignment', compact(text(record, node)), { target: text(record, node.left), value: text(record, node.right).slice(0, 8000), operator: text(record, node.operatorToken) }, conditions, owner);
    else if (ts.isThrowStatement(node)) add(record, node, 'error', compact(text(record, node)), { expression: text(record, node.expression) }, conditions, owner);
    else if (ts.isReturnStatement(node)) add(record, node, 'return', compact(text(record, node)), { expression: text(record, node.expression).slice(0, 8000) }, conditions, owner);
    // Imports are already captured and contain no executable child calls.
    if (!ts.isImportDeclaration(node)) ts.forEachChild(node, child => walk(child, record, owner, conditions));
  }
  for (const record of records.values()) walk(record.ast, record, record.module, []);
  for (const fact of ctx.nodes) if (fact.meta.modelKey) {
    fact.meta.modelNodeId = modelDeclarations.get(fact.meta.modelKey);
    delete fact.meta.modelKey;
    if (fact.meta.modelNodeId) ctx.addEdge(fact.id, fact.meta.modelNodeId, 'uses-model', '使用此模型声明', [{ fileId: fact.fileId, line: fact.line, endLine: fact.endLine }]);
  }

  // Same emitter import identity and literal event name are required; names alone never join buses.
  const listeners = ctx.nodes.filter(n => n.kind === 'event-listener' && n.meta?.event && n.meta?.emitterVerified);
  for (const message of ctx.nodes.filter(n => n.kind === 'message' && n.meta?.event && n.meta?.emitterVerified)) for (const listener of listeners) {
    if (message.meta.event !== listener.meta.event) continue;
    if (message.meta.receiverKey && message.meta.receiverKey === listener.meta.receiverKey) ctx.addEdge(message.id, listener.id, 'dispatches', `事件 ${message.meta.event}`, [{ fileId: message.fileId, line: message.line, endLine: message.endLine }, { fileId: listener.fileId, line: listener.line, endLine: listener.endLine }], message.conditions?.join(' && ') || undefined);
  }
  ctx.diagnostic('SCRIPT_SCOPE_LIMIT', 'JS/TS 静态切片：不执行源码；不完整推断动态属性、运行时注入、反射、跨函数实参值、任意包装器与完整控制流。重新赋值的绑定不沿用旧来源；条件为源码守卫，不是运行时路径证明。');
  // In-memory AST handles for the bounded context interpreter. Never serialized.
  ctx.script = { records, functions, functionEntries, scopes, unwrap, location, resolve, bindingIdentity };
}
