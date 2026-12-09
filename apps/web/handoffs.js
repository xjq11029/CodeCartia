import { operationLabel } from './continuity.js';

const fieldPath = parts => '$' + parts.map(key => key === '*' ? '[元素]' : /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`).join('');
const useLabel = { selector: '用于筛选对象', receiver: '沿前序查询操作实例', write: '作为写入内容' };
const identityLabel = { unverified: '对象身份未核验', 'different-resource': '来源与接收资源不同', 'conflicting-constraints': '已知筛选约束不相容', 'same-resource-candidate': '同类资源筛选候选' };
const keyLabel = { 'key-matched-candidate': '完整键传递候选', 'conditional-key': '键传递含条件来源', 'incomplete-key': '缺少完整键传递',
  'conflicting-key': '键值冲突', 'schema-unverified': '键声明未核验', 'different-model': '模型声明不同', unverified: '对象衔接未核验' };
const componentLabel = { matched: '已沿原对象传递', missing: '缺少原对象字段来源', conflicting: '已知值冲突', conditional: '条件来源之一', unverified: '空值或依据未核验' };
const storageLabel = { create: '创建', findOne: '查询', findByPk: '按主键查询', findAll: '查询集合', findAndCountAll: '分页查询', update: '更新', save: '保存', destroy: '删除' };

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
    const objectLinks = (use, useKey) => {
      if (!use.objectLinks) return el('p', { class: 'section-note' }, '此快照未记录对象键约束核验。');
      if (!use.objectLinks.length) return el('p', { class: 'section-note' }, '未取得字段所属对象的来源，不能核对完整键。');
      return el('section', { class: 'business-section', 'aria-label': '对象生命周期依据' },
        el('h4', {}, '对象生命周期依据'),
        use.objectLinks.slice(0, limit(`${useKey}-objects`, 4)).map((link, j) => el('article', { class: 'business-action' },
          el('strong', {}, `${link.source.resource}：${storageLabel[link.source.operation] || link.source.operation} → ${storageLabel[use.operation] || use.operation}`),
          el('p', {}, keyLabel[link.status]), el('p', { class: 'section-note' }, link.detail),
          sourceCode({ sourceObject: link.source }),
          button('查看本次对象操作代码', () => viewCode(ref.scenarioId, ref.stepId, use.nodeId), 'button text'),
          link.truncated && el('p', { class: 'notice-box' }, '键核验或前后操作依据已截断。'),
          el('details', { 'data-disclosure': `${useKey}-object-${j}` }, el('summary', {}, '展开键声明与逐字段依据'),
            link.modelNodeId && button('查看对象模型声明代码', () => viewCode(ref.scenarioId, ref.stepId, link.modelNodeId), 'button text'),
            (link.declarationNotes || []).map(note => el('p', { class: 'section-note' }, note)),
            link.keys.slice(0, limit(`${useKey}-object-${j}-keys`, 4)).map(check => el('div', {},
              el('p', {}, `${check.kind === 'primary' ? '主键' : '唯一键'}${check.name ? ` ${check.name}` : ''}：${keyLabel[check.status]}`),
              check.fields.map(field => el('p', {}, el('code', {}, field.attribute), field.column && field.column !== field.attribute ? `（数据库列 ${field.column}）` : '',
                ` · ${componentLabel[field.status]}`, field.targetPaths.length ? ` · 请求字段 ${field.targetPaths.map(fieldPath).join('、')}` : '',
                field.nullable && ' · 声明允许空值，仍需核验实际键值')),
              check.reason && el('p', { class: 'section-note' }, check.reason),
              check.nodeIds.map((nodeId, index) => button(`查看键约束声明代码${check.nodeIds.length > 1 ? ` · ${check.fields[index]?.attribute || index + 1}` : ''}`, () => viewCode(ref.scenarioId, ref.stepId, nodeId), 'button text')))),
            more(`${useKey}-object-${j}-keys`, link.keys.length, 4, '项键约束')))),
        more(`${useKey}-objects`, use.objectLinks.length, 4, '项对象依据'),
        el('p', { class: 'section-note' }, '此处仅核对来源操作与本次操作之间的键传递。跨步骤连续性须结合对象过程中的中间操作与断点；模型声明、其他筛选条件、事务与完整生命周期仍需核验。'));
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
            el('td', {}, identityLabel[field.identity.status], el('p', { class: 'section-note' }, use.objectLinks?.length && field.identity.status === 'same-resource-candidate'
              ? '此字段参与同类资源筛选；完整键的核对结果见下方对象生命周期依据，数据库实例尚未核验。' : field.identity.detail),
              field.sourceObject && el('p', { class: 'section-note' }, `来源：${field.sourceObject.resource} ${fieldPath(field.sourceObject.path)}`), sourceCode(field))))))),
        more(`${key}-${i}-fields`, use.fields.length, 6, '项字段用途'),
        objectLinks(use, `${key}-${i}`),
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
