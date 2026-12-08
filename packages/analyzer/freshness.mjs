import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { SOURCE_SCAN_VERSION, SOURCE_FILE_BYTES, SOURCE_FILE_LIMIT, excludeSourceEntry, includeSourceFile, validSourcePath } from './source-policy.mjs';

export const FRESHNESS_BUDGET = Object.freeze({ files: SOURCE_FILE_LIMIT, entries: 50000, bytes: 64 * 1024 * 1024, depth: 80, durationMs: 15000 });
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const pathKey = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const key = (projectId, relative) => JSON.stringify([projectId, relative]);
const stable = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(field => a[field] === b[field]);

/** Only registered canonical roots are read. No disk source text is returned or published. */
export async function checkSourceFreshness(report, { roots, budget: requested = {}, signal } = {}) {
  if (report.schemaVersion !== 'codecartia-preview/1' || report.origin !== 'static' || !report.snapshotId || !Array.isArray(report.projects) || !Array.isArray(report.files)) throw new Error('只能检查有效的静态开发预览快照。');
  if (!Array.isArray(roots) || !roots.length) throw new Error('服务未登记可检查的工程目录。');
  const allowed = new Set(roots.map(pathKey)), projectIds = new Set(), projectRoots = new Set();
  for (const project of report.projects) {
    if (typeof project.root !== 'string' || !path.isAbsolute(project.root) || !allowed.has(pathKey(project.root)) || projectIds.has(project.id) || projectRoots.has(pathKey(project.root))) throw new Error('快照工程与已登记目录不一致。');
    projectIds.add(project.id); projectRoots.add(pathKey(project.root));
  }
  if (projectRoots.size !== allowed.size) throw new Error('快照工程与已登记目录不一致。');
  const budget = { ...FRESHNESS_BUDGET };
  for (const [name, value] of Object.entries(requested)) {
    if (!(name in budget) || !Number.isSafeInteger(value) || value < 1 || value > budget[name]) throw new Error('源码检查预算无效。');
    budget[name] = value;
  }
  const startedAt = new Date().toISOString(), started = performance.now(), usage = { files: 0, entries: 0, bytes: 0, durationMs: 0 };
  const rows = new Map(), originals = new Map(), ids = new Set(), issues = [], blocked = new Map(), capturedParents = new Set(), finished = new Set(), stoppedBy = new Set();
  const stop = Symbol('scan-budget');
  const checkpoint = () => {
    signal?.throwIfAborted();
    if (performance.now() - started >= budget.durationMs) { stoppedBy.add('durationMs'); throw stop; }
  };
  const issue = (projectId, relative, reason) => { issues.push({ projectId, path: relative, reason }); blocked.set(key(projectId, relative), reason); };
  for (const file of report.files) {
    if (!projectIds.has(file.projectId) || typeof file.path !== 'string' || typeof file.text !== 'string' || !file.id || ids.has(file.id) || originals.has(key(file.projectId, file.path))) throw new Error('快照文件身份或捕获文本无效。');
    ids.add(file.id); originals.set(key(file.projectId, file.path), file);
    for (let parent = path.posix.dirname(file.path); parent !== '.' && parent !== '/'; parent = path.posix.dirname(parent)) capturedParents.add(key(file.projectId, parent));
    rows.set(key(file.projectId, file.path), { projectId: file.projectId, path: file.path, fileId: file.id, snapshotHash: digest(file.text), diskHash: null, status: 'unknown', reason: '未检查' });
    if (!validSourcePath(file.path)) issue(file.projectId, file.path, '文件路径不在当前源码扫描范围内');
  }

  async function readFile(project, relative, absolute) {
    if (usage.files >= budget.files) { stoppedBy.add('files'); throw stop; }
    usage.files++;
    const rowKey = key(project.id, relative), original = originals.get(rowKey);
    const row = rows.get(rowKey) || { projectId: project.id, path: relative, fileId: null, snapshotHash: null, diskHash: null, status: 'unknown', reason: '未检查' };
    rows.set(rowKey, row);
    let handle;
    try {
      const named = await fs.lstat(absolute, { bigint: true });
      if (!named.isFile() || named.isSymbolicLink() || pathKey(await fs.realpath(absolute)) !== pathKey(absolute)) { row.reason = '路径已变为链接或非普通文件'; return; }
      if (named.size > BigInt(SOURCE_FILE_BYTES)) { row.reason = '文件超过 1 MiB，未读取'; return; }
      if (Number(named.size) + 1 > budget.bytes - usage.bytes) { stoppedBy.add('bytes'); throw stop; }
      handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || !stable(named, before)) { row.reason = '检查期间文件已变化，请重试'; return; }
      // Read one extra byte to detect growth, without unbounded readFile allocation.
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        checkpoint();
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        usage.bytes += bytesRead; length += bytesRead;
        if (!bytesRead) break;
      }
      const after = await handle.stat({ bigint: true });
      const finalNamed = await fs.lstat(absolute, { bigint: true });
      if (length !== Number(before.size) || !stable(before, after) || !stable(after, finalNamed) || finalNamed.isSymbolicLink() || pathKey(await fs.realpath(absolute)) !== pathKey(absolute)) { row.reason = '检查期间文件已变化，请重试'; return; }
      const text = buffer.subarray(0, length).toString('utf8');
      if (text.includes('\0')) { row.reason = '文件包含二进制空字符，未比较'; return; }
      row.diskHash = digest(text);
      row.status = original ? (text === original.text ? 'unchanged' : 'modified') : 'added';
      row.reason = null;
    } catch (error) {
      if (error === stop || signal?.aborted) throw error;
      row.reason = error.code === 'ENOENT' ? '检查期间文件消失，请重试' : `文件无法读取（${error.code || 'IO_ERROR'}）`;
    } finally { await handle?.close(); }
  }

  async function visit(project, relative = '', depth = 0) {
    checkpoint();
    if (depth > budget.depth) { stoppedBy.add('depth'); issue(project.id, relative, '目录深度超过检查上限'); return; }
    const absolute = path.join(project.root, relative);
    let directory;
    try {
      const stat = await fs.lstat(absolute);
      if (!stat.isDirectory() || stat.isSymbolicLink() || pathKey(await fs.realpath(absolute)) !== pathKey(absolute)) { issue(project.id, relative, '目录已变为链接或不可核验'); return; }
      directory = await fs.opendir(absolute);
      for await (const item of directory) {
        checkpoint();
        if (usage.entries >= budget.entries) { stoppedBy.add('entries'); throw stop; }
        usage.entries++;
        if (excludeSourceEntry(item.name)) continue;
        const child = relative ? `${relative}/${item.name}` : item.name;
        if (item.isSymbolicLink()) { issue(project.id, child, '符号链接未读取'); continue; }
        if (item.isDirectory()) {
          if (originals.has(key(project.id, child))) issue(project.id, child, '原文件已变为目录');
          await visit(project, child, depth + 1);
        } else {
          if (capturedParents.has(key(project.id, child))) issue(project.id, child, '原目录已变为文件，无法核验其下源码');
          if (includeSourceFile(child)) await readFile(project, child, path.join(absolute, item.name));
        }
      }
      // Recheck directory identity so a replaced directory is not reported as deletion.
      const after = await fs.lstat(absolute);
      if (after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || pathKey(await fs.realpath(absolute)) !== pathKey(absolute)) issue(project.id, relative, '检查期间目录已变化，请重试');
    } catch (error) {
      if (error === stop || signal?.aborted) throw error;
      issue(project.id, relative, `目录无法完整读取（${error.code || 'IO_ERROR'}）`);
    }
  }

  try {
    for (const project of report.projects) { await visit(project); finished.add(project.id); }
  } catch (error) { if (error !== stop) throw error; }
  signal?.throwIfAborted();
  for (const [rowKey, row] of rows) {
    let obstruction = blocked.get(key(row.projectId, ''));
    const parts = row.path.split('/');
    for (let count = 1; count <= parts.length && !obstruction; count++) obstruction = blocked.get(key(row.projectId, parts.slice(0, count).join('/')));
    if (obstruction) { row.status = 'unknown'; row.reason = obstruction; row.diskHash = null; }
    else if (row.reason === '未检查') {
      if (originals.has(rowKey) && finished.has(row.projectId)) { row.status = 'deleted'; row.reason = null; }
      else row.reason = '检查达到共享预算，此文件未核验';
    }
  }
  const files = [...rows.values()].sort((a, b) => a.projectId.localeCompare(b.projectId) || a.path.localeCompare(b.path, 'en'));
  const summary = { added: 0, modified: 0, deleted: 0, unchanged: 0, unknown: 0 };
  for (const row of files) summary[row.status]++;
  const scope = report.sourceScanVersion === SOURCE_SCAN_VERSION ? 'matched' : 'unknown';
  if (performance.now() - started >= budget.durationMs) stoppedBy.add('durationMs');
  const complete = !stoppedBy.size && !issues.length && !summary.unknown;
  usage.durationMs = Math.round(performance.now() - started);
  return { snapshotId: report.snapshotId, startedAt, checkedAt: new Date().toISOString(), scope,
    status: summary.added + summary.modified + summary.deleted ? 'changed' : complete && scope === 'matched' ? 'unchanged' : 'unknown',
    files, summary, issues, checkExecution: { complete, budget, usage, stoppedBy: [...stoppedBy] },
    limitations: ['只比较已登记工程中当前扫描规则接受的 UTF-8 捕获文本；排除目录、未支持格式及外部依赖不在检查范围。', '新增表示当前扫描取得而快照未捕获，不证明文件刚被创建；重命名按删除与新增呈现。', '检查是一次有起止时间的只读观察，不是原子文件系统快照，也不持续监控；检查后仍可能发生变化。', '检查不修改已有事实或源码，也不判断业务影响；请重新分析生成新快照后再进行影响对照。', ...(scope === 'unknown' ? ['旧快照缺少匹配的扫描规则版本；已捕获文本可核对，但完整捕获范围未核验。'] : [])] };
}
