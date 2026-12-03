import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { extract } from '../packages/analyzer/script.mjs';

function analyze(sources) {
  const files = Object.entries(sources).map(([name, text]) => ({ id: name, projectId: 'fixture', path: name, text, hash: name }));
  const nodes = [], edges = [], diagnostics = [];
  const ctx = {
    files, nodes, edges,
    addNode(input) { const node = { id: `n${nodes.length}`, projectId: 'fixture', ...input }; nodes.push(node); return node; },
    addEdge(from, to, kind, label, evidence = [], condition, resolution = 'static') { const edge = { id: `e${edges.length}`, from, to, kind, label, evidence, condition, resolution }; edges.push(edge); return edge; },
    diagnostic(code, message, fileId, line) { diagnostics.push({ code, message, fileId, line }); },
    resolveFile(from, specifier) {
      if (!specifier.startsWith('.')) return undefined;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
      return files.find(f => [base, `${base}.js`, `${base}.ts`, `${base}.vue`, `${base}/index.js`, `${base}/index.ts`].includes(f.path));
    }
  };
  extract(ctx);
  return { ...ctx, diagnostics, get(kind, label) { return nodes.filter(n => n.kind === kind && (!label || n.label.includes(label))); } };
}

test('lexical functions and imports do not cross shadowed names or include nested effects', () => {
  const r = analyze({ 'entry.ts': `import { send } from './transport';
function shared() {}
function outer(send: () => void) {
  function shared() { return 1; }
  shared(); send();
  const nested = () => shared();
  return nested;
}
function other() { shared(); send(); }
`, 'transport.ts': 'export function send() {}' });
  const [outer] = r.get('function', 'outer');
  const [other] = r.get('function', 'other');
  const shared = r.get('function').filter(n => n.meta.symbol === 'shared');
  const outerCalls = r.edges.filter(e => e.from === outer.id && e.kind === 'calls');
  assert.equal(outerCalls.length, 1);
  assert.equal(outerCalls[0].to, shared.find(n => n.meta.ownerId === outer.id).id);
  assert.equal(r.edges.find(e => e.from === other.id && e.kind === 'calls').to, shared.find(n => !n.meta.ownerId).id);
  assert.equal(outer.meta.calls.find(c => c.callee === 'send').bindingKind, 'parameter');
  assert.equal(outer.meta.calls.filter(c => c.callee === 'shared').length, 1);
  assert.ok(other.meta.calls.find(c => c.callee === 'send').importId);
});

test('CJS named, object and default exports retain function identities', () => {
  const r = analyze({ 'named.js': `exports.create = async data => save(data);
function renamed() {}
module.exports.other = renamed;`, 'object.js': `function run() {}
const local = { check() {}, run };
module.exports = local;`, 'default.js': 'module.exports = function main() {};', 'esm.ts': 'const run = () => {}; export { run as execute }; export default run;' });
  assert.deepEqual(r.get('function').find(n => n.fileId === 'named.js' && n.meta.symbol === 'create').meta.exports, ['create']);
  assert.ok(r.get('function', 'renamed')[0].meta.exports.includes('other'));
  assert.ok(r.get('function').find(n => n.fileId === 'object.js' && n.meta.symbol === 'local.check').meta.exports.includes('check'));
  assert.ok(r.get('function', 'main')[0].meta.exports.includes('default'));
  assert.deepEqual(new Set(r.get('function').find(n => n.fileId === 'esm.ts').meta.exports), new Set(['execute', 'default']));
});

test('Express endpoint handlers and imported mount prefixes are captured without confusing HTTP clients', () => {
  const r = analyze({ 'app.js': `const express = require('express'); const child = require('./routes');
const app = express(); app.use('/api/items', child);`, 'routes.js': `const express = require('express'); const router = express.Router();
router.post('/add', async (req, res) => { res.send(await create(req.body)); });
module.exports = router;` });
  const [route] = r.get('route');
  assert.equal(route.meta.path, '/add');
  assert.equal(route.meta.method, 'POST');
  assert.ok(r.edges.some(e => e.from === route.id && e.to === route.meta.handlerId && e.kind === 'handles'));
  assert.equal(r.get('mount')[0].meta.path, '/api/items');
  assert.equal(r.get('mount')[0].meta.targetFileId, 'routes.js');
  assert.equal(r.get('http-request').length, 0);
  assert.equal(r.get('response').length, 1);
});

