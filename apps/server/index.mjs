import http from 'node:http';
import fs from 'node:fs/promises';

export async function createReaderServer({ report, options, analyze, saveReport = async () => {} }) {
  let current = report, running = false, lastError = null;
  const assets = new Map();
  for (const [url, file, type] of [['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/styles.css', 'styles.css', 'text/css']]) assets.set(url, { text: await fs.readFile(new URL(`../web/${file}`, import.meta.url), 'utf8'), type });
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
    const authority = `127.0.0.1:${server.address().port}`;
    if (![authority, `localhost:${server.address().port}`].includes(req.headers.host)) return json(403, { error: '仅允许本机阅读器地址。' });
    if (req.headers.origin && ![`http://${authority}`, `http://localhost:${server.address().port}`].includes(req.headers.origin)) return json(403, { error: '拒绝其他网页触发本地分析。' });
    const url = new URL(req.url, `http://${authority}`);
    if (req.method === 'GET' && url.pathname === '/api/report') return json(200, current);
    if (req.method === 'GET' && url.pathname === '/api/status') return json(200, { snapshotId: current.snapshotId, running, error: lastError });
    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      if (running) return json(409, { error: '已有分析进行中，请等待完成。' });
      if (!req.headers['content-type']?.startsWith('application/json')) return json(415, { error: '需要 application/json。' });
      let bytes = 0;
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 4096) return json(413, { error: '请求体过大。' }); }
      running = true; lastError = null; json(202, { running: true, snapshotId: current.snapshotId });
      setImmediate(async () => {
        try { const next = await analyze(options); await saveReport(next, options); current = next; }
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
