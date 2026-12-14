import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { ASYNC_BUDGET } from '../packages/analyzer/async-flow.mjs';
import { asyncFlowView } from '../apps/web/async-flow.js';

async function inspect(flow, { handler = "if(req.body.denied)return res.status(409).json({reason:'occupied'});res.status(201).json({ticket:71});", setup = '', extra = '', template = '<button @click="run">预订场地</button><span>{{state}}</span>' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-async-'));
  try {
    const files = {
      'ui/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'ui/src/views/booking/index.vue': `<template>${template}</template><script setup>import {ref} from 'vue';import axios from 'axios';const state=ref('idle');${setup}async function run(){${flow}}</script>`,
      'api/package.json': '{"dependencies":{"express":"4"}}',
      'api/app.js': `const express=require('express');const app=express();app.post('/reserve',(req,res)=>{${handler}});app.post('/follow',(req,res)=>res.json({done:true}));${extra}\nthrow new Error('MUST NOT EXECUTE INPUT');`
    };
    for (const [name, source] of Object.entries(files)) { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, source); }
    const report = await analyze({ projects: [path.join(root, 'ui'), path.join(root, 'api')], connections: ['ui=api'] });
    const scene = report.scenarios.find(scene => scene.kind === 'interaction'), step = scene.steps.find(step => step.label === '预订场地');
    assert.equal(step.truncated, false, step.notes.join('\n'));
    return { report, scene, step, calls: step.asyncFlow.calls, assignments: step.trace.filter(row => report.nodes.find(node => node.id === row.nodeId)?.meta.target === 'state.value') };
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-async-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}
const values = result => result.assignments.map(item => item.value);
const source = (result, row) => result.report.nodes.find(node => node.id === row.nodeId)?.detail;

test('await separates Axios rejection from normal continuation and preserves the actual catch payload', async () => {
  const result = await inspect("try{const r=await axios.post('/reserve',{denied:flag});state.value=r.data.ticket;}catch(error){state.value=error.response.data.reason;}");
  assert.deepEqual(values(result), ['71', '"occupied"']);
  const [call] = result.calls, rejected = call.results.find(item => item.settlement === 'rejected'), fulfilled = call.results.find(item => item.settlement === 'fulfilled');
  assert.equal(call.policy, 'axios-default');
  assert.equal(rejected.status, 409); assert.equal(fulfilled.status, 201);
  assert.equal('clientResults' in rejected, false);
  assert.ok(rejected.observers.some(item => item.mode === 'catch'));
  assert.ok(rejected.continuations.some(row => source(result, row)?.includes('error.response.data.reason')));
  assert.ok(!rejected.continuations.some(row => source(result, row)?.includes('state.value=r.data.ticket')));
  assert.ok(!fulfilled.continuations.some(row => source(result, row)?.includes('state.value=error.response')));
  assert.ok(result.assignments[0].conditions.some(value => value.includes('正常返回后继续')));
});

test('definite rejection skips normal work; unawaited requests do not enter a synchronous catch or expose response fields', async () => {
  const awaited = await inspect("try{await axios.post('/reserve',{denied:true});state.value='wrong';}catch(e){state.value=e.response.status;}");
  assert.deepEqual(values(awaited), ['409']);
  const detached = await inspect("try{const promise=axios.post('/reserve',{denied:true});state.value=promise.data;state.value='continued';}catch(e){state.value='wrong';}");
  assert.ok(!values(detached).includes('"wrong"'));
  assert.ok(values(detached).includes('"continued"'));
  assert.ok(!detached.report.resultHandoffs.length);
  assert.deepEqual(detached.calls[0].results[0].observers, []);
  assert.deepEqual(detached.calls[0].results[0].continuations, []);
});

test('then, catch recovery and finally preserve settlement semantics', async () => {
  const result = await inspect("const value=await axios.post('/reserve',{denied:true}).then(r=>{state.value='wrong';return r.data;}).catch(e=>{state.value=e.response.status;return 'recovered';}).finally(()=>{state.value='cleanup';});state.value=value;");
  assert.deepEqual(values(result), ['409', '"cleanup"', '"recovered"']);
  assert.ok(result.calls[0].results[0].observers.some(row => row.mode === 'finally'));
  const overridden = await inspect("try{await axios.post('/reserve',{}).finally(()=>{throw 'cleanup failure';});state.value='wrong';}catch(e){state.value=e;}");
  assert.deepEqual(values(overridden), ['"cleanup failure"']);
});

test('unawaited callbacks and async helpers cannot set definite state for the next synchronous statement', async () => {
  for (const flow of ["axios.post('/reserve',{}).then(()=>{state.value='late';});state.value=state.value;", "helper();state.value=state.value;"]) {
    const result = await inspect(flow, { setup: "async function helper(){await axios.post('/reserve',{});state.value='late';}" });
    assert.equal(values(result).at(-1), '取决于分支');
  }
  const unknown = await inspect("const r=await axios.post('/reserve',{}).then(unknownHandler);state.value=r.data.ticket;");
  assert.notEqual(values(unknown).at(-1), '71');
  assert.ok(unknown.step.notes.some(note => note.includes('回调绑定未解析')));
});

test('async form opening preserves synchronous setup and keeps delayed opening conditional without inventing a rejected opener', async () => {
  const template = '<button @click="run">预订场地</button><el-dialog v-model="visible"><button @click="submit">确认预订</button></el-dialog>';
  for (const [body, expected] of [
    ["visible.value=true;await axios.post('/reserve',{});", 'available'],
    ["await axios.post('/reserve',{});visible.value=true;", 'unknown'],
    ["await axios.post('/reserve',{denied:true});visible.value=true;", undefined]
  ]) {
    const result = await inspect('open();', { template, setup: `const visible=ref(false);async function open(){${body}}function submit(){state.value='submitted';}` });
    const step = result.scene.steps.find(step => step.label === '确认预订');
    assert.equal(step?.availability.status, expected);
    if (step) assert.ok(step.availability.checks.some(check => check.kind === 'container-open'));
  }
});

test('a rejection handler paired with then does not catch exceptions thrown by its success callback', async () => {
  const result = await inspect("try{await axios.post('/reserve',{}).then(()=>{throw 'callback failed';},()=>{state.value='wrong';});}catch(e){state.value=e;}");
  assert.deepEqual(values(result), ['"callback failed"']);
});

test('an async wrapper adopts a returned request and return-await catches it only inside the waiting scope', async () => {
  const result = await inspect("try{await wrapper();state.value='wrong';}catch(e){state.value=e.response.status;}", {
    setup: "async function wrapper(){return axios.post('/reserve',{denied:true});}"
  });
  assert.deepEqual(values(result), ['409']);
  assert.ok(result.calls[0].results[0].continuations.some(row => source(result, row)?.includes('state.value=e.response.status')));
  const caught = await inspect('state.value=await wrapper();', { setup: "async function wrapper(){try{return await axios.post('/reserve',{denied:true});}catch(e){return e.response.status;}}" });
  assert.deepEqual(values(caught), ['409']);
  const passed = await inspect("try{await wrapper();}catch(e){state.value=e.response.status;}", { setup: "async function wrapper(){try{return axios.post('/reserve',{denied:true});}catch(e){state.value='wrong';}}" });
  assert.deepEqual(values(passed), ['409']);
});

test('caught exceptions can rethrow and finally cannot swallow an uncaught rejection', async () => {
  const result = await inspect("try{try{await axios.post('/reserve',{denied:true});}catch(e){throw e;}finally{state.value='cleanup';}state.value='wrong';}catch(e){state.value=e.response.status;}");
  assert.deepEqual(values(result), ['"cleanup"', '409']);
});

test('repeated calls and request branches never borrow another call result', async () => {
  const result = await inspect("try{await axios.post('/reserve',{denied:true});}catch(e){state.value=e.response.status;}const r=await axios.post('/reserve',{denied:false});state.value=r.data.ticket;");
  assert.deepEqual(values(result), ['409', '71']);
  assert.notEqual(result.calls[0].id, result.calls[1].id);
  assert.ok(!result.calls[0].results[0].continuations.some(row => source(result, row)?.includes('state.value=r.data.ticket')));
});

test('unknown status and custom status/interceptor policies retain both possibilities and label uncertainty', async () => {
  for (const options of [
    { handler: "res.status(req.body.status).json({ticket:71});" },
    { handler: "res.status(302).json({location:'/other'});" },
    { setup: 'axios.defaults.validateStatus = status => true;' }
  ]) {
    const result = await inspect("try{await axios.post('/reserve',{denied:true});state.value='continued';}catch(e){state.value='caught';}", options);
    assert.deepEqual(values(result), ['"continued"', '"caught"']);
    assert.deepEqual(new Set(result.calls[0].results.map(row => row.settlement)), new Set(['fulfilled', 'rejected']));
    if (options.setup) assert.equal(result.calls[0].policy, 'unknown');
  }
  const intercepted = await inspect("try{await axios.post('/reserve',{denied:true});state.value='continued';}catch(e){state.value='caught';}", {
    setup: 'axios.interceptors.response.use(value=>value);'
  });
  assert.deepEqual(values(intercepted), ['"caught"']);
  assert.equal(intercepted.calls[0].policy, 'axios-default');
});

test('one response interceptor transforms the awaited result and exposes its registration and handler facts', async () => {
  const result = await inspect('const response=await axios.post(\'/reserve\',{});state.value=response.ticket;', {
    setup: 'axios.interceptors.response.use(response=>response.data);',
    handler: 'res.status(201).json({ticket:71});'
  });
  assert.deepEqual(values(result), ['71']);
  const call = result.calls[0];
  assert.equal(call.clientProcessing.status, 'modeled');
  assert.deepEqual(call.clientProcessing.registrations.map(item => item.registrationOrder), [1]);
  assert.equal(call.clientProcessing.registrations[0].fulfilledNodeId != null, true);
  assert.equal(call.results[0].clientResults[0].settlement, 'fulfilled');
  assert.match(call.results[0].clientResults[0].value, /ticket: 71/);
});

test('a source-defined business error code can reject the response and reach the actual caller catch', async () => {
  const result = await inspect("try{const response=await axios.post('/reserve',{});state.value=response.ticket;}catch(error){state.value=error.reason;}", {
    setup: 'axios.interceptors.response.use(response=>{if(response.data.code===409)return Promise.reject(response.data);return response.data.data;});',
    handler: "res.status(200).json({code:409,reason:'occupied',data:{ticket:71}});"
  });
  assert.deepEqual(values(result), ['\"occupied\"']);
  const call = result.calls[0];
  assert.equal(call.results[0].settlement, 'fulfilled');
  assert.equal(call.results[0].clientResults[0].settlement, 'rejected');
  assert.ok(call.results[0].continuations.some(row => source(result, row)?.includes('state.value=error.reason')));
  assert.ok(!call.results[0].continuations.some(row => source(result, row)?.includes('state.value=response.ticket')));
});

test('a response interceptor throw becomes a caller rejection without inventing a fulfilled result', async () => {
  const result = await inspect("try{const response=await axios.post('/reserve',{});state.value=response.ticket;}catch(error){state.value=error.reason;}", {
    setup: 'axios.interceptors.response.use(response=>{if(response.data.code===409)throw response.data;return response.data.data;});',
    handler: "res.status(200).json({code:409,reason:'occupied',data:{ticket:71}});"
  });
  assert.deepEqual(values(result), ['"occupied"']);
  assert.equal(result.calls[0].results[0].clientResults[0].settlement, 'rejected');
});

test('multiple response interceptors remain unknown instead of assuming their execution order', async () => {
  const result = await inspect("const response=await axios.post('/reserve',{});state.value=response.ticket;", {
    setup: 'axios.interceptors.response.use(response=>response.data);axios.interceptors.response.use(data=>data.ticket);',
    handler: 'res.status(201).json({ticket:71});'
  });
  const call = result.calls[0];
  assert.equal(call.clientProcessing.status, 'unknown');
  assert.ok(call.clientProcessing.reasons.some(reason => reason.includes('执行顺序尚未核验')));
  assert.deepEqual(call.clientProcessing.registrations.map(item => item.registrationOrder), [1, 2]);
  assert.notDeepEqual(values(result), ['71']);
});

test('HTTP 202 continues the caller but remains a pending business outcome', async () => {
  const result = await inspect("await axios.post('/reserve',{});state.value='accepted';", { handler: 'res.status(202).json({queued:true});' });
  assert.deepEqual(values(result), ['"accepted"']);
  assert.equal(result.calls[0].results[0].settlement, 'fulfilled');
  assert.ok(result.step.business.paths.some(item => item.outcome === 'waiting'));
});

test('unknown response wrappers retain both nullish alternatives and conditional field provenance', async () => {
  const result = await inspect("const r=await axios.post('/reserve',{});const data=r.data??r;await axios.post('/follow',{ticket:data.ticket});", {
    setup: 'axios.interceptors.response.use(value=>value);axios.interceptors.response.use(value=>value);'
  });
  const transfers = result.report.resultHandoffs.filter(item => item.target.stepId === result.step.id);
  assert.ok(transfers.some(item => item.fields.some(field => field.sourcePath.join('.') === 'ticket' && field.targetPath.join('.') === 'ticket' && field.conditional && !field.known)));
});

test('failure response fields reach a later request only through actual error handling', async () => {
  const result = await inspect("try{const r=await axios.post('/reserve',{denied:true});await axios.post('/follow',{reason:r.data.reason});}catch(e){await axios.post('/follow',{reason:e.response.data.reason});}");
  const handoffs = result.report.resultHandoffs.filter(item => item.target.stepId === result.step.id);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].source.status, 409);
  assert.deepEqual(handoffs[0].fields[0].sourcePath, ['reason']);
  assert.ok(handoffs[0].target.conditions.some(condition => condition.includes('拒绝')));
});

