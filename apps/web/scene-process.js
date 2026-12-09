import { operationLabel } from './continuity.js';
import { asyncFlowView } from './async-flow.js';

const outcomes = { success: '成功类响应', rejected: '拒绝或校验结束', waiting: '等待后续处理', exception: '异常或错误响应', returned: '函数返回', unknown: '结果类别未确定' };
const destinations = { request: '本操作内的接口请求', registers: '待独立触发', 'state-condition': '状态相容，仍待触发', 'result-handoff': '结果字段传递候选' };
const breaks = new Set(['condition-gap', 'unknown-write', 'unlinked', 'after-break', 'requery-after-break', 'truncated']);
const interrupted = item => Boolean(item.boundary || breaks.has(item.status));
const actionFor = (scene, step) => scene.businessProcess?.actions.find(action => action.stepId === step.id);

export function sceneProcessOverview(report, scene, selectedStepId, { el, button, viewStep, limit, more }) {
  if (!scene.businessProcess) return el('p', { class: 'section-note' }, '此快照未记录场景业务过程，可重新分析后阅读；原步骤与源码仍可查看。');
  const processMap = new Map((report.objectProcesses || []).map(process => [process.id, process]));
  const selected = scene.steps.find(step => step.id === selectedStepId);
  const rows = scene.steps.filter(step => !step.alternativeOf).map(base => selected?.alternativeOf === base.id ? selected : base);
  const key = `scene-process-${scene.id}`;
  return el('section', { class: 'scene-process', 'aria-label': '业务过程与结果去向' },
    el('h2', {}, '业务过程与结果去向'),
    el('p', { class: 'section-note' }, '从操作进入对应结果、对象依据和后续入口。各操作需要各自触发；选择历史分别阅读，不把列表顺序视为实际执行。'),
    scene.businessProcess.truncated && el('p', { class: 'notice-box' }, '此场景的操作组合或过程依据有截断；未显示的结果与去向仍未知。'),
    el('div', { class: 'scene-process-actions' }, rows.slice(0, limit(key, 8)).map(step => {
      const action = actionFor(scene, step), paths = new Map((step.business?.paths || []).map(path => [path.id, path]));
      const kinds = [...new Set((action?.outcomes || []).map(row => paths.get(row.pathId)?.outcome).filter(Boolean))];
      const objects = (action?.objectProcessIds || []).map(id => processMap.get(id)).filter(Boolean);
      return button([
        el('strong', {}, operationLabel(step, scene)), el('span', { class: 'section-note' }, step.trigger),
        el('span', {}, kinds.filter(kind => kind !== 'returned').map(kind => outcomes[kind]).join(' · ') || (kinds.length ? '仅取得函数返回，业务结果待核验' : '尚无明确结果分支')),
        action?.destinations.some(target => ['registers', 'state-condition'].includes(target.kind)) && el('span', {}, '有后续入口，仍需触发'),
        objects.some(process => process.items.some(interrupted)) && el('span', { class: 'process-gap' }, '对象过程存在断点或无法续接'),
        el('small', {}, '查看本操作的结果与依据 →')
      ], () => viewStep(scene.id, step.id), `scene-process-action${step.id === selectedStepId ? ' selected' : ''}`);
    })), more(key, rows.length, 8, '个操作'));
}

function destinationView(report, scene, step, target, { el, button, viewStep, viewCode }) {
  const nextScene = report.scenarios.find(item => item.id === target.scenarioId);
  const nextStep = nextScene?.steps.find(item => item.id === target.stepId);
  return el('article', { class: 'business-action' },
    el('strong', {}, destinations[target.kind] || '去向待核验'),
    el('p', {}, target.label),
    nextStep && button(`${nextScene.title} / ${operationLabel(nextStep, nextScene)}`, () => viewStep(nextScene.id, nextStep.id), 'button text'),
    el('p', { class: 'section-note' }, target.kind === 'request' ? '接口代码已在本操作上下文展开；打开独立入口会使用该入口自己的参数上下文。'
      : target.kind === 'registers' ? '这里只登记回调；实际运行仍需时间、消息等触发条件。'
        : target.kind === 'state-condition' ? '仅写入字段与扫描条件相容；不证明同一对象、自动调用或执行顺序。'
          : '目标是已分析的可选操作上下文；字段传递不证明操作已发生或数据库实例相同。'),
    target.caveat && el('p', { class: 'section-note' }, target.caveat),
    target.conditions.length > 0 && el('details', {}, el('summary', {}, '已记录的衔接条件'), target.conditions.map(condition => el('p', {}, condition))),
    button('查看本操作的衔接依据', () => viewCode(scene.id, step.id, target.sourceNodeIds[0]), 'button text'),
    target.truncated && el('p', { class: 'notice-box' }, '此去向依据有截断，未取得完整字段或条件。'));
}

