import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
const files = [];
async function visit(directory) { for (const item of await fs.readdir(directory, { withFileTypes: true })) { const name = path.join(directory, item.name); if (item.isDirectory()) await visit(name); else if (/\.(mjs|js)$/.test(name)) files.push(name); } }
for (const directory of ['apps', 'packages', 'tests', 'scripts']) await visit(directory);
for (const file of files) { try { new vm.SourceTextModule(await fs.readFile(file, 'utf8'), { identifier: file }); } catch (error) { console.error(file, error.message); process.exitCode = 1; break; } }
if (!process.exitCode) console.log(`语法检查通过：${files.length} 个 JS/ES Module 文件。`);
