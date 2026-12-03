import { parse } from '@vue/compiler-sfc';

const camel = value => value.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const words = node => (node.children || []).map(child => child.type === 2 ? child.content : child.type === 1 ? words(child) : '').join(' ').replace(/\s+/g, ' ').trim();
export function extractVue(ctx) {
  ctx.vue = new Map();
  for (const file of ctx.files.filter(file => file.path.endsWith('.vue'))) {
    const result = parse(file.text, { filename: file.path });
    const template = result.descriptor.template;
    if (!template?.ast) continue;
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
    function visit(node, conditions = [], fieldLabel = '', containerId, disabled = []) {
      if (node.type !== 1) { for (const child of node.children || []) visit(child, conditions, fieldLabel, containerId, disabled); return; }
      const attrs = {}, props = {}, events = [];
      let model, ownLabel = fieldLabel;
      for (const prop of node.props) {
        if (prop.type === 6) attrs[prop.name] = prop.value?.content ?? '';
        if (prop.type === 7) {
          const name = prop.arg?.content;
          if (['if', 'else-if', 'show'].includes(prop.name)) conditions = [...conditions, prop.exp?.content || prop.name];
          if (prop.name === 'for') conditions = [...conditions, `重复项：${prop.exp?.content}`];
          if (prop.name === 'bind' && name) props[camel(name)] = prop.exp?.content;
          if (prop.name === 'bind' && name === 'disabled') disabled = [...disabled, prop.exp?.content || 'true'];
          if (prop.name === 'on' && name) events.push({ event: name, expression: prop.exp?.content || '' });
          if (prop.name === 'model') model = prop.exp?.content;
        }
      }
      ownLabel = attrs.label || fieldLabel;
      const local = { tag: node.tag, attrs, props, model, containerId, disabled };
      if (['el-dialog', 'el-drawer', 'dialog'].includes(node.tag)) {
        const fact = add(node, 'ui-container', attrs.title || props.title || node.tag, local, conditions);
        descriptor.containers.push(fact); containerId = fact.id; local.containerId = containerId;
      }
      if (attrs.ref) descriptor.refs.push({ name: attrs.ref, tag: node.tag, model: props.model || model, rules: props.rules, containerId });
      if (components.has(node.tag)) {
        const fact = add(node, 'component', node.tag, { ...local, componentFileId: components.get(node.tag), ref: attrs.ref }, conditions);
        descriptor.components.push(fact);
      }
      if (model && !['el-dialog', 'el-drawer'].includes(node.tag)) descriptor.fields.push(add(node, 'form-field', ownLabel || attrs.placeholder || model, { ...local, model, label: ownLabel }, conditions));
      for (const event of events) {
        const label = ownLabel || words(node) || attrs.title || attrs['aria-label'] || `${node.tag} ${event.event}`;
        descriptor.events.push(add(node, 'ui-event', label, { ...local, ...event, handler: event.expression, containerId }, conditions));
      }
      for (const [name, expression] of Object.entries(props)) if (['data', 'visible', 'disabled'].includes(name)) descriptor.bindings.push(add(node, 'render-binding', `${node.tag}.${name} ← ${expression}`, { ...local, name, expression }, conditions));
      for (const child of node.children || []) {
        if (child.type === 5) descriptor.bindings.push(add(child, 'render-binding', child.content.content, { expression: child.content.content, containerId }, conditions));
        else visit(child, conditions, ownLabel, containerId, disabled);
      }
    }
    visit(template.ast);
    ctx.vue.set(file.id, descriptor);
  }
}
