import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { describeOutcomes, OUTCOME_BUDGET } from '../packages/analyzer/outcomes.mjs';
import { businessOutcomes } from '../apps/web/outcomes.js';

async function service(source) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-outcomes-'));
  try {
    await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"express":"4","sequelize":"6"}}');
    await fs.writeFile(path.join(root, 'app.js'), `const express=require('express');const {Sequelize}=require('sequelize');const db=new Sequelize('unused');const Record=db.define('shipment',{});const app=express();\n${source}`);
    return await analyze({ projects: [root], connections: [] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-outcomes-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const route = (report, url) => report.scenarios.find(scene => scene.title === `POST ${url}`).steps[0];
const terminal = (step, result) => step.business.items.find(item => item.id === result.terminalItemId);
const actions = (step, result) => result.itemIds.map(id => step.business.items.find(item => item.id === id));

test('shipment result branches retain refusal, accepted work, successful response and errors with their own evidence', async () => {
  const report = await service(`app.post('/dispatch',async(input,output)=>{
    if(!input.body.address)return output.status(422).json({reason:'address required'});
    if(input.body.deferred){await Record.create({state:'queued'});setTimeout(()=>Record.update({state:'sent'}),100);return output.status(202).json({state:'queued'});}
    try{await Record.create({state:'sent'});return output.status(201).json({state:'sent'});}
    catch(error){return output.status(503).json({reason:'unavailable'});}
  });`);
  const step = route(report, '/dispatch'), results = step.business.paths;
  assert.ok(results.some(item => item.outcome === 'rejected' && terminal(step, item).status === 422));
  assert.ok(results.some(item => item.outcome === 'waiting' && terminal(step, item).status === 202));
  assert.ok(results.some(item => item.outcome === 'waiting' && terminal(step, item).kind === 'wait'));
  assert.ok(results.some(item => item.outcome === 'success' && terminal(step, item).status === 201));
  assert.ok(results.some(item => item.outcome === 'exception' && terminal(step, item).status === 503));
  const rejected = results.find(item => terminal(step, item).status === 422);
  assert.ok(rejected.conditions.includes('!input.body.address'));
  assert.ok(!actions(step, rejected).some(item => item.kind === 'write'));
  const accepted = results.find(item => terminal(step, item).status === 202);
  assert.ok(actions(step, accepted).some(item => item.kind === 'write' && item.values.some(value => value.value === '"queued"')));
  assert.ok(!actions(step, accepted).some(item => item.kind === 'write' && item.values.some(value => value.value === '"sent"')));
  const nodes = new Set(report.nodes.map(node => node.id));
  assert.ok(results.every(item => item.nodeIds.length && item.nodeIds.every(id => nodes.has(id)) && terminal(step, item)));
  assert.equal(step.business.pathCoverage.complete, false);
});

test('conditional early returns and object snapshots keep caller results unknown instead of using only the fallthrough return', async () => {
  const report = await service(`
    function mode(flag){if(flag)return 'queued';return 'sent';}
    function state(flag){const value={state:'sent'};if(flag){value.state='queued';return value;}return value;}
    function nested(a,b){if(a){if(b)return 'queued';}return 'sent';}
    app.post('/literal',(req,res)=>res.json({mode:mode(req.body.flag)}));
    app.post('/object',(req,res)=>res.json(state(req.body.flag)));
    app.post('/nested',(req,res)=>res.json({mode:nested(req.body.a,req.body.b)}));
  `);
  for (const url of ['/literal', '/object', '/nested']) {
    const item = route(report, url).business.items.find(item => item.kind === 'response');
    assert.equal(item.values[0].value, '取决于分支', url);
  }
  const step = route(report, '/nested');
  const fallthrough = step.business.items.find(item => item.kind === 'return' && item.detail === '"sent"');
  assert.ok(fallthrough.conditions.some(condition => condition.includes('b') && condition.includes('!(a)')), 'partial nested return guards must reach the later return');
});

test('implicit undefined remains a possible helper return, and helper return is not whole-scenario success', async () => {
  const report = await service(`function maybe(flag){if(flag)return 7;}
    app.post('/maybe',(req,res)=>{const value=maybe(req.body.flag);Record.create({value});res.json({value});});`);
  const step = route(report, '/maybe'), response = step.business.items.find(item => item.kind === 'response');
  assert.equal(response.values[0].value, '取决于分支');
  const helper = step.business.paths.find(item => terminal(step, item).kind === 'return');
  assert.equal(helper.outcome, 'returned');
  assert.ok(step.business.items.some(item => item.kind === 'write'));
  assert.ok(!actions(step, helper).some(item => item.kind === 'write'));
});

test('finally replaces a function return and conditional finally retains both values', async () => {
  const report = await service(`function replace(){try{return 1;}finally{return 2;}}
    function maybe(flag){try{return 1;}finally{if(flag)return 2;}}
    app.post('/replace',(req,res)=>res.json({value:replace()}));
    app.post('/conditional',(req,res)=>res.json({value:maybe(req.body.flag)}));`);
  const step = route(report, '/replace');
  assert.equal(step.business.items.find(item => item.kind === 'response').values[0].value, '2');
  assert.ok(!step.business.paths.some(item => terminal(step, item).detail === '1'));
  assert.equal(route(report, '/conditional').business.items.find(item => item.kind === 'response').values[0].value, '取决于分支');
  const mutation = await service(`function mutate(){const value={state:'before'};try{return value;}finally{value.state='after';}}app.post('/mutate',(req,res)=>res.json(mutate()));`);
  const unknown = route(mutation, '/mutate');
  assert.ok(unknown.notes.some(note => note.includes('finally') && note.includes('未知')));
  assert.ok(!unknown.business.items.find(item => item.kind === 'response').values.some(value => value.value === '"before"'));
});

test('a definite helper throw stops subsequent writes and a caught throw can recover', async () => {
  const report = await service(`function fail(){throw new Error('offline');}
    app.post('/fail',(req,res)=>{fail();Record.create({state:'wrong'});res.json({done:true});});
    app.post('/recover',(req,res)=>{try{fail();Record.create({state:'wrong'});}catch(error){res.status(200).json({recovered:true});}});`);
  const failure = route(report, '/fail');
  assert.ok(failure.business.paths.some(item => item.outcome === 'exception'));
  assert.ok(!failure.business.items.some(item => ['write', 'response'].includes(item.kind)));
  assert.equal(failure.truncated, false);
  const recovery = route(report, '/recover');
  assert.ok(!recovery.business.items.some(item => item.kind === 'write'));
  assert.ok(recovery.business.paths.some(item => item.outcome === 'success' && item.conditions.some(value => value.includes('异常分支'))));
});

test('same helper called twice has separate result scopes and never borrows effects from the other call', async () => {
  const report = await service(`function store(state){Record.create({state});return state;}
    app.post('/twice',(req,res)=>{store('first');store('second');res.end();});`);
  const step = route(report, '/twice'), first = step.business.paths.find(item => terminal(step, item).detail === '"first"'), second = step.business.paths.find(item => terminal(step, item).detail === '"second"');
  assert.notEqual(terminal(step, first).frameId, terminal(step, second).frameId);
  assert.deepEqual(actions(step, second).filter(item => item.kind === 'write').map(item => item.values[0].value), ['"second"']);
});

test('an unawaited async rejection does not synchronously stop its caller, while await does', async () => {
  const report = await service(`async function fail(){throw new Error('offline');}
    app.post('/unawaited',(req,res)=>{fail();Record.create({state:'continued'});res.json({done:true});});
    app.post('/awaited',async(req,res)=>{await fail();Record.create({state:'wrong'});res.json({done:true});});`);
  assert.ok(route(report, '/unawaited').business.items.some(item => item.kind === 'write'));
  assert.ok(!route(report, '/awaited').business.items.some(item => ['write', 'response'].includes(item.kind)));
});

test('unknown response status stays unknown; sendStatus/end retain actual status and raw writes are not success', async () => {
  const report = await service(`
    app.post('/unknown',(req,res)=>res.status(req.body.status).json({ok:true}));
    app.post('/denied',(req,res)=>res.sendStatus(403));
    app.post('/empty',(req,res)=>res.status(204).end());
    app.post('/write',(req,res)=>{Record.create({state:'stored'});});
    app.post('/redirect',(req,res)=>res.status(302).end());`);
  assert.equal(route(report, '/unknown').business.paths[0].outcome, 'unknown');
  assert.equal(route(report, '/denied').business.paths[0].outcome, 'rejected');
  assert.equal(route(report, '/empty').business.paths[0].outcome, 'success');
  assert.equal(route(report, '/redirect').business.paths[0].outcome, 'unknown');
  assert.equal(route(report, '/write').business.paths.length, 0);
  const direct = await service("app.post('/direct',(req,res)=>{res.statusCode=403;res.end();});");
  assert.equal(route(direct, '/direct').business.paths[0].outcome, 'rejected');
});

test('branch projection budgets label partial evidence without inventing unobserved outcomes', () => {
  const item = (n, outcome) => ({ id: `i${n}`, order: n, kind: outcome ? 'response' : 'write', outcome, frameId: 'call:1', framePath: ['call:1'], label: 'result', nodeIds: [`n${n}`], conditions: [] });
  const many = describeOutcomes(Array.from({ length: 60 }, (_, n) => item(n, 'success')));
  assert.equal(many.paths.length, OUTCOME_BUDGET.paths); assert.equal(many.pathCoverage.truncated, true);
  const effects = describeOutcomes([...Array.from({ length: 100 }, (_, n) => item(n)), item(101, 'rejected')]);
  assert.equal(effects.paths[0].itemIds.length, OUTCOME_BUDGET.itemsPerPath); assert.equal(effects.paths[0].truncated, true);
  const checks = describeOutcomes([...Array.from({ length: 17000 }, (_, n) => item(n, n < 1 ? 'success' : undefined))]);
  assert.equal(checks.pathCoverage.checks, OUTCOME_BUDGET.checks); assert.equal(checks.pathCoverage.truncated, true);
});

test('a candidate HTTP call retains both source outcomes but only the fulfilled payload reaches normal continuation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-outcomes-'));
  try {
    const files = {
      'portal/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'portal/src/views/shipment/index.vue': `<template><button @click="send">发运</button><span>{{state}}</span></template><script setup>import {ref} from 'vue';import axios from 'axios';const state=ref();async function send(){const response=(await axios.post('/dispatch',payload)).data;state.value=response.state;}</script>`,
      'service/package.json': '{"dependencies":{"express":"4"}}',
      'service/app.js': `const express=require('express');const app=express();app.post('/dispatch',(req,res)=>{if(req.body.blocked)return res.status(403).json({state:'denied'});return res.json({state:'sent'});});`
    };
    for (const [name, value] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, value); }
    const report = await analyze({ projects: [path.join(root, 'portal'), path.join(root, 'service')], connections: ['portal=service'] });
    const step = report.scenarios.find(scene => scene.kind === 'interaction').steps.find(step => step.label === '发运');
    const assignment = report.nodes.find(node => node.meta.target === 'state.value');
    assert.equal(step.trace.find(trace => trace.nodeId === assignment.id).value, '"sent"');
    assert.ok(step.business.paths.some(item => item.outcome === 'rejected' && item.resolution === 'candidate'));
    assert.ok(step.business.paths.some(item => item.outcome === 'success' && item.resolution === 'candidate'));
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-outcomes-'));
    await fs.rm(root, { recursive: true, force: true });
  }
});

