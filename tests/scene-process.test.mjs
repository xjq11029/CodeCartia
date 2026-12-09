import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { buildSceneProcesses, SCENE_PROCESS_BUDGET } from '../packages/analyzer/scene-process.mjs';
import { sceneProcessOverview, sceneProcessDestinations, outcomeProcessEvidence } from '../apps/web/scene-process.js';

async function inspect({ handler = 'if(req.body.deny)return res.status(403).json({reason:"closed"});const row=await Job.findByPk(req.body.key);await row.update({state:"queued"});res.status(202).json({waiting:true});',
  flow = "const ticket=(await axios.post('/issue',{})).data;await axios.post('/work',{key:ticket.item.code,deny:flag});", extra = '', dialog = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-scene-process-'));
  try {
    const files = {
      'ui/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'ui/src/views/repair/index.vue': dialog
        ? `<template><button @click="open=true">登记维修</button><el-dialog v-model="open"><el-select v-model="choice" @change="choose"/><button @click="submit">安排维修</button></el-dialog></template><script setup>import{ref}from'vue';import axios from'axios';const open=ref(false),choice=ref(),ticket=ref({});async function choose(){ticket.value=(await axios.post('/issue',{})).data;}async function submit(){await axios.post('/work',{key:ticket.value.item.code,deny:flag});}</script>`
        : `<template><button @click="run">安排维修</button></template><script setup>import axios from'axios';async function run(){${flow}}</script>`,
      'api/package.json': '{"dependencies":{"express":"4","sequelize":"6","node-cron":"3"}}',
      'api/app.js': `const express=require('express');const{Sequelize}=require('sequelize');const cron=require('node-cron');const db=new Sequelize('unused');const Job=db.define('repair',{code:{primaryKey:true},state:{}});const app=express();
app.post('/issue',async(req,res)=>{const item=await Job.create({code:73,state:'draft'});res.status(201).json({item});});
app.post('/work',async(req,res)=>{${handler}});
cron.schedule('* * * * *',async()=>{await Job.findAll({where:{state:'queued'}});});${extra}
throw new Error('DO NOT RUN TARGET');`
    };
    for (const [name, text] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    return await analyze({ projects: [path.join(root, 'ui'), path.join(root, 'api')], connections: ['ui=api'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-scene-process-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const interaction = report => report.scenarios.find(scene => scene.kind === 'interaction');
const actionFor = (scene, step) => scene.businessProcess.actions.find(action => action.stepId === step.id);
const selected = report => { const scene = interaction(report); const step = scene.steps.find(step => step.label === '安排维修'); return { scene, step, action: actionFor(scene, step) }; };
const refs = (report, outcome) => outcome.objectEvidence.map(ref => report.objectProcesses.find(process => process.id === ref.processId).items.find(item => item.id === ref.eventId));

function checkReferences(report) {
  for (const scene of report.scenarios) for (const action of scene.businessProcess.actions) {
    const step = scene.steps.find(step => step.id === action.stepId);
    assert.ok(step); assert.equal(action.coverage.complete, false);
    assert.ok(action.coverage.checks <= SCENE_PROCESS_BUDGET.checks);
    for (const outcome of action.outcomes) {
      const result = step.business.paths.find(path => path.id === outcome.pathId);
      assert.ok(result);
      const terminal = step.business.items.find(item => item.id === result.terminalItemId);
      for (const event of refs(report, outcome)) {
        assert.equal(event.stepId, step.id);
        assert.ok(event.framePath.includes(terminal.frameId));
        assert.ok(event.conditions.every(condition => result.conditions.includes(condition)));
      }
      assert.ok(outcome.destinationIds.every(id => action.destinations.some(target => target.id === id && target.kind === 'registers')));
    }
    for (const target of action.destinations) {
      const next = report.scenarios.find(row => row.id === target.scenarioId)?.steps.find(row => row.id === target.stepId);
      assert.ok(next); assert.ok(target.sourceNodeIds.every(id => step.nodeIds.includes(id))); assert.ok(target.targetNodeIds.every(id => next.nodeIds.includes(id)));
    }
  }
}

test('scene processes bind object operations to the exact response and keep refusal, accepted and created results separate', async () => {
  const report = await inspect(), { step, action } = selected(report);
  const outcome = kind => action.outcomes.find(row => step.business.paths.find(path => path.id === row.pathId).outcome === kind);
  assert.ok(outcome('rejected')); assert.deepEqual(refs(report, outcome('rejected')), []);
  assert.deepEqual(refs(report, outcome('success')).map(event => event.operation), ['create']);
  assert.deepEqual(refs(report, outcome('waiting')).map(event => event.operation), ['findByPk', 'update']);
  assert.ok(action.destinations.some(target => target.kind === 'state-condition'));
  assert.deepEqual(outcome('waiting').destinationIds, [], 'HTTP 202 must not inherit the shared-resource scheduler');
  assert.deepEqual(outcome('rejected').destinationIds, []);
  checkReferences(report);
});

test('repeated calls to the same handler retain their own result and object occurrences', async () => {
  const report = await inspect({ flow: "const ticket=(await axios.post('/issue',{})).data;await axios.post('/work',{key:ticket.item.code,deny:false});await axios.post('/work',{key:ticket.item.code,deny:false});" });
  const { step, action } = selected(report);
  const waiting = action.outcomes.filter(row => step.business.paths.find(path => path.id === row.pathId).outcome === 'waiting');
  assert.equal(waiting.length, 2);
  const first = refs(report, waiting[0]), second = refs(report, waiting[1]);
  assert.deepEqual(first.map(event => event.operation), ['findByPk', 'update']);
  assert.deepEqual(second.map(event => event.operation), ['findByPk', 'update']);
  assert.ok(first.every(event => !second.some(other => other.id === event.id || other.frameId === event.frameId)));
  checkReferences(report);
});

test('writes after a response are not attributed to that response, and actual refusal after writes retains those writes', async () => {
  const report = await inspect({ handler: 'res.json({early:true});const row=await Job.findByPk(req.body.key);await row.update({state:"queued"});res.status(409).json({reason:"late"});' });
  const { step, action } = selected(report);
  const responses = action.outcomes.filter(row => ['success', 'rejected'].includes(step.business.paths.find(path => path.id === row.pathId).outcome));
  assert.deepEqual(refs(report, responses[1]), []);
  assert.deepEqual(refs(report, responses[2]).map(event => event.operation), ['findByPk', 'update']);
  checkReferences(report);
});

test('registered callbacks are pending destinations of their registration result only', async () => {
  const report = await inspect({ handler: "if(req.body.deny)return res.status(403).json({reason:'closed'});cron.schedule('1 * * * *',async()=>{await Job.update({state:'done'},{where:{code:73}});});res.status(202).json({waiting:true});" });
  const { step, action } = selected(report);
  const waiting = action.outcomes.filter(row => step.business.paths.find(path => path.id === row.pathId).outcome === 'waiting');
  assert.equal(waiting.length, 2);
  const registration = waiting.find(row => row.destinationIds.length);
  assert.ok(registration);
  const target = action.destinations.find(target => target.id === registration.destinationIds[0]);
  assert.equal(report.scenarios.find(scene => scene.id === target.scenarioId).kind, 'trigger');
  assert.equal(waiting.filter(row => !row.destinationIds.length).length, 1, 'HTTP 202 has no exact registration occurrence');
  checkReferences(report);
});

test('optional histories remain separate, with prior object creation never assigned to the later response', async () => {
  const report = await inspect({ dialog: true }), scene = interaction(report);
  const direct = scene.steps.find(step => step.label === '安排维修' && !step.continuity);
  assert.deepEqual(actionFor(scene, direct).priorStepIds, []);
  const alternatives = scene.steps.filter(step => step.label === '安排维修' && step.continuity);
  assert.deepEqual(alternatives.map(step => actionFor(scene, step).priorStepIds.length), [1, 2]);
  for (const step of alternatives) {
    const action = actionFor(scene, step);
    assert.ok(action.outcomes.flatMap(row => refs(report, row)).every(event => event.operation !== 'create'));
    assert.ok(action.objectProcessIds.length);
  }
  checkReferences(report);
});

test('opposite response branches retain only their own writes and conditions', async () => {
  const report = await inspect({ handler: 'const row=await Job.findByPk(req.body.key);if(flag){await row.update({state:"accepted"});res.json({ok:true});}else{await row.update({state:"denied"});res.status(409).json({ok:false});}' });
  const { step, action } = selected(report);
  const refusal = action.outcomes.find(row => step.business.paths.find(path => path.id === row.pathId).outcome === 'rejected');
  const success = action.outcomes.filter(row => step.business.paths.find(path => path.id === row.pathId).outcome === 'success').at(-1);
  assert.deepEqual(refs(report, refusal).flatMap(event => event.writes.map(field => field.value)), ['"denied"']);
  assert.deepEqual(refs(report, success).flatMap(event => event.writes.map(field => field.value)), ['"accepted"']);
  checkReferences(report);
});

test('repeated registrations at the same source keep invocation conditions and independent destinations', async () => {
  const report = await inspect({ handler: "if(req.body.deny)return res.status(403).json({});cron.schedule('1 * * * *',async()=>{});res.status(202).json({});",
    flow: "const ticket=(await axios.post('/issue',{})).data;await axios.post('/work',{key:ticket.item.code,deny:flag});await axios.post('/work',{key:ticket.item.code,deny:otherFlag});" });
  const { step, action } = selected(report);
  const registrations = action.outcomes.filter(row => row.destinationIds.length);
  assert.equal(registrations.length, 2);
  assert.notEqual(registrations[0].destinationIds[0], registrations[1].destinationIds[0]);
  for (const row of registrations) {
    const result = step.business.paths.find(path => path.id === row.pathId);
    const terminal = step.business.items.find(item => item.id === result.terminalItemId);
    const destination = action.destinations.find(target => target.id === row.destinationIds[0]);
    assert.equal(destination.sourceFrameId, terminal.frameId);
    assert.equal(destination.sourceOrder, terminal.order);
    assert.deepEqual(destination.conditions, result.conditions);
  }
  checkReferences(report);
});

test('deletion and requery breakpoints remain attached to the relevant result', async () => {
  const report = await inspect({ handler: 'const row=await Job.findByPk(req.body.key);await row.destroy();const again=await Job.findByPk(req.body.key);await again.update({state:"queued"});res.json({ok:true});' });
  const { step, action } = selected(report);
  const last = action.outcomes.filter(row => step.business.paths.find(path => path.id === row.pathId).outcome === 'success').at(-1);
  const items = refs(report, last);
  assert.ok(items.some(item => item.boundary === 'delete'));
  assert.ok(items.some(item => item.status === 'requery-after-break'));
  checkReferences(report);
});

test('shared resources and dangling evidence cannot invent destinations or report a complete process', async () => {
  const report = await inspect({ handler: 'await Job.findAll({});res.json({ok:true});' }), { scene, step } = selected(report);
  assert.ok(!actionFor(scene, step).destinations.some(target => target.kind === 'state-condition'));
  report.integrations.push({ kind: 'registers', from: scene.id, fromStepId: step.id, to: 'missing', toStepId: 'missing', nodeIds: step.nodeIds, label: 'invalid' });
  delete report.objectProcesses; delete report.resultHandoffs;
  buildSceneProcesses(report);
  const action = actionFor(scene, step);
  assert.ok(action.coverage.unavailable.some(reason => reason.includes('准确步骤')));
  assert.ok(action.coverage.unavailable.includes('对象过程未记录'));
  assert.ok(!action.destinations.some(target => target.scenarioId === 'missing'));
  assert.equal(scene.businessProcess.complete, false);
});

test('destination and inherited outcome budgets preserve partial coverage', async () => {
  const report = await inspect(), { scene, step } = selected(report);
  const edge = report.integrations.find(edge => edge.fromStepId === step.id && edge.kind === 'state-condition');
  report.integrations = Array.from({ length: 60 }, (_, i) => ({ ...edge, conditions: [`case ${i}`] }));
  buildSceneProcesses(report);
  assert.equal(actionFor(scene, step).destinations.length, SCENE_PROCESS_BUDGET.destinations);
  assert.equal(actionFor(scene, step).coverage.truncated, true);
  step.business.pathCoverage.truncated = true;
  report.integrations = [];
  buildSceneProcesses(report);
  assert.equal(actionFor(scene, step).coverage.truncated, true);
  assert.equal(scene.businessProcess.truncated, true);
});

test('object references share a per-action budget across all response branches', async () => {
  const report = await inspect({ handler: 'const row=await Job.findByPk(req.body.key);await row.update({state:"queued"});await row.destroy();' + Array.from({ length: 45 }, () => 'res.status(202).json({});').join('') });
  const { action } = selected(report);
  assert.equal(action.outcomes.reduce((n, row) => n + row.objectEvidence.length, 0), SCENE_PROCESS_BUDGET.objectRefs);
  assert.equal(action.coverage.truncated, true);
  checkReferences(report);
});

const el = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) });
const all = tree => tree && typeof tree === 'object' ? [tree, ...tree.children.flatMap(all)] : [];
const text = tree => tree && typeof tree === 'object' ? tree.children.map(text).join(' ') : String(tree ?? '');
function ui() {
  const calls = [];
  return { calls, el, button: (label, action, className) => el('button', { onclick: action, class: className }, label), limit: (_key, count) => count, more: () => null,
    viewStep: (...args) => calls.push(['step', ...args]), viewCode: (...args) => calls.push(['code', ...args]), viewProcess: (...args) => calls.push(['process', ...args]) };
}

test('scene reading links preserve exact context, pending uncertainty, breakpoints and text safety', async () => {
  const report = await inspect({ handler: 'const row=await Job.findByPk(req.body.key);await row.destroy();await Job.findByPk(req.body.key);res.status(202).json({waiting:true});' });
  const { scene, step, action } = selected(report), controls = ui();
  const result = action.outcomes.find(row => step.business.paths.find(path => path.id === row.pathId).outcome === 'waiting');
  const path = step.business.paths.find(path => path.id === result.pathId);
  const tree = outcomeProcessEvidence(report, scene, step, path, controls);
  assert.match(text(tree), /对象无法连续衔接/); assert.match(text(tree), /尚无可准确关联的后续触发入口/);
  const code = all(tree).find(item => item.tag === 'button' && text(item) === '查看关联对象代码'); code.attrs.onclick();
  assert.equal(controls.calls[0][2], step.id);
  all(tree).find(item => item.tag === 'button' && text(item) === '展开完整对象过程与断点').attrs.onclick();
  assert.ok(report.objectProcesses.some(process => process.id === controls.calls[1][3]));
  step.label = '<script>unsafe()</script>';
  const overview = sceneProcessOverview(report, scene, step.id, controls);
  assert.match(text(overview), /<script>unsafe/); assert.ok(all(overview).every(item => item.tag !== 'script'));
  all(overview).filter(item => item.tag === 'button').at(-1).attrs.onclick();
  assert.deepEqual(controls.calls.at(-1), ['step', scene.id, step.id]);
  const targetTree = sceneProcessDestinations(report, scene, step, controls);
  all(targetTree).find(item => item.tag === 'button').attrs.onclick();
  assert.ok(report.scenarios.some(scene => scene.id === controls.calls.at(-1)[1]));
  delete scene.businessProcess;
  assert.match(text(sceneProcessOverview(report, scene, step.id, controls)), /此快照未记录场景业务过程/);
  assert.equal(sceneProcessDestinations(report, scene, step, controls), null);
});
