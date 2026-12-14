import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { createReaderServer } from '../apps/server/index.mjs';
import { createImpactIndex, queryImpact } from '../packages/query/impact.mjs';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-reader-'));
  const files = {
    'ui/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
    'ui/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
    'ui/src/views/items/index.vue': `<template><Grid ref="grid" :request-api="load" :data-callback="format"/><button @click="open('新建')">新建记录</button><button @click="open('编辑')">编辑记录</button><button @click="open('查看')">查看记录</button><Editor ref="dialog"/></template>
<script setup>
import {ref} from 'vue'; import Grid from '../../Grid.vue'; import Editor from '../../Editor.vue'; import {load,create,update} from '../../api';
const grid=ref(), dialog=ref();
const format=data=>({list:data.data});
function open(title){ const params={ title, readonly:title==='查看', api:title==='新建'?create:update, refresh:grid.value.reload }; dialog.value.accept(params); }
</script>`,
    'ui/src/Grid.vue': `<template><table :data="rows"/></template><script setup>
import {ref,onMounted} from 'vue'; const props=defineProps(); const rows=ref([]);
async function reload(){let response=await props.requestApi({}); const formatted=props.dataCallback(response.data); rows.value=formatted.list;}
onMounted(()=>reload()); defineExpose({reload});
</script>`,
    'ui/src/Editor.vue': `<template><el-dialog v-model="visible"><el-form ref="form" :disabled="settings.readonly"><el-form-item label="配置"><el-select @change="apply" v-model="settings.row.config"/></el-form-item><el-form-item label="等级"><input v-model="settings.row.level"/></el-form-item></el-form><button v-show="!settings.readonly" @click="submit">保存</button><button @click="visible=false">取消</button></el-dialog></template>
<script setup>import {ref} from 'vue'; const visible=ref(false),form=ref(),settings=ref({});
function accept(params){settings.value=params;settings.value.row={status:'pending'};visible.value=true;}
function apply(){const config=unknownLoadedConfig||{};if(config.priority)settings.value.row.level=config.priority;}
function submit(){form.value.validate(async valid=>{if(!valid)return;await settings.value.api(settings.value.row);settings.value.refresh();visible.value=false;});}
defineExpose({accept});</script>`,
    'ui/src/api.ts': `import axios from 'axios'; export const load=p=>axios.post('/items/list',p);export const create=p=>axios.post('/items/add',p);export const update=p=>axios.post('/items/update',p);`,
    'server/package.json': '{"dependencies":{"express":"4","sequelize":"6"}}',
    'server/db.js': `const {Sequelize}=require('sequelize');module.exports=new Sequelize('unused');`,
    'server/model.js': `const db=require('./db');module.exports=db.define('item',{});`,
    'server/routes.js': `const express=require('express');const Model=require('./model');const router=express.Router();
router.post('/list',async(req,res)=>{const rows=await Model.findAll({});res.send({data:{data:rows}});});
router.post('/add',async(req,res)=>{const result=await Model.create(req.body);res.send({data:{id:result.id}});});
router.post('/update',async(req,res)=>{await Model.update(req.body,{where:{id:req.body.id}});res.send({data:null});});module.exports=router;`,
    'server/app.js': `const express=require('express');const app=express();const routes=require('./routes');app.use('/api/items',routes);throw new Error('DO NOT EXECUTE TARGET');`,
    'server/job.js': `const cron=require('node-cron');const Model=require('./model');async function tick(){const rows=await Model.findAll({where:{status:'pending'}});for(const row of rows){await Model.update({status:'running'},{where:{id:row.id}});}}cron.schedule('* * * * *',tick);`
  };
  for (const [relative, content] of Object.entries(files)) { const dest = path.join(root, relative); await fs.mkdir(path.dirname(dest), { recursive: true }); await fs.writeFile(dest, content); }
  return { root, options: { projects: [path.join(root, 'ui'), path.join(root, 'server')], connections: ['ui=server'], apiPrefix: '/api', entries: ['ui:src/views/items/index.vue'] } };
}

