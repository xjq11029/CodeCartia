import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { objectProcessesView } from '../apps/web/processes.js';

async function inspect({ source = 'const item=await Parcel.create({code:41,state:"draft"});res.json({item});',
  handler = 'const row=await Parcel.findByPk(req.body.key);await row.update({state:"sent"});await row.destroy();',
  flow = "const result=(await axios.post('/issue',{})).data;await axios.post('/work',{key:result.item.code});",
  extra = '', attributes = '{code:{primaryKey:true},state:{}}', dialog = false,
  choose = "ticket.value=(await axios.post('/issue',{})).data;", submit = "await axios.post('/work',{key:ticket.value.item.code});", open = 'visible.value=true;' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-process-'));
  try {
    const files = {
      'portal/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'portal/src/views/parcel/index.vue': dialog
        ? `<template><button @click="open">登记包裹</button><el-dialog v-model="visible"><el-select v-model="choice" @change="choose"/><button @click="submit">发出包裹</button></el-dialog></template>
<script setup>import {ref} from 'vue';import axios from 'axios';const visible=ref(false),choice=ref(),ticket=ref({}),receipt=ref({});async function open(){${open}}async function choose(){${choose}}async function submit(){${submit}}</script>`
        : `<template><button @click="run">处理包裹</button></template><script setup>import axios from 'axios';async function run(){${flow}}</script>`,
      'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
      'service/app.js': `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');const Parcel=db.define('parcel',${attributes});const app=express();
app.post('/issue',async(req,res)=>{${source}});
app.post('/work',async(req,res)=>{${handler}res.json({ok:true});});${extra}`
    };
    for (const [name, text] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    return await analyze({ projects: [path.join(root, 'portal'), path.join(root, 'service')], connections: ['portal=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-process-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const first = report => report.objectProcesses[0];
const operations = process => process.items.map(item => item.operation);
function evidence(report) {
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  for (const process of report.objectProcesses) {
    assert.equal(process.databaseIdentity, 'unverified'); assert.equal(process.complete, false);
    const seen = new Set();
    for (const item of process.items) {
      assert.ok(steps.get(item.stepId).nodeIds.includes(item.nodeId));
      assert.ok(report.nodes.some(node => node.id === item.nodeId && node.line > 0));
      if (item.fromEventId) assert.ok(seen.has(item.fromEventId));
      if (process.truncated) assert.equal(item.fromEventId, undefined);
      seen.add(item.id);
    }
  }
}

test('object processes retain creation, requery, state writes and deletion with exact occurrences', async () => {
  const report = await inspect(), process = first(report);
  assert.deepEqual(operations(process), ['create', 'findByPk', 'update', 'destroy']);
  assert.deepEqual(process.items.map(item => item.status), ['origin', 'requery', 'instance', 'instance']);
  assert.equal(process.items[3].boundary, 'delete');
  assert.deepEqual(process.items[2].writes, [{ field: 'state', value: '"sent"', known: true }]);
  assert.ok(process.items.slice(1).every(item => item.fromEventId));
  evidence(report);
});

test('deletion ends old identity for instance writes, model writes and later requery', async () => {
  const report = await inspect({ handler: 'const row=await Parcel.findByPk(req.body.key);await row.destroy();await row.update({state:"late"});await Parcel.update({state:"again"},{where:{code:req.body.key}});await Parcel.findByPk(req.body.key);' });
  const items = first(report).items;
  assert.deepEqual(items.slice(3).map(item => item.status), ['after-break', 'after-break', 'requery-after-break']);
  assert.ok(items.slice(3).every(item => !item.fromEventId));
  const use = report.resultHandoffs[0].consumption.uses.find(use => use.operation === 'update');
  assert.equal(use.objectLinks[0].status, 'unverified', 'deleted receiver cannot retain a valid single-hop proof either');
  evidence(report);
  const sourceDeleted = await inspect({ source: 'const item=await Parcel.create({code:41});await item.destroy();res.json({item});' });
  assert.equal(first(sourceDeleted).items[1].boundary, 'delete');
  assert.equal(sourceDeleted.resultHandoffs[0].consumption.uses[0].objectLinks[0].status, 'unverified');
  assert.ok(first(sourceDeleted).items.slice(2).every(item => !item.fromEventId));
});

test('key assignments and model/instance key updates retain a source breakpoint before subsequent operations', async () => {
  for (const change of ['row.code=99;', 'await row.update({code:99});', 'await Parcel.update({code:99},{where:{code:req.body.key}});', 'row[unknownKey]=99;', 'await row.update(unknownPatch);', 'await row.update({...unknownPatch});', 'Object.assign(row,unknownPatch);']) {
    const report = await inspect({ handler: `const row=await Parcel.findByPk(req.body.key);${change}await row.save();` });
    const items = first(report).items;
    assert.ok(items.some(item => item.boundary === 'key-change'), change);
    assert.equal(items.at(-1).status, 'after-break', change);
    assert.equal(items.at(-1).fromEventId, undefined);
    evidence(report);
  }
  const beforeResponse = await inspect({ source: 'const item=await Parcel.create({code:41});item.code=99;res.json({item});' });
  assert.equal(first(beforeResponse).items[1].boundary, 'key-change');
  assert.equal(first(beforeResponse).items[2].status, 'requery-after-break');
});

test('conditional deletion and mutually exclusive branches are never stitched as an unconditional sequence', async () => {
  const report = await inspect({ handler: 'const row=await Parcel.findByPk(req.body.key);if(flag)await row.destroy();else await row.update({state:"kept"});await row.save();' });
  const items = first(report).items;
  assert.ok(items[2].conditions.includes('flag'));
  assert.ok(items[3].conditions.includes('!(flag)'));
  assert.ok(items.slice(3).every(item => item.status === 'after-break' && !item.fromEventId));
  const branches = await inspect({ handler: 'if(flag)await Parcel.update({state:"a"},{where:{code:req.body.key}});else await Parcel.update({state:"b"},{where:{code:req.body.key}});' });
  assert.equal(first(branches).items.at(-1).status, 'condition-gap');
  assert.equal(first(branches).items.at(-1).fromEventId, undefined);
  evidence(report); evidence(branches);
});

test('writes lacking same-object provenance become unknown interruptions, not equal-literal identity', async () => {
  const report = await inspect({ handler: 'await Parcel.update({state:"elsewhere"},{where:{code:41}});await Parcel.findByPk(req.body.key);' });
  assert.equal(first(report).items[1].status, 'unknown-write');
  assert.equal(first(report).items[2].status, 'requery-after-break');
  const different = await inspect({ extra: "const Other=db.define('parcel',{code:{primaryKey:true}});",
    handler: 'await Other.destroy({where:{code:41}});await Parcel.findByPk(req.body.key);' });
  assert.deepEqual(operations(first(different)), ['create', 'findByPk']);
  assert.equal(first(different).items[1].status, 'requery');
});

test('unawaited operations retain a completion-order boundary', async () => {
  const report = await inspect({ handler: 'Parcel.update({state:"pending"},{where:{code:req.body.key}});await Parcel.findByPk(req.body.key);' });
  assert.equal(first(report).items[1].boundary, 'unordered');
  assert.equal(first(report).items[2].status, 'requery-after-break');
  const helper = await inspect({ handler: 'change(req.body.key);await Parcel.findByPk(req.body.key);',
    extra: 'async function change(key){await Parcel.update({state:"pending"},{where:{code:key}});}' });
  assert.equal(first(helper).items[1].boundary, 'unordered', 'await inside an unawaited helper does not order the outer operation');
  assert.equal(first(helper).items[2].status, 'requery-after-break');
  const request = await inspect({ flow: "const result=axios.post('/issue',{});await axios.post('/work',{key:result.item.code});" });
  assert.equal(request.objectProcesses.length, 0, 'an unawaited Promise has no response fields to transmit into an object process');
  assert.equal(request.resultHandoffs.length, 0);
  const deletion = await inspect({ handler: 'Parcel.destroy({where:{code:req.body.key}});await Parcel.findByPk(req.body.key);' });
  assert.equal(first(deletion).items[1].boundary, 'delete');
  assert.equal(first(deletion).items[1].awaited, false, 'deletion and completion-order uncertainty must both be retained');
});

test('repeated calls at the same storage location retain distinct occurrences and receiver identities', async () => {
  const report = await inspect({ handler: 'await touch(req.body.key);await touch(req.body.key);',
    extra: 'async function touch(key){const row=await Parcel.findByPk(key);await row.update({state:"checked"});}' });
  const items = first(report).items;
  assert.deepEqual(operations(first(report)), ['create', 'findByPk', 'update', 'findByPk', 'update']);
  assert.equal(items[1].nodeId, items[3].nodeId);
  assert.notEqual(items[1].id, items[3].id); assert.notEqual(items[1].recordId, items[3].recordId);
  assert.equal(items[2].receiverId, items[1].recordId); assert.equal(items[4].receiverId, items[3].recordId);
  evidence(report);
});

test('a fresh queried result starts its own source and cannot resurrect the old deleted record', async () => {
  const report = await inspect({ handler: 'await Parcel.destroy({where:{code:req.body.key}});const item=await Parcel.findByPk(req.body.key);return res.json({item});',
    flow: "const first=(await axios.post('/issue',{})).data;const fresh=(await axios.post('/work',{key:first.item.code})).data;await axios.post('/final',{key:fresh.item.code});",
    extra: 'app.post("/final",async(req,res)=>{await Parcel.update({state:"new observation"},{where:{code:req.body.key}});res.json({ok:true});});' });
  const [old, fresh] = report.objectProcesses;
  assert.notEqual(old.source.id, fresh.source.id);
  assert.equal(old.items.find(item => item.operation === 'findByPk').status, 'requery-after-break');
  assert.equal(fresh.source.operation, 'findByPk');
  assert.equal(fresh.items[0].status, 'origin');
  assert.equal(fresh.items[1].status, 'candidate');
  evidence(report);
  const changed = await inspect({ handler: 'await Parcel.destroy({where:{code:req.body.key}});const row=await Parcel.findByPk(req.body.key);row.state="retry";await row.save();' });
  assert.equal(first(changed).items.find(item => item.operation === 'assign').status, 'after-break');
  assert.equal(first(changed).items.at(-1).status, 'after-break');
});

test('choice-to-click histories keep exact predecessor steps and isolate direct and repeated alternatives', async () => {
  const report = await inspect({ dialog: true });
  const scene = report.scenarios.find(scene => scene.kind === 'interaction');
  const direct = scene.steps.find(step => step.label === '发出包裹' && !step.continuity);
  assert.ok(!report.objectProcesses.some(process => process.stepId === direct.id));
  const once = scene.steps.find(step => step.label === '发出包裹' && step.continuity?.previousStepIds.length === 1);
  const twice = scene.steps.find(step => step.label === '发出包裹' && step.continuity?.previousStepIds.length === 2);
  for (const step of [once, twice]) {
    const process = report.objectProcesses.find(process => process.stepId === step.id);
    assert.equal(process.source.stepId, step.continuity.previousStepIds.at(-1));
    assert.ok(process.items.slice(1).every(item => item.stepId === step.id));
    assert.equal(process.truncated, false);
  }
  evidence(report);
});

test('intermediate deletion in a previous choice is retained when the final click reuses the original key', async () => {
  const report = await inspect({ dialog: true,
    open: "visible.value=true;ticket.value=(await axios.post('/issue',{})).data;",
    choose: "await axios.post('/remove',{key:ticket.value.item.code});",
    submit: "await axios.post('/work',{key:ticket.value.item.code});",
    extra: 'app.post("/remove",async(req,res)=>{await Parcel.destroy({where:{code:req.body.key}});res.json({ok:true});});' });
  const scene = report.scenarios.find(scene => scene.kind === 'interaction');
  const once = scene.steps.find(step => step.label === '发出包裹' && step.continuity?.previousStepIds.length === 1);
  const process = report.objectProcesses.find(process => process.stepId === once.id && process.source.operation === 'create');
  assert.ok(process);
  const deletion = process.items.find(item => item.boundary === 'delete');
  assert.equal(deletion.stepId, once.continuity.previousStepIds[0]);
  assert.equal(process.items.find(item => item.operation === 'findByPk').status, 'requery-after-break');
  const direct = scene.steps.find(step => step.label === '发出包裹' && !step.continuity);
  const directProcess = report.objectProcesses.find(process => process.stepId === direct.id);
  assert.equal(directProcess.items[1].status, 'requery', 'optional choice deletion must not leak into direct operation');
  evidence(report);
});

test('event and output budgets invalidate continuity even when an omitted operation could be destructive', async () => {
  const many = Array.from({ length: 100 }, (_, i) => `await Parcel.update({state:${i}},{where:{code:41}});`).join('');
  const report = await inspect({ handler: `await Parcel.findByPk(req.body.key);${many}await Parcel.destroy({where:{code:req.body.key}});` });
  assert.equal(first(report).truncated, true);
  assert.ok(first(report).items.length <= 48);
  assert.ok(first(report).items.every(item => item.status === 'truncated' && !item.fromEventId));
  evidence(report);
});

test('process count and item budgets expose omitted candidates independently of extraction limits', async () => {
  const many = Array.from({ length: 50 }, () => 'await Parcel.update({state:"possible"},{where:{code:unknownKey}});').join('');
  const report = await inspect({ handler: `await Parcel.findByPk(req.body.key);${many}` });
  const step = report.scenarios.flatMap(scene => scene.steps).find(step => step.id === first(report).stepId);
  assert.equal(step.truncated, false); assert.equal(step.resultHandoffCoverage.truncated, false);
  assert.equal(first(report).items.length, 48); assert.equal(first(report).truncated, true);
  const objects = await inspect({ source: Array.from({ length: 17 }, (_, i) => `const p${i}=await Parcel.create({code:${i}});`).join('') + 'res.json({' + Array.from({ length: 17 }, (_, i) => `p${i}`).join(',') + '});',
    flow: "const result=(await axios.post('/issue',{})).data;await axios.post('/work',{" + Array.from({ length: 17 }, (_, i) => `k${i}:result.p${i}.code`).join(',') + '});',
    handler: Array.from({ length: 17 }, (_, i) => `await Parcel.findByPk(req.body.k${i});`).join('') });
  assert.equal(objects.objectProcesses.length, 16);
  assert.ok(objects.objectProcesses.every(process => process.truncated));
  evidence(report); evidence(objects);
});

const el = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(value => value != null && value !== false) });
const text = item => item && typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
const all = item => item && typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
test('object-process UI preserves breakpoints, safe text, exact navigation, pagination and historical unknowns', async () => {
  const report = await inspect({ handler: 'const row=await Parcel.findByPk(req.body.key);row.state="<img src=x>";await row.save();await row.destroy();await row.update({state:"late"});await row.save();' });
  const process = first(report), calls = [], limits = {};
  const ui = { el, button: (label, onclick) => el('button', { onclick }, label), viewCode: (...args) => calls.push(args), viewStep: (...args) => calls.push(args),
    limit: (key, count) => limits[key] || count, more: (key, total, count) => total > (limits[key] || count) ? el('button', { onclick: () => limits[key] = total }, '展开过程') : null };
  const selection = { scenarioIds: [process.scenarioId], stepId: process.stepId };
  const tree = objectProcessesView(report, selection, ui);
  assert.match(text(tree), /跨步骤对象过程/); assert.match(text(tree), /删除断点/); assert.match(text(tree), /<img src=x>/);
  assert.equal(all(tree).filter(item => item.tag === 'li').length, 6);
  assert.ok(!all(tree).some(item => item.tag === 'img'));
  all(tree).find(item => item.tag === 'button' && text(item) === '查看此段对象代码').attrs.onclick();
  assert.deepEqual(calls[0], [process.items[0].scenarioId, process.items[0].stepId, process.items[0].nodeId]);
  all(tree).find(item => item.tag === 'button' && text(item) === '展开过程').attrs.onclick();
  assert.equal(all(objectProcessesView(report, selection, ui)).filter(item => item.tag === 'li').length, 7);
  assert.equal(objectProcessesView(report, { scenarioIds: ['unrelated'], stepId: '' }, ui), null);
  delete report.objectProcesses;
  assert.match(text(objectProcessesView(report, selection, ui)), /此快照未记录跨步骤对象过程/);
});
