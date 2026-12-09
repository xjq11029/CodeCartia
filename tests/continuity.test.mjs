import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { createImpactIndex, queryImpact } from '../packages/query/impact.mjs';
import { businessContinuity, operationLabel } from '../apps/web/continuity.js';

async function dispatch({ first = "row.value.quantity=2;row.value.status='queued';row.value.token='A';", second = "row.value.quantity=row.value.quantity+3;row.value.status='ready';", save = 'await axios.post("/dispatch",row.value);', extra = '', gated = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-continuity-'));
  try {
    const files = {
      'portal/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'portal/src/views/dispatch/index.vue': `<template><button @click="open">新建发运</button><el-dialog v-model="visible">
<el-form-item label="方案"><el-select v-model="row.plan" @change="choosePlan" :disabled="locked"/></el-form-item>
<el-form-item label="包装"><el-select v-model="row.pack" @change="choosePack" ${gated ? ':disabled="locked"' : ''}/></el-form-item>
<el-form-item label="数量"><input v-model="row.quantity"/></el-form-item>
<el-form-item label="状态"><input v-model="row.status"/></el-form-item>
<el-form-item label="标记"><input v-model="row.token"/></el-form-item>
${extra}<button @click="submit" ${gated ? ':disabled="locked"' : ''}>发运</button><button @click="visible=false">取消</button></el-dialog></template>
<script setup>import {ref} from 'vue';import axios from 'axios';
const row=ref({}),visible=ref(false),locked=ref(false);
function open(){row.value={};visible.value=true;}
function choosePlan(){${first}}
function choosePack(){${second}}
async function submit(){${save}}
</script>`,
      'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
      'service/app.js': `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');const Record=db.define('dispatch',{});const app=express();app.post('/dispatch',(req,res)=>{Record.create(req.body);res.json({quantity:req.body.quantity,status:req.body.status});});`
    };
    for (const [name, text] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    return await analyze({ projects: [path.join(root, 'portal'), path.join(root, 'service')], connections: ['portal=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-continuity-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const sceneOf = report => report.scenarios.find(scene => scene.kind === 'interaction');
const historyNames = (scene, step) => step.continuity?.previousStepIds.map(id => scene.steps.find(item => item.id === id).label);
const variant = (scene, names) => scene.steps.find(step => step.label === '发运' && JSON.stringify(historyNames(scene, step)) === JSON.stringify(names));
const fieldOf = (step, label) => step.continuity.fields.find(field => field.label === label);
const valueOf = (step, field) => step.business.items.find(item => item.kind === 'write')?.values.find(value => value.field === field)?.value;

test('two selections carry ordered values into HTTP, persistence and responses with exact intermediate contexts', async () => {
  const report = await dispatch(), scene = sceneOf(report);
  const forward = variant(scene, ['选择方案', '选择包装']), reverse = variant(scene, ['选择包装', '选择方案']);
  assert.ok(forward && reverse);
  assert.equal(valueOf(forward, 'quantity'), '5');
  assert.equal(valueOf(forward, 'status'), '"ready"');
  assert.equal(valueOf(reverse, 'quantity'), '2');
  assert.equal(valueOf(reverse, 'status'), '"queued"');
  assert.equal(forward.business.items.find(item => item.kind === 'response').values.find(value => value.field === 'quantity').value, '5');
  const [first, second] = forward.continuity.previousStepIds.map(id => scene.steps.find(step => step.id === id));
  assert.ok(second.alternativeOf && second.id !== first.id);
  assert.equal(second.continuity.previousStepId, first.id);
  assert.ok(second.trace.some(item => item.value === '5'));
  assert.ok(!scene.steps.find(step => step.id === second.alternativeOf).trace.some(item => item.value === '5'));
  assert.deepEqual(fieldOf(forward, '标记').sourceStepIds, [first.id]);
  const quantity = fieldOf(forward, '数量');
  assert.deepEqual(quantity.history.map(item => item.value), ['2', '5']);
  assert.equal(quantity.history[1].readsPrevious, true);
  assert.deepEqual(fieldOf(forward, '状态').sourceStepIds, [second.id]);
  assert.equal(fieldOf(forward, '状态').history[1].readsPrevious, false);
  const direct = scene.steps.find(step => step.label === '发运' && !step.alternativeOf);
  assert.match(valueOf(direct, 'quantity'), /用户输入/);
  assert.ok(!scene.steps.some(step => step.label === '取消' && step.alternativeOf));
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  assert.equal(steps.size, report.scenarios.reduce((n, scene) => n + scene.steps.length, 0));
  for (const step of steps.values()) for (const field of step.continuity?.fields || []) for (const change of field.history) {
    assert.ok(change.nodeIds.length && change.nodeIds.every(id => steps.get(change.stepId)?.nodeIds.includes(id)));
  }
  assert.ok(report.edges.every(edge => !edge.contextId || steps.has(edge.contextId)));
  const impact = queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'node', nodeId: forward.business.items.find(item => item.kind === 'write').nodeIds[0] } });
  assert.ok(impact.steps.some(item => item.stepId === forward.id));
  assert.equal(report.comparisonScope.analyzerVersion, 'preview-static/11');
});

test('object replacement and later leaf overwrite retain only the appropriate current field writers', async () => {
  const report = await dispatch({ first: "row.value={quantity:2,status:'queued',token:'A'};", second: 'row.value.quantity=9;' });
  const scene = sceneOf(report), step = variant(scene, ['选择方案', '选择包装']);
  assert.equal(valueOf(step, 'quantity'), '9');
  assert.deepEqual(fieldOf(step, '数量').sourceStepIds, [step.continuity.previousStepIds[1]]);
  assert.deepEqual(fieldOf(step, '标记').sourceStepIds, [step.continuity.previousStepIds[0]]);
  const overwritten = await dispatch({ first: 'row.value={quantity:2};', second: 'row.value.quantity=9;', save: 'row.value.quantity=0;await axios.post("/dispatch",{quantity:row.value.quantity});' });
  assert.ok(!sceneOf(overwritten).steps.some(step => step.label === '发运' && step.alternativeOf), 'reading an ancestor to overwrite quantity must not count as reading its old value');
});

test('conditional later writes retain the earlier possible source and never choose the last traversed value', async () => {
  const report = await dispatch({ second: 'if(unresolved){row.value.quantity=9;}' });
  const scene = sceneOf(report), step = variant(scene, ['选择方案', '选择包装']), field = fieldOf(step, '数量');
  assert.equal(valueOf(step, 'quantity'), '取决于分支');
  assert.equal(field.history[1].conditional, true);
  assert.deepEqual(field.sourceStepIds, step.continuity.previousStepIds);
});

test('writes through a detached old object do not replace the current form value or its provenance', async () => {
  const report = await dispatch({ first: "const detached=row.value;row.value={quantity:2,token:'A'};detached.quantity=100;", second: 'row.value.status="ready";' });
  const scene = sceneOf(report), step = variant(scene, ['选择方案', '选择包装']);
  assert.equal(valueOf(step, 'quantity'), '2');
  const detached = report.nodes.find(node => node.kind === 'assignment' && node.meta.target === 'detached.quantity');
  assert.ok(detached);
  assert.ok(!fieldOf(step, '数量').nodeIds.includes(detached.id));
});

test('a truncated earlier selection propagates partial coverage to the intermediate step and its later outcomes', async () => {
  const report = await dispatch({ first: 'row.value.quantity=2;function recurse(){recurse();}recurse();' });
  const scene = sceneOf(report), step = variant(scene, ['选择方案', '选择包装']);
  assert.ok(step?.truncated);
  assert.equal(step.business.pathCoverage.truncated, true);
  const second = scene.steps.find(item => item.id === step.continuity.previousStepIds[1]);
  assert.equal(second.truncated, true);
  assert.equal(second.business.pathCoverage.truncated, true);
  assert.ok(step.notes.some(note => note.includes('此前操作的分析已截断')));
});

test('repeated changes get a fresh v-model input instead of reusing the previous handler value', async () => {
  const report = await dispatch({ first: "if(row.value.plan==='fixed'){row.value.quantity=100;}else{row.value.quantity=2;}row.value.plan='fixed';" });
  const scene = sceneOf(report), step = variant(scene, ['选择方案', '选择方案']);
  assert.ok(step);
  assert.equal(valueOf(step, 'quantity'), '取决于分支');
  assert.notEqual(...step.continuity.previousStepIds);
  assert.equal(fieldOf(step, '数量').history[1].value, '取决于分支');
});

test('closed containers and disabled actions stop the optional history, and discarded contexts leave no references', async () => {
  for (const first of ['row.value.quantity=2;visible.value=false;', 'row.value.quantity=2;locked.value=true;']) {
    const report = await dispatch({ first, gated: true }), scene = sceneOf(report);
    assert.ok(!scene.steps.some(step => step.continuity && historyNames(scene, step).includes('选择方案')));
    const contexts = new Set(report.scenarios.flatMap(scene => scene.steps.map(step => step.id)));
    assert.ok(report.edges.every(edge => !edge.contextId || contexts.has(edge.contextId)));
  }
});

test('a bounded sequence search reports omitted combinations without silently claiming full coverage', async () => {
  const extra = Array.from({ length: 5 }, (_, i) => `<el-form-item label="额外${i}"><el-select v-model="row.extra${i}" @change="choosePack"/></el-form-item>`).join('');
  const report = await dispatch({ extra }), scene = sceneOf(report);
  assert.equal(scene.continuityCoverage.checked, 36);
  assert.equal(scene.continuityCoverage.truncated, true);
  assert.equal(scene.continuityCoverage.complete, false);
  assert.ok(scene.steps.every(step => (step.continuity?.previousStepIds.length || 0) <= 2));
  assert.ok(scene.steps[1].notes.some(note => note.includes('其余组合未展开')));
});

const element = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) });
const all = item => typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
const text = item => typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
test('the reader preserves sequence order, field history and exact code links, including legacy reports', () => {
  const navigations = [], ui = { el: element, button: (label, onclick) => element('button', { onclick }, label), viewCode: (...args) => navigations.push(args), viewStep: id => navigations.push([id]) };
  const scenario = { steps: [{ id: 'first', label: '选择方案' }, { id: 'second', label: '选择包装' }] };
  const step = { id: 'save', label: '发运', continuity: { previousStepId: 'second', previousStepIds: ['first', 'second'], fields: [{ fieldId: 'field', label: '数量', value: '5', nodeIds: ['n2'], history: [
    { stepId: 'first', nodeIds: ['n1'], before: '<img src=x>', value: '2', conditional: false, readsPrevious: false },
    { stepId: 'second', nodeIds: ['n2'], before: '2', value: '5', conditional: true, readsPrevious: true }
  ] }] } };
  assert.equal(operationLabel(step, scenario), '发运 · 先选择方案 → 选择包装');
  const tree = businessContinuity(step, scenario, ui);
  assert.match(text(tree), /条件写入/); assert.match(text(tree), /替换此前/); assert.match(text(tree), /<img src=x>/);
  assert.ok(!all(tree).some(node => node.tag === 'img'));
  const links = all(tree).filter(node => node.tag === 'button' && text(node) === '查看这次操作的代码依据');
  links[0].attrs.onclick(); links[1].attrs.onclick();
  all(tree).find(node => node.tag === 'button' && text(node) === '2. 选择包装').attrs.onclick();
  assert.deepEqual(navigations, [['first', 'n1'], ['second', 'n2'], ['second']]);
  delete step.continuity.previousStepIds; delete step.continuity.fields[0].history;
  const legacy = businessContinuity(step, scenario, ui);
  all(legacy).find(node => node.tag === 'button' && text(node) === '查看前一步依据').attrs.onclick();
  assert.deepEqual(navigations.at(-1), ['second', 'n2']);
  assert.equal(businessContinuity({}, scenario, ui), null);
  step.continuity.fields = Array.from({ length: 5 }, (_, i) => ({ ...step.continuity.fields[0], label: `字段${i}` }));
  const limits = {};
  ui.limit = (key, count) => limits[key] || count;
  ui.more = (key, total, count) => total > ui.limit(key, count) ? element('button', { onclick: () => limits[key] = total }, '展开字段') : null;
  const initial = businessContinuity(step, scenario, ui);
  assert.doesNotMatch(text(initial), /字段4/);
  all(initial).find(node => node.tag === 'button' && text(node) === '展开字段').attrs.onclick();
  assert.match(text(businessContinuity(step, scenario, ui)), /字段4/);
});
