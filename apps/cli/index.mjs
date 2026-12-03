import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../../packages/analyzer/index.mjs';
import { createReaderServer } from '../server/index.mjs';

export async function parseArgs(args) {
  const options = { projects: [], connections: [], entries: [], apiPrefix: '', port: 4173, out: '.codecartia/report.json' };
  const command = args.shift() || 'serve';
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--help') return { command: 'help', options };
    const value = args[++i];
    if (value === undefined) throw new Error(`${flag} 缺少参数。`);
    if (flag === '--project') options.projects.push(value);
    else if (flag === '--connect') options.connections.push(value);
    else if (flag === '--entry') options.entries.push(value.replaceAll('\\', '/'));
    else if (flag === '--api-prefix') options.apiPrefix = value;
    else if (flag === '--port') options.port = Number(value);
    else if (flag === '--out') options.out = value;
    else if (flag === '--workspace') Object.assign(options, JSON.parse(await fs.readFile(value, 'utf8')));
    else throw new Error(`未知参数：${flag}`);
  }
  if (!options.projects.length && command !== 'help') {
    try { Object.assign(options, JSON.parse(await fs.readFile('.codecartia/workspace.json', 'utf8'))); } catch { /* analyze() explains missing project input */ }
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('--port 必须是 0–65535 的整数。');
  if (options.apiPrefix && !options.apiPrefix.startsWith('/')) throw new Error('--api-prefix 只接受路径前缀，例如 /api。');
  return { command, options };
}
export async function saveReport(report, options) {
  const target = path.resolve(options.out); await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(report), 'utf8'); await fs.rename(temporary, target);
  await fs.mkdir('.codecartia', { recursive: true });
  await fs.writeFile('.codecartia/workspace.json', JSON.stringify({ ...options, projects: options.projects.map(p => path.resolve(p)) }, null, 2));
}
async function main() {
  const { command, options } = await parseArgs(process.argv.slice(2));
  if (command === 'help') { console.log('pnpm analyze --project <目录> [--project <目录>] [--connect 前端工程名=后端工程名 --api-prefix /api] [--entry 工程名:页面路径]\npnpm start（重用 .codecartia/workspace.json；仅监听 127.0.0.1）'); return; }
  if (!['analyze', 'serve'].includes(command)) throw new Error('命令应为 analyze 或 serve。');
  console.log('正在只读分析工程源码…');
  const report = await analyze(options); await saveReport(report, options);
  console.log(`分析完成：${report.files.length} 个文件，${report.nodes.length} 个事实，${report.scenarios.length} 个场景；报告 ${path.resolve(options.out)}`);
  if (command === 'serve') {
    const reader = await createReaderServer({ report, options, analyze, saveReport });
    console.log(`CodeCartia 本地阅读器：http://127.0.0.1:${reader.port}`);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
