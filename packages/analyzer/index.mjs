import { performance } from 'node:perf_hooks';
import { loadWorkspace, hash } from './workspace.mjs';
import { extract } from './script.mjs';
import { extractVue } from './vue.mjs';
import { connectHttp } from './http.mjs';
import { buildScenarios } from './trace.mjs';
import { SOURCE_SCAN_VERSION } from './source-policy.mjs';
import { buildSceneProcesses } from './scene-process.mjs';

export async function analyze(options) {
  const start = performance.now();
  const workspace = await loadWorkspace(options);
  const filesById = new Map(workspace.files.map(file => [file.id, file]));
  const ctx = { ...workspace, nodes: [], edges: [], nodeMap: new Map(), edgeIds: new Set(),
    addNode(input) {
      const id = 'n-' + hash(JSON.stringify([input.fileId, input.kind, input.start, input.line, input.label, input.meta?.contextId])).slice(0, 20);
      if (this.nodeMap.has(id)) return this.nodeMap.get(id);
      const node = { id, ...input, projectId: filesById.get(input.fileId)?.projectId, conditions: input.conditions || [], meta: input.meta || {} };
      this.nodes.push(node); this.nodeMap.set(id, node); return node;
    },
    addEdge(from, to, kind, label, evidence = [], condition, resolution = 'static', contextId) {
      const id = 'e-' + hash(JSON.stringify([from, to, kind, condition, contextId])).slice(0, 20);
      if (this.edgeIds.has(id)) return;
      this.edgeIds.add(id); const edge = { id, from, to, kind, label, evidence, condition, resolution, contextId }; this.edges.push(edge); return edge;
    },
    diagnostic(code, message, fileId, line) { this.diagnostics.push({ code, message, fileId, line }); }
  };
  extract(ctx); extractVue(ctx); connectHttp(ctx, options); buildScenarios(ctx, options); buildSceneProcesses(ctx);
  const comparisonScope = { analyzerVersion: 'preview-static/15', entries: [...new Set(options.entries || [])].sort(), connections: [...new Set(options.connections || [])].sort(), apiPrefix: options.apiPrefix || '' };
  const fingerprint = hash(JSON.stringify([ctx.files.map(file => [file.id, file.hash]), options])).slice(0, 20);
  return { schemaVersion: 'codecartia-preview/1', snapshotId: `${new Date().toISOString().replace(/[:.]/g, '-')}-${fingerprint}`, createdAt: new Date().toISOString(), origin: 'static', sourceScanVersion: SOURCE_SCAN_VERSION, comparisonScope, projects: ctx.projects, files: ctx.files, nodes: ctx.nodes, edges: ctx.edges, scenarios: ctx.scenarios, integrations: ctx.integrations, resources: ctx.resources, connections: ctx.connections, diagnostics: ctx.diagnostics,
    resultHandoffs: ctx.resultHandoffs,
    objectProcesses: ctx.objectProcesses,
    coverage: { complete: false, files: ctx.files.length, durationMs: Math.round(performance.now() - start), supported: ['Vue 3 script setup、模板事件/字段/组件/ref 暴露、有限 props 与回调上下文', 'Vue defineEmits 字面量事件到同一组件使用位置父级监听的候选交接', 'JS/TS、Express 字面量路由、显式服务映射、Sequelize 读写', '组件挂载、用户操作、表单校验、回填、返回渲染与 cron 独立入口', '已匹配 HTTP 响应到后续 POST/PUT/PATCH 请求体的有界字段来源', '单个已解析 Axios 响应拦截器的返回值和拒绝传播'], limitations: ['静态条件化阅读，不执行目标工程；不证明运行时成功或设备完成。', 'HTTP 端点连接保留候选；未完整验证有序中间件、鉴权及动态路由。', '有限抽象解释：每步最多 450 次调用、1800 项记录；不支持完整循环、反射、任意动态注入与所有框架。', '输入/选择/保存是不同用户操作；阅读顺序不表示必然发生的执行顺序。', '资源读写关联仅表示使用同类对象，不自动证明同一实例或业务先后。', '组件事件只处理 defineEmits 与同一静态使用位置的唯一父级监听；每次操作最多展开 32 次事件、每条交接最多关联 160 项后续源码事实，动态组件/事件、多重监听及 Vue 完整运行时次序仍未知。', '客户端响应拦截器仅对单个可解析处理器进行有限静态传播；多拦截器顺序、请求拦截器、包装器与完整 Promise 时序仍未知。', '本预览使用独立交换格式，不代表 M1/G1、完整首版或 schema 0.3 验收通过。'] } };
}
