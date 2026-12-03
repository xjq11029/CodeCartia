import path from 'node:path';

export function connectHttp(ctx, options) {
  const routes = ctx.nodes.filter(n => n.kind === 'route');
  const mounts = ctx.nodes.filter(n => n.kind === 'mount');
  function prefixes(key, seen = new Set()) {
    if (!key || seen.has(key)) return [];
    const next = new Set([...seen, key]);
    const parents = mounts.filter(n => n.meta.targetRouterKey === key);
    if (!parents.length) return [''];
    return parents.flatMap(m => typeof m.meta.path === 'string' ? prefixes(m.meta.routerKey, next).map(p => path.posix.join(p, m.meta.path)) : []);
  }
  for (const route of routes) route.meta.fullPaths = typeof route.meta.path === 'string' ? prefixes(route.meta.routerKey).map(prefix => '/' + path.posix.join(prefix, route.meta.path).replace(/^\//, '')) : [];
  const projectId = name => ctx.projects.find(p => p.name === name || p.id === name)?.id;
  const connections = (options.connections || []).map(value => {
    const [from, to] = value.split('=');
    if (!projectId(from) || !projectId(to)) throw new Error(`--connect 必须引用已登记工程名称：${value}`);
    return { from: projectId(from), to: projectId(to), basePath: options.apiPrefix || '' };
  });
  ctx.httpMatches = new Map();
  for (const request of ctx.nodes.filter(n => n.kind === 'http-request' && n.meta.path)) {
    const configured = connections.filter(c => c.from === request.projectId);
    const targets = configured.length ? configured : [{ to: request.projectId, basePath: options.apiPrefix || '' }];
    const matches = [];
    for (const target of targets) {
      const fullPath = '/' + path.posix.join(target.basePath, request.meta.path).replace(/^\//, '');
      for (const route of routes.filter(r => r.projectId === target.to && r.meta.method === request.meta.method && r.meta.fullPaths.includes(fullPath))) {
        matches.push(route);
        ctx.addEdge(request.id, route.id, 'http-match', `${request.meta.method} ${fullPath}`, [request, route].map(n => ({ fileId: n.fileId, line: n.line, endLine: n.endLine })), configured.length ? '按显式登记的服务映射连接；有序中间件与部署仍需核对' : '同工程端点；有序中间件仍需核对', 'candidate');
      }
    }
    ctx.httpMatches.set(request.id, matches);
  }
  ctx.connections = connections;
}