test('missing endpoint responses and async budgets remain explicitly incomplete', async () => {
  const empty = await inspect("try{await axios.post('/missing',{});state.value='possible';}catch(e){state.value='unknown failure';}");
  assert.deepEqual(values(empty), ['"possible"', '"unknown failure"']);
  assert.equal(empty.calls[0].policy, 'unknown');
  assert.deepEqual(empty.calls[0].results, []);
  const result = await inspect(Array.from({ length: 70 }, () => "await axios.post('/reserve',{});").join(''));
  assert.equal(result.calls.length, ASYNC_BUDGET.calls);
  assert.equal(result.step.asyncFlow.coverage.truncated, true);
  assert.equal(result.step.asyncFlow.coverage.complete, false);
});

const element = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(value => value != null && value !== false) });
const all = item => typeof item === 'object' ? [item, ...item.children.flatMap(all)] : [];
const text = item => typeof item === 'object' ? item.children.map(text).join(' ') : String(item);
test('async reader keeps result scope, safe text, historical unknowns and exact code navigation', async () => {
  const result = await inspect("try{const r=await axios.post('/reserve',{denied:flag});state.value=r.data.ticket;}catch(e){state.value=e.response.status;}");
  const navigations = [], limits = {}, ui = { el: element, button: (label, onclick) => element('button', { onclick }, label),
    viewCode: (...args) => navigations.push(args), limit: (key, count) => limits[key] || count,
    more: (key, total, count) => total > (limits[key] || count) ? element('button', { onclick: () => limits[key] = total }, '继续展开') : null };
  const path = result.step.business.paths.find(path => path.outcome === 'rejected');
  const filtered = asyncFlowView(result.report, result.scene, result.step, ui, path);
  assert.match(text(filtered), /HTTP 409 → Promise 拒绝/);
  assert.doesNotMatch(text(filtered), /HTTP 201 → 正常返回/);
  all(filtered).find(node => node.tag === 'button' && text(node) === '查看调用方处理代码').attrs.onclick();
  assert.equal(navigations[0][0], result.scene.id); assert.equal(navigations[0][1], result.step.id);
  assert.ok(result.step.nodeIds.includes(navigations[0][2]));
  result.calls[0].results[0].conditions.push('<img src=x onerror=alert(1)>');
  result.step.asyncFlow.coverage.truncated = true;
  const tree = asyncFlowView(result.report, result.scene, result.step, ui);
  assert.match(text(tree), /<img src=x/); assert.ok(!all(tree).some(node => node.tag === 'img'));
  assert.match(text(tree), /仅部分展开/);
  assert.match(text(asyncFlowView(result.report, result.scene, { id: 'old' }, ui)), /历史报告未记录/);
});

test('async reader shows modeled client transformations, unknown interceptor ordering and exact source links', async () => {
  const result = await inspect('const response=await axios.post(\'/reserve\',{});state.value=response.ticket;', {
    setup: 'axios.interceptors.response.use(response=>response.data);',
    handler: 'res.status(201).json({ticket:71});'
  });
  const navigations = [], limits = {}, ui = { el: element, button: (label, onclick) => element('button', { onclick }, label),
    viewCode: (...args) => navigations.push(args), limit: (key, count) => limits[key] || count,
    more: (key, total, count) => total > (limits[key] || count) ? element('button', { onclick: () => limits[key] = total }, '继续展开') : null };
  const tree = asyncFlowView(result.report, result.scene, result.step, ui);
  assert.match(text(tree), /客户端响应处理/);
  assert.match(text(tree), /客户端处理后结果/);
  const link = all(tree).find(node => node.tag === 'button' && text(node) === '查看拦截器成功处理代码');
  assert.ok(link); link.attrs.onclick();
  assert.equal(navigations[0][0], result.scene.id);
  assert.equal(navigations[0][1], result.step.id);
  assert.ok(result.step.nodeIds.includes(navigations[0][2]));
});
