import { operationLabel } from './continuity.js';

const operations = { create: '创建', bulkCreate: '批量创建', findOne: '查询', findByPk: '按主键查询', findAll: '查询集合', findAndCountAll: '分页查询', update: '更新', save: '保存', destroy: '删除', upsert: '创建或更新', assign: '修改对象字段' };
const states = { origin: '取得来源对象', candidate: '键传递候选', instance: '沿查询结果操作', requery: '重新查询',
  'condition-gap': '条件衔接未确定', 'unknown-write': '中间写入影响未知', unlinked: '无法续接',
  'after-break': '断点后的操作', 'requery-after-break': '断点后的重新查询', truncated: '过程依据不完整' };
const boundaries = { 'key-change': '改键断点', delete: '删除断点', unordered: '完成顺序未知' };

export function objectProcessesView(report, { scenarioIds, stepId }, { el, button, viewCode, viewStep, limit = (_key, count) => count, more = () => null }) {
  if (!report.objectProcesses) return stepId ? el('p', { class: 'section-note' }, '此快照未记录跨步骤对象过程，可重新分析后阅读。') : null;
  const selected = new Set(scenarioIds), owners = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step }])));
  const rows = report.objectProcesses.filter(process => selected.has(process.scenarioId) && (!stepId || process.stepId === stepId));
  const partial = rows.some(row => row.truncated) || (stepId && owners.get(stepId)?.step.objectProcessCoverage?.truncated);
  if (!rows.length && !partial) return null;
  const key = `object-processes-${stepId || 'overview'}`;
  return el('section', { class: 'business-handoff', 'aria-label': '跨步骤对象过程' },
    el('h3', {}, '跨步骤对象过程'),
    el('p', { class: 'section-note' }, '沿当前操作历史阅读对象来源、字段变化和断点。各项保留自身条件；候选衔接不证明数据库同一实例、操作成功或完整生命周期。'),
    partial && el('p', { class: 'notice-box' }, '对象过程未完整展开；省略的操作可能产生新的断点，连续性保持未知。'),
    rows.slice(0, limit(key, 4)).map(process => {
      const owner = owners.get(process.stepId);
      return el('article', { class: 'result-handoff', id: process.id },
        el('h4', {}, `${process.source.resource} · ${process.items.length} 项过程依据`),
        owner && button(`当前操作：${operationLabel(owner.step, owner.scene)}`, () => viewStep(process.scenarioId, process.stepId), 'button text'),
        process.truncated && el('p', { class: 'notice-box' }, '此过程有截断或无法定位的依据，不能判断连续性。'),
        el('ol', { class: 'object-process-list' }, process.items.slice(0, limit(`${process.id}-items`, 6)).map(item => {
          const at = owners.get(item.stepId);
          return el('li', { class: `business-action${item.boundary || ['condition-gap', 'unknown-write', 'unlinked', 'after-break', 'requery-after-break'].includes(item.status) ? ' business-exception' : ''}` },
            el('strong', {}, `${item.resource} · ${operations[item.operation] || item.operation} · ${states[item.status] || '依据待核验'}`),
            el('p', { class: 'section-note' }, item.detail),
            item.boundary && el('p', { class: 'notice-box' }, `${boundaries[item.boundary]}：${item.boundaryDetail}`),
            !item.awaited && item.boundary !== 'unordered' && el('p', { class: 'notice-box' }, '完成顺序未知：本段调用或外层异步调用未直接等待完成。'),
            item.writes.map(field => el('div', { class: 'handoff-values' }, el('code', {}, field.field), '←', el('code', {}, field.value), !field.known && '（值未确定）')),
            item.writesUnknown && el('p', { class: 'section-note' }, '写入字段没有完整确定。'),
            item.keyDetail && el('p', { class: 'section-note' }, ['after-break', 'requery-after-break'].includes(item.status) && item.keyStatus === 'key-matched-candidate'
              ? '单段筛选仍带有原键字段；前段断点不会因此消失。' : item.keyDetail),
            at && button(`查看步骤：${operationLabel(at.step, at.scene)}`, () => viewStep(item.scenarioId, item.stepId), 'button text'),
            button('查看此段对象代码', () => viewCode(item.scenarioId, item.stepId, item.nodeId), 'button text'),
            el('details', { 'data-disclosure': `${process.id}-${item.id}-conditions` }, el('summary', {}, '本段条件与筛选依据'),
              !item.conditions.length && el('p', {}, '当前展开未记录附加条件；不表示无授权或其他运行条件。'),
              item.conditions.map(condition => el('p', {}, condition)),
              (item.selectors || []).map(field => el('p', {}, el('code', {}, field.path.join('.')), `：${field.value}${field.known ? '' : '（值未确定）'}`))));
        })), more(`${process.id}-items`, process.items.length, 6, '项过程依据'));
    }), more(key, rows.length, 4, '段对象过程'));
}
