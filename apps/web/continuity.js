const previousIds = step => step.continuity?.previousStepIds || (step.continuity ? [step.continuity.previousStepId] : []);
const name = (scenario, id) => scenario.steps.find(step => step.id === id)?.label || '前置操作';

export function operationLabel(step, scenario) {
  const prior = previousIds(step);
  return prior.length ? `${step.label} · 先${prior.map(id => name(scenario, id)).join(' → ')}` : step.label;
}

export function operationOptions(step, scenario) {
  const base = scenario.steps.find(item => item.id === (step.alternativeOf || step.id));
  return [base, ...scenario.steps.filter(item => item.alternativeOf === base.id)].map(item => ({ id: item.id,
    label: item.continuity ? operationLabel(item, scenario) : `直接${item.label}（未假设已做选择）` }));
}

export function businessAvailability(step, scenario, { el, button, viewCode }) {
  const availability = step.availability;
  if (!availability?.checks.length) return null;
  const status = { satisfied: '条件满足', blocked: '条件不满足', unknown: '尚未确定' };
  return el('section', { class: 'business-handoff', 'aria-label': '操作可用条件' },
    el('h3', {}, '为什么此时可以操作'),
    availability.initial === 'blocked' && el('p', { class: 'notice-box' }, '表单初始状态不能执行此操作；这里只展开列出的前序选择之后的上下文。'),
    el('p', {}, availability.status === 'unknown' ? '仍有条件未知：以下仅为可能操作，实际是否可用需核对这些条件。' : '已记录的界面条件在当前分析状态下满足；操作仍需由用户触发。'),
    availability.checks.map(check => el('article', { class: 'handoff-field' },
      el('div', { class: 'business-value' }, el('strong', {}, check.kind === 'enabled' ? '禁用条件应为假' : check.kind === 'container-open' ? '表单应保持打开' : '显示条件应为真'), el('code', {}, check.expression)),
      el('p', { class: 'section-note' }, `${status[check.status]} · 当前值：${check.value}`),
      button('查看条件代码', () => viewCode(step.id, check.nodeId), 'button text'),
      check.history.map(change => el('div', { class: 'handoff-history' },
        el('strong', {}, name(scenario, change.stepId)),
        el('div', { class: 'handoff-values' }, el('code', {}, change.before), el('span', {}, '→'), el('code', {}, change.value)),
        el('p', { class: 'section-note' }, `${status[change.beforeStatus]} → ${status[change.status]}${change.conditional ? '；条件写入，其他分支仍可能保留旧状态。' : ''}`),
        button('查看改变条件的代码', () => viewCode(change.stepId, change.nodeIds[0]), 'button text'))))),
    el('p', { class: 'section-note' }, '界面显隐与禁用不等于后端授权；未知分支未求解完整路径相关性。'));
}

export function businessContinuity(step, scenario, { el, button, viewCode, viewStep, limit = (_key, count) => count, more = () => null }) {
  if (!step.continuity) return null;
  const ids = previousIds(step), fields = step.continuity.fields;
  return el('section', { class: 'business-handoff', 'aria-label': '操作与字段衔接' },
    el('h3', {}, '此前操作怎样影响当前步骤'),
    el('p', {}, '假设在同一表单内依次执行以下操作，期间没有其他手工改值；每次选择的输入分别分析。'),
    el('ol', { class: 'handoff-events' }, ids.map((id, i) => el('li', {}, button(`${i + 1}. ${name(scenario, id)}`, () => viewStep(id), 'button text')))),
    fields.length ? el('details', { open: true, 'data-disclosure': `handoff-${step.id}` },
      el('summary', {}, `当前步骤读取或传递的 ${fields.length} 项字段`),
      fields.slice(0, limit(`handoff-fields-${step.id}`, 4)).map(field => el('article', { class: 'handoff-field' },
        el('div', { class: 'business-value' }, el('strong', {}, field.label), el('code', {}, field.value)),
        field.history?.length ? el('ol', { class: 'handoff-history' }, field.history.map(change => el('li', {},
          el('strong', {}, name(scenario, change.stepId)),
          el('div', { class: 'handoff-values' }, el('code', {}, change.before), el('span', {}, '→'), el('code', {}, change.value)),
          el('p', { class: 'section-note' }, change.conditional ? '条件写入：旧值仍可能保留；当前值按分支合并。' : change.readsPrevious ? '本次读取了此前字段值，再写入该字段；具体计算见代码。' : '本次替换此前字段值。'),
          button('查看这次操作的代码依据', () => viewCode(change.stepId, change.nodeIds[0] || field.fieldId), 'button text'))))
          : button('查看前一步依据', () => viewCode(step.continuity.previousStepId, field.nodeIds[0] || field.fieldId), 'button text'))),
      more(`handoff-fields-${step.id}`, fields.length, 4, '项字段衔接'))
      : el('p', { class: 'section-note' }, '本次未记录可编辑表单字段的直接衔接；其他状态影响见当前步骤的分析依据。'),
    el('p', { class: 'section-note' }, '字段取值和写入来源是有限静态结果，不代表这些操作已发生或业务已完成。'));
}
