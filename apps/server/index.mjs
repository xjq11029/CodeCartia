import http from 'node:http';
import fs from 'node:fs/promises';
import { snapshotSummary, sameWorkspace } from '../../packages/snapshots/store.mjs';

export async function createReaderServer({ report, options, analyze, saveReport = async () => {}, snapshotStore }) {
  let current = report, running = false, lastError = null;
  const history = new Map();
  const listSnapshots = async () => {
    const saved = snapshotStore ? await snapshotStore.list() : [...history.values()].map(snapshotSummary);
    const summaries = new Map(saved.filter(item => sameWorkspace(item, current)).map(item => [item.snapshotId, item]));
    summaries.set(current.snapshotId, snapshotSummary(current));
    return [...summaries.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || b.snapshotId.localeCompare(a.snapshotId));
  };
  const assets = new Map();
  assets.set('/comparison.js', { text: await fs.readFile(new URL('../web/comparison.js', import.meta.url), 'utf8'), type: 'text/javascript' });
  for (const [url, file, type] of [['/', '../web/index.html', 'text/html'], ['/app.js', '../web/app.js', 'text/javascript'], ['/styles.css', '../web/styles.css', 'text/css'], ['/impact.mjs', '../../packages/query/impact.mjs', 'text/javascript'], ['/snapshot-diff.mjs', '../../packages/query/snapshot-diff.mjs', 'text/javascript']]) assets.set(url, { text: await fs.readFile(new URL(file, import.meta.url), 'utf8'), type });
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
    const authority = `127.0.0.1:${server.address().port}`;
    if (![authority, `localhost:${server.address().port}`].includes(req.headers.host)) return json(403, { error: '仅允许本机阅读器地址。' });
    if (req.headers.origin && ![`http://${authority}`, `http://localhost:${server.address().port}`].includes(req.headers.origin)) return json(403, { error: '拒绝其他网页触发本地分析。' });
    const url = new URL(req.url, `http://${authority}`);
    if (req.method === 'GET' && ['/api/report', '/api/snapshots'].includes(url.pathname)) {
      try {
        if (url.pathname === '/api/snapshots') return json(200, { currentSnapshotId: current.snapshotId, snapshots: await listSnapshots() });
        if (!url.searchParams.has('snapshotId')) return json(200, current);
        const ids = url.searchParams.getAll('snapshotId'), id = ids[0];
        if (ids.length !== 1 || !id || id.length > 200) return json(400, { error: '快照标识无效。' });
        if (id === current.snapshotId) return json(200, current);
        if (!(await listSnapshots()).some(item => item.snapshotId === id)) return json(404, { error: '当前登记范围内没有该快照。' });
        const saved = snapshotStore ? await snapshotStore.get(id) : history.get(id);
        if (!saved || saved.snapshotId !== id || !sameWorkspace(saved, current)) return json(404, { error: '该历史快照不可用。' });
        return json(200, saved);
      } catch { return json(500, { error: '历史快照无法读取，请检查报告与目录索引。' }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/status') return json(200, { snapshotId: current.snapshotId, running, error: lastError });
    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      if (running) return json(409, { error: '已有分析进行中，请等待完成。' });
      if (!req.headers['content-type']?.startsWith('application/json')) return json(415, { error: '需要 application/json。' });
      let bytes = 0;
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 4096) return json(413, { error: '请求体过大。' }); }
      if (running) return json(409, { error: '已有分析进行中，请等待完成。' });
      running = true; lastError = null; json(202, { running: true, snapshotId: current.snapshotId });
      setImmediate(async () => {
        try {
          const next = await analyze(options);
          if (!sameWorkspace(next, current)) throw new Error('重新分析的工程范围发生变化，请重新启动阅读器。');
          if (!next.snapshotId || next.snapshotId === current.snapshotId || (await listSnapshots()).some(item => item.snapshotId === next.snapshotId)) throw new Error('重新分析必须生成新的快照标识。');
          await saveReport(next, options);
          if (!snapshotStore) history.set(current.snapshotId, current);
          current = next;
        }
        catch (error) { lastError = error.message; }
        finally { running = false; }
      });
      return;
    }
    const asset = assets.get(url.pathname);
    if (req.method === 'GET' && asset) {
      res.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'" }); res.end(asset.text); return;
    }
    json(404, { error: '未找到资源。' });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 4173, '127.0.0.1', resolve); });
  return { server, port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}
