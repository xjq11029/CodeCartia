import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { createImpactIndex, queryImpact } from '../packages/query/impact.mjs';

async function booking({ selection = "row.value.priority=7;row.value.mode='scheduled';", beforeSave = '', invalid = 'if(!valid)return;', second = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-business-'));
  const files = {
    'portal/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
    'portal/src/views/reservations/index.vue': `<template><button @click="open">预约设备</button>${second ? '<button @click="view">查看预约</button>' : ''}<el-dialog v-model="visible"><el-form ref="form" :rules="rules"><el-form-item label="用途"><input v-model="row.purpose"/></el-form-item><el-form-item label="优先级"><input v-model="row.priority"/></el-form-item><el-form-item label="处理方式"><el-select v-model="row.mode" @change="choose"/></el-form-item></el-form><button @click="save">确认预约</button><button @click="visible=false">取消</button></el-dialog></template>
<script setup>import {ref} from 'vue';import {create,inspect} from '../../api';
const visible=ref(false),form=ref(),row=ref({}),handler=ref();const rules={purpose:[{required:true}]};
function open(){row.value={priority:1,mode:'manual'};handler.value=create;visible.value=true;}
function view(){row.value={priority:2,mode:'manual'};handler.value=inspect;visible.value=true;}
function choose(){${selection}}
function save(){form.value.validate(async valid=>{${invalid}try{${beforeSave}await handler.value(row.value);visible.value=false;}catch(error){throw error;}});}
</script>`,
    'portal/src/api.ts': "import axios from 'axios';export const create=p=>axios.post('/reservations',p);export const inspect=p=>axios.post('/inspect',p);",
    'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
    'service/db.js': "const {Sequelize}=require('sequelize');module.exports=new Sequelize('unused');",
    'service/model.js': "const db=require('./db');module.exports=db.define('reservation',{});",
    'service/app.js': `const express=require('express'),Model=require('./model');const app=express();
app.post('/reservations',async(req,res)=>{if(req.body.mode==='scheduled'){await Model.create({priority:req.body.priority,status:'queued'});}else{await Model.create({priority:req.body.priority,status:'manual'});}res.json({accepted:true});});
app.post('/inspect',(req,res)=>res.json({readonly:true}));`,
    'service/queue.js': "const cron=require('node-cron'),Model=require('./model');cron.schedule('* * * * *',async()=>{await Model.findAll({where:{status:'queued'}});});"
  };
  try {
    for (const [relative, text] of Object.entries(files)) { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    return await analyze({ projects: [path.join(root, 'portal'), path.join(root, 'service')], connections: ['portal=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-business-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const scene = report => report.scenarios.find(item => item.title.startsWith('预约设备'));
const saved = report => scene(report).steps.find(step => step.label === '确认预约' && !step.alternativeOf);
const selectedSave = report => scene(report).steps.find(step => step.alternativeOf === saved(report).id);

test('an optional selection carries values to the exact save, backend branch and later scheduler evidence', async () => {
  const report = await booking({ second: true }), step = selectedSave(report);
  assert.ok(step);
  assert.equal(step.continuity.fields.find(field => field.label === '优先级').value, '7');
  const writes = step.business.items.filter(item => item.kind === 'write');
  assert.ok(writes.length > 0);
  assert.ok(writes.every(item => item.values.some(value => value.field === 'priority' && value.value === '7')));
  assert.ok(writes.every(item => item.values.some(value => value.field === 'status' && value.value === '"queued"')));
  assert.ok(!writes.some(item => item.values.some(value => value.value === '"manual"')));
  assert.ok(step.business.items.some(item => item.kind === 'close' && item.conditions.includes('表单校验通过')));
  assert.ok(step.business.items.some(item => item.kind === 'stop' && item.conditions.includes('表单校验未通过')));
  const rejected = step.business.paths.find(item => item.outcome === 'rejected');
  assert.ok(rejected.conditions.includes('表单校验未通过'));
  assert.ok(!rejected.itemIds.some(id => step.business.items.find(item => item.id === id)?.kind === 'write'));
  assert.ok(step.business.paths.some(item => item.outcome === 'success' && item.resolution === 'candidate'));
  assert.ok(report.integrations.some(edge => edge.fromStepId === step.id && edge.kind === 'state-condition' && edge.toStepId));
  const inspect = report.scenarios.find(item => item.title.startsWith('查看预约'));
  assert.ok(inspect.steps.every(item => !item.business.items.some(action => action.kind === 'write')));
  const source = writes[0].nodeIds[0];
  const impact = queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'node', nodeId: source } });
  assert.ok(impact.steps.some(item => item.stepId === step.id));
  const steps = new Set(report.scenarios.flatMap(item => item.steps.map(step => step.id)));
  assert.ok(report.edges.every(edge => !edge.contextId || steps.has(edge.contextId)));
});

test('unknown branches preserve alternatives instead of making the last visited write definite', async () => {
  const report = await booking({ selection: "if(unknownChoice){row.value.priority=9;}else{row.value.priority=2;}row.value.mode='scheduled';" });
  const step = selectedSave(report);
  assert.equal(step.continuity.fields.find(field => field.label === '优先级').value, '取决于分支');
  assert.ok(step.business.items.filter(item => item.kind === 'write').every(item => item.values.find(value => value.field === 'priority').value === '取决于分支'));
  const choice = scene(report).steps.find(item => item.id === step.continuity.previousStepId);
  const assignments = choice.business.items.filter(item => item.kind === 'field' && item.label.includes('优先级'));
  assert.ok(assignments.some(item => item.conditions.includes('unknownChoice')));
  assert.ok(assignments.some(item => item.conditions.includes('!(unknownChoice)')));
});

test('overwritten fields and cancellation do not inherit an irrelevant earlier selection', async () => {
  const report = await booking({ selection: 'row.value.priority=7;', beforeSave: 'row.value.priority=0;' });
  assert.ok(!selectedSave(report).continuity.fields.some(field => field.label === '优先级'));
  assert.ok(selectedSave(report).continuity.fields.some(field => field.label === '处理方式'), 'the selection itself supplies a fresh v-model input');
  assert.ok(!scene(report).steps.some(step => step.alternativeOf && step.label === '取消'));
  assert.ok(saved(report).business.items.filter(item => item.kind === 'write').every(item => item.values.some(value => value.field === 'priority' && value.value === '0')));
});

test('same-named fields on another object never become form changes or an unrelated field handoff', async () => {
  const report = await booking({ selection: "const unrelated={priority:0};unrelated.priority=7;" });
  const choice = scene(report).steps.find(step => step.label === '选择处理方式');
  assert.ok(!choice.business.items.some(item => item.kind === 'field' && item.label.includes('优先级')));
  assert.ok(!selectedSave(report).continuity.fields.some(field => field.label === '优先级'));
  assert.deepEqual(selectedSave(report).continuity.fields.map(field => field.label), ['处理方式']);
});

test('business validation reflects source control flow rather than assuming every failed validation stops a write', async () => {
  const guarded = await booking(), ignored = await booking({ invalid: '' });
  assert.ok(!saved(guarded).business.items.some(item => item.kind === 'write' && item.conditions.includes('表单校验未通过')));
  assert.ok(saved(ignored).business.items.some(item => item.kind === 'write' && item.conditions.includes('表单校验未通过')));
  for (const report of [guarded, ignored]) {
    const ids = new Set(report.nodes.map(node => node.id));
    assert.ok(report.scenarios.flatMap(item => item.steps).flatMap(step => step.business.items).every(item => item.nodeIds.length > 0 && item.nodeIds.every(id => ids.has(id))));
  }
});

test('a separate API-only course service exposes rejection, guarded persistence and response without inventing a UI', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-course-'));
  try {
    await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"express":"4","sequelize":"6"}}');
    await fs.writeFile(path.join(root, 'app.js'), `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');const Enrollment=db.define('enrollment',{});const app=express();
app.post('/enrollments',async(req,res)=>{if(!req.body.allowed){return res.status(403).json({reason:'条件不满足'});}const record=await Enrollment.create({courseId:req.body.courseId,status:'registered'});res.status(201).json({enrollmentId:record.id});});`);
    const report = await analyze({ projects: [root], connections: [] });
    assert.ok(!report.scenarios.some(scene => scene.kind === 'interaction'));
    const route = report.scenarios.find(scene => scene.title === 'POST /enrollments');
    const items = route.steps[0].business.items;
    const denied = items.find(item => item.label === '返回 HTTP 403');
    assert.equal(denied.branch, 'exception');
    assert.ok(denied.conditions.includes('!req.body.allowed'));
    const write = items.find(item => item.kind === 'write');
    assert.ok(write.conditions.includes('!(!req.body.allowed)'));
    assert.ok(write.values.some(value => value.field === 'status' && value.value === '"registered"'));
    assert.ok(items.some(item => item.label === '返回 HTTP 201' && item.conditions.includes('!(!req.body.allowed)')));
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-course-'));
    await fs.rm(root, { recursive: true, force: true });
  }
});
