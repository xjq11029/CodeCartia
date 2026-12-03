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
for (const file of report.files) {
  const project = report.projects.find(p => p.id === file.projectId);
  assert.equal(hash(await fs.readFile(path.join(project.root, file.path), 'utf8')), file.hash, `源码变化需重新分析：${file.path}`);
}
console.log(`PASS 捕获的 ${report.files.length} 个源码文件与当前磁盘指纹一致`);
console.log(`${count + 1} 组真实工程检查通过；只证明指定切片，不作为整个工程或完整产品验收。`);