test('Sequelize identity propagates through captured connection/model imports; unrelated create is not storage', () => {
  const r = analyze({
    'db.js': "const { Sequelize } = require('sequelize'); module.exports = new Sequelize('unused');",
    'model.js': "const db = require('./db'); module.exports = db.define('inventory', {});",
    'service.js': `const Inventory = require('./model');
exports.create = async data => {
  const record = await Inventory.create(data);
  await record.update({ status: 'ready' });
  arbitrary.create(data);
  return record;
};`
  });
  assert.equal(r.get('storage-model')[0].meta.resource, 'inventory');
  assert.deepEqual(r.get('storage').map(n => [n.meta.resource, n.meta.operation]), [['inventory', 'create'], ['inventory', 'update']]);
  assert.ok(r.get('call', 'arbitrary.create').length);
});

test('axios wrappers and imported constants resolve literal HTTP paths; dynamic paths stay unknown', () => {
  const r = analyze({
    'prefix.ts': "export const PREFIX = '/v1';",
    'http.ts': `import axios from 'axios';
class Client { constructor() { this.service = axios.create({}); }
  post(url: string, body: unknown) { return this.service.post(url, body); }
  download(url: string) { return this.service.get(url); }
}
export default new Client();`,
    'api.ts': `import http from './http'; import { PREFIX } from './prefix';
export const save = (data: unknown) => http.post(PREFIX + '/items', data);
export const download = () => http.download('/export');
export const dynamic = (id: string) => http.post('/items/' + id);
function other(http: any) { http.post('/not-http'); }`
  });
  const requests = r.get('http-request').filter(n => n.fileId === 'api.ts');
  assert.equal(requests.length, 3);
  assert.equal(requests[0].meta.path, '/v1/items');
  assert.equal(requests[1].meta.method, 'GET');
  assert.equal(requests[2].meta.path, undefined);
  assert.ok(r.diagnostics.some(d => d.code === 'SCRIPT_DYNAMIC_HTTP'));
});

test('simulation guards survive early returns and asynchronous timer callbacks', () => {
  const r = analyze({ 'timer.js': `const SIMULATE = process.env.SIMULATE !== 'false';
function advance() {}
function start() {
  if (!SIMULATE) return;
  setInterval(() => {
    if (done) return;
    advance();
  }, 5000);
}` });
  const [trigger] = r.get('trigger');
  assert.ok(trigger.conditions.includes('!(!SIMULATE)'));
  const callback = r.nodes.find(n => n.id === trigger.meta.handlerId);
  assert.ok(callback.conditions.includes('!(!SIMULATE)'));
  assert.ok(callback.meta.calls.find(c => c.callee === 'advance').conditions.includes('!(done)'));
  const start = r.get('function', 'start')[0];
  assert.ok(!r.edges.some(e => e.from === start.id && e.to === callback.id && e.kind === 'calls'));
  assert.ok(r.edges.some(e => e.from === trigger.id && e.to === callback.id && e.kind === 'triggers'));
});

test('cron registrations and shared bus messages use triggers/dispatches rather than synchronous callback calls', () => {
  const r = analyze({
    'bus.js': "const EventEmitter = require('events'); class Bus extends EventEmitter {} module.exports = new Bus();",
    'listen.js': `const bus = require('./bus'); const cron = require('node-cron');
function tick() {}
cron.schedule('* * * * *', tick);
bus.on('message', payload => handle(payload));`,
    'publish.js': "const bus = require('./bus'); bus.emit('message', { status: 'done' });"
  });
  const [event] = r.get('event-listener');
  assert.equal(event.meta.emitterVerified, true);
  assert.ok(r.edges.some(e => e.kind === 'dispatches' && e.to === event.id));
  const [trigger] = r.get('trigger');
  assert.equal(trigger.meta.triggerType, 'cron');
  assert.ok(r.edges.some(e => e.kind === 'triggers' && e.from === trigger.id));
  assert.equal(r.edges.filter(e => e.kind === 'calls' && e.to === trigger.meta.handlerId).length, 0);
});

test('Vue script positions match the original SFC, lifecycle callbacks are independent functions', () => {
  const r = analyze({ 'Panel.vue': `<template>\n <button @click="load">加载</button>\n</template>\n<script setup lang="ts">\nimport { onMounted } from 'vue';\nfunction load() { return 1; }\nonMounted(() => load());\n</script>` });
  const [load] = r.get('function', 'load');
  assert.equal(load.line, 6);
  assert.equal(load.endLine, 6);
  const [lifecycle] = r.get('lifecycle');
  assert.equal(lifecycle.line, 7);
  assert.ok(r.edges.some(e => e.kind === 'triggers' && e.from === lifecycle.id));
  assert.equal(r.get('module')[0].meta.calls.some(c => c.callee === 'load'), false);
});

