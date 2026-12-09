import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { resolveReaderLocation } from '../apps/web/location.js';
import { resultHandoffsView } from '../apps/web/handoffs.js';

async function library({ open = 'visible.value=true;', mounted = '', choose = "ticket.value=(await axios.post('/loans',{bookId:book.value})).data;", submit = "await axios.post('/receipts',{loanId:ticket.value.loan.id,stamp:ticket.value.stamp});", response = 'res.status(201).json({loan:record,stamp:7});', extra = '', otherEntry = '', connected = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-handoffs-'));
  try {
    const files = {
      'portal/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'portal/src/views/library/index.vue': `<template><button @click="open">借阅图书</button>${otherEntry}<el-dialog v-model="visible"><el-select v-model="book" @change="choose"/><button @click="submit">领取凭证</button></el-dialog></template>
<script setup>import {ref,onMounted} from 'vue';import axios from 'axios';
const visible=ref(false),book=ref(),ticket=ref({}),old=ref({});
onMounted(async()=>{${mounted}});
async function open(){${open}}
async function choose(){${choose}}
async function submit(){${submit}}
${extra}</script>`,
      'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
      'service/app.js': `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');const Loans=db.define('loan',{});const app=express();
app.post('/loans',async(req,res)=>{const record=await Loans.create({bookId:req.body.bookId});${response}});
app.post('/receipts',async(req,res)=>{await Loans.update({received:true},{where:{id:req.body.loanId}});res.json({received:true});});`
    };
    for (const [name, text] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    return await analyze({ projects: [path.join(root, 'portal'), path.join(root, 'service')], connections: connected ? ['portal=service'] : [] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-handoffs-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const sceneOf = report => report.scenarios.find(scene => scene.title.startsWith('借阅图书'));
const transfersTo = (report, step) => report.resultHandoffs.filter(item => item.target.stepId === step.id);
const afterChoice = report => sceneOf(report).steps.find(step => step.label === '领取凭证' && step.continuity?.previousStepIds.length === 1);
const field = (transfer, name) => transfer.fields.find(field => field.targetPath.join('.') === name);

function checkReferences(report) {
  const scenes = new Map(report.scenarios.map(scene => [scene.id, scene]));
  for (const transfer of report.resultHandoffs) {
    for (const endpoint of [transfer.source, transfer.target]) {
      const scene = scenes.get(endpoint.scenarioId), step = scene?.steps.find(step => step.id === endpoint.stepId);
      assert.ok(step?.nodeIds.includes(endpoint.requestNodeId));
      if (endpoint.responseNodeId) assert.ok(step.nodeIds.includes(endpoint.responseNodeId));
      if (endpoint.routeScenarioId) assert.ok(scenes.get(endpoint.routeScenarioId)?.steps.some(step => step.id === endpoint.routeStepId));
      const result = resolveReaderLocation(report, { snapshotId: report.snapshotId, view: 'code', scenarioId: scene.id, stepId: step.id });
      assert.equal(result.selection.step, step.id);
    }
  }
}

test('an opaque record identifier crosses API scenarios through a choice and a later request, with exact step evidence', async () => {
  const report = await library(), next = afterChoice(report);
  assert.ok(next, 'result-only state outside editable form fields retains the optional history');
  const [transfer] = transfersTo(report, next);
  assert.ok(transfer);
  assert.equal(transfer.source.stepId, next.continuity.previousStepId);
  assert.equal(transfer.source.status, 201);
  assert.equal(report.scenarios.find(scene => scene.id === transfer.source.routeScenarioId).title, 'POST /loans');
  assert.equal(report.scenarios.find(scene => scene.id === transfer.target.routeScenarioId).title, 'POST /receipts');
  assert.deepEqual(field(transfer, 'loanId').sourcePath, ['loan', 'id']);
  assert.equal(field(transfer, 'loanId').value, 'loan记录.id');
  assert.equal(field(transfer, 'loanId').known, false);
  assert.equal(field(transfer, 'stamp').known, true);
  assert.equal(field(transfer, 'stamp').value, '7');
  assert.equal(transfer.resolution, 'candidate');
  assert.equal(transfer.complete, false);
  assert.ok(!transfersTo(report, sceneOf(report).steps.find(step => step.label === '领取凭证' && !step.continuity)).length);
  checkReferences(report);
});

test('mount and opening responses retain real producer steps through preparation and remain separate between page entries', async () => {
  for (const source of ['mounted', 'open']) {
    const report = await library({ [source]: "ticket.value=(await axios.post('/loans',{})).data;visible.value=true;", otherEntry: '<button @click="inspect">只查看</button>', extra: 'function inspect(){ticket.value={};visible.value=true;}' });
    const scene = sceneOf(report), step = scene.steps.find(step => step.label === '领取凭证' && !step.continuity);
    const transfer = transfersTo(report, step)[0];
    assert.equal(transfer.source.stepId, scene.steps[source === 'mounted' ? 0 : 1].id);
    const other = report.scenarios.find(scene => scene.title.startsWith('只查看'));
    assert.ok(!report.resultHandoffs.some(item => item.target.scenarioId === other.id && !other.steps.find(step => step.id === item.target.stepId).continuity));
    checkReferences(report);
  }
});

test('aliases and renamed copies preserve field origins, while overwritten and equal unrelated fields do not', async () => {
  const report = await library({ submit: "const alias=ticket.value.loan;const copied={borrowedId:alias.id,fixed:7,stamp:ticket.value.stamp};copied.stamp=7;await axios.post('/receipts',copied);" });
  const [transfer] = transfersTo(report, afterChoice(report));
  assert.deepEqual(transfer.fields.map(item => item.targetPath), [['borrowedId']]);
  assert.deepEqual(transfer.fields[0].sourcePath, ['loan', 'id']);
  const replaced = await library({ submit: "old.value=ticket.value;ticket.value={loan:{id:0},stamp:7};old.value.stamp=88;await axios.post('/receipts',ticket.value);" });
  assert.equal(replaced.resultHandoffs.length, 0);
});

test('repeated requests and selections identify the actual response occurrence and drop overwritten earlier results', async () => {
  const report = await library({ choose: "ticket.value=(await axios.post('/loans',{})).data;ticket.value=(await axios.post('/loans',{})).data;" });
  const scene = sceneOf(report), next = scene.steps.find(step => step.label === '领取凭证' && step.continuity?.previousStepIds.length === 2);
  assert.ok(next);
  const [transfer] = transfersTo(report, next);
  assert.equal(transfer.source.stepId, next.continuity.previousStepIds[1]);
  assert.equal(transfer.source.requestNumber, 2);
  assert.ok(!transfersTo(report, next).some(item => item.source.stepId === next.continuity.previousStepIds[0]));
  checkReferences(report);
});

test('conditional overwrite retains a possible source even when both branches have equal literal values', async () => {
  const report = await library({ submit: "if(unknownFlag){ticket.value.stamp=7;}await axios.post('/receipts',{stamp:ticket.value.stamp});" });
  const [transfer] = transfersTo(report, afterChoice(report));
  assert.equal(field(transfer, 'stamp').value, '7');
  assert.equal(field(transfer, 'stamp').conditional, true);
});

test('alternative fulfilled responses keep their own status and guards without asserting an instance identity', async () => {
  const report = await library({ choose: "ticket.value=(await axios.post('/loans',{denied:unknownFlag})).data;", response: "if(req.body.denied){return res.status(202).json({stamp:0});}res.status(201).json({loan:record,stamp:7});" });
  const transfers = transfersTo(report, afterChoice(report));
  assert.equal(transfers.length, 2);
  assert.ok(transfers.find(item => item.source.status === 202).source.conditions.includes('req.body.denied'));
  assert.ok(transfers.find(item => item.source.status === 201).source.conditions.includes('!(req.body.denied)'));
  assert.ok(transfers.every(item => item.fields.every(field => field.conditional)));
  checkReferences(report);
});

test('shared storage, unconnected endpoints, unrelated objects and unsupported computations do not invent result handoffs', async () => {
  for (const options of [
    { connected: false },
    { submit: "await axios.post('/receipts',{loanId:someOther.id,stamp:7});" },
    { submit: "await axios.post('/receipts',{stamp:ticket.value.stamp+1});" }
  ]) assert.equal((await library(options)).resultHandoffs.length, 0);
});

test('field budgets remain visible on the consumer step', async () => {
  const fields = Array.from({ length: 50 }, (_, i) => `field${i}:${i}`).join(',');
  const report = await library({ response: `res.json({${fields}});`, submit: "await axios.post('/receipts',ticket.value);" });
  const next = afterChoice(report), [transfer] = transfersTo(report, next);
  assert.equal(transfer.fields.length, 40);
  assert.equal(transfer.truncated, true);
  assert.equal(next.resultHandoffCoverage.truncated, true);
});

test('two HTTP calls within one operation and a same-name field in another result stay distinct', async () => {
  const report = await library({ choose: '', submit: "const a=(await axios.post('/loans',{})).data;const b=(await axios.post('/loans',{})).data;await axios.post('/receipts',{first:a.loan.id,second:b.loan.id});" });
  const step = sceneOf(report).steps.find(step => step.label === '领取凭证' && !step.continuity);
  const transfers = transfersTo(report, step);
  assert.equal(transfers.length, 2);
  assert.notEqual(transfers[0].source.id, transfers[1].source.id);
  assert.deepEqual(transfers.map(item => item.fields.map(field => field.targetPath.join('.'))), [['first'], ['second']]);
  assert.ok(transfers.every(item => item.source.stepId === step.id));
});

test('unknown spread replacements keep earlier fields conditional and explicit replacements sever them', async () => {
  const report = await library({ submit: "const payload={stamp:ticket.value.stamp,...unknownObject};await axios.post('/receipts',payload);" });
  assert.equal(field(transfersTo(report, afterChoice(report))[0], 'stamp').conditional, true);
  const replaced = await library({ submit: "const payload={...ticket.value,...{loan:0,stamp:7}};await axios.post('/receipts',payload);" });
  assert.equal(replaced.resultHandoffs.length, 0);
  const assigned = await library({ submit: "const payload=Object.assign({stamp:ticket.value.stamp},unknownObject);await axios.post('/receipts',payload);" });
  assert.equal(field(transfersTo(assigned, afterChoice(assigned))[0], 'stamp').conditional, true);
});

test('probing an opaque scalar does not turn its unknown properties into transmitted object fields', async () => {
  const report = await library({ response: 'res.json({stamp:req.body.code});', choose: "ticket.value=(await axios.post('/loans',{code:unknownCode})).data;", submit: "const probe=ticket.value.stamp.length;await axios.post('/receipts',{stamp:ticket.value.stamp});" });
  const [transfer] = transfersTo(report, afterChoice(report));
  assert.deepEqual(transfer.fields.map(item => item.sourcePath), [['stamp']]);
  assert.deepEqual(transfer.fields.map(item => item.targetPath), [['stamp']]);
});

test('source origin and consumer transfer budgets retain explicit partial coverage', async () => {
  const response = Array.from({ length: 10 }, (_, i) => `if(req.body.code===${i})return res.json({stamp:${i}});`).join('') + 'res.json({stamp:10});';
  const report = await library({ response, choose: "ticket.value=(await axios.post('/loans',{code:unknownCode})).data;", submit: "await axios.post('/receipts',{stamp:ticket.value.stamp});" });
  const next = afterChoice(report);
  assert.equal(transfersTo(report, next).length, 8);
  assert.equal(next.resultHandoffCoverage.truncated, true);
  const many = await library({ open: "ticket.value=(await axios.post('/loans',{})).data;visible.value=true;", choose: '', submit: Array.from({ length: 70 }, () => "await axios.post('/receipts',{stamp:ticket.value.stamp});").join('') });
  const step = sceneOf(many).steps.find(step => step.label === '领取凭证' && !step.continuity);
  assert.equal(transfersTo(many, step).length, 64);
  assert.equal(step.resultHandoffCoverage.truncated, true);
});

test('a truncated producer marks downstream handoffs as partial even after preparing the same opening state', async () => {
  const report = await library({ open: "visible.value=true;ticket.value=(await axios.post('/loans',{})).data;recur();", extra: 'function recur(){recur();}' });
  const next = sceneOf(report).steps.find(step => step.label === '领取凭证' && !step.continuity);
  assert.ok(sceneOf(report).steps[1].truncated);
  assert.ok(transfersTo(report, next).length);
  assert.ok(transfersTo(report, next).every(item => item.truncated));
});

test('a result beyond the source-depth budget remains explicitly unknown even when no complete handoff survives', async () => {
  const report = await library({ response: 'res.json({a:{b:{c:{d:{e:{f:7}}}}}});', submit: "await axios.post('/receipts',{code:ticket.value.a.b.c.d.e.f});" });
  const next = afterChoice(report);
  assert.ok(next);
  assert.equal(transfersTo(report, next).length, 0);
  assert.equal(next.resultHandoffCoverage.truncated, true);
});

const element = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) });
const all = item => item && typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
const text = item => item && typeof item === 'object' ? item.children.map(text).join(' ') : String(item);

test('the result reader filters exact contexts, paginates fields, renders text safely and navigates both sides', async () => {
  const report = await library({ response: "res.json({loan:record,stamp:'<img src=x>'});" }), step = afterChoice(report);
  const transfer = transfersTo(report, step)[0], scene = sceneOf(report), navigations = [], limits = {};
  const ui = { el: element, button: (label, onclick) => element('button', { onclick }, label), viewCode: (...args) => navigations.push(args), viewStep: (...args) => navigations.push(args),
    limit: (key, count) => limits[key] || count, more: (key, total, count) => total > (limits[key] || count) ? element('button', { onclick: () => limits[key] = total }, '展开字段') : null };
  const selection = { scenarioIds: [scene.id], stepId: step.id };
  const tree = resultHandoffsView(report, selection, ui);
  assert.match(text(tree), /跨场景结果交接/);
  assert.match(text(tree), /\$\.loan\.id/);
  assert.match(text(tree), /值未确定/);
  assert.match(text(tree), /<img src=x>/);
  assert.ok(!all(tree).some(node => node.tag === 'img'));
  for (const label of ['查看返回结果的代码', '查看传入字段的代码', '打开来源接口场景', '打开接收接口场景']) all(tree).find(node => node.tag === 'button' && text(node) === label).attrs.onclick();
  assert.deepEqual(navigations, [
    [scene.id, transfer.source.stepId, transfer.source.responseNodeId], [scene.id, step.id, transfer.target.requestNodeId],
    [transfer.source.routeScenarioId, transfer.source.routeStepId], [transfer.target.routeScenarioId, transfer.target.routeStepId]
  ]);
  const direct = scene.steps.find(step => step.label === '领取凭证' && !step.continuity);
  assert.equal(resultHandoffsView(report, { scenarioIds: [scene.id], stepId: direct.id }, ui), null);
  assert.ok(resultHandoffsView(report, { scenarioIds: [transfer.source.routeScenarioId], stepId: transfer.source.routeStepId }, ui));
  transfer.fields = Array.from({ length: 9 }, (_, i) => ({ ...transfer.fields[0], targetPath: [`field${i}`] }));
  const paged = resultHandoffsView(report, selection, ui);
  assert.doesNotMatch(text(paged), /field8/);
  all(paged).find(node => node.tag === 'button' && text(node) === '展开字段').attrs.onclick();
  assert.match(text(resultHandoffsView(report, selection, ui)), /field8/);
  delete report.resultHandoffs;
  assert.equal(resultHandoffsView(report, selection, ui), null);
  step.resultHandoffCoverage.truncated = true;
  assert.match(text(resultHandoffsView(report, selection, ui)), /分析已截断/);
});
