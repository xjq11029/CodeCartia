import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { businessAvailability, operationOptions } from '../apps/web/continuity.js';
import { createImpactIndex, queryImpact } from '../packages/query/impact.mjs';
import { resolveReaderLocation } from '../apps/web/location.js';

// A laboratory booking flow, independent of the implementation and real-project checks.
async function booking({ first = 'ready.value=true;', second = '', fields = '', secondGuard = '', targetGuard = ':disabled="!ready"', target = 'await axios.post("/book",{kind:"sample"});', setup = '', buttons, hasSecond = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-availability-'));
  try {
    const files = {
      'portal/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'portal/src/views/lab/index.vue': `<template><button @click="open">预约实验</button><el-dialog v-model="visible">
<el-form-item label="项目"><el-select v-model="row.project" @change="choose"/></el-form-item>
${hasSecond ? `<el-form-item label="时段"><el-select v-model="row.slot" @change="chooseSlot" ${secondGuard}/></el-form-item>` : ''}
${fields}
${buttons ?? `<button @click="submit" ${targetGuard}>预约</button>`}
</el-dialog></template><script setup>
import {ref,computed} from 'vue';import axios from 'axios';
const visible=ref(false),ready=ref(false),approved=ref(false),row=ref({});
${setup}
function open(){visible.value=true;}
function choose(){${first}}
function chooseSlot(){${second}}
async function submit(){${target}}
</script>`,
      'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
      'service/app.js': `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');const Booking=db.define('booking',{});const app=express();app.post('/book',(req,res)=>{Booking.create(req.body);res.status(201).json({kind:req.body.kind});});`
    };
    for (const [name, content] of Object.entries(files)) { const filename = path.join(root, name); await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, content); }
    return await analyze({ projects: [path.join(root, 'portal'), path.join(root, 'service')], connections: ['portal=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-availability-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const sceneOf = report => report.scenarios.find(scene => scene.kind === 'interaction');
const stepsFor = (report, label = '预约') => sceneOf(report).steps.filter(step => step.label === label);
const previous = (report, step) => step.continuity?.previousStepIds.map(id => sceneOf(report).steps.find(item => item.id === id).label) || [];
const after = (report, names, label = '预约') => stepsFor(report, label).find(step => JSON.stringify(previous(report, step)) === JSON.stringify(names));
const checkRefs = report => {
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  const nodes = new Map(report.nodes.map(node => [node.id, node]));
  assert.equal(steps.size, report.scenarios.reduce((n, scene) => n + scene.steps.length, 0));
  for (const step of steps.values()) {
    if (step.alternativeOf) assert.ok(steps.has(step.alternativeOf));
    for (const id of step.continuity?.previousStepIds || []) assert.ok(steps.has(id));
    for (const check of step.availability?.checks || []) {
      assert.ok(step.nodeIds.includes(check.nodeId) && nodes.has(check.nodeId));
      for (const change of check.history) assert.ok(change.nodeIds.length && change.nodeIds.every(id => steps.get(change.stepId)?.nodeIds.includes(id)));
    }
  }
  assert.ok(report.edges.every(edge => !edge.contextId || steps.has(edge.contextId)));
  assert.ok(report.nodes.every(node => !node.meta.contextId || steps.has(node.meta.contextId)));
};

test('a selection unlocks a previously disabled click without any form-field handoff, with exact evidence and reverse lookup', async () => {
  const report = await booking(), scene = sceneOf(report), step = after(report, ['选择项目']);
  assert.ok(step);
  assert.ok(!stepsFor(report).some(step => !step.continuity), 'a disabled direct action must not be invented');
  assert.deepEqual(step.continuity.fields, []);
  assert.equal(step.availability.initial, 'blocked');
  assert.equal(step.availability.status, 'available');
  const enabled = step.availability.checks.find(check => check.kind === 'enabled');
  assert.equal(enabled.expression, '!ready');
  assert.equal(enabled.value, 'false');
  assert.equal(enabled.history[0].before, 'true');
  assert.equal(enabled.history[0].value, 'false');
  assert.equal(enabled.history[0].conditional, false);
  const assignment = report.nodes.find(node => node.kind === 'assignment' && node.meta.target === 'ready.value' && node.meta.value === 'true');
  assert.ok(enabled.history[0].nodeIds.includes(assignment.id));
  const write = step.business.items.find(item => item.kind === 'write');
  assert.ok(write && write.conditions.includes('!(!ready)'));
  assert.ok(step.business.paths.some(item => item.outcome === 'success'));
  const options = operationOptions(step, scene);
  assert.ok(options.length >= 1 && options.every(option => !option.label.startsWith('直接')));
  const impact = queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'node', nodeId: write.nodeIds[0] } });
  assert.ok(impact.steps.some(item => item.stepId === step.id));
  const location = resolveReaderLocation(report, { snapshotId: report.snapshotId, view: 'scenarios', scenarioId: scene.id, stepId: step.id });
  assert.equal(location.selection.step, step.id);
  checkRefs(report);
});

test('a newly enabled second selection carries its own state into the later click and its handler reads only after the gate is checked', async () => {
  const report = await booking({ hasSecond: true, secondGuard: ':disabled="!ready"', first: 'ready.value=true;row.value.count=4;', second: 'approved.value=true;row.value.count=row.value.count+1;', targetGuard: ':disabled="!approved"', target: 'await axios.post("/book",{kind:row.value.count});', fields: '<input v-model="row.count"/>' });
  const step = after(report, ['选择项目', '选择时段']);
  assert.ok(step);
  assert.equal(step.business.items.find(item => item.kind === 'write').values.find(value => value.field === 'kind').value, '5');
  const second = sceneOf(report).steps.find(item => item.id === step.continuity.previousStepIds[1]);
  assert.equal(second.availability.initial, 'blocked');
  assert.equal(second.availability.status, 'available');
  assert.deepEqual(previous(report, second), ['选择项目']);
  assert.ok(!stepsFor(report, '选择时段').some(step => !step.continuity));
  assert.ok(!after(report, ['选择时段', '选择项目']));
  assert.deepEqual(step.availability.checks.find(check => check.expression === '!approved').history.map(change => change.stepId), [second.id]);
  checkRefs(report);
});

test('an unlocked selection remains readable even when every following click is still blocked', async () => {
  const report = await booking({ hasSecond: true, secondGuard: ':disabled="!ready"', targetGuard: ':disabled="!approved"' });
  assert.ok(after(report, ['选择项目'], '选择时段'));
  assert.equal(stepsFor(report).length, 0);
  checkRefs(report);
});

test('uncertain writes and short-circuit predicates remain possible actions instead of definite unlocks', async () => {
  const report = await booking({ first: 'if(unknownInput){ready.value=true;}' });
  const step = after(report, ['选择项目']);
  assert.equal(step.availability.status, 'unknown');
  assert.equal(step.availability.checks.find(check => check.kind === 'enabled').history[0].conditional, true);
  const logical = await booking({ targetGuard: 'v-if="ready && unknownInput"', first: 'ready.value=true;' });
  assert.equal(after(logical, ['选择项目']).availability.status, 'unknown');
  const unknownLeft = await booking({ targetGuard: ':disabled="unknownInput && true"', first: '' });
  const direct = stepsFor(unknownLeft).find(step => !step.continuity);
  assert.ok(direct && direct.availability.status === 'unknown', 'unknown && true must not be flattened to true and block a possible action');
  const unknownClosed = await booking({ first: 'ready.value=true;if(unknownInput){visible.value=false;}' });
  assert.equal(after(unknownClosed, ['选择项目']).availability.status, 'unknown');
  assert.equal(after(unknownClosed, ['选择项目']).availability.checks.find(check => check.kind === 'container-open').status, 'unknown');
  checkRefs(report); checkRefs(logical); checkRefs(unknownClosed);
});

test('later closure, hiding or disabling blocks the sequence and leaves no orphan contexts', async () => {
  for (const second of ['visible.value=false;', 'ready.value=false;']) {
    const report = await booking({ hasSecond: true, second, targetGuard: 'v-show="ready" :disabled="!ready"' });
    assert.ok(after(report, ['选择项目']));
    assert.ok(!after(report, ['选择项目', '选择时段']));
    checkRefs(report);
  }
  for (const first of ['visible.value=false;ready.value=true;', 'ready.value=false;']) {
    const report = await booking({ first });
    assert.equal(stepsFor(report).length, 0);
    checkRefs(report);
  }
});

test('if/else-if/else visibility and literal or inherited disabled attributes prevent impossible direct actions', async () => {
  const report = await booking({ buttons: `<button v-if="ready" @click="submit">预约</button>
<!-- whitespace and comments preserve the sibling branch -->
<button v-else-if="approved" @click="submit">审批预约</button><button v-else @click="submit">等待</button>
<button disabled @click="submit">永久禁用</button><fieldset disabled><button @click="submit">继承禁用</button></fieldset>` });
  assert.ok(after(report, ['选择项目']));
  assert.equal(stepsFor(report, '审批预约').length, 0);
  assert.ok(stepsFor(report, '等待').some(step => !step.continuity));
  assert.ok(!stepsFor(report, '等待').some(step => step.continuity));
  assert.equal(stepsFor(report, '永久禁用').length, 0);
  assert.equal(stepsFor(report, '继承禁用').length, 0);
  checkRefs(report);
});

test('inherited visibility, disabled and opposite-branch conditions point to the actual template declaration lines', async () => {
  const report = await booking({ buttons: `<div v-show="ready">
<fieldset :disabled="!ready">
<button @click="submit">预约</button>
</fieldset></div>
<button v-if="ready" @click="submit">已解锁</button>
<button v-else @click="submit">等待</button>` });
  const step = after(report, ['选择项目']), nodes = new Map(report.nodes.map(node => [node.id, node]));
  const event = nodes.get(step.eventId);
  for (const check of step.availability.checks.filter(check => check.kind !== 'container-open')) {
    const source = nodes.get(check.nodeId), file = report.files.find(file => file.id === source.fileId);
    assert.ok(source.line < event.line, 'parent guards must not link to the child button');
    assert.ok(file.text.split('\n')[source.line - 1].includes(check.expression));
    assert.equal(source.meta.templateGuard, check.kind);
  }
  const waiting = stepsFor(report, '等待').find(step => !step.continuity);
  const opposite = waiting.availability.checks.find(check => check.expression === '!(ready)');
  assert.ok(nodes.get(opposite.nodeId).line < nodes.get(waiting.eventId).line);
  checkRefs(report);
});

test('guard evaluation happens after initial editable input and newly visible fields are not filled retroactively', async () => {
  const report = await booking({ setup: 'const deny=ref(false);', first: '', targetGuard: ':disabled="deny"', fields: '<input v-model="deny"/>' });
  assert.equal(stepsFor(report).find(step => !step.continuity).availability.status, 'unknown');
  const hidden = await booking({ fields: '<input v-if="ready" v-model="row.secret"/>', target: 'await axios.post("/book",{kind:row.value.secret});' });
  assert.ok(!sceneOf(hidden).steps.find(step => step.trigger === '用户输入').description.includes('row.secret'));
  assert.equal(after(hidden, ['选择项目']).business.items.find(item => item.kind === 'write').values.find(value => value.field === 'kind').value, 'undefined');
});

test('guard provenance follows replaced objects, computed values and lexical assignments without borrowing detached writes', async () => {
  const cases = [
    { setup: 'const gate=ref({ready:false});', targetGuard: ':disabled="!gate.ready"', first: 'const old=gate.value;gate.value={ready:true};old.ready=false;', expected: 'gate.value', forbidden: 'old.ready' },
    { setup: 'let enabled=false;', targetGuard: ':disabled="!enabled"', first: 'enabled=true;', expected: 'enabled' },
    { setup: 'const enabled=computed(()=>ready.value);', targetGuard: ':disabled="!enabled"', first: 'ready.value=true;', expected: 'ready.value' }
  ];
  for (const fixture of cases) {
    const report = await booking(fixture), step = after(report, ['选择项目']);
    assert.equal(step.availability.status, 'available');
    const changes = step.availability.checks.find(check => check.kind === 'enabled').history;
    const targets = changes.flatMap(change => change.nodeIds.map(id => report.nodes.find(node => node.id === id).meta.target));
    assert.ok(targets.includes(fixture.expected));
    if (fixture.forbidden) assert.ok(!targets.includes(fixture.forbidden));
    checkRefs(report);
  }
});

test('disabled events are considered within the shared combination budget and truncated predecessors remain partial', async () => {
  const report = await booking({ buttons: Array.from({ length: 40 }, (_, i) => `<button :disabled="!ready" @click="submit">预约${i}</button>`).join('') });
  const scene = sceneOf(report);
  assert.equal(scene.continuityCoverage.checked, 36);
  assert.equal(scene.continuityCoverage.truncated, true);
  assert.ok(scene.steps.filter(step => step.continuity).length <= 36);
  checkRefs(report);
  const partial = await booking({ first: 'ready.value=true;function recurse(){recurse();}recurse();' });
  const step = after(partial, ['选择项目']);
  assert.ok(step.truncated && step.business.pathCoverage.truncated);
  assert.equal(step.availability.complete, false);
});

const element = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) });
const all = item => typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
const text = item => typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
test('the reader explains unknown unlocks and navigates the current condition and exact predecessor without offering a direct action', () => {
  const changes = [], step = { id: 'save-after-choice', label: '预约', continuity: { previousStepIds: ['choose'] }, availability: { initial: 'blocked', status: 'unknown', checks: [{ kind: 'enabled', expression: '<img src=x>', nodeId: 'button', status: 'unknown', value: '未知', history: [{ stepId: 'choose', nodeIds: ['assign'], before: 'true', value: '未知', beforeStatus: 'blocked', status: 'unknown', conditional: true }] }] } };
  const scene = { steps: [{ id: 'choose', label: '选择项目' }, step] };
  const tree = businessAvailability(step, scene, { el: element, button: (label, onclick) => element('button', { onclick }, label), viewCode: (...args) => changes.push(args) });
  assert.match(text(tree), /表单初始状态不能执行/);
  assert.match(text(tree), /仍有条件未知/);
  assert.match(text(tree), /后端授权/);
  assert.ok(!all(tree).some(node => node.tag === 'img'));
  all(tree).find(node => node.tag === 'button' && text(node) === '查看条件代码').attrs.onclick();
  all(tree).find(node => node.tag === 'button' && text(node) === '查看改变条件的代码').attrs.onclick();
  assert.deepEqual(changes, [[step.id, 'button'], ['choose', 'assign']]);
  assert.deepEqual(operationOptions(step, scene), [{ id: step.id, label: '预约 · 先选择项目' }]);
  assert.equal(businessAvailability({}, scene, { el: element }), null);
});
