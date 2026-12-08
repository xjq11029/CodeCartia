import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export function snapshotSummary(report) {
  return { snapshotId: report.snapshotId, createdAt: report.createdAt, schemaVersion: report.schemaVersion, origin: report.origin,
    projects: (report.projects || []).map(({ id, root, name }) => ({ id, root, name })),
    fileCount: report.files?.length || 0, scenarioCount: report.scenarios?.length || 0 };
}

export function sameWorkspace(a, b) {
  const key = value => JSON.stringify((value.projects || []).map(p => [p.id, p.root]).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))));
  return a.schemaVersion === b.schemaVersion && a.origin === b.origin && key(a) === key(b);
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}

async function atomicWrite(file, text) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, text, 'utf8'); await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

export function createSnapshotStore(reportPath) {
  const target = path.resolve(reportPath), directory = `${target}.snapshots`, catalogPath = path.join(directory, 'index.json');
  const archivePath = id => path.join(directory, `${createHash('sha256').update(id).digest('hex')}.json`);
  const catalog = async () => {
    const entries = await readJSON(catalogPath, []);
    if (!Array.isArray(entries) || entries.some(item => typeof item.snapshotId !== 'string') || new Set(entries.map(item => item.snapshotId)).size !== entries.length) throw new Error('历史快照目录索引无效。');
    return entries;
  };
  return {
    list: catalog,
    async get(snapshotId) {
      if (typeof snapshotId !== 'string' || !(await catalog()).some(item => item.snapshotId === snapshotId)) return null;
      const report = await readJSON(archivePath(snapshotId));
      if (report.snapshotId !== snapshotId) throw new Error('历史报告与登记的快照标识不一致。');
      return report;
    },
    async save(report) {
      if (typeof report.snapshotId !== 'string' || !report.snapshotId) throw new Error('不能保存没有标识的快照。');
      await fs.mkdir(path.dirname(target), { recursive: true });
      let lock;
      try { lock = await fs.open(`${target}.lock`, 'wx'); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('报告正在保存或存在未清理的写入锁，请检查保存进程。'); throw error; }
      try {
        const previous = await readJSON(target, null), entries = await catalog(), serialized = JSON.stringify(report);
        if (previous?.snapshotId === report.snapshotId && JSON.stringify(previous) !== serialized) throw new Error('同一快照标识不能覆盖为不同内容。');
        if (entries.some(item => item.snapshotId === report.snapshotId)) {
          const archived = await fs.readFile(archivePath(report.snapshotId), 'utf8');
          if (archived !== serialized) throw new Error('同一快照标识不能覆盖为不同内容。');
        }
        if (previous && previous.snapshotId !== report.snapshotId) {
          if (typeof previous.snapshotId !== 'string' || !previous.snapshotId) throw new Error('原报告没有快照标识，无法安全归档。');
          await fs.mkdir(directory, { recursive: true });
          const file = archivePath(previous.snapshotId), oldText = JSON.stringify(previous);
          let existing;
          try { existing = await fs.readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (existing !== undefined && existing !== oldText) throw new Error('原报告与已有历史快照内容冲突。');
          if (existing === undefined) await atomicWrite(file, oldText);
          if (!entries.some(item => item.snapshotId === previous.snapshotId)) {
            entries.push(snapshotSummary(previous)); await atomicWrite(catalogPath, JSON.stringify(entries));
          }
        }
        await atomicWrite(target, serialized);
      } finally { await lock.close(); await fs.rm(`${target}.lock`, { force: true }); }
    }
  };
}
