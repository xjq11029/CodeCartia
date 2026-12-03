import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';

export const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const excluded = new Set(['node_modules', '.git', '.pnpm-store', '.codecartia', 'dist', 'coverage', 'output', 'artifacts', 'deploy', 'public', '.screenshots', 'vendor', '__pycache__']);
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue'];
export async function loadWorkspace(options) {
  if (!options.projects?.length) throw new Error('请至少使用一个 --project 指定源码工程。');
  const files = [], projects = [], diagnostics = [];
  for (const input of options.projects) {
    const root = await fs.realpath(path.resolve(input));
    if (projects.some(p => p.root === root)) continue;
    if (!(await fs.stat(root)).isDirectory()) throw new Error(`工程不是目录：${root}`);
    const id = `p-${hash(root).slice(0, 12)}`, name = path.basename(root);
    const project = { id, name, root, frameworks: {}, aliases: { '@/*': ['src/*'] } };
    projects.push(project);
    const visit = async directory => {
      const entries = (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
      for (const item of entries) {
        if (item.isSymbolicLink() || item.name.startsWith('.') || excluded.has(item.name)) continue;
        const absolute = path.join(directory, item.name), relative = path.relative(root, absolute).replaceAll('\\', '/');
        if (item.isDirectory()) { await visit(absolute); continue; }
        if (!extensions.includes(path.extname(item.name)) && !['package.json', 'tsconfig.json', 'jsconfig.json'].includes(item.name) && !relative.startsWith('bin/')) continue;
        if (files.length >= 6000) throw new Error('输入超过 6000 个文件；请缩小工程范围。');
        const stat = await fs.stat(absolute);
        if (stat.size > 1024 * 1024) { diagnostics.push({ code: 'FILE_BUDGET', message: `跳过超过 1 MiB 的文件：${name}/${relative}` }); continue; }
        const text = await fs.readFile(absolute, 'utf8');
        if (text.includes('\0')) continue;
        files.push({ id: `${id}/${relative}`, projectId: id, path: relative, hash: hash(text), text });
        if (relative === 'package.json') {
          try { const pkg = JSON.parse(text); project.frameworks = { ...pkg.dependencies, ...pkg.devDependencies }; } catch { diagnostics.push({ code: 'PACKAGE_JSON', message: `${name} 的 package.json 无法读取。` }); }
        }
        if (['tsconfig.json', 'jsconfig.json'].includes(relative)) {
          const parsed = ts.parseConfigFileTextToJson(relative, text).config;
          const compiler = parsed?.compilerOptions;
          if (compiler?.paths) project.aliases = Object.fromEntries(Object.entries(compiler.paths).map(([key, values]) => [key, values.map(value => path.posix.join(compiler.baseUrl || '.', value))]));
          if (parsed?.extends) diagnostics.push({ code: 'CONFIG_EXTENDS', message: `${name} 的继承配置未执行；仅采用当前文件中的静态 paths。` });
        }
      }
    };
    await visit(root);
  }
  const fileMap = new Map(files.map(file => [file.id, file]));
  function resolveFile(fromId, specifier) {
    const from = fileMap.get(fromId), project = projects.find(p => p.id === from?.projectId);
    if (!from || !project) return;
    const candidates = [];
    if (specifier.startsWith('.')) candidates.push(path.posix.join(path.posix.dirname(from.path), specifier));
    else for (const [pattern, values] of Object.entries(project.aliases)) {
      const [prefix, suffix = ''] = pattern.split('*');
      if (pattern.includes('*') ? specifier.startsWith(prefix) && specifier.endsWith(suffix) : specifier === pattern) {
        const part = pattern.includes('*') ? specifier.slice(prefix.length, suffix ? -suffix.length : undefined) : '';
        candidates.push(...values.map(value => value.replace('*', part)));
      }
    }
    for (const candidate of candidates) for (const relative of [candidate, ...extensions.map(ext => candidate + ext), ...extensions.map(ext => `${candidate}/index${ext}`)]) {
      const file = fileMap.get(`${project.id}/${path.posix.normalize(relative)}`);
      if (file) return file;
    }
  }
  return { files, projects, diagnostics, resolveFile };
}
