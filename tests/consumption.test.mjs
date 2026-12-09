import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { resultHandoffsView } from '../apps/web/handoffs.js';

async function inspect({ source = "const item=await Assets.create({id:41,serial:req.body.serial});res.json({item,state:'ready'});",
  payload = '{assetId:result.item.id,state:result.state,tenant:unknownTenant}',
  handler = "await Assets.update({state:req.body.state},{where:{id:req.body.assetId,tenant:req.body.tenant}});",
  before = '', after = '', setup = '', connected = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-consumption-'));
  try {
    const files = {
      'console/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'console/src/views/assets/index.vue': `<template><button @click="apply">登记资产</button></template>
<script setup>import axios from 'axios';async function apply(){const result=(await axios.post('/issue',{})).data;const payload=${payload};${before}await axios.post('/apply',payload);${after}}</script>`,
      'service/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
      'service/app.js': `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');
const Assets=db.define('asset',{}),Other=db.define('audit',{});const app=express();${setup}
app.post('/issue',async(req,res)=>{${source}});
app.post('/apply',async(req,res)=>{${handler}res.json({ok:true});});`
    };
    for (const [name, content] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); }
    return await analyze({ projects: [path.join(root, 'console'), path.join(root, 'service')], connections: connected ? ['console=service'] : [] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-consumption-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const handoff = report => report.resultHandoffs.find(item => report.nodes.find(node => node.id === item.target.requestNodeId)?.meta.path === '/apply');
const fields = transfer => transfer.consumption.uses.flatMap(use => use.fields);
const consumed = (transfer, name, role) => fields(transfer).find(field => field.targetPath.join('.') === name && (!role || field.role === role));

function checkEvidence(report) {
  const steps = new Map(report.scenarios.flatMap(scene => scene.steps.map(step => [step.id, step])));
  const nodes = new Map(report.nodes.map(node => [node.id, node]));
  for (const transfer of report.resultHandoffs) {
    assert.equal(transfer.consumption.complete, false);
    for (const use of transfer.consumption.uses) {
      assert.ok(steps.get(transfer.target.stepId).nodeIds.includes(use.nodeId));
      assert.equal(nodes.get(use.nodeId).kind, 'storage');
      if (use.viaNodeId) assert.ok(steps.get(transfer.target.stepId).nodeIds.includes(use.viaNodeId));
      for (const field of use.fields) {
        assert.ok(transfer.fields.some(item => JSON.stringify([item.sourcePath, item.targetPath]) === JSON.stringify([field.sourcePath, field.targetPath])));
        if (field.sourceObject) assert.ok(steps.get(field.sourceObject.stepId)?.nodeIds.includes(field.sourceObject.nodeId));
        assert.ok(['unverified', 'different-resource', 'conflicting-constraints', 'same-resource-candidate'].includes(field.identity.status));
      }
    }
  }
}

test('received fields retain separate selector and write roles with actual object-operation evidence', async () => {
  const report = await inspect(), transfer = handoff(report), use = transfer.consumption.uses[0];
  assert.equal(use.resource, 'asset');
  assert.equal(use.operation, 'update');
  assert.deepEqual(consumed(transfer, 'assetId').storagePath, ['id']);
  assert.equal(consumed(transfer, 'assetId').identity.status, 'same-resource-candidate');
  assert.deepEqual(consumed(transfer, 'assetId').sourceObject.path, ['id']);
  assert.equal(consumed(transfer, 'state').role, 'write');
  assert.equal(consumed(transfer, 'state').identity.status, 'unverified');
  assert.ok(use.selectors.some(item => item.path[0] === 'tenant' && !item.known));
  assert.equal(transfer.consumption.truncated, false);
  checkEvidence(report);
});

test('server aliases and renamed helper arguments keep the request path and do not conflate equal payload fields', async () => {
  const report = await inspect({ payload: '{first:result.item.id,second:result.item.id}',
    setup: 'async function persist(key){await Assets.update({ready:true},{where:{uuid:key}});}',
    handler: 'const body=req.body;await persist(body.second);' });
  const transfer = handoff(report);
  assert.equal(consumed(transfer, 'first'), undefined);
  assert.deepEqual(consumed(transfer, 'second').storagePath, ['uuid']);
  checkEvidence(report);
});

test('overwriting a received identifier even with the same literal severs its consumption proof', async () => {
  for (const handler of [
    'req.body.assetId=41;await Assets.findOne({where:{id:req.body.assetId}});',
    'const same=41;await Assets.findOne({where:{id:same}});',
    'await Assets.findOne({where:{id:otherObject.assetId}});',
    'await Assets.findOne({where:{id:req.body.assetId+1}});'
  ]) assert.equal(handoff(await inspect({ handler })).consumption.uses.length, 0);
});

test('conditional identifier replacement stays a candidate and preserves the receiving guard', async () => {
  const report = await inspect({ handler: 'if(unknownFlag)req.body.assetId=99;if(allowed){await Assets.findOne({where:{id:req.body.assetId}});}' });
  const transfer = handoff(report), use = transfer.consumption.uses[0];
  assert.equal(consumed(transfer, 'assetId').conditional, true);
  assert.equal(consumed(transfer, 'assetId').known, false);
  assert.ok(use.conditions.includes('allowed'));
  assert.equal(consumed(transfer, 'assetId').identity.status, 'same-resource-candidate');
});

test('unknown identifiers and unproven keys never become a verified database identity', async () => {
  const report = await inspect({ source: 'const item=await Assets.create({serial:req.body.serial});res.json({item});', handler: 'await Assets.findByPk(req.body.assetId);' });
  const field = consumed(handoff(report), 'assetId');
  assert.equal(field.known, false);
  assert.deepEqual(field.storagePath, ['<primary-key>']);
  assert.match(field.identity.detail, /尚未核验/);
  const literal = handoff(await inspect({ source: 'res.json({item:{id:41}});', handler: 'await Assets.findByPk(req.body.assetId);' }));
  assert.equal(consumed(literal, 'assetId').identity.status, 'unverified');
});

test('primary-key summaries do not materialize a where property on an unknown scalar reused by a later query', async () => {
  const report = await inspect({ payload: '{assetId:unrelatedId,state:result.state}',
    handler: 'await Assets.findByPk(req.body.assetId);await Assets.update({state:req.body.state},{where:{id:req.body.assetId}});' });
  const uses = handoff(report).consumption.uses;
  assert.equal(uses.length, 1);
  assert.deepEqual(uses[0].selectors.map(selector => selector.path), [['id']]);
});

test('a scalar returned from a queried row preserves its source operation without assuming a key by name', async () => {
  const report = await inspect({ source: 'const row=await Assets.findOne({where:{serial:req.body.serial}});res.json({item:{id:row.serial}});',
    handler: 'await Assets.findOne({where:{serial:req.body.assetId}});' });
  const field = consumed(handoff(report), 'assetId');
  assert.equal(field.sourceObject.operation, 'findOne');
  assert.deepEqual(field.sourceObject.path, ['serial']);
  assert.equal(field.identity.status, 'same-resource-candidate');
  assert.match(field.identity.detail, /唯一性/);
  checkEvidence(report);
});

test('different resources and conflicting known selectors are explicitly kept out of an object lifecycle', async () => {
  const different = handoff(await inspect({ handler: 'await Other.findOne({where:{id:req.body.assetId}});' }));
  assert.equal(consumed(different, 'assetId').identity.status, 'different-resource');
  const conflict = handoff(await inspect({ handler: 'await Assets.update({previousId:req.body.assetId},{where:{id:99}});' }));
  assert.equal(consumed(conflict, 'assetId').role, 'write');
  assert.equal(consumed(conflict, 'assetId').identity.status, 'conflicting-constraints');
  const same = handoff(await inspect({ handler: 'await Assets.update({previousId:req.body.assetId},{where:{id:41}});' }));
  assert.equal(consumed(same, 'assetId').identity.status, 'unverified', 'equal constants do not prove the same object');
});

test('query followed by instance update and deletion preserves the prior selector and exact query occurrence', async () => {
  const report = await inspect({ handler: 'const row=await Assets.findByPk(req.body.assetId);await row.update({state:req.body.state});await row.destroy();' });
  const transfer = handoff(report), uses = transfer.consumption.uses;
  assert.deepEqual(uses.map(use => use.operation), ['findByPk', 'update', 'destroy']);
  assert.ok(uses.slice(1).every(use => use.viaNodeId === uses[0].nodeId && use.fields.some(field => field.role === 'receiver')));
  assert.ok(uses[1].fields.some(field => field.role === 'write' && field.targetPath[0] === 'state'));
  checkEvidence(report);
});

test('query results are not claimed to retain their selector across HTTP serialization', async () => {
  const report = await inspect({ source: 'const item=await Assets.findByPk(41);res.json({item});', payload: '{item:result.item,assetId:result.item.id}', handler: 'await req.body.item.update({state:true});' });
  assert.equal(handoff(report).consumption.uses.length, 0);
});

test('two requests consuming the same result retain independent server changes and invocation uses', async () => {
  const report = await inspect({ handler: 'await Assets.findOne({where:{id:req.body.assetId}});req.body.assetId=99;', after: "await axios.post('/apply',payload);" });
  const transfers = report.resultHandoffs.filter(item => item.target.requestNumber > 1);
  assert.equal(transfers.length, 2);
  assert.notEqual(transfers[0].target.requestNumber, transfers[1].target.requestNumber);
  assert.ok(transfers.every(transfer => consumed(transfer, 'assetId').value === '41'));
  assert.notEqual(transfers[0].consumption.uses[0].frameId, transfers[1].consumption.uses[0].frameId);
  checkEvidence(report);
});

test('server-cached input used by a later request does not borrow the earlier receiving invocation', async () => {
  const report = await inspect({ setup: 'let previous;', handler: 'if(previous)await Assets.findByPk(previous);previous=req.body.assetId;',
    after: "await axios.post('/apply',{assetId:99});" });
  assert.equal(handoff(report).consumption.uses.length, 0);
});

test('read, create and delete map fields according to their actual argument roles', async () => {
  for (const [handler, operation, role] of [
    ['await Assets.findAll({where:{serial:req.body.assetId}});', 'findAll', 'selector'],
    ['await Other.create({asset:req.body.assetId});', 'create', 'write'],
    ['await Assets.destroy({where:{id:req.body.assetId}});', 'destroy', 'selector'],
    ['const row=await Assets.findOne({where:{id:req.body.assetId}});row.state=req.body.state;await row.save();', 'save', 'write']
  ]) {
    const report = await inspect({ handler }), use = handoff(report).consumption.uses.find(use => use.operation === operation);
    assert.ok(use?.fields.some(field => field.role === role));
    checkEvidence(report);
  }
});

test('unsupported receiver use and absent HTTP connection never infer consumption from a shared resource', async () => {
  assert.equal(handoff(await inspect({ handler: 'await Assets.findAll({});console.log(req.body.assetId);' })).consumption.uses.length, 0);
  assert.equal((await inspect({ connected: false })).resultHandoffs.length, 0);
});

test('operation and field budgets mark consumption partial without inventing omitted uses', async () => {
  const report = await inspect({ handler: Array.from({ length: 35 }, () => 'await Assets.findByPk(req.body.assetId);').join('') });
  const transfer = handoff(report);
  assert.equal(transfer.consumption.uses.length, 32);
  assert.equal(transfer.consumption.truncated, true);
  assert.equal(transfer.truncated, true);
  const many = await inspect({ handler: `await Assets.findOne({where:{${Array.from({ length: 45 }, (_, i) => `p${i}:req.body.assetId`).join(',')}}});` });
  assert.equal(handoff(many).consumption.uses[0].fields.length, 40);
  assert.equal(handoff(many).consumption.truncated, true);
  checkEvidence(many);
});

const el = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) });
const all = item => item && typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
const text = item => item && typeof item === 'object' ? item.children.map(text).join(' ') : String(item);

test('the consumption reader keeps code navigation in the consuming context, with limits and legacy unknowns', async () => {
  const report = await inspect({ handler: 'const row=await Assets.findByPk(req.body.assetId);await row.update({state:req.body.state});' });
  const transfer = handoff(report), navigations = [], limits = {};
  const ui = { el, button: (label, onclick) => el('button', { onclick }, label), viewCode: (...args) => navigations.push(args), viewStep: () => {},
    limit: (key, count) => limits[key] || count, more: (key, total, count) => total > (limits[key] || count) ? el('button', { onclick: () => limits[key] = total }, '展开用途') : null };
  const select = { scenarioIds: [transfer.target.scenarioId], stepId: transfer.target.stepId };
  const tree = resultHandoffsView(report, select, ui);
  assert.match(text(tree), /接收端怎样使用这些字段/);
  assert.match(text(tree), /用于筛选对象/);
  assert.match(text(tree), /作为写入内容/);
  assert.match(text(tree), /尚未核验/);
  all(tree).find(node => node.tag === 'button' && text(node) === '查看前序对象查询代码').attrs.onclick();
  all(tree).find(node => node.tag === 'button' && text(node) === '查看接收端数据操作代码').attrs.onclick();
  assert.deepEqual(navigations, Array(2).fill([transfer.target.scenarioId, transfer.target.stepId, transfer.consumption.uses[0].nodeId]));
  all(tree).find(node => node.tag === 'button' && text(node) === '查看来源对象代码').attrs.onclick();
  const source = consumed(transfer, 'assetId').sourceObject;
  assert.deepEqual(navigations[2], [transfer.source.scenarioId, source.stepId, source.nodeId]);
  transfer.consumption.uses = Array.from({ length: 5 }, (_, i) => ({ ...transfer.consumption.uses[0], resource: `<img src=x>${i}` }));
  const paged = resultHandoffsView(report, select, ui);
  assert.doesNotMatch(text(paged), /<img src=x>4/);
  all(paged).find(node => node.tag === 'button' && text(node) === '展开用途').attrs.onclick();
  const expanded = resultHandoffsView(report, select, ui);
  assert.match(text(expanded), /<img src=x>4/);
  assert.ok(!all(expanded).some(node => node.tag === 'img'));
  transfer.consumption.truncated = true;
  assert.match(text(resultHandoffsView(report, select, ui)), /消费依据未完整展开/);
  delete transfer.consumption;
  assert.match(text(resultHandoffsView(report, select, ui)), /此快照未记录/);
});
