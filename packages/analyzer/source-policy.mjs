import path from 'node:path';

// Shared by capture and freshness checks; bump the version when selection changes.
export const SOURCE_SCAN_VERSION = 'preview-source/1';
export const SOURCE_FILE_BYTES = 1024 * 1024;
export const SOURCE_FILE_LIMIT = 6000;
export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue'];
const excluded = new Set(['node_modules', '.git', '.pnpm-store', '.codecartia', 'dist', 'coverage', 'output', 'artifacts', 'deploy', 'public', '.screenshots', 'vendor', '__pycache__']);
export const excludeSourceEntry = name => name.startsWith('.') || excluded.has(name);
export const includeSourceFile = relative => SOURCE_EXTENSIONS.includes(path.posix.extname(relative)) || ['package.json', 'tsconfig.json', 'jsconfig.json'].includes(path.posix.basename(relative)) || relative.startsWith('bin/');
export const validSourcePath = relative => typeof relative === 'string' && relative.length > 0 && !/[\\:\0]/.test(relative) && relative.split('/').every(part => part && !excludeSourceEntry(part)) && includeSourceFile(relative);
