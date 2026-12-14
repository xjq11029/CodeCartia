// Entry categories are navigation aids, not inferred business capabilities.
export const isUserOperation = scene => scene.kind === 'interaction';
export function scenarioMatchesFilter(scene, state, fileName = id => id || '') {
  if (state.project && scene.projectId !== state.project) return false;
  if (state.entryKind === 'async' && !['trigger', 'event-listener'].includes(scene.kind)) return false;
  if (state.entryKind && state.entryKind !== 'async' && scene.kind !== state.entryKind) return false;
  const search = [scene.title, fileName(scene.fileId), fileName(scene.entryFileId), ...scene.steps.map(step => step.label + ' ' + (step.description || ''))].join(' ').toLocaleLowerCase();
  return !state.query || search.includes(state.query.toLocaleLowerCase());
}
export function defaultStep(scene) {
  return scene?.steps.find(step => step.id === scene.primaryStepId) || scene?.steps.find(step => step.id.endsWith(':entry')) || scene?.steps[0];
}
export function catalogueSelection(scenes, state, fileName) {
  const matches = scenes.filter(scene => scenarioMatchesFilter(scene, state, fileName));
  const scene = matches.find(scene => scene.id === state.scenario) || matches[0];
  const step = scene?.steps.find(step => scene.id === state.scenario && step.id === state.step) || defaultStep(scene);
  return { scene, step };
}
export function operationOutline(scene, step) {
  const items = step?.business?.items || [];
  const ancestors = new Set();
  const visit = id => {
    if (!id || ancestors.has(id)) return;
    ancestors.add(id);
    for (const previous of scene.steps.find(item => item.id === id)?.after || []) visit(previous);
  };
  visit(step?.id);
  const input = scene.steps.filter(item => item.trigger === '用户输入' && (ancestors.has(item.id) || item.after?.some(id => ancestors.has(id))))
    .flatMap(item => (item.business?.items || []).filter(row => row.kind === 'input').map(row => ({ ...row, stepId: item.id })));
  const current = kinds => items.filter(item => kinds.includes(item.kind)).map(item => ({ ...item, stepId: step.id }));
  return [
    { key: 'input', title: '输入什么', items: input, empty: '此步骤未记录表单输入；可查看请求参数源码。' },
    { key: 'rules', title: '检查哪些规则', items: current(['validation', 'rule']), empty: '此操作尚未提取到检查条件，不代表没有限制。' },
    { key: 'effects', title: '处理哪些数据', items: current(['read', 'write', 'field', 'message', 'request']), empty: '尚未提取到数据处理，可继续查看实际调用。' },
    { key: 'result', title: '返回什么结果', items: current(['response', 'notice', 'error', 'stop', 'close']), empty: '结果尚未解析，不能据此判断业务完成。' }
  ];
}
export function operationOutlineView(scene, step, ui) {
  const { el, button, viewCode, limit, more } = ui;
  const availability = step?.availability;
  return el('section', { class: 'operation-outline', 'aria-label': '从操作到业务结果' },
    el('h2', {}, isUserOperation(scene) ? '从操作到业务结果' : '此入口的处理与结果'),
    el('p', { class: 'section-note' }, '当前操作：' + (step?.label || '尚未选择') + '。下列内容来自此操作的源码；分支条件可展开核对。'),
    availability?.checks?.length > 0 && el('section', { class: 'operation-gates' },
      el('h3', {}, '操作条件'),
      el('p', {}, availability.status === 'available' ? '已分析条件满足' : availability.status === 'blocked' ? '代码条件阻止此操作' : '有条件尚未确定'),
      availability.checks.map(check => el('div', { class: 'outline-item' },
        el('strong', {}, `${check.status === 'satisfied' ? '满足' : check.status === 'blocked' ? '阻止' : '待核验'} · ${check.expression}`),
        el('p', { class: 'business-detail' }, `静态取值：${check.value}`),
        button('查看条件代码', () => viewCode(step.id, check.nodeId), 'button text')))),
    operationOutline(scene, step).map(group => {
      const key = 'outline-' + scene.id + '-' + step?.id + '-' + group.key;
      return el('section', { class: 'outline-group' }, el('h3', {}, group.title),
        !group.items.length && el('p', { class: 'section-note' }, group.empty),
        group.items.slice(0, limit(key, 4)).map(item => el('article', { class: 'outline-item' },
          el('strong', {}, item.kind === 'response' ? '接口返回 · HTTP ' + (item.status ?? '状态未知') : item.label),
          item.detail && el('div', { class: 'business-detail' }, item.detail),
          item.values?.length > 0 && el('details', {}, el('summary', {}, '返回或处理的字段'), item.values.map(value => el('p', { class: 'business-detail' }, value.field + '：' + value.value))),
          item.conditions?.length > 0 && el('details', {}, el('summary', {}, '成立条件'), item.conditions.map(value => el('p', { class: 'business-detail' }, value))),
          button('查看此处代码', () => viewCode(item.stepId, item.eventHandoff?.sourceNodeId || item.nodeIds[0]), 'button text'),
          item.eventHandoff && button('查看父级监听代码', () => viewCode(item.stepId, item.eventHandoff.listenerNodeId), 'button text'))),
        group.items.length > 4 && more(key, group.items.length, 4, '项依据'));
    }),
    el('p', { class: 'section-note' }, '接口响应、页面提示与业务实际完成分别核对；未解析的授权、客户端包装和外部服务保持未知。'));
}
