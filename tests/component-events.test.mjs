import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../packages/analyzer/index.mjs';
import { defaultStep, operationOutlineView } from '../apps/web/business-catalogue.js';
import { componentEventHandoffsView } from '../apps/web/component-events.js';

async function inspect({ page, form, api } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codecartia-component-event-'));
  try {
    const files = {
      'ui/package.json': '{"dependencies":{"vue":"3","axios":"1"}}',
      'ui/src/views/records/index.vue': page || "<template><SavePanel @saved=\"audit\"/><SavePanel @saved=\"confirm\"/><SavePanel @cancelled=\"ignore\"/></template>\n<script setup>import SavePanel from '../../components/SavePanel.vue';import axios from 'axios';import {ref} from 'vue';const recorded=ref(),confirmed=ref(),ignored=ref();async function audit(payload){recorded.value=payload.id;await axios.post('/audit',{id:payload.id});}async function confirm(payload){confirmed.value=payload.id;await axios.post('/confirm',{id:payload.id});}async function ignore(){ignored.value=true;}</script>",
      'ui/src/components/SavePanel.vue': form || "<template><button @click=\"save\">保存</button></template>\n<script setup>const emit=defineEmits(['saved']);function save(){emit('saved',{id:41});}</script>",
      'service/package.json': '{"dependencies":{"express":"4"}}',
      'service/app.js': api || "const express=require('express');const app=express();app.post('/audit',(req,res)=>res.json({ok:true}));app.post('/confirm',(req,res)=>res.json({ok:true}));"
    };
    for (const [name, text] of Object.entries(files)) {
      const dest = path.join(root, name);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, text);
    }
    return await analyze({ projects: [path.join(root, 'ui'), path.join(root, 'service')], connections: ['ui=service'] });
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('codecartia-component-event-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('Vue emitted events return to the matching parent handler at each component usage', async () => {
  const report = await inspect(), scenes = report.scenarios.filter(scene => scene.kind === 'interaction');
  assert.equal(scenes.length, 3);
  const requestsByScene = scenes.map(scene => {
    const step = defaultStep(scene);
    return step.nodeIds.map(id => report.nodes.find(node => node.id === id)).filter(node => node?.kind === 'http-request').map(node => node.meta.path);
  });
  assert.deepEqual(requestsByScene, [['/audit'], ['/confirm'], []]);
  for (const [sceneIndex, scene] of scenes.slice(0, 2).entries()) {
    const step = defaultStep(scene);
    assert.ok(step.trace.some(item => item.role === 'component-event-listener'));
    const event = step.business.items.find(item => item.label.includes('发出事件「saved」'));
    assert.ok(event && event.resolution === 'candidate');
    const handoff = step.componentEventHandoffs[0];
    assert.ok(handoff && handoff.id === event.componentEventId);
    assert.equal(handoff.truncated, false);
    assert.ok(handoff.payload.some(value => value.field === 'id' && value.value === '41'));
    const destinations = handoff.targetNodeIds.map(id => report.nodes.find(node => node.id === id)).filter(Boolean);
    assert.deepEqual(destinations.filter(node => node.kind === 'http-request').map(node => node.meta.path), requestsByScene[sceneIndex]);
    assert.ok(report.nodes.some(node => node.id === event.eventHandoff.sourceNodeId && node.fileId.endsWith('/components/SavePanel.vue')));
    assert.ok(report.nodes.some(node => node.id === event.eventHandoff.listenerNodeId && node.fileId.endsWith('/views/records/index.vue')));
    assert.ok(step.business.items.filter(item => item.nodeIds.some(id => report.nodes.find(node => node.id === id)?.kind === 'http-request')).every(item => item.resolution === 'candidate'));
    assert.ok(report.edges.some(edge => edge.kind === 'emits' && edge.resolution === 'candidate' && edge.contextId === step.id));
  }
  const scene = scenes[0], step = defaultStep(scene), event = step.business.items.find(item => item.eventHandoff), handoff = step.componentEventHandoffs[0];
  const links = [];
  const view = operationOutlineView(scene, step, {
    el: (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity) }),
    button: (label, action) => ({ tag: 'button', label, action }),
    limit: (_key, fallback) => fallback,
    more: () => null,
    viewCode: (stepId, nodeId) => links.push([stepId, nodeId])
  });
  const buttons = [];
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (value.tag === 'button') buttons.push(value);
    for (const child of value.children || []) visit(child);
  };
  visit(view);
  buttons.find(item => item.label === '查看此处代码').action();
  buttons.find(item => item.label === '查看父级监听代码').action();
  assert.deepEqual(links, [[step.id, event.eventHandoff.sourceNodeId], [step.id, event.eventHandoff.listenerNodeId]]);
  const projected = [], componentView = componentEventHandoffsView(report, scene, step, {
    el: (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(child => child != null && child !== false) }),
    button: (label, action) => ({ tag: 'button', attrs: { onclick: action }, children: [label] }),
    badge: (label, cls) => ({ tag: 'badge', label, cls }),
    limit: (_key, fallback) => fallback, more: () => null,
    viewCode: (...args) => projected.push(args)
  });
  assert.ok(componentView);
  const projectedButtons = [];
  const flattenText = value => Array.isArray(value) ? value.map(flattenText).join('') : value && typeof value === 'object' ? (value.children || []).map(flattenText).join('') : String(value ?? '');
  const collect = value => { if (!value || typeof value !== 'object') return; if (value.tag === 'button') projectedButtons.push(value); for (const child of value.children || []) collect(child); };
  collect(componentView);
  const sourceButton = projectedButtons.find(item => flattenText(item) === '查看事件发出代码');
  const listenerButton = projectedButtons.find(item => flattenText(item) === '查看父级监听代码');
  const targetNode = handoff.targetNodeIds.map(id => report.nodes.find(node => node.id === id)).find(node => node?.kind === 'http-request');
  const targetButton = projectedButtons.find(item => flattenText(item).includes(targetNode.label));
  assert.ok(sourceButton && listenerButton && targetButton);
  sourceButton.attrs.onclick(); listenerButton.attrs.onclick(); targetButton.attrs.onclick();
  assert.deepEqual(projected, [[step.id, handoff.sourceNodeId], [step.id, handoff.listenerNodeId], [step.id, targetNode.id]]);
  assert.ok(defaultStep(scenes[2]).notes.some(note => note.includes('没有静态同名父级监听')));
});

