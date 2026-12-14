import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { catalogueSelection, operationOutline, scenarioMatchesFilter, defaultStep } from '../apps/web/business-catalogue.js';

async function inspect({ page, form, configuration } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-entry-'));
  try {
    const files = {
      'ui/package.json': '{"dependencies":{"vue":"3","vue-i18n":"9","axios":"1"}}',
      'ui/src/views/access/index.vue': page || '<template><Entry :api="enter"/><Entry :api="join"/><Entry v-if="false" :api="hidden"/></template><script setup>import Entry from "../../Entry.vue";import{enter,join,hidden}from"../../api";</script>',
      'ui/src/Entry.vue': form || `<template><el-form ref="form" :model="fields" :rules="rules"><input v-model="fields.username" :placeholder="t('access.username')"/><input v-model="fields.password" type="password" :placeholder="t('access.password')"/></el-form><button @click="submit">{{t('access.action')}}</button><span>{{result}}</span></template><script setup>import{ref,reactive}from"vue";import{useI18n}from"vue-i18n";const{t}=useI18n();const props=defineProps();const form=ref(),fields=reactive({username:"",password:""}),result=ref();const rules={username:[{required:true}],password:[{required:true}]};function submit(){form.value.validate(async valid=>{if(!valid)return;try{result.value=(await props.api(fields)).data.message;}catch(error){result.value=error.response.data.message;}});}</script>`,
      'ui/src/api.js': 'import axios from"axios";export const enter=data=>axios.post("/enter",data);export const join=data=>axios.post("/join",data);export const hidden=data=>axios.post("/hidden",data);',
      'ui/src/language.js': configuration || 'import{createI18n}from"vue-i18n";import zh from"./zh";import en from"./en";export default createI18n({locale:getLocale(),messages:{zh,en}});',
      'ui/src/zh.js': 'export default {access:{action:"登录",username:"账号",password:"口令"}};',
      'ui/src/en.js': 'export default {access:{action:"Sign in",username:"Account",password:"Password"}};',
      'ui/src/unregistered.js': 'export default {access:{action:"错误的业务名称"}};',
      'service/package.json': '{"dependencies":{"express":"4"}}',
      'service/app.js': 'const express=require("express");const app=express();app.post("/enter",(req,res)=>{if(!req.body.username)return res.status(401).json({message:"账号不能为空"});return res.json({message:"欢迎进入"});});app.post("/join",(req,res)=>res.json({message:"登记完成"}));app.post("/hidden",(req,res)=>res.json({message:"不得访问"}));server.on("error",error=>{throw error;});throw new Error("NEVER EXECUTE THIS INPUT");'
    };
    for (const [name, text] of Object.entries(files)) { const dest = path.join(root, name); await fs.mkdir(path.dirname(dest), { recursive: true }); await fs.writeFile(dest, text); }
    return await analyze({ projects: [path.join(root, 'ui'), path.join(root, 'service')], connections: ['ui=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-entry-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('nested component operations bind each usage and user input to distinct endpoints and real results', async () => {
  const report = await inspect(), operations = report.scenarios.filter(s => s.kind === 'interaction');
  assert.equal(operations.length, 2, 'hidden component must not become an available operation');
  assert.equal(new Set(operations.map(s => s.id)).size, 2);
  const requests = operations.map(s => defaultStep(s).nodeIds.map(id => report.nodes.find(n => n.id === id)).filter(n => n.kind === 'http-request').map(n => n.meta.path));
  assert.deepEqual(requests, [['/enter'], ['/join']], 'same component must retain different callback bindings');
  for (const scene of operations) {
    assert.match(scene.title, /登录/); assert.match(scene.title, /Sign in/);
    assert.ok(!scene.title.includes('错误的业务名称'));
    assert.ok(scene.entryFileId.endsWith('/src/Entry.vue'));
    assert.equal(scene.componentPath.length, 1);
    const step = defaultStep(scene), input = scene.steps.find(s => s.trigger === '用户输入');
    assert.ok(step.after.includes(input.id));
    assert.ok(input.business.items.some(i => i.kind === 'input' && i.label.includes('账号')));
    assert.ok(step.nodeIds.some(id => report.nodes.find(n => n.id === id)?.kind === 'ui-text'));
    assert.equal(step.truncated, false);
    assert.ok(step.business.items.some(i => i.kind === 'validation'));
    assert.ok(step.business.items.some(i => i.kind === 'response'));
  }
  const enter = defaultStep(operations[0]);
  assert.deepEqual([...new Set(enter.business.items.filter(i => i.kind === 'response').map(i => i.status))].sort(), [200, 401]);
  assert.ok(enter.business.items.some(i => i.detail?.includes('欢迎进入')));
  assert.ok(enter.business.items.some(i => i.detail?.includes('账号不能为空')));
  assert.ok(!enter.business.items.some(i => i.detail?.includes('登记完成')));
  const outline = operationOutline(operations[0], enter);
  assert.equal(outline.find(g => g.key === 'input').items.length, 2);
  assert.ok(outline.find(g => g.key === 'result').items.some(i => i.status === 401));
});

test('submit-only components preserve parent visibility and unresolved text without guessing a business name', async () => {
  const report = await inspect({
    page: '<template><Entry v-if="enabled" :api="enter"/></template><script setup>import Entry from"../../Entry.vue";import{enter}from"../../api";const enabled=unknownFlag;</script>',
    form: '<template><form @submit.prevent="submit"><input v-model="value"/><button type="submit">{{t(\'missing.action\')}}</button></form></template><script setup>import{ref}from"vue";import{useI18n}from"vue-i18n";const{t}=useI18n();const props=defineProps(),value=ref("");function submit(){return props.api({username:value.value});}</script>'
  });
  const scene = report.scenarios.find(s => s.kind === 'interaction'), step = defaultStep(scene);
  assert.ok(scene.title.includes("t('missing.action')"));
  assert.equal(step.trigger, '用户提交');
  assert.equal(step.availability.status, 'unknown');
  assert.ok(step.availability.checks.some(check => check.expression === 'enabled'));
  assert.ok(step.trace.some(row => row.conditions.includes('enabled')));
});

test('literal locale and registered messages control naming, unrelated dictionaries are excluded', async () => {
  const report = await inspect({ configuration: 'import{createI18n}from"vue-i18n";import en from"./en";export default createI18n({locale:"en",messages:{en}});' });
  const scene = report.scenarios.find(s => s.kind === 'interaction');
  assert.match(scene.title, /^Sign in/); assert.ok(!scene.title.includes('登录'));
});

test('project, entry and search filters clear stale details rather than selecting an error listener', async () => {
  const report = await inspect(), operation = report.scenarios.find(s => s.kind === 'interaction'), listener = report.scenarios.find(s => s.kind === 'event-listener');
  const state = { project: listener.projectId, entryKind: 'interaction', query: '', scenario: listener.id, step: listener.steps[0].id };
  assert.equal(catalogueSelection(report.scenarios, state).scene, undefined);
  assert.equal(scenarioMatchesFilter(listener, state), false);
  state.project = '';
  assert.equal(catalogueSelection(report.scenarios, state).scene.id, operation.id);
  state.query = '不存在的业务';
  assert.equal(catalogueSelection(report.scenarios, state).scene, undefined);
  state.query = '登录';
  assert.equal(catalogueSelection(report.scenarios, state).step.id, operation.primaryStepId);
});
