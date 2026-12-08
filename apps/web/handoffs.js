import { operationLabel } from './continuity.js';

const fieldPath = parts => '$' + parts.map(key => key === '*' ? '[元素]' : /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`).join('');

export function resultHandoffsView(report, { scenarioIds, stepId }, { el, button, viewCode, viewStep, limit = (_key, count) => count, more = () => null }) {
  const scenes = new Map(report.scenarios.map(scene => [scene.id, scene]));
  const selected = new Set(scenarioIds);
  const matches = endpoint => (selected.has(endpoint.scenarioId) && (!stepId || endpoint.stepId === stepId))
    || (selected.has(endpoint.routeScenarioId) && (!stepId || endpoint.routeStepId === stepId));
  const rows = (report.resultHandoffs || []).filter(item => matches(item.source) || matches(item.target));
  const step = stepId && report.scenarios.flatMap(scene => selected.has(scene.id) ? scene.steps : []).find(step => step.id === stepId);
  const incomplete = step?.resultHandoffCoverage?.truncated || rows.some(item => item.truncated);
  if (!rows.length && !incomplete) return null;
  const operation = endpoint => {
    const scene = scenes.get(endpoint.scenarioId), step = scene?.steps.find(step => step.id === endpoint.stepId);
    return `${scene?.title || '来源场景'} · ${step ? operationLabel(step, scene) : '操作步骤'}`;
  };
  const endpoint = (item, source) => {
    const ref = source ? item.source : item.target, route = scenes.get(ref.routeScenarioId);
    return el('div', { class: 'handoff-endpoint' },
      el('strong', {}, source ? '产生结果' : '消费结果'),
      el('p', {}, route?.title || '接口入口尚未唯一关联'),
      button(operation(ref), () => viewStep(ref.scenarioId, ref.stepId), 'button text'),
      button(source ? '查看返回结果的代码' : '查看传入字段的代码', () => viewCode(ref.scenarioId, ref.stepId, source ? ref.responseNodeId : ref.requestNodeId), 'button text'),
      route && button(source ? '打开来源接口场景' : '打开接收接口场景', () => viewStep(route.id, ref.routeStepId), 'button text'));
  };
  const key = `result-handoffs-${stepId || 'overview'}`;
  return el('section', { class: 'business-handoff', 'aria-label': '跨场景结果交接' },
    el('h3', {}, '跨场景结果交接'),
    el('p', { class: 'section-note' }, '沿具体操作读取接口返回值如何进入另一个请求。每组来源是一回请求的返回结果，尚未核验数据库对象身份。'),
    incomplete && el('p', { class: 'notice-box' }, '结果交接或前序分析已截断；未列出的字段和交接仍然未知。'),
    rows.slice(0, limit(key, 6)).map(item => el('article', { class: 'result-handoff' },
      el('div', { class: 'handoff-endpoints' }, endpoint(item, true), endpoint(item, false)),
      el('p', { class: 'section-note' }, `来源响应：${item.source.status === undefined ? 'HTTP 状态未确定' : `HTTP ${item.source.status}`} · 候选交接${item.truncated ? ' · 部分展开' : ''}`),
      el('div', { class: 'handoff-table-scroll' }, el('table', { class: 'handoff-table' },
        el('thead', {}, el('tr', {}, ['返回字段', '传入字段', '当前取值'].map(text => el('th', {}, text)))),
        el('tbody', {}, item.fields.slice(0, limit(`${item.id}-fields`, 8)).map(field => el('tr', {},
          el('td', {}, el('code', {}, fieldPath(field.sourcePath))),
          el('td', {}, el('code', {}, fieldPath(field.targetPath))),
          el('td', {}, el('code', {}, field.value), field.conditional && el('p', { class: 'section-note' }, '分支来源之一，可能被替换或来自其他响应'))))))),
      more(`${item.id}-fields`, item.fields.length, 8, '项传递字段'),
      el('details', { 'data-disclosure': `${item.id}-conditions` }, el('summary', {}, '两侧条件与限制'),
        el('h4', {}, '产生结果的条件'), item.source.conditions.map(text => el('p', {}, text)),
        el('h4', {}, '消费结果的条件'), item.target.conditions.map(text => el('p', {}, text)),
        el('p', {}, '两侧条件尚未求解联合可达性；错误响应的客户端分流与拦截器不在当前推导范围。'), el('p', {}, item.caveat)))),
    more(key, rows.length, 6, '项结果交接'));
}
