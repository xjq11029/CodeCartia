import ts from 'typescript';

// Resolve only literal text from explicitly registered vue-i18n messages.
// Locale alternatives are naming evidence, never a claim about the active UI.
export function createUITextReader(ctx) {
  const { records, unwrap, resolve, location } = ctx.script;
  const configurations = [];
  function follow(node, record, depth = 0) {
    node = unwrap(node);
    if (!node || depth > 12) return null;
    if (!ts.isIdentifier(node)) return { node, record };
    const binding = resolve(node, record.scope);
    if (!binding || binding.reassigned) return null;
    if (binding.import) {
      const target = records.get(binding.targetFileId);
      const exported = target?.exports.get(binding.imported);
      if (!exported || exported.reassigned) return null;
      return follow(exported.init, target, depth + 1);
    }
    return follow(binding.init, binding.record || record, depth + 1);
  }
  function property(value, name) {
    if (!value || !ts.isObjectLiteralExpression(value.node)) return null;
    // Computed/spread properties can replace a literal key; keep those unknown.
    if (value.node.properties.some(p => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))) return null;
    const props = value.node.properties.filter(p => p.name?.text === name);
    const prop = props.at(-1);
    return prop && (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
      ? follow(ts.isPropertyAssignment(prop) ? prop.initializer : prop.name, value.record) : null;
  }
  for (const record of records.values()) {
    const factories = new Set(ctx.nodes.filter(n => n.fileId === record.file.id && n.kind === 'import' && n.meta.specifier === 'vue-i18n' && n.meta.imported === 'createI18n').map(n => n.meta.local));
    if (!factories.size) continue;
    const visit = node => {
      if (ts.isCallExpression(node) && factories.has(node.expression.getText(record.ast))) {
        const options = follow(node.arguments[0], record), messages = property(options, 'messages');
        if (messages && ts.isObjectLiteralExpression(messages.node) && messages.node.properties.length <= 32) {
          const locale = property(options, 'locale');
          configurations.push({ projectId: record.file.projectId, messages, locale: locale && ts.isStringLiteralLike(locale.node) ? locale.node.text : null, evidence: location(record, node) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(record.ast);
  }
  return (file, expression) => {
    const match = String(expression || '').trim().match(/^([$\w]+)\(\s*(['"])([^'"]+)\2\s*\)$/);
    if (!match || match[3].split('.').length > 12) return null;
    const translator = match[1], record = records.get(file.id);
    const hasI18n = ctx.nodes.some(n => n.fileId === file.id && n.kind === 'import' && n.meta.specifier === 'vue-i18n' && n.meta.imported === 'useI18n');
    // Local useI18n aliases are checked from the actual destructuring binding.
    const boundTranslator = record?.ast.statements.some(statement => ts.isVariableStatement(statement) && statement.declarationList.declarations.some(d => {
      if (!ts.isObjectBindingPattern(d.name) || !d.initializer || !ts.isCallExpression(d.initializer)) return false;
      const imported = ctx.nodes.find(n => n.fileId === file.id && n.kind === 'import' && n.meta.local === d.initializer.expression.getText(record.ast));
      return imported?.meta.specifier === 'vue-i18n' && imported.meta.imported === 'useI18n' && d.name.elements.some(e => e.name.getText(record.ast) === translator && (e.propertyName?.text || e.name.text) === 't');
    }));
    if (!(boundTranslator || (translator === '$t' && !hasI18n))) return null;
    const sources = [];
    for (const config of configurations.filter(c => c.projectId === file.projectId)) {
      for (const prop of config.messages.node.properties) {
        const locale = prop.name?.text;
        if (!locale || (config.locale && locale !== config.locale)) continue;
        let value = property(config.messages, locale);
        for (const key of match[3].split('.')) value = property(value, key);
        if (!value || !ts.isStringLiteralLike(value.node)) continue;
        const fact = ctx.addNode({ kind: 'ui-text', label: value.node.text, ...location(value.record, value.node), detail: value.node.getText(value.record.ast), meta: { key: match[3], locale, registration: config.evidence } });
        sources.push({ text: value.node.text, locale, nodeId: fact.id });
        if (sources.length >= 8) break;
      }
      if (sources.length >= 8) break;
    }
    return { expression, key: match[3], sources, label: [...new Set(sources.map(s => s.text))].join(' / ') || expression, status: sources.length ? 'configured-text' : 'unresolved' };
  };
}