function element(tag, attrs = {}, ...children) { return { tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false) }; }
const all = item => typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
const text = item => typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
test('result reader paginates, keeps condition text inert, navigates exact evidence and distinguishes legacy/partial/empty data', () => {
  const navigations = [], limits = {};
  const ui = { el: element, button: (label, onclick) => element('button', { onclick }, label), badge: label => element('span', {}, label), itemView: item => element('div', {}, item.label), viewCode: id => navigations.push(id), scopeLabel: () => 'handler', limit: (key, initial) => limits[key] || initial,
    more: (key, total, count) => total > (limits[key] || count) ? element('button', { onclick: () => limits[key] = total }, '展开更多') : null };
  const items = Array.from({ length: 5 }, (_, i) => ({ id: `i${i}`, label: `返回 ${i}`, detail: `body ${i}`, kind: 'response', nodeIds: [`n${i}`], conditions: ['<img src=x onerror=alert(1)>'] }));
  const step = { id: 'step', business: { items, paths: items.map(item => ({ id: `path:${item.id}`, label: item.label, outcome: 'rejected', terminalItemId: item.id, nodeIds: item.nodeIds, conditions: item.conditions, itemIds: [], resolution: 'candidate' })), pathCoverage: { truncated: true } } };
  let tree = businessOutcomes(step, ui);
  assert.match(text(tree), /部分展开/); assert.match(text(tree), /经候选端点/); assert.match(text(tree), /<img src=x/);
  assert.ok(!all(tree).some(node => node.tag === 'img'));
  assert.doesNotMatch(text(tree), /返回 4/);
  all(tree).find(node => node.tag === 'button' && text(node) === '展开更多').attrs.onclick();
  tree = businessOutcomes(step, ui);
  assert.match(text(tree), /返回 4/);
  all(tree).filter(node => node.tag === 'button' && text(node) === '查看此结果的代码 →').at(-1).attrs.onclick();
  assert.deepEqual(navigations, ['n4']);
  assert.match(text(businessOutcomes({ business: { items: [] } }, ui)), /历史报告没有/);
  assert.match(text(businessOutcomes({ business: { items: [], paths: [] } }, ui)), /未识别到明确/);
});