test('real Vue structure connects initialization, isolated callbacks, local edits, persistence and refresh', async () => {
  const { root, options } = await fixture();
  try {
    const report = await analyze(options), nodes = new Map(report.nodes.map(n => [n.id, n]));
    const create = report.scenarios.find(s => s.title.startsWith('新建记录'));
    const edit = report.scenarios.find(s => s.title.startsWith('编辑记录'));
    const view = report.scenarios.find(s => s.title.startsWith('查看记录'));
    const getNodes = step => step.nodeIds.map(id => nodes.get(id));
    const paths = step => getNodes(step).filter(n => n.kind === 'http-request').map(n => n.meta.path);
    assert.deepEqual(paths(create.steps[0]), ['/items/list']);
    assert.ok(getNodes(create.steps[0]).some(n => n.kind === 'render-binding'));
    assert.deepEqual(paths(create.steps.find(s => s.label === '保存')), ['/items/add', '/items/list']);
    assert.deepEqual(paths(edit.steps.find(s => s.label === '保存')), ['/items/update', '/items/list']);
    assert.ok(!view.steps.some(s => s.label === '保存' || s.trigger === '用户输入' || s.label === '选择配置'));
    const local = create.steps.find(s => s.label === '选择配置');
    assert.deepEqual(paths(local), []);
    assert.ok(getNodes(local).some(n => n.meta.target === 'settings.value.row.level'));
    assert.ok(getNodes(create.steps.find(s => s.label === '保存')).some(n => n.kind === 'storage' && n.meta.resource === 'item' && n.meta.operation === 'create'));
    assert.ok(create.steps.find(s => s.label === '保存').trace.some(item => item.role === 'render-update' && nodes.get(item.nodeId).kind === 'render-binding'));
    assert.ok(report.integrations.some(e => e.from === create.id && e.kind === 'state-condition' && e.label.includes('pending')));
    assert.ok(create.steps.every(step => !step.truncated));
    assert.ok(report.files.some(file => file.text.includes('DO NOT EXECUTE TARGET')));
    // Every selected fact points to its captured file, including SFC template lines.
    for (const step of create.steps) for (const node of getNodes(step)) {
      const source = report.files.find(f => f.id === node.fileId);
      assert.ok(node.line >= 1 && node.endLine <= source.text.split('\n').length);
    }
    const createRequest = report.nodes.find(n => n.kind === 'http-request' && n.meta.path === '/items/add');
    assert.ok(report.edges.some(e => e.from === createRequest.id && e.kind === 'http-match' && e.resolution === 'candidate'));
    const impact = queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'node', nodeId: createRequest.id } });
    assert.ok(impact.steps.some(row => row.scenarioId === create.id && row.stepId === create.steps.find(s => s.label === '保存').id));
    assert.ok(!impact.steps.some(row => [edit.id, view.id].includes(row.scenarioId)), 'create API binding must not leak into edit or view');
    const write = report.nodes.find(n => n.kind === 'storage' && n.meta.operation === 'create');
    const storageImpact = queryImpact(createImpactIndex(report), { snapshotId: report.snapshotId, target: { kind: 'node', nodeId: write.id } });
    assert.ok(storageImpact.steps.find(row => row.scenarioId === create.id).reasons.some(reason => reason.candidate), 'HTTP-dependent proof retains its candidate boundary');
    assert.equal(storageImpact.queryExecution.complete, true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('changed API choice updates scene and evidence; absent service mapping never guesses cross-project endpoints', async () => {
  const { root, options } = await fixture();
  try {
    const page = path.join(root, 'ui/src/views/items/index.vue');
    const original = await fs.readFile(page, 'utf8');
    const before = await analyze(options);
    await fs.writeFile(page, original.replace("title==='新建'?create:update", "title==='新建'?update:create"));
    const after = await analyze(options);
    const scene = after.scenarios.find(s => s.title.startsWith('新建记录'));
    const save = scene.steps.find(s => s.label === '保存');
    const reqs = save.nodeIds.map(id => after.nodes.find(n => n.id === id)).filter(n => n.kind === 'http-request');
    assert.deepEqual(reqs.map(n => n.meta.path), ['/items/update', '/items/list']);
    assert.notEqual(before.snapshotId, after.snapshotId);
    assert.notEqual(before.files.find(f => f.path.endsWith('items/index.vue')).hash, after.files.find(f => f.path.endsWith('items/index.vue')).hash);
    const disconnected = await analyze({ ...options, connections: [] });
    assert.equal(disconnected.edges.filter(e => e.kind === 'http-match').length, 0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('local reader serves one snapshot, blocks foreign origins and retains previous report after failed analysis', async () => {
  const report = { snapshotId: 's1', nodes: [], files: [] };
  const reader = await createReaderServer({ report, options: { port: 0 }, analyze: async () => { throw new Error('analysis failed'); } });
  const base = `http://127.0.0.1:${reader.port}`;
  try {
    assert.deepEqual(await (await fetch(`${base}/api/report`)).json(), report);
    assert.equal((await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://unrelated.example' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 202);
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.snapshotId, 's1'); assert.equal(status.error, 'analysis failed');
    assert.equal((await fetch(`${base}/../../package.json`)).status, 404);
    assert.ok((await (await fetch(base)).text()).includes('/app.js'));
    const module = await fetch(`${base}/impact.mjs`);
    assert.equal(module.status, 200);
    assert.ok(module.headers.get('content-type').startsWith('text/javascript'));
    assert.ok((await module.text()).includes('export function queryImpact'));
    const continuity = await fetch(`${base}/continuity.js`);
    assert.equal(continuity.status, 200);
    assert.ok(continuity.headers.get('content-type').startsWith('text/javascript'));
    assert.ok((await continuity.text()).includes('export function businessContinuity'));
    const handoffs = await fetch(`${base}/handoffs.js`);
    assert.equal(handoffs.status, 200);
    assert.ok(handoffs.headers.get('content-type').startsWith('text/javascript'));
    assert.ok((await handoffs.text()).includes('export function resultHandoffsView'));
    const processes = await fetch(`${base}/processes.js`);
    const sceneProcess = await fetch(`${base}/scene-process.js`);
    assert.equal(sceneProcess.status, 200);
    assert.match(sceneProcess.headers.get('content-type'), /javascript/);
    assert.match(await sceneProcess.text(), /sceneProcessOverview/);
    const asyncFlow = await fetch(`${base}/async-flow.js`);
    assert.equal(asyncFlow.status, 200);
    assert.match(asyncFlow.headers.get('content-type'), /javascript/);
    assert.match(await asyncFlow.text(), /asyncFlowView/);
    const componentEvents = await fetch(`${base}/component-events.js`);
    assert.equal(componentEvents.status, 200);
    assert.match(componentEvents.headers.get('content-type'), /javascript/);
    assert.match(await componentEvents.text(), /componentEventHandoffsView/);
    assert.equal(processes.status, 200);
    assert.ok(processes.headers.get('content-type').startsWith('text/javascript'));
    assert.ok((await processes.text()).includes('export function objectProcessesView'));
  } finally { await reader.close(); }
});
