import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { resultHandoffsView } from '../apps/web/handoffs.js';

async function inspect({ attributes = '{token:{type:DataTypes.INTEGER,primaryKey:true},state:{type:DataTypes.STRING}}', options = '{}',
  source = 'const item=await Ticket.create({token:41,tenant:7,serial:"A"});res.json({item});',
  payload = '{ticket:result.item.token}', before = '',
  handler = 'await Ticket.update({state:"accepted"},{where:{token:req.body.ticket}});', extraModels = '' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-keys-'));
  try {
    const files = {
      'web/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'web/src/views/checkin/index.vue': `<template><button @click="checkin">核验入场凭证</button></template>
<script setup>import axios from 'axios';async function checkin(){const result=(await axios.post('/issue',{})).data;const payload=${payload};${before}await axios.post('/checkin',payload);}</script>`,
      'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
      'service/models.js': `const {Sequelize,DataTypes}=require('sequelize');const db=new Sequelize('unused');
const Ticket=db.define('ticket',${attributes},${options});${extraModels}module.exports={Ticket${extraModels ? ',Other' : ''}};`,
      'service/app.js': `const express=require('express');const {Ticket${extraModels ? ',Other' : ''}}=require('./models');const app=express();
app.post('/issue',async(req,res)=>{${source}});
app.post('/checkin',async(req,res)=>{${handler}res.json({ok:true});});`
    };
    for (const [name, content] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); }
    return await analyze({ projects: [path.join(root, 'web'), path.join(root, 'service')], connections: ['web=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-keys-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const transfer = report => report.resultHandoffs.find(item => report.nodes.find(node => node.id === item.target.requestNodeId)?.meta.path === '/checkin');
const uses = report => transfer(report).consumption.uses;
const link = report => uses(report)[0].objectLinks[0];
const schema = report => report.nodes.find(node => node.kind === 'storage-model' && node.meta.resource === 'ticket').meta.keyConstraints;
const composite = '{tenant:{type:DataTypes.INTEGER,primaryKey:true},token:{type:DataTypes.INTEGER,primaryKey:true}}';
const compound = { attributes: composite, payload: '{ticket:result.item.token,tenant:result.item.tenant}',
  handler: 'await Ticket.destroy({where:{token:req.body.ticket,tenant:req.body.tenant}});' };

function evidence(report) {
  const nodes = new Map(report.nodes.map(node => [node.id, node]));
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  for (const handoff of report.resultHandoffs) for (const use of handoff.consumption.uses) for (const check of use.objectLinks) {
    assert.equal(check.databaseIdentity, 'unverified'); assert.equal(check.complete, false);
    assert.ok(steps.get(check.source.stepId).nodeIds.includes(check.source.nodeId));
    if (check.modelNodeId) assert.equal(nodes.get(check.modelNodeId).kind, 'storage-model');
    for (const key of check.keys) for (const id of key.nodeIds) {
      assert.equal(nodes.get(id).kind, 'storage-key');
      assert.ok(steps.get(handoff.target.stepId).nodeIds.includes(id));
      assert.ok(nodes.get(id).line > 0);
    }
  }
}

test('explicit non-id primary keys follow imported model bindings and exact operation evidence', async () => {
  const report = await inspect();
  assert.equal(link(report).status, 'key-matched-candidate');
  assert.deepEqual(schema(report).keys.map(key => key.fields.map(field => field.attribute)), [['token']]);
  assert.equal(link(report).source.operation, 'create');
  assert.deepEqual(link(report).keys[0].fields[0].targetPaths, [['ticket']]);
  evidence(report);
});

test('single explicit primary keys resolve findByPk and subsequent instance update/delete selectors', async () => {
  const report = await inspect({ handler: 'const row=await Ticket.findByPk(req.body.ticket);await row.update({state:"used"});await row.destroy();' });
  assert.deepEqual(uses(report).map(use => use.operation), ['findByPk', 'update', 'destroy']);
  assert.ok(uses(report).every(use => use.objectLinks[0].status === 'key-matched-candidate'));
  assert.deepEqual(uses(report)[0].selectors.map(item => item.path), [['token']]);
  assert.ok(uses(report).slice(1).every(use => use.viaNodeId === uses(report)[0].nodeId));
  evidence(report);
});

test('composite primary keys require all components from the same captured row, in any field order', async () => {
  const report = await inspect(compound);
  assert.equal(link(report).status, 'key-matched-candidate');
  assert.equal(link(report).keys[0].fields.length, 2);
  const missing = await inspect({ ...compound, payload: '{ticket:result.item.token}' });
  assert.equal(link(missing).status, 'incomplete-key');
  const pk = await inspect({ ...compound, handler: 'await Ticket.findByPk(req.body.ticket);' });
  assert.equal(link(pk).status, 'incomplete-key', 'findByPk scalar cannot stand in for a composite key');
  const mixed = await inspect({ ...compound,
    source: 'const item=await Ticket.create({token:41,tenant:7});const second=await Ticket.create({token:41,tenant:7});res.json({item,second});',
    payload: '{ticket:result.item.token,tenant:result.second.tenant}' });
  assert.equal(uses(mixed)[0].objectLinks.length, 2);
  assert.ok(uses(mixed)[0].objectLinks.every(item => item.status === 'incomplete-key'));
  evidence(report); evidence(mixed);
});

test('literal selectors, renamed object attributes, and write-only keys never fabricate key transmission', async () => {
  for (const handler of ['await Ticket.update({prior:req.body.ticket},{where:{token:41}});',
    'await Ticket.update({state:1},{where:{otherToken:req.body.ticket}});', 'await Ticket.create({token:req.body.ticket});']) {
    assert.equal(link(await inspect({ handler })).status, 'incomplete-key');
  }
  const conflict = await inspect({ ...compound, handler: 'await Ticket.update({prior:req.body.tenant},{where:{token:req.body.ticket,tenant:99}});' });
  assert.equal(link(conflict).status, 'conflicting-key');
  const noIdentity = await inspect({ source: 'res.json({item:{token:41}});' });
  assert.deepEqual(uses(noIdentity)[0].objectLinks, []);
});

test('unique booleans, named composite unique constraints and plain unique indexes retain exact declarations', async () => {
  const one = await inspect({ attributes: '{token:{type:DataTypes.INTEGER,unique:true,allowNull:false}}' });
  assert.equal(link(one).status, 'key-matched-candidate'); assert.equal(link(one).keys[0].kind, 'unique');
  const named = await inspect({ ...compound, attributes: composite.replaceAll('primaryKey:true', 'unique:"entry_key"') });
  assert.equal(link(named).status, 'key-matched-candidate'); assert.equal(schema(named).keys[0].name, 'entry_key');
  const index = await inspect({ attributes: '{token:{type:DataTypes.INTEGER,field:"entry_token",allowNull:false}}',
    options: '{indexes:[{name:"entry_key",unique:true,fields:["entry_token"]}]}' });
  assert.equal(link(index).status, 'key-matched-candidate'); assert.equal(link(index).keys[0].fields[0].column, 'entry_token');
  evidence(index); evidence(named);
});

test('a partial, functional, dynamic, ambiguous or missing declaration never becomes a usable identity key', async () => {
  for (const settings of [
    { attributes: '{}' },
    { attributes: '{token:{type:DataTypes.INTEGER}}', options: '{indexes:[{unique:true,fields:["token"],where:{active:true}}]}' },
    { attributes: '{token:{type:DataTypes.INTEGER}}', options: '{indexes:[{unique:true,fields:[makeField()]}]}' },
    { attributes: '{token:{type:DataTypes.INTEGER,primaryKey:unknownFlag}}' },
    { attributes: '{token:{type:DataTypes.INTEGER,primaryKey:true},...unknownSchema}' },
    { attributes: '{token:{type:DataTypes.INTEGER,primaryKey:true},tenant:{primaryKey:unknownFlag}}' },
    { attributes: '{token:{primaryKey:true,field:"collision"},other:{field:"collision"}}' },
    { attributes: '{token:{primaryKey:true,...unknownOptions}}' },
    { attributes: '{token:{primaryKey:true},tenant:unknownDefinition}' },
    { attributes: '{token:{unique:"entry_key"},tenant:{unique:unknownUnique}}' },
    { attributes: '{token:{unique:"entry_key"},tenant:{}}', options: '{indexes:[{name:"entry_key",unique:true,fields:["tenant"]}]}' },
    { attributes: '{token:{primaryKey:true},token:{type:DataTypes.INTEGER}}' },
    { options: 'unknownOptions' }
  ]) assert.equal(link(await inspect(settings)).status, 'schema-unverified', JSON.stringify(settings));
});

test('null and conditional keys are distinct from intact unknown key values', async () => {
  const generated = await inspect({ source: 'const item=await Ticket.create({serial:"A"});res.json({item});' });
  assert.equal(link(generated).status, 'key-matched-candidate'); assert.equal(uses(generated)[0].fields[0].known, false);
  const nullable = await inspect({ attributes: '{token:{unique:true}}', source: 'const item=await Ticket.create({token:null});res.json({item});' });
  assert.notEqual(link(nullable).status, 'key-matched-candidate');
  const conditional = await inspect({ handler: 'if(unknownFlag)req.body.ticket=99;await Ticket.findByPk(req.body.ticket);' });
  assert.equal(link(conditional).status, 'conditional-key');
  const spread = await inspect({ handler: 'await Ticket.findOne({where:{token:req.body.ticket,...unknownWhere}});' });
  assert.equal(link(spread).status, 'unverified');
  const computed = await inspect({ handler: 'await Ticket.findOne({where:{token:req.body.ticket,[unknownKey]:99}});' });
  assert.equal(link(computed).status, 'unverified');
});

test('different declarations sharing a resource name cannot borrow key evidence', async () => {
  const report = await inspect({ extraModels: 'const otherDb=new Sequelize("unused2");const Other=otherDb.define("ticket",{token:{primaryKey:true}});',
    handler: 'await Other.findByPk(req.body.ticket);' });
  assert.equal(link(report).status, 'different-model');
  assert.notEqual(link(report).source.modelNodeId, link(report).modelNodeId);
  evidence(report);
});

test('collection members and instances whose key is changed remain unverified for subsequent identity links', async () => {
  const collection = await inspect({ source: 'const rows=await Ticket.findAll({});const item=rows.find(row=>row.token);res.json({item});' });
  assert.equal(link(collection).status, 'unverified');
  const changedSource = await inspect({ source: 'const item=await Ticket.create({token:41});item.token=99;res.json({item});' });
  assert.equal(link(changedSource).status, 'unverified');
  const conditionalChange = await inspect({ source: 'const item=await Ticket.create({token:41});if(unknownFlag)item.token=99;res.json({item});' });
  assert.equal(link(conditionalChange).status, 'unverified'); evidence(conditionalChange);
  const mixedChanges = await inspect({ ...compound,
    source: 'const row=await Ticket.create({token:41,tenant:7});const tenant=row.tenant;row.token=99;const token=row.token;res.json({item:{token,tenant}});' });
  assert.equal(link(mixedChanges).status, 'unverified');
  const changedReturn = await inspect({ source: 'const row=await Ticket.create({token:41});const item=await row.update({token:99});res.json({item});' });
  assert.equal(link(changedReturn).status, 'unverified');
  for (const change of ['row.token=99;await row.save();', 'await row.update({token:99});', 'await row.update(unknownPatch);', 'row[unknownKey]=99;']) {
    const report = await inspect({ handler: `const row=await Ticket.findByPk(req.body.ticket);${change}await row.destroy();` });
    assert.equal(uses(report).at(-1).objectLinks[0].status, 'unverified');
  }
});

test('declaration and shared evaluation budgets are explicit and do not endorse partial composite keys', async () => {
  const many = '{' + Array.from({ length: 34 }, (_, i) => `k${i}:{unique:true}`).join(',') + '}';
  const report = await inspect({ attributes: many, payload: '{ticket:result.item.k0}', handler: 'await Ticket.findOne({where:{k0:req.body.ticket}});' });
  assert.equal(schema(report).truncated, true); assert.equal(link(report).status, 'unverified');
  const wide = '{' + Array.from({ length: 17 }, (_, i) => `k${i}:{primaryKey:true}`).join(',') + '}';
  assert.equal(schema(await inspect({ attributes: wide })).truncated, true);
  const budget = await inspect({ attributes: '{token:{primaryKey:true},' + Array.from({ length: 30 }, (_, i) => `k${i}:{unique:true}`).join(',') + '}',
    source: Array.from({ length: 17 }, (_, i) => `const item${i}=await Ticket.create({token:${i}});`).join('') + 'res.json({' + Array.from({ length: 17 }, (_, i) => `item${i}`).join(',') + '});',
    payload: '{' + Array.from({ length: 17 }, (_, i) => `t${i}:result.item${i}.token`).join(',') + '}',
    handler: Array.from({ length: 32 }, () => 'await Ticket.findOne({where:{token:req.body.t0,' + Array.from({ length: 16 }, (_, i) => `extra${i}:req.body.t${i + 1}`).join(',') + '}});').join('') });
  assert.equal(transfer(budget).consumption.truncated, true);
  const step = budget.scenarios.flatMap(scene => scene.steps).find(step => step.id === transfer(budget).target.stepId);
  assert.equal(step.truncated, false, 'must reach the independent key budget without hitting the trace budget');
  assert.ok(step.notes.some(note => note.includes('对象键核验超过每步骤')));
  assert.ok(uses(budget).every(use => use.objectLinks.every(item => item.status !== 'key-matched-candidate')));
  evidence(budget);
});

const el = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(value => value != null && value !== false) });
const text = item => item && typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
const all = item => item && typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];

test('the reader explains composite evidence and navigates key declarations within the consuming step', async () => {
  const report = await inspect(compound), handoff = transfer(report), calls = [];
  const ui = { el, button: (label, onclick) => el('button', { onclick }, label), viewCode: (...args) => calls.push(args), viewStep: () => {} };
  const selected = { scenarioIds: [handoff.target.scenarioId], stepId: handoff.target.stepId };
  const tree = resultHandoffsView(report, selected, ui);
  assert.match(text(tree), /对象生命周期依据/); assert.match(text(tree), /完整键传递候选/);
  assert.match(text(tree), /创建 → 删除/); assert.match(text(tree), /数据库实例/);
  all(tree).find(item => item.tag === 'button' && text(item) === '查看键约束声明代码 · tenant').attrs.onclick();
  assert.deepEqual(calls[0], [handoff.target.scenarioId, handoff.target.stepId, link(report).keys[0].nodeIds[0]]);
  delete uses(report)[0].objectLinks;
  assert.match(text(resultHandoffsView(report, selected, ui)), /此快照未记录对象键约束核验/);
});