test('repeated emissions of the same event retain separate handoff identities and destinations', async () => {
  const report = await inspect({ form: "<template><button @click=\"save\">保存</button></template>\n<script setup>const emit=defineEmits(['saved']);function save(){emit('saved',{id:41});emit('saved',{id:42});}</script>" });
  const scene = report.scenarios.find(item => item.kind === 'interaction');
  const step = defaultStep(scene), handoffs = step.componentEventHandoffs;
  assert.equal(handoffs.length, 2);
  assert.equal(new Set(handoffs.map(item => item.id)).size, 2);
  assert.deepEqual(handoffs.map(item => item.payload.find(value => value.field === 'id').value), ['41', '42']);
  assert.ok(handoffs.every(item => item.targetNodeIds.map(id => report.nodes.find(node => node.id === id)).some(node => node?.kind === 'http-request' && node.meta.path === '/audit')));
  const attached = step.business.items.filter(item => item.componentEventId);
  assert.ok(handoffs.every(item => attached.some(row => row.componentEventId === item.id && row.resolution === 'candidate')));
});

test('component event expansion stops at its per-action budget and leaves the step partial', async () => {
  const calls = Array.from({ length: 33 }, (_, index) => `emit('saved',{id:${index}});`).join('');
  const report = await inspect({ form: `<template><button @click="save">保存</button></template>\n<script setup>const emit=defineEmits(['saved']);function save(){${calls}}</script>` });
  const scene = report.scenarios.find(item => item.kind === 'interaction');
  const step = defaultStep(scene);
  assert.equal(step.componentEventHandoffs.length, 32);
  assert.equal(step.truncated, true);
  assert.ok(step.notes.some(note => note.includes('最多展开 32 次') || note.includes('达到有界展开上限')));
});

test('dynamic emitted event names do not bind an arbitrary parent listener', async () => {
  const report = await inspect({
    form: "<template><button @click=\"save\">保存</button></template>\n<script setup>const emit=defineEmits(['saved']);const eventName=window.eventName;function save(){emit(eventName,{id:41});}</script>"
  });
  const scene = report.scenarios.find(item => item.kind === 'interaction');
  const step = defaultStep(scene);
  assert.ok(!step.trace.some(item => item.role === 'component-event-listener'));
  assert.ok(step.notes.some(note => note.includes('事件名不是静态字符串')));
  assert.ok(!step.nodeIds.some(id => report.nodes.find(node => node.id === id)?.kind === 'http-request'));
});

test('an emitted name outside a static defineEmits declaration does not bind a parent handler', async () => {
  const report = await inspect({
    form: "<template><button @click=\"save\">保存</button></template>\n<script setup>const emit=defineEmits(['cancelled']);function save(){emit('saved',{id:41});}</script>"
  });
  const scene = report.scenarios.find(item => item.kind === 'interaction');
  const step = defaultStep(scene);
  assert.ok(!step.trace.some(item => item.role === 'component-event-listener'));
  assert.ok(step.notes.some(note => note.includes('不在当前组件可静态确认的 defineEmits 声明')));
  assert.ok(!step.nodeIds.some(id => report.nodes.find(node => node.id === id)?.kind === 'http-request'));
});

test('type-only defineEmits keeps an explicit event match as a candidate with unknown declaration', async () => {
  const report = await inspect({
    form: "<template><button @click=\"save\">保存</button></template>\n<script setup lang=\"ts\">const emit=defineEmits<{(event:'saved',payload:{id:number}):void}>();function save(){emit('saved',{id:41});}</script>"
  });
  const scene = report.scenarios.find(item => item.kind === 'interaction');
  const step = defaultStep(scene);
  assert.ok(step.trace.some(item => item.role === 'component-event-listener'));
  assert.ok(step.business.items.some(item => item.label.includes('发出事件「saved」') && item.resolution === 'candidate'));
  assert.ok(step.business.items.some(item => item.label.includes('发出事件「saved」') && item.conditions.some(note => note.includes('defineEmits 声明未静态列出'))));
  assert.ok(step.nodeIds.some(id => report.nodes.find(node => node.id === id)?.meta.path === '/audit'));
});
