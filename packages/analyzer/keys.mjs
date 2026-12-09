// Explicit Sequelize declarations only. Never infer keys from names or inspect a database.
export const KEY_BUDGET = Object.freeze({ attributes: 128, constraints: 32, fields: 16, checks: 16000 });

export function extractKeys({ ts, attributes, options, unwrap, nameOf, evidence }) {
  const unresolved = new Set(), columns = new Map(), pending = [], named = new Map();
  let truncated = false;
  const issue = message => unresolved.add(message);
  const limited = () => { truncated = true; issue('键声明超过摘录预算，不能用局部字段证明完整键。'); };
  const literal = node => {
    node = unwrap(node);
    if (!node) return undefined;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    return undefined;
  };
  const object = (node, label) => {
    node = unwrap(node);
    if (!node || !ts.isObjectLiteralExpression(node)) { issue(`${label}不是内联对象，声明保持未知。`); return null; }
    if (node.properties.length > KEY_BUDGET.attributes) { limited(); return null; }
    const props = new Map();
    for (const property of node.properties) {
      const name = nameOf(property.name);
      if (!ts.isPropertyAssignment(property) || name === undefined || props.has(name)) {
        issue(`${label}含展开、动态字段、方法或重复字段，声明保持未知。`); return null;
      }
      props.set(name, property.initializer);
    }
    return props;
  };
  const add = (kind, name, fields, nodes, reason) => {
    if (pending.length >= KEY_BUDGET.constraints || fields.length > KEY_BUDGET.fields) { limited(); return; }
    pending.push({ kind, name, fields, nodes, reason });
  };
  const attrs = object(attributes, '模型属性');
  const primary = [], primaryNodes = [];
  let ambiguousPrimary = !attrs, ambiguousNamed = !attrs;
  for (const [attribute, node] of attrs || []) {
    const definition = unwrap(node);
    if (!ts.isObjectLiteralExpression(definition)) {
      ambiguousPrimary = ambiguousNamed = true;
      issue(`属性 ${attribute} 不是内联定义，键标志与字段映射保持未知。`); continue;
    }
    const props = object(definition, `属性 ${attribute}`);
    if (!props) { ambiguousPrimary = ambiguousNamed = true; continue; }
    const column = props.has('field') ? literal(props.get('field')) : attribute;
    const nullable = literal(props.get('allowNull')) !== false;
    const custom = props.has('get') || props.has('set');
    columns.set(attribute, { attribute, column: typeof column === 'string' ? column : undefined, nullable, custom });
    if (props.has('primaryKey')) {
      const primaryKey = literal(props.get('primaryKey'));
      if (primaryKey === true) { primary.push(attribute); primaryNodes.push(props.get('primaryKey')); }
      else if (primaryKey !== false) { ambiguousPrimary = true; issue(`属性 ${attribute} 的主键标志未确定。`); }
    }
    if (props.has('unique')) {
      const value = literal(props.get('unique'));
      if (value === true) add('unique', undefined, [attribute], [props.get('unique')]);
      else if (typeof value === 'string' && value) {
        if (!named.has(value)) named.set(value, { fields: [], nodes: [] });
        named.get(value).fields.push(attribute); named.get(value).nodes.push(props.get('unique'));
      } else if (value !== false) { ambiguousNamed = true; issue(`属性 ${attribute} 的唯一键声明未支持。`); }
    }
  }
  if (primary.length) add('primary', undefined, primary, primaryNodes, ambiguousPrimary ? '主键字段集合不完整。' : undefined);
  for (const [name, value] of named) add('unique', name, value.fields, value.nodes, ambiguousNamed ? '属性集合含未解析声明，命名复合键字段可能缺失。' : undefined);
  const opts = options ? object(options, '模型选项') : new Map();
  if (opts?.has('indexes')) {
    const indexes = unwrap(opts.get('indexes'));
    if (!ts.isArrayLiteralExpression(indexes)) issue('索引列表不是内联数组，唯一索引保持未知。');
    else {
      if (indexes.elements.length > KEY_BUDGET.constraints) limited();
      for (const index of indexes.elements.slice(0, KEY_BUDGET.constraints)) {
        const props = object(index, '索引');
        if (!props) continue;
        const unique = literal(props.get('unique'));
        if (unique !== true) { if (props.has('unique') && unique !== false) issue('索引的唯一性未确定。'); continue; }
        const fields = unwrap(props.get('fields'));
        if (!fields || !ts.isArrayLiteralExpression(fields)) { issue('唯一索引的字段集合未确定。'); continue; }
        if (fields.elements.length > KEY_BUDGET.fields) { limited(); continue; }
        const attributes = fields.elements.map(node => {
          const column = literal(node);
          const matches = [...columns.values()].filter(item => item.column === column);
          return typeof column === 'string' && matches.length === 1 ? matches[0].attribute : undefined;
        });
        if (!attributes.length || attributes.some(name => name === undefined)) { issue('唯一索引含表达式、动态字段或无法唯一映射的列。'); continue; }
        // Partial, functional, collated and other specialized indexes need their own semantics.
        const specialized = [...props.keys()].some(key => !['name', 'unique', 'fields'].includes(key));
        add('unique', literal(props.get('name')), attributes, [index], specialized ? '带条件或专用选项的唯一索引尚未核验。' : undefined);
      }
    }
  }
  const keys = pending.map(item => {
    const fields = item.fields.map(name => columns.get(name) || { attribute: name });
    const reason = item.reason || (!opts ? '模型选项未解析。' : undefined)
      || (item.name && pending.some(other => other !== item && other.name === item.name) ? '存在重复命名的键声明，不能确定其组合语义。' : undefined)
      || (fields.some(field => !field.column || field.custom) ? '键字段映射或自定义访问器未核验。' : undefined)
      || (fields.some(field => [...columns.values()].filter(column => column.column === field.column).length !== 1) ? '键字段对应的列不唯一。' : undefined);
    const key = { kind: item.kind, ...(typeof item.name === 'string' ? { name: item.name } : {}),
      fields: fields.map(field => ({ attribute: field.attribute, column: field.column, nullable: item.kind === 'primary' ? false : field.nullable !== false })),
      usable: !reason, ...(reason ? { reason } : {}) };
    return { ...key, nodeIds: item.nodes.map(node => evidence(node, key)) };
  });
  return { keys, unresolved: [...unresolved], truncated, complete: false, budget: { ...KEY_BUDGET } };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const details = {
  'key-matched-candidate': '完整键字段沿同一次对象结果进入接收筛选，可作为对象过程的候选衔接；数据库实例、约束落库和记录存在性未核验。',
  'conditional-key': '键字段仅为条件来源之一，不能确定此次筛选沿用了原对象的完整键。',
  'incomplete-key': '未取得同一次对象结果的完整键传递；缺失、改写或另一个对象的字段不能拼成完整身份。',
  'conflicting-key': '键值与已知来源不相容，不能串为同一对象的生命周期。',
  'schema-unverified': '未取得可用的显式键声明；不按 id 等字段名或共享资源推断对象身份。',
  'different-model': '两侧没有绑定同一模型声明；同名模型或表不证明同一对象。',
  'unverified': '筛选、对象来源或键状态未完整核验，不能串联对象身份。'
};

// Pair one captured object occurrence with this exact storage invocation. No transitive stitching.
export function checkObjectKeys(ctx, use, modelNodeId, { selectorIncomplete = false, identityChanged = false, spend = () => true } = {}) {
  const model = ctx.nodeMap.get(modelNodeId), schema = model?.meta.keyConstraints;
  const sources = new Map();
  for (const field of use.fields) if (field.sourceObject) {
    const source = field.sourceObject, previous = sources.get(source.id);
    sources.set(source.id, { ...source, identityChanged: Boolean(source.identityChanged || previous?.identityChanged), identityDeleted: Boolean(source.identityDeleted || previous?.identityDeleted) });
  }
  return [...sources.values()].map(source => {
    let truncated = false;
    let status;
    if (!modelNodeId || !source.modelNodeId) status = 'schema-unverified';
    else if (modelNodeId !== source.modelNodeId || use.projectId !== source.projectId) status = 'different-model';
    else if (!schema?.keys.some(key => key.usable)) status = 'schema-unverified';
    else if (schema.truncated || selectorIncomplete || use.truncated || identityChanged || source.collection || source.identityChanged || source.identityDeleted) status = 'unverified';
    const checks = [];
    for (const key of schema?.keys || []) {
      if (truncated) break;
      const fields = [];
      for (const component of key.fields) {
        if (!spend()) { truncated = true; break; }
        const path = [component.attribute];
        const selected = use.selectors.filter(selector => same(selector.path, path));
        const origins = use.fields.filter(field => field.role !== 'write' && same(field.storagePath, path));
        const matches = origins.filter(field => field.sourceObject?.id === source.id && same(field.sourceObject.path, path));
        const sourceValue = source.keyValues?.find(value => value.attribute === component.attribute);
        const conflict = sourceValue?.known && selected.some(value => value.known && value.value !== sourceValue.value);
        const nullValue = selected.some(value => value.known && ['null', 'undefined'].includes(value.value));
        const other = origins.some(field => field.sourceObject?.id !== source.id || !same(field.sourceObject.path, path));
        const state = conflict ? 'conflicting' : nullValue ? 'unverified' : !matches.length ? 'missing'
          : matches.some(field => field.conditional) || other ? 'conditional' : 'matched';
        fields.push({ ...component, status: state, targetPaths: matches.map(field => field.targetPath) });
      }
      const state = !key.usable ? 'unverified' : fields.some(field => field.status === 'conflicting') ? 'conflicting-key'
        : fields.every(field => field.status === 'matched') ? 'key-matched-candidate'
          : fields.some(field => field.status === 'unverified') ? 'unverified'
            : fields.every(field => ['matched', 'conditional'].includes(field.status)) ? 'conditional-key' : 'incomplete-key';
      checks.push({ kind: key.kind, name: key.name, nodeIds: key.nodeIds, fields, status: truncated ? 'unverified' : status || state, reason: key.reason });
    }
    if (truncated) status = 'unverified';
    // A conflicting declared key cannot be ignored merely because another key matches.
    status ||= checks.some(check => check.status === 'conflicting-key') ? 'conflicting-key'
      : checks.some(check => check.status === 'key-matched-candidate') ? 'key-matched-candidate'
        : checks.some(check => check.status === 'conditional-key') ? 'conditional-key'
          : checks.some(check => check.status === 'unverified') ? 'unverified' : 'incomplete-key';
    return { source, modelNodeId, status, detail: details[status], keys: checks, declarationNotes: schema?.unresolved || [], truncated, complete: false, databaseIdentity: 'unverified' };
  });
}
