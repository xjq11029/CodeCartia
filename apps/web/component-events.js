const nodeFor = (report, id) => report.nodes.find(node => node.id === id);
const fileFor = (report, id) => report.files.find(file => file.id === id);

// Read-only projection of bounded component-event paths kept on the current step.
export function componentEventHandoffsView(report, scenario, step, { el, button, badge, limit, more, viewCode }) {
  const handoffs = step?.componentEventHandoffs || [];
  if (!handoffs.length) return null;
  const key = `component-events-${step.id}`;
  return el('section', { class: 'component-event-handoffs', 'aria-label': '跨组件事件交接' },
    el('h3', {}, '跨组件事件交接'),
    el('p', { class: 'section-note' }, '只展示当前操作中已取得的子组件事件、父级监听及后续处理事实；事件触发、框架次序和业务完成仍需核对。'),
    handoffs.slice(0, limit(key, 4)).map((handoff, index) => {
      const source = nodeFor(report, handoff.sourceNodeId);
      const listener = nodeFor(report, handoff.listenerNodeId);
      const use = nodeFor(report, handoff.useNodeId);
      const targetNodes = handoff.targetNodeIds.map(id => nodeFor(report, id)).filter(Boolean);
      const sourceFile = fileFor(report, handoff.sourceComponentFileId);
      const listenerFile = fileFor(report, handoff.listenerComponentFileId);
      return el('article', { class: 'component-event-handoff' },
        el('div', { class: 'business-action-title' }, el('strong', {}, `事件「${handoff.event}」`), badge('候选', 'warning')),
        el('p', { class: 'business-detail' }, `${sourceFile?.path || '子组件'} → ${listenerFile?.path || '父组件'} · 使用位置 ${use?.label || handoff.useNodeId}`),
        handoff.payload?.length > 0 && el('details', {}, el('summary', {}, `事件 payload · ${handoff.payload.length} 项`), handoff.payload.map(value => el('div', { class: 'business-value' }, el('span', {}, value.field), el('code', {}, value.value)))),
        handoff.conditions?.length > 0 && el('details', {}, el('summary', {}, `成立条件 · ${handoff.conditions.length} 项`), el('div', { class: 'condition-list' }, handoff.conditions.map(condition => el('div', {}, condition)))),
        el('div', { class: 'inline-actions' },
          source && button('查看事件发出代码', () => viewCode(step.id, source.id), 'button text'),
          listener && button('查看父级监听代码', () => viewCode(step.id, listener.id), 'button text')),
        targetNodes.length > 0 && el('div', { class: 'component-event-targets' },
          el('strong', {}, '父级处理后的后续事实'),
          targetNodes.slice(0, limit(`${key}-targets-${index}`, 6)).map(node => button([badge(node.kind === 'http-request' ? 'HTTP' : node.kind === 'storage' ? '数据操作' : '处理'), el('span', {}, node.label)], () => viewCode(step.id, node.id), 'reverse-link')),
          targetNodes.length > limit(`${key}-targets-${index}`, 6) && more(`${key}-targets-${index}`, targetNodes.length, 6, '项后续事实')),
        !targetNodes.length && el('p', { class: 'section-note' }, '父级监听已匹配，但没有取得可继续定位的后续处理事实。'),
        handoff.truncated && el('p', { class: 'notice-box' }, '此事件的后续处理达到有界展开范围，未取得部分保持未知。'));
    }),
    more(key, handoffs.length, 4, '个事件交接'));
}