test('multiline storage expressions keep bounded labels and exact evidence ranges', () => {
  const payload = Array.from({ length: 30 }, (_, i) => `  field${i}: 'value${i}'`).join(',\n');
  const r = analyze({ 'request.tsx': `import axios from 'axios';\nexport const Panel = () => <button onClick={() => axios.post('/items', {\n${payload}\n})}>Save</button>;` });
  const [request] = r.get('http-request');
  assert.equal(request.line, 2);
  assert.equal(request.endLine, 33);
  assert.ok(request.label.length <= 120);
  assert.ok(request.detail.includes('field29'));
});

test('computed calls are unresolved and independent event bus instances never connect by event name alone', () => {
  const r = analyze({ 'events.js': `const EventEmitter = require('events');
const left = new EventEmitter(), right = new EventEmitter();
left.on('message', () => {}); right.emit('message', 1);
function invoke(obj, key) { return obj[key](); }` });
  assert.equal(r.edges.filter(e => e.kind === 'dispatches').length, 0);
  assert.ok(r.diagnostics.some(d => d.code === 'SCRIPT_DYNAMIC_CALL'));
});

test('reassigned imports and paths do not retain stale provenance, imported aliases retain exact exported member', () => {
  const r = analyze({ 'mutate.ts': `import axios from 'axios'; import * as worker from './worker';
let prefix = '/first'; prefix = runtimeValue;
axios.post(prefix);
const start = worker.run;
start();
function change() { axios = replacement; axios.post('/unknown'); }
`, 'worker.ts': 'export function run() {}' });
  assert.equal(r.get('http-request').length, 0);
  const alias = r.get('module').find(n => n.fileId === 'mutate.ts').meta.calls.find(c => c.callee === 'start');
  assert.ok(alias.importId);
  assert.equal(alias.imported, 'run');
});

test('Express response identity follows argument position and status chains rather than variable spelling', () => {
  const r = analyze({ 'response.js': `const express = require('express'); const app = express();
function reply(input, output) { output.status(201).json({ ok: true }); }
function unrelated(res) { res.json('not known as HTTP'); }
app.post('/save', reply);
app.use((err, input, output, next) => output.status(500).send(err.message));` });
  assert.equal(r.get('response').length, 2);
  assert.ok(r.get('response').every(n => n.label.startsWith('output.')));
});

test('distinct exported and shadowed bus instances are never merged', () => {
  const r = analyze({ 'buses.js': `const EventEmitter = require('events');
const left = new EventEmitter(), right = new EventEmitter(); module.exports = {left,right};`,
    'events.js': `const {left, right} = require('./buses');
left.on('message', () => {}); right.emit('message', 1);
const EventEmitter = require('events'); const bus = new EventEmitter();
bus.on('message', () => {});
function separate() { const bus = new EventEmitter(); bus.emit('message', 1); }`
  });
  assert.equal(r.edges.filter(e => e.kind === 'dispatches').length, 0);
});

test('Express chained routes and inline requires retain router identity; dynamic mounts stay unresolved', () => {
  const r = analyze({
    'app.js': `const express = require('express'); const app = express();
app.use('/api', require('./routes'));
const router = require('./routes'); app.use(runtimePrefix, router);`,
    'routes.js': `const { Router } = require('express'); const router = Router();
router.route('/items').get((request, response) => response.json([])).post((request, response) => response.send('ok'));
module.exports = router;`
  });
  assert.deepEqual(r.get('route').map(n => [n.meta.method, n.meta.path]).sort(), [['GET', '/items'], ['POST', '/items']]);
  assert.equal(r.get('mount').length, 2);
  assert.equal(r.get('mount')[0].meta.path, '/api');
  assert.equal(r.get('mount')[1].meta.path, undefined);
  assert.equal(r.get('mount')[0].meta.targetRouterKey, r.get('route')[0].meta.routerKey);
  assert.equal(r.get('response').length, 2);
});

test('axios request config and named verb imports preserve HTTP methods', () => {
  const r = analyze({ 'http.ts': `import axios, { post } from 'axios';
axios.request({ method: 'PATCH', url: '/items/1' });
post('/items', { name: 'sample' });` });
  assert.deepEqual(r.get('http-request').map(n => [n.meta.method, n.meta.path]), [['PATCH', '/items/1'], ['POST', '/items']]);
});
