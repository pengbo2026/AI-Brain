import { readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

const ignoredDirectories = new Set([
  '.git',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.cache',
  '.mh',
  '.tmp',
  'coverage',
  'node_modules',
  'target',
  '_管理',
  '01_信息库',
  '02_知识库',
  '03_工具库',
]);

const excludedFileNames = new Set(['.env', '.env.local', '.env.production', 'credentials.json', 'id_rsa', 'id_ed25519']);
const excludedExtensions = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx', '.sqlite', '.sqlite3', '.db']);
const secretKeyPattern = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|client[_-]?secret|\bkey)/i;

async function visitDirectory(directory, output, limit, options, progress) {
  if (options.shouldStop?.()) return true;
  if (output.length >= limit) return false;

  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') return false;
    throw error;
  }

  for (const entry of entries) {
    if (options.shouldStop?.()) return true;
    if (output.length >= limit) return false;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (ignoredDirectories.has(entry.name.toLowerCase())) continue;
      const stopped = await visitDirectory(path, output, limit, options, progress);
      if (stopped) return true;
      continue;
    }
    if (!entry.isFile() || isSensitiveFile(path)) continue;
    try {
      const details = await stat(path);
      output.push({ path, size: details.size, modifiedAt: details.mtime, modifiedAtMs: details.mtimeMs, createdAt: details.birthtime });
      progress.count += 1;
      if (options.onProgress && progress.count % options.progressEvery === 0) {
        await options.onProgress(progress.count);
      }
    } catch {
      // Files can be moved or removed while Codex is working in the folder.
    }
  }
  return false;
}

function isSensitiveFile(path) {
  const fileName = basename(path).toLowerCase();
  const extension = fileName.slice(fileName.lastIndexOf('.'));
  return excludedFileNames.has(fileName)
    || /^\.env(?:\..+)?$/i.test(fileName)
    || excludedExtensions.has(extension)
    || /(?:^|[._-])(secret|credentials)(?:[._-]|$)/i.test(fileName);
}

export function codexObjectTypeForFile(path) {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  const fileName = basename(path).toLowerCase();
  if (fileName === 'skill.md' && normalized.includes('/skills/')) return 'codex_skill';
  if (fileName === 'agents.md' || fileName === 'agents.override.md') return 'codex_project_instruction';
  if (fileName === 'config.toml' && normalized.includes('/.codex/')) return 'codex_mcp_config';
  return 'codex_task_output';
}

export function redactSensitiveText(sourceText) {
  let redacted = sourceText
    .replace(/(^\s*env\s*=\s*\{)([^}]*)(\})/gim, (_match, start, values, end) => {
      const safeValues = values.replace(/(["']?[A-Za-z_][\w-]*["']?\s*=\s*)("[^"]*"|'[^']*'|[^,]+)/g, '$1"[已脱敏]"');
      return `${start}${safeValues}${end}`;
    })
    .replace(/^([ \t]*["']?[\w.-]+["']?[ \t]*=[ \t]*)("(?:[^"\\]|\\.)*"|'[^']*'|[^#\r\n]+)([ \t]*(?:#.*)?)$/gm, (line, assignment, value, ending) => {
      const key = assignment.replace(/["'\s=]/g, '');
      return secretKeyPattern.test(key) ? `${assignment}"[已脱敏]"${ending}` : line;
    })
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization)\b\s*[:=]\s*)(["'])(.*?)\2/gi, '$1"[已脱敏]"')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{12,}/gi, 'Bearer [已脱敏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[A-Z0-9]{16})\b/g, '[已脱敏]');
  return redacted;
}

export async function listWorkspaceFiles(root, limit = 30_000, options = {}) {
  const files = [];
  const normalizedOptions = {
    shouldStop: options.shouldStop,
    onProgress: options.onProgress,
    progressEvery: Math.max(1, Number(options.progressEvery) || 1_000),
  };
  const stopped = await visitDirectory(resolve(root), files, limit, normalizedOptions, { count: 0 });
  return { files, truncated: !stopped && files.length >= limit, stopped };
}

export async function listCodexToolConfigFiles(codexHome, workspaceRoots) {
  const candidates = new Set([
    join(codexHome, 'config.toml'),
    join(codexHome, 'AGENTS.md'),
  ]);
  const skillDirectories = [join(codexHome, 'skills')];
  for (const root of workspaceRoots) {
    candidates.add(join(root, 'AGENTS.md'));
    candidates.add(join(root, 'AGENTS.override.md'));
    candidates.add(join(root, '.codex', 'config.toml'));
    skillDirectories.push(join(root, '.codex', 'skills'));
  }

  const skillFiles = [];
  for (const directory of skillDirectories) {
    const found = await listWorkspaceFiles(directory, 5_000);
    skillFiles.push(...found.files.filter((file) => basename(file.path).toLowerCase() === 'skill.md'));
  }
  for (const file of skillFiles) candidates.add(file.path);

  const files = [];
  for (const path of candidates) {
    if (isSensitiveFile(path)) continue;
    try {
      const details = await stat(path);
      if (details.isFile() && details.size <= 10 * 1024 * 1024) {
        files.push({ path, size: details.size, modifiedAt: details.mtime, modifiedAtMs: details.mtimeMs, createdAt: details.birthtime });
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    }
  }
  return files;
}
