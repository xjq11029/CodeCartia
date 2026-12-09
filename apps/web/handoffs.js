import { operationLabel } from './continuity.js';

const fieldPath = parts => '$' + parts.map(key => key === '*' ? '[元素]' : /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`).join('');
const useLabel = { selector: '用于筛选对象', receiver: '沿前序查询操作实例', write: '作为写入内容' };
const identityLabel = { unverified: '对象身份未核验', 'different-resource': '来源与接收资源不同', 'conflicting-constraints': '已知筛选约束不相容', 'same-resource-candidate': '同类资源筛选候选' };

export function resultHandoffsView(report, { scenarioIds, stepId }, { el, button, viewCode, viewStep, limit = (_key, count) => count, more = () => null }) {
  const scenes = new Map(report.scenarios.map(scene => [scene.id, scene]));
  const stepOwners = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step }])));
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
  const consumption = item => {
    const data = item.consumption, ref = item.target;
    if (!data) return el('p', { class: 'section-note' }, '此快照未记录接收端对象消费依据。');
    const key = `${item.id}-consumption`;
    const sourceCode = field => {
      const source = field.sourceObject, owner = source && stepOwners.get(source.stepId);
      return owner?.step.nodeIds.includes(source.nodeId) && button('查看来源对象代码', () => viewCode(owner.scene.id, source.stepId, source.nodeId), 'button text');
    };
    return el('section', { class: 'business-section', 'aria-label': '接收端怎样使用这些字段' },
      el('h4', {}, '接收端怎样使用这些字段'),
      data.truncated && el('p', { class: 'notice-box' }, '接收端消费依据未完整展开；未列出的用途和身份约束仍然未知。'),
      !data.uses.length && el('p', { class: 'section-note' }, '当前展开内未取得字段参与对象查询或写入的依据；不表示这些字段未被使用。'),
      data.uses.slice(0, limit(key, 4)).map((use, i) => el('article', { class: 'business-action' },
        el('strong', {}, `${use.resource} · ${use.operation}`),
        button('查看接收端数据操作代码', () => viewCode(ref.scenarioId, ref.stepId, use.nodeId), 'button text'),
        use.viaNodeId && button('查看前序对象查询代码', () => viewCode(ref.scenarioId, ref.stepId, use.viaNodeId), 'button text'),
        el('div', { class: 'handoff-table-scroll' }, el('table', { class: 'handoff-table' },
          el('thead', {}, el('tr', {}, ['传入字段', '对象字段与用途', '身份依据'].map(text => el('th', {}, text)))),
          el('tbody', {}, use.fields.slice(0, limit(`${key}-${i}-fields`, 6)).map(field => el('tr', {},
            el('td', {}, el('code', {}, fieldPath(field.targetPath)), el('p', { class: 'section-note' }, field.value), !field.known && el('p', { class: 'section-note' }, '值未确定')),
            el('td', {}, useLabel[field.role], el('p', {}, el('code', {}, fieldPath(field.storagePath))), field.conditional && el('p', { class: 'section-note' }, '分支来源之一')),
            el('td', {}, identityLabel[field.identity.status], el('p', { class: 'section-note' }, field.identity.detail),
              field.sourceObject && el('p', { class: 'section-note' }, `来源：${field.sourceObject.resource} ${fieldPath(field.sourceObject.path)}`), sourceCode(field))))))),
        more(`${key}-${i}-fields`, use.fields.length, 6, '项字段用途'),
        el('details', { 'data-disclosure': `${key}-${i}-constraints` }, el('summary', {}, '本次数据操作的筛选与条件'),
          !use.selectors.length && el('p', {}, '未取得明确筛选字段；不能据此确定操作对象。'),
          use.selectors.map(selector => el('p', {}, el('code', {}, fieldPath(selector.path)), `：${selector.value}${selector.known ? '' : '（值未确定）'}`)),
          use.conditions.map(condition => el('p', {}, condition)),
          el('p', { class: 'section-note' }, '筛选参数不等于主键约束，可能包含运算符或其他限定；未求解完整条件、记录存在性或数据库实例。')))),
      more(key, data.uses.length, 4, '项数据操作'));
  };
  const key = `result-handoffs-${stepId || 'overview'}`;
  return el('section', { class: 'business-handoff', 'aria-label': '跨场景结果交接' },
    el('h3', {}, '跨场景结果交接'),
    el('p', { class: 'section-note' }, '沿具体操作读取接口返回值如何进入另一个请求，再核对接收端的对象筛选和写入用途。数据库对象身份仍需核验。'),
    incomplete && el('p', { class: 'notice-box' }, '结果交接或前序分析已截断；未列出的字段和交接仍然未知。'),
    rows.slice(0, limit(key, 6)).map(item => el('article', { class: 'result-handoff' },
      el('div', { class: 'handoff-endpoints' }, endpoint(item, true), endpoint(item, false)),
      el('p', { class: 'section-note' }, `来源响应：${item.source.status === undefined ? 'HTTP 状态未确定' : `HTTP ${item.source.status}`} · 候选交接${item.truncated ? ' · 部分展开' : ''}`),
      el('div', { class: 'handoff-table-scroll' }, el('table', { class: 'handoff-table' },
        el('thead', {}, el('tr', {}, ['返回字段', '传入字段', '当前取值'].map(text => el('th', {}, text)))),
        el('tbody', {}, item.fields.slice(0, limit(`${item.id}-fields`, 8)).map(field => el('tr', {},
          el('td', {}, el('code', {}, fieldPath(field.sourcePath))),
          el('td', {}, el('code', {}, fieldPath(field.targetPath))),
          el('td', {}, el('code', {}, field.value), !field.known && el('p', { class: 'section-note' }, '值未确定'), field.conditional && el('p', { class: 'section-note' }, '分支来源之一，可能被替换或来自其他响应'))))))),
      more(`${item.id}-fields`, item.fields.length, 8, '项传递字段'),
      consumption(item),
      el('details', { 'data-disclosure': `${item.id}-conditions` }, el('summary', {}, '两侧条件与限制'),
        el('h4', {}, '产生结果的条件'), item.source.conditions.map(text => el('p', {}, text)),
        el('h4', {}, '消费结果的条件'), item.target.conditions.map(text => el('p', {}, text)),
        el('p', {}, '两侧条件尚未求解联合可达性；错误响应的客户端分流与拦截器不在当前推导范围。'), el('p', {}, item.caveat)))),
    more(key, rows.length, 6, '项结果交接'));
}
