// Independent acceptance checks for the user-supplied example. Never imported by the analyzer.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { hash } from '../packages/analyzer/workspace.mjs';

const report = JSON.parse(await fs.readFile(process.argv[2] || '.codecartia/report.json', 'utf8'));
const nodes = new Map(report.nodes.map(n => [n.id, n]));
const front = report.projects.find(p => p.name === 'robot-dog-mis');
const server = report.projects.find(p => p.name === 'robot-dog-server');
assert.ok(front && server, '报告必须包含指定的前后端工程');
const facts = step => step.nodeIds.map(id => nodes.get(id));
const requests = step => facts(step).filter(n => n.kind === 'http-request').map(n => n.meta.path);
const scenes = report.scenarios.filter(s => s.fileId === `${front.id}/src/views/tasks/tasks/index.vue`);
const scene = label => scenes.find(s => nodes.get(s.entryIds[0]).label === label);
const create = scene('新增任务'), edit = scene('编辑'), view = scene('查看'), execute = scene('立即执行');
assert.ok(create && edit && view && execute);
let count = 0;
const check = (title, verify) => { verify(); count++; console.log(`PASS ${title}`); };
check('列表初始化经公共组件、hook、API、后端和渲染', () => {
  const init = create.steps[0], source = facts(init);
  for (const value of ['/tasks/list', '/tasks/templates/list']) assert.ok(requests(init).includes(value));
  assert.ok(source.some(n => n.fileId.endsWith('/src/hooks/useTable.ts') && n.kind === 'assignment' && n.meta.target === 'state.tableData'));
  assert.ok(source.some(n => n.fileId.endsWith('/src/components/ProTable/index.vue') && n.kind === 'render-binding' && n.meta.expression === 'processTableData'));
  assert.ok(source.some(n => n.fileId.endsWith('/routes/task.js') && n.kind === 'route' && n.meta.path === '/list'));
});
check('点击新增只打开和初始化弹窗', () => {
  const step = create.steps.find(s => s.label === '新增任务');
  assert.deepEqual(requests(step), []);
  assert.ok(facts(step).some(n => n.kind === 'function' && n.meta.symbol === 'acceptParams'));
  assert.ok(facts(step).some(n => n.meta.target === 'drawerVisible.value' && n.meta.value === 'true'));
});
check('模板回填完整且没有虚构请求', () => {
  const step = create.steps.find(s => s.label === '选择任务模板');
  assert.deepEqual(requests(step), []);
  for (const field of ['taskType', 'selectedPathId', 'priority', 'estimatedDuration', 'executionCondition', 'alertSettings', 'warningRuleIds', 'taskParams', 'description']) assert.ok(facts(step).some(n => n.meta.target === `row.${field}`), field);
  const description = step.trace.find(t => nodes.get(t.nodeId).meta.target === 'row.description');
  assert.ok(description.conditions.some(c => c.includes('!row.description')));
});
check('新增保存的 API、落库与刷新顺序', () => {
  const step = create.steps.find(s => s.label === '保存');
  assert.deepEqual(requests(step), ['/tasks/add', '/tasks/list']);
  const sequence = step.trace.map(t => nodes.get(t.nodeId));
  const add = sequence.findIndex(n => n.kind === 'http-request' && n.meta.path === '/tasks/add');
  const persist = sequence.findIndex(n => n.kind === 'storage' && n.meta.resource === 'task' && n.meta.operation === 'create');
  const refresh = sequence.findIndex(n => n.kind === 'http-request' && n.meta.path === '/tasks/list');
  assert.ok(add >= 0 && persist > add && refresh > persist);
  assert.ok(!sequence.some(n => n.meta.symbol === 'startTask'));
  assert.ok(step.notes.some(note => note.includes('表单必填：任务名称、任务类型、优先级、任务描述、执行时间、目标设备')));
});
check('编辑回调隔离与查看只读', () => {
  assert.deepEqual(requests(edit.steps.find(s => s.label === '保存')), ['/tasks/update', '/tasks/list']);
  assert.ok(!view.steps.some(s => s.label === '保存' || s.trigger === '用户输入' || s.label === '选择任务模板'));
});
check('人工立即执行与状态保存分离', () => {
  const step = execute.steps.find(s => s.label === '立即执行');
  assert.ok(requests(step).includes('/tasks/execute'));
  assert.ok(facts(step).some(n => n.kind === 'function' && n.meta.symbol === 'startTask'));
  assert.ok(facts(step).some(n => n.kind === 'storage' && n.meta.resource === 'task_instance' && n.meta.operation === 'create'));
});
check('待执行状态与调度扫描保留条件衔接', () => {
  assert.ok(report.integrations.some(edge => edge.from === create.id && edge.kind === 'state-condition' && edge.label.includes('status="pending"') && report.scenarios.find(s => s.id === edge.to).fileId.endsWith('/service/scheduler.js')));
  assert.ok(!report.integrations.some(edge => edge.from === create.id && edge.kind === 'request' && report.scenarios.find(s => s.id === edge.to).fileId.endsWith('/service/scheduler.js')));
});
check('模拟定时推进、真实消息和反馈分别保留', () => {
  const asyncScenes = report.scenarios.filter(s => s.fileId.endsWith('/service/taskExecutor.js'));
  const simulation = asyncScenes.find(s => s.kind === 'trigger'), message = asyncScenes.find(s => s.kind === 'event-listener');
  assert.ok(simulation && message);
  assert.ok(simulation.steps[0].trace.some(t => t.conditions.some(c => c.includes('SIMULATE'))));
  assert.ok(facts(simulation.steps[0]).some(n => n.kind === 'storage' && n.meta.resource === 'task_feedback'));
  assert.ok(facts(message.steps[0]).some(n => n.kind === 'storage' && n.meta.resource === 'task_feedback'));
});
check('选定任务链没有预算截断且证据位置有效', () => {
  for (const s of [create, edit, view, execute]) for (const step of s.steps) {
    assert.equal(step.truncated, false);
    for (const node of facts(step)) {
      const file = report.files.find(f => f.id === node.fileId);
      assert.ok(node.line > 0 && node.endLine <= file.text.split('\n').length);
    }
  }
});
check('业务页的校验、写入、关闭与失败结果均有当前步骤源码依据', () => {
  const step = create.steps.find(s => s.label === '保存' && !s.alternativeOf);
  assert.ok(step.business, '需要使用当前分析器重新生成报告');
  for (const kind of ['validation', 'write', 'close', 'response']) assert.ok(step.business.items.some(item => item.kind === kind), kind);
  assert.ok(step.business.items.some(item => item.kind === 'stop' && item.conditions.includes('表单校验未通过')));
  assert.ok(!step.business.items.some(item => item.kind === 'write' && item.conditions.includes('表单校验未通过')));
  assert.ok(step.business.items.some(item => item.branch === 'exception' && item.kind === 'notice'));
  for (const item of step.business.items) assert.ok(item.nodeIds.every(id => nodes.has(id)));
});
check('模板字段衔接进入独立保存上下文，取消不串入保存', () => {
  const selected = create.steps.find(s => s.label === '选择任务模板');
  const base = create.steps.find(s => s.label === '保存' && !s.alternativeOf);
  const continued = create.steps.find(s => s.alternativeOf === base.id && s.continuity?.previousStepId === selected.id);
  assert.ok(continued);
  for (const label of ['任务类型', '优先级', '执行条件']) assert.ok(continued.continuity.fields.some(field => field.label === label));
  for (const field of continued.continuity.fields) assert.ok(field.nodeIds.length && field.nodeIds.every(id => selected.nodeIds.includes(id)));
  assert.deepEqual(requests(continued), ['/tasks/add', '/tasks/list']);
  assert.ok(!create.steps.some(s => s.label === '取消' && s.alternativeOf));
});
check('重复选择模板保留两次上下文和逐字段来源，新增编辑仍各用自身回调', () => {
  for (const [scene, endpoint] of [[create, '/tasks/add'], [edit, '/tasks/update']]) {
    const step = scene.steps.find(step => step.label === '保存' && step.continuity?.previousStepIds?.length === 2 && step.continuity.previousStepIds.every(id => scene.steps.find(item => item.id === id)?.label === '选择任务模板'));
    assert.ok(step, '需要用支持多次操作衔接的分析器重新生成报告');
    assert.notEqual(...step.continuity.previousStepIds);
    assert.deepEqual(requests(step), [endpoint, '/tasks/list']);
    for (const field of step.continuity.fields) for (const change of field.history) {
      const source = scene.steps.find(item => item.id === change.stepId);
      assert.ok(source && change.nodeIds.length && change.nodeIds.every(id => source.nodeIds.includes(id)));
    }
    assert.equal(scene.continuityCoverage.complete, false);
  }
});
check('业务后续衔接精确指向保存与调度步骤', () => {
  const edge = report.integrations.find(edge => edge.from === create.id && edge.kind === 'state-condition' && edge.fromStepId);
  assert.equal(create.steps.find(step => step.id === edge.fromStepId)?.label, '保存');
  const target = report.scenarios.find(scene => scene.id === edge.to);
  assert.ok(target.steps.some(step => step.id === edge.toStepId));
});
check('保存的结果分支区分候选 HTTP 返回与校验早退', () => {
  const step = create.steps.find(s => s.label === '保存' && !s.alternativeOf);
  assert.ok(step.business.paths, '需要用支持结果分支的分析器重新分析');
  const items = new Map(step.business.items.map(item => [item.id, item]));
  const rejected = step.business.paths.find(item => item.outcome === 'rejected' && item.conditions.includes('表单校验未通过'));
  assert.ok(rejected);
  assert.ok(!rejected.itemIds.some(id => items.get(id).kind === 'write'));
  assert.ok(step.business.paths.some(item => item.outcome === 'success' && item.resolution === 'candidate' && items.get(item.terminalItemId).kind === 'response'));
  assert.equal(step.business.pathCoverage.truncated, false);
});
check('全报告的结果、作用与函数引用属于同一步骤', () => {
  for (const scene of report.scenarios) for (const step of scene.steps) {
    const items = new Map(step.business.items.map(item => [item.id, item]));
    for (const result of step.business.paths) {
      assert.ok(items.has(result.terminalItemId));
      assert.ok(result.itemIds.every(id => items.has(id)));
      assert.ok(result.nodeIds.every(id => step.nodeIds.includes(id)));
      if (result.scopeNodeId) assert.ok(step.nodeIds.includes(result.scopeNodeId));
    }
  }
});
check('操作可用条件与状态变化均定位同快照的准确步骤', () => {
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  const available = [...steps.values()].filter(step => step.availability);
  assert.ok(available.length, '需要使用支持操作可用条件的分析器重新分析');
  for (const step of available) {
    assert.notEqual(step.availability.status, 'blocked');
    if (step.availability.initial === 'blocked') assert.ok(step.continuity?.previousStepIds.length);
    for (const check of step.availability.checks) {
      assert.ok(nodes.has(check.nodeId) && step.nodeIds.includes(check.nodeId));
      for (const change of check.history) assert.ok(change.nodeIds.length && change.nodeIds.every(id => steps.get(change.stepId)?.nodeIds.includes(id)));
    }
  }
  assert.ok(create.steps.find(step => step.label === '保存').availability.checks.length);
  assert.ok(!view.steps.some(step => step.label === '保存' || step.label === '选择任务模板'));
});
check('结果交接两侧请求、返回及场景均有准确步骤依据', () => {
  assert.ok(report.resultHandoffs?.length, '需要用支持结果交接的分析器重新生成报告');
  const scenes = new Map(report.scenarios.map(scene => [scene.id, scene]));
  for (const handoff of report.resultHandoffs) {
    assert.equal(handoff.resolution, 'candidate');
    assert.equal(handoff.complete, false);
    assert.ok(handoff.fields.length && handoff.fields.length <= 40);
    for (const endpoint of [handoff.source, handoff.target]) {
      const step = scenes.get(endpoint.scenarioId)?.steps.find(step => step.id === endpoint.stepId);
      assert.ok(step && step.nodeIds.includes(endpoint.requestNodeId));
      assert.equal(nodes.get(endpoint.requestNodeId)?.kind, 'http-request');
      if (endpoint.responseNodeId) assert.ok(step.nodeIds.includes(endpoint.responseNodeId));
      if (endpoint.routeScenarioId) assert.ok(scenes.get(endpoint.routeScenarioId)?.steps.some(step => step.id === endpoint.routeStepId));
    }
    assert.ok(handoff.fields.every(field => Array.isArray(field.sourcePath) && Array.isArray(field.targetPath) && typeof field.known === 'boolean'));
  }
});
check('任务列表分页结果进入后续刷新，编辑详情与更新接口分别保留候选交接', () => {
  const save = create.steps.find(step => step.label === '保存' && !step.alternativeOf);
  const refresh = report.resultHandoffs.find(item => item.source.stepId === create.steps[0].id && item.target.stepId === save.id && nodes.get(item.target.requestNodeId)?.meta.path === '/tasks/list');
  assert.ok(refresh);
  for (const name of ['pageNum', 'pageSize']) assert.ok(refresh.fields.some(field => field.sourcePath.join('.') === `data.${name}` && field.targetPath.join('.') === name));
  const editSave = edit.steps.find(step => step.label === '保存' && !step.alternativeOf);
  const detail = report.resultHandoffs.find(item => item.source.scenarioId === edit.id && item.target.stepId === editSave.id && nodes.get(item.source.requestNodeId)?.meta.path === '/tasks/detail' && nodes.get(item.target.requestNodeId)?.meta.path === '/tasks/update');
  assert.ok(detail && detail.fields.every(field => field.conditional));
  assert.ok(!report.resultHandoffs.some(item => item.target.scenarioId === view.id && nodes.get(item.target.requestNodeId)?.meta.path === '/tasks/update'));
});
check('接收端字段用途与来源对象均有准确步骤依据，不把普通写入当成实例身份', () => {
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  assert.ok(report.resultHandoffs.some(item => item.consumption?.uses.length), '需要用支持对象消费的分析器重新分析');
  for (const transfer of report.resultHandoffs) {
    assert.equal(transfer.consumption.complete, false);
    for (const use of transfer.consumption.uses) {
      assert.ok(steps.get(transfer.target.stepId)?.nodeIds.includes(use.nodeId));
      assert.equal(nodes.get(use.nodeId)?.kind, 'storage');
      if (use.viaNodeId) assert.ok(steps.get(transfer.target.stepId).nodeIds.includes(use.viaNodeId));
      for (const field of use.fields) {
        assert.ok(transfer.fields.some(item => JSON.stringify([item.sourcePath, item.targetPath]) === JSON.stringify([field.sourcePath, field.targetPath])));
        if (field.sourceObject) assert.ok(steps.get(field.sourceObject.stepId)?.nodeIds.includes(field.sourceObject.nodeId));
        assert.ok(['unverified', 'different-resource', 'conflicting-constraints', 'same-resource-candidate'].includes(field.identity.status));
        if (field.role === 'write') assert.notEqual(field.identity.status, 'same-resource-candidate');
      }
    }
  }
});
check('任务详情回传字段只归入已有更新内容，未知筛选保留未知', () => {
  const save = edit.steps.find(step => step.label === '保存' && !step.alternativeOf);
  const transfer = report.resultHandoffs.find(item => item.target.stepId === save.id && nodes.get(item.source.requestNodeId)?.meta.path === '/tasks/detail' && nodes.get(item.target.requestNodeId)?.meta.path === '/tasks/update');
  const use = transfer?.consumption.uses.find(use => use.resource === 'task' && use.operation === 'update');
  assert.ok(use);
  assert.ok(use.selectors.some(item => item.path.join('.') === 'id' && !item.known));
  assert.ok(use.fields.some(field => field.targetPath.join('.') === 'createTime' && field.storagePath.join('.') === 'createTime' && field.role === 'write'));
  assert.ok(use.fields.every(field => field.identity.status === 'unverified'));
  const refresh = report.resultHandoffs.filter(item => nodes.get(item.target.requestNodeId)?.meta.path === '/tasks/list');
  assert.ok(refresh.length && refresh.every(item => item.consumption.uses.length === 0), '分页参数不作为对象身份字段');
});
check('显式对象键来自准确模型声明；缺失声明与不完整传递不提升为实例身份', () => {
  assert.equal(report.comparisonScope.analyzerVersion, 'preview-static/11');
  const models = report.nodes.filter(node => node.kind === 'storage-model');
  const dict = models.find(node => node.meta.resource === 'dict');
  assert.ok(dict.meta.keyConstraints.keys.some(key => key.kind === 'unique' && key.fields.length === 1 && key.fields[0].attribute === 'code'));
  const receipt = models.find(node => node.meta.resource === 'notification_read');
  assert.ok(receipt.meta.keyConstraints.keys.some(key => key.kind === 'unique' && key.fields.map(field => field.attribute).sort().join(',') === 'notificationId,username'));
  const task = models.find(node => node.meta.resource === 'task');
  assert.equal(task.meta.keyConstraints.keys.length, 0, '不从默认 id 或字段名补造显式主键');
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  for (const transfer of report.resultHandoffs) for (const use of transfer.consumption.uses) for (const link of use.objectLinks) {
    assert.equal(link.complete, false); assert.equal(link.databaseIdentity, 'unverified');
    assert.ok(steps.get(link.source.stepId).nodeIds.includes(link.source.nodeId));
    if (use.resource === 'task') assert.equal(link.status, 'schema-unverified');
    for (const key of link.keys) for (const id of key.nodeIds) {
      assert.equal(nodes.get(id).kind, 'storage-key');
      assert.ok(steps.get(transfer.target.stepId).nodeIds.includes(id));
    }
  }
});
check('对象过程保留实际步骤、条件断点与未知身份，不把详情回填拼成完整生命周期', () => {
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  assert.ok(report.objectProcesses.length > 0);
  for (const process of report.objectProcesses) {
    assert.equal(process.databaseIdentity, 'unverified'); assert.equal(process.complete, false);
    assert.ok(steps.has(process.stepId));
    const seen = new Set();
    for (const item of process.items) {
      assert.ok(steps.get(item.stepId).nodeIds.includes(item.nodeId));
      assert.ok(nodes.has(item.nodeId));
      if (item.fromEventId) assert.ok(seen.has(item.fromEventId));
      if (process.truncated || ['unlinked', 'condition-gap', 'after-break', 'requery-after-break'].includes(item.status)) assert.equal(item.fromEventId, undefined);
      if (item.resource === 'task' && item.keyStatus) assert.equal(item.keyStatus, 'schema-unverified');
      seen.add(item.id);
    }
  }
  const save = edit.steps.find(step => step.label === '保存' && !step.alternativeOf);
  const process = report.objectProcesses.find(item => item.stepId === save.id && item.source.resource === 'task');
  assert.ok(process);
  assert.equal(process.source.operation, 'findByPk');
  assert.ok(process.items.some(item => item.operation === 'update' && !item.fromEventId));
});
check('场景业务过程保留准确操作、结果调用和对象片段引用', () => {
  const owners = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step }])));
  const processes = new Map(report.objectProcesses.map(process => [process.id, process]));
  let references = 0;
  for (const scene of report.scenarios) {
    assert.equal(scene.businessProcess.complete, false);
    assert.equal(scene.businessProcess.actions.length, scene.steps.length);
    for (const action of scene.businessProcess.actions) {
      const { step } = owners.get(action.stepId);
      assert.equal(owners.get(action.stepId).scene.id, scene.id);
      assert.equal(action.coverage.complete, false);
      assert.ok(action.coverage.checks <= action.coverage.budget.checks);
      assert.ok(action.priorStepIds.every(id => owners.get(id).scene.id === scene.id));
      for (const outcome of action.outcomes) {
        const result = step.business.paths.find(path => path.id === outcome.pathId);
        assert.ok(result);
        const terminal = step.business.items.find(item => item.id === result.terminalItemId);
        for (const ref of outcome.objectEvidence) {
          const process = processes.get(ref.processId), event = process.items.find(item => item.id === ref.eventId);
          assert.equal(process.stepId, step.id); assert.equal(event.stepId, step.id);
          assert.ok(event.framePath.includes(terminal.frameId));
          assert.ok(event.conditions.every(condition => result.conditions.includes(condition)));
          assert.ok(result.itemIds.some(id => {
            const item = step.business.items.find(item => item.id === id);
            return item.frameId === event.frameId && item.nodeIds.includes(event.nodeId) && item.order <= terminal.order;
          }));
          references++;
        }
        for (const id of outcome.destinationIds) {
          const target = action.destinations.find(target => target.id === id);
          assert.equal(target.kind, 'registers'); assert.equal(terminal.kind, 'wait');
          assert.equal(target.sourceFrameId, terminal.frameId); assert.equal(target.sourceOrder, terminal.order);
        }
      }
      for (const target of action.destinations) {
        assert.equal(owners.get(target.stepId).scene.id, target.scenarioId);
        assert.ok(target.sourceNodeIds.every(id => step.nodeIds.includes(id)));
        assert.ok(target.targetNodeIds.every(id => owners.get(target.stepId).step.nodeIds.includes(id)));
      }
    }
  }
  assert.ok(references > 0);
});
check('任务保存的拒绝结果不自动续接成功响应或独立调度', () => {
  const save = create.steps.find(step => step.label === '保存' && !step.alternativeOf);
  const action = create.businessProcess.actions.find(action => action.stepId === save.id);
  assert.ok(action.destinations.some(target => target.kind === 'state-condition' && report.scenarios.find(scene => scene.id === target.scenarioId).fileId.endsWith('/service/scheduler.js')));
  const rejected = action.outcomes.filter(row => save.business.paths.find(path => path.id === row.pathId).outcome === 'rejected');
  assert.ok(rejected.length);
  assert.ok(rejected.every(row => row.destinationIds.length === 0));
});
check('异步结果与后续代码绑定同次请求，未知客户端策略不当成确定成功', () => {
  let calls = 0, evidence = 0;
  for (const scenario of report.scenarios) for (const step of scenario.steps) {
    assert.equal(step.asyncFlow.coverage.complete, false);
    assert.ok(step.asyncFlow.coverage.checks <= step.asyncFlow.coverage.budget.checks);
    const seen = new Set();
    for (const call of step.asyncFlow.calls) {
      calls++; assert.ok(!seen.has(call.id)); seen.add(call.id);
      assert.ok(step.nodeIds.includes(call.requestNodeId));
      for (const result of call.results) {
        assert.ok(step.nodeIds.includes(result.responseNodeId));
        assert.ok(step.trace.some(trace => trace.nodeId === result.responseNodeId && trace.frameId === result.responseFrameId));
        for (const row of result.continuations) {
          evidence++; assert.equal(step.trace[row.order].nodeId, row.nodeId);
          assert.equal(step.trace[row.order].frameId, row.frameId);
          assert.deepEqual(step.trace[row.order].conditions, row.conditions);
        }
      }
    }
  }
  assert.ok(calls > 0 && evidence > 0);
  const save = edit.steps.find(step => step.label === '保存' && !step.alternativeOf);
  const update = save.asyncFlow.calls.find(call => nodes.get(call.requestNodeId)?.meta.path === '/tasks/update');
  assert.equal(update.policy, 'unknown', '真实工程有自定义客户端包装和拦截器，不能套用默认成功策略');
  assert.deepEqual(new Set(update.results.map(result => result.settlement)), new Set(['fulfilled', 'rejected']));
});
for (const file of report.files) {
  const project = report.projects.find(p => p.id === file.projectId);
  assert.equal(hash(await fs.readFile(path.join(project.root, file.path), 'utf8')), file.hash, `源码变化需重新分析：${file.path}`);
}
console.log(`PASS 捕获的 ${report.files.length} 个源码文件与当前磁盘指纹一致`);
console.log(`${count + 1} 组真实工程检查通过；只证明指定切片，不作为整个工程或完整产品验收。`);