export function sceneProcessDestinations(report, scene, step, ui) {
  const action = actionFor(scene, step);
  if (!action) return null;
  const { el, button, viewStep, limit, more } = ui, key = `destinations-${step.id}`;
  return el('section', { class: 'business-handoff', 'aria-label': '本操作的结果去向' },
    el('h3', {}, '本操作的结果去向'),
    action.priorStepIds.length > 0 && el('div', {}, el('p', {}, '本次已展开的前序选择（期间没有其他操作）：'),
      action.priorStepIds.map(id => button(scene.steps.find(item => item.id === id)?.label || '前序操作', () => viewStep(scene.id, id), 'button text'))),
    el('p', { class: 'section-note' }, '以下关系属于当前操作上下文，未自动归入每个成功、拒绝或异常分支。需要结合各自条件和源码判断。'),
    action.coverage.truncated && el('p', { class: 'notice-box' }, '结果、对象或去向依据仅部分展开，未列出的关系仍未知。'),
    action.coverage.unavailable.map(reason => el('p', { class: 'notice-box' }, reason)),
    action.destinations.slice(0, limit(key, 4)).map(target => destinationView(report, scene, step, target, ui)),
    !action.destinations.length && el('p', {}, '尚未取得可定位的后续入口；这不表示业务已结束或没有后续处理。'),
    more(key, action.destinations.length, 4, '项结果去向'));
}

export function outcomeProcessEvidence(report, scene, step, path, ui) {
  const action = actionFor(scene, step), result = action?.outcomes.find(row => row.pathId === path.id);
  if (!result) return null;
  const { el, button, viewCode, viewProcess, limit, more } = ui;
  const processMap = new Map((report.objectProcesses || []).map(process => [process.id, process]));
  const rows = result.objectEvidence.map(ref => ({ process: processMap.get(ref.processId), item: processMap.get(ref.processId)?.items.find(item => item.id === ref.eventId) })).filter(row => row.item);
  const key = `result-objects-${step.id}-${path.id}`;
  const pending = action.destinations.filter(target => result.destinationIds.includes(target.id));
  return el('div', { class: 'outcome-process' },
    asyncFlowView(report, scene, step, ui, path),
    rows.length > 0 && el('details', { 'data-disclosure': key }, el('summary', {}, `本结果前的对象过程依据 · ${rows.length} 项`),
      el('p', { class: 'section-note' }, '仅关联本步骤同次调用及其子调用、在结果之前且条件被结果包含的对象操作；完整过程保留前序动作和断点。'),
      rows.slice(0, limit(key, 4)).map(({ process, item }) => el('div', { class: 'business-action' },
        el('strong', {}, `${item.resource} · ${item.operation}`),
        interrupted(item) && el('p', { class: 'notice-box' }, `对象无法连续衔接：${item.boundaryDetail || item.detail}`),
        !interrupted(item) && el('p', { class: 'section-note' }, item.detail),
        process.truncated && el('p', { class: 'notice-box' }, '对象过程依据不完整，连续性未知。'),
        item.writes.map(field => el('div', { class: 'handoff-values' }, el('code', {}, field.field), '←', el('code', {}, field.value), !field.known && '（值未确定）')),
        button('查看关联对象代码', () => viewCode(item.scenarioId, item.stepId, item.nodeId), 'button text'),
        button('展开完整对象过程与断点', () => viewProcess(process.scenarioId, process.stepId, process.id), 'button text'))),
      more(key, rows.length, 4, '项对象依据')),
    !rows.length && path.outcome !== 'returned' && el('p', { class: 'section-note' }, '本结果尚无可准确关联的对象过程片段；不能据此断言没有写入或已回滚。'),
    pending.map(target => destinationView(report, scene, step, target, ui)),
    path.outcome === 'waiting' && !pending.length && el('p', { class: 'notice-box' }, '等待结果尚无可准确关联的后续触发入口；不按共享资源补造去向。'),
    path.outcome === 'rejected' && el('p', { class: 'section-note' }, '此处为局部拒绝或校验结束；其他调用的成功响应不续接为此分支的后续结果。'));
}
