import { parse } from '@vue/compiler-sfc';
import { createUITextReader } from './ui-text.mjs';

const camel = value => value.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const words = node => (node.children || []).map(child => child.type === 2 ? child.content : child.type === 1 ? words(child) : '').join(' ').replace(/\s+/g, ' ').trim();
export function extractVue(ctx) {
  ctx.vue = new Map();
  const readText = createUITextReader(ctx);
  for (const file of ctx.files.filter(file => file.path.endsWith('.vue'))) {
    const result = parse(file.text, { filename: file.path });
    const template = result.descriptor.template;
    if (!template?.ast) continue;
    const texts = node => (node.children || []).flatMap(child => child.type === 5 ? [readText(file, child.content.content)].filter(Boolean) : child.type === 1 ? texts(child) : []);
    const imports = ctx.nodes.filter(node => node.fileId === file.id && node.kind === 'import' && node.meta.targetFileId?.endsWith('.vue'));
    const components = new Map(imports.flatMap(node => [[node.meta.local, node.meta.targetFileId], [node.meta.local.replace(/[A-Z]/g, c => '-' + c.toLowerCase()).replace(/^-/, ''), node.meta.targetFileId]]));
    const descriptor = { file, components: [], events: [], fields: [], bindings: [], containers: [], refs: [] };
    const page = ctx.addNode({ kind: 'page', label: file.path, fileId: file.id, line: 1, endLine: 1, meta: {} });
    descriptor.node = page;
    function add(node, kind, label, meta, conditions) {
      const start = node.loc.start.offset, end = node.loc.end.offset;
      const line = file.text.slice(0, start).split('\n').length;
      const endLine = line + file.text.slice(start, end).split('\n').length - 1;
      const fact = ctx.addNode({ kind, label, fileId: file.id, line, endLine, start, end, detail: file.text.slice(start, Math.min(end, start + 3000)), conditions, meta });
      ctx.addEdge(page.id, fact.id, 'contains', '页面声明', [{ fileId: file.id, line, endLine }]);
      return fact;
    }
    function visitChildren(node, conditions, fieldLabel, containerId, disabled, guardSources) {
      let branches = [];
      for (const child of node.children || []) {
        if (child.type === 5) { descriptor.bindings.push(add(child, 'render-binding', child.content.content, { expression: child.content.content, containerId }, conditions)); branches = []; continue; }
        const branch = child.props?.find(prop => prop.type === 7 && ['if', 'else-if', 'else'].includes(prop.name));
        const guards = branch && branch.name !== 'if' ? branches.map(source => ({ ...source, expression: `!(${source.expression})` })) : [];
        const source = visit(child, [...conditions, ...guards.map(guard => guard.expression)], fieldLabel, containerId, disabled, [...guardSources, ...guards]);
        if (branch?.name === 'if') branches = source ? [source] : [];
        else if (branch?.name === 'else-if' && source) branches.push(source);
        else if (branch?.name === 'else' || child.type === 1 || (child.type === 2 && child.content.trim())) branches = [];
      }
    }
    function visit(node, conditions = [], fieldLabel = '', containerId, disabled = [], guardSources = []) {
      if (node.type !== 1) { visitChildren(node, conditions, fieldLabel, containerId, disabled, guardSources); return; }
      const attrs = {}, props = {}, events = [];
      let model, ownLabel = fieldLabel, branchSource;
      const guard = (prop, kind, expression) => {
        const fact = add(prop, 'condition', `${kind === 'enabled' ? '禁用' : '显示'}条件：${expression}`, { expression, templateGuard: kind }, conditions);
        const source = { kind, expression, nodeId: fact.id };
        guardSources = [...guardSources, source]; return source;
      };
      for (const prop of node.props) {
        if (prop.type === 6) {
          attrs[prop.name] = prop.value?.content ?? '';
          if (prop.name === 'disabled') { disabled = [...disabled, 'true']; guard(prop, 'enabled', 'true'); }
        }
        if (prop.type === 7) {
          const name = prop.arg?.content;
          if (['if', 'else-if', 'show'].includes(prop.name)) {
            const expression = prop.exp?.content || prop.name;
            const source = guard(prop, 'visible', expression);
            if (prop.name !== 'show') branchSource = source;
            conditions = [...conditions, expression];
          }
          if (prop.name === 'for') conditions = [...conditions, `重复项：${prop.exp?.content}`];
          if (prop.name === 'bind' && name) props[camel(name)] = prop.exp?.content;
          if (prop.name === 'bind' && name === 'disabled') { const expression = prop.exp?.content || 'true'; disabled = [...disabled, expression]; guard(prop, 'enabled', expression); }
          if (prop.name === 'on' && name) events.push({ event: name, expression: prop.exp?.content || '' });
          if (prop.name === 'model') model = prop.exp?.content;
        }
      }
      const translated = readText(file, props.label || props.placeholder) || texts(node)[0];
      ownLabel = attrs.label || (props.label && translated?.label) || fieldLabel;
      const local = { tag: node.tag, attrs, props, model, containerId, disabled, guardSources, labelEvidence: translated };
      if (['el-dialog', 'el-drawer', 'dialog'].includes(node.tag)) {
        const fact = add(node, 'ui-container', attrs.title || props.title || node.tag, local, conditions);
        descriptor.containers.push(fact); containerId = fact.id; local.containerId = containerId;
      }
      if (attrs.ref) descriptor.refs.push({ name: attrs.ref, tag: node.tag, model: props.model || model, rules: props.rules, containerId });
      let componentNode;
      if (components.has(node.tag)) {
        componentNode = add(node, 'component', node.tag, { ...local, componentFileId: components.get(node.tag), ref: attrs.ref }, conditions);
        descriptor.components.push(componentNode);
      }
      if (model && !['el-dialog', 'el-drawer'].includes(node.tag)) descriptor.fields.push(add(node, 'form-field', ownLabel || attrs.placeholder || translated?.label || model, { ...local, model, label: ownLabel }, conditions));
      for (const event of events) {
        const label = ownLabel || words(node) || attrs.title || attrs['aria-label'] || translated?.label || `${node.tag} ${event.event}`;
        descriptor.events.push(add(node, 'ui-event', label, { ...local, ...event, handler: event.expression, containerId, componentNodeId: componentNode?.id }, conditions));
      }
      for (const [name, expression] of Object.entries(props)) if (['data', 'visible', 'disabled'].includes(name)) descriptor.bindings.push(add(node, 'render-binding', `${node.tag}.${name} ← ${expression}`, { ...local, name, expression }, conditions));
      visitChildren(node, conditions, ownLabel, containerId, disabled, guardSources);
      return branchSource;
    }
    visit(template.ast);
    ctx.vue.set(file.id, descriptor);
  }
}
