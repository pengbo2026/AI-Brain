import { createServer } from 'node:http';
import { thinkRouter } from './think-chat.mjs';
import { deleteDatabaseSelection, validateSelection } from './bulk-delete.mjs';
import {
  cognitionCandidate,
  extractionBusy,
  dashboard,
  listCognitionCandidatesInTransit,
  restoreCognitionCandidate,
  reviewCognition,
  runCognitionExtraction,
} from './cognition-workflow.mjs';
import { existsSync, createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createOperationLog, updateOperationLog, finishOperationLog, OPERATION_TYPE_LABELS, filterAndPageOperationLogs, compactOperationResult } from './operation-log.mjs';
import { fileParserSupports, getFileParserStatus, getMediaProcessingStatus, mediaProcessingSupports, parseDocumentFile, runImageOCR, transcribeMedia } from './file-parser-client.mjs';
import { basename, dirname, extname, join, normalize, resolve, sep, win32 as win32Path } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  closeDatabase,
  acceptAnalysisProposal,
  completeAnalysisRun,
  createAnalysisRun,
  failAnalysisRun,
  getAnalysisQueueCounts,
  getIntakeTrend,
  listAnalysisProposals,
  listDatabaseRecords,
  listLibraryEntries,
  libraryGraph,
  listLibraryRelationSources,
  createLibraryRelation,
  updateLibraryRelation,
  editLibraryEntry,
  mediaQueueEntries,
  ensureDeletionSchema,
  ensureAssociationSchema,
  ensureStructuredRelationsSchema,
  pool,
  listAnalysisRecords,
  listPendingAnalysisDataIds,
  listTransitEntries,
  moveEntryToTransit,
  pingDatabase,
  reviewAnalysisProposal,
  saveCodexSessionToDatabase,
  getCodexRecordLibraryState,
  saveInformationEdit,
  saveRecordToDatabase,
  searchDatabaseSemantically,
  syncSidecarRecords,
  updateInformationRecordMetadata,
  updateCodexSessionDisplayTitle,
  verifyToolCandidate,
  restoreEntryFromTransit,
} from './database.mjs';
import { getEmbeddingStatus } from './embedding.mjs';
import { listRecaps, runRecap, queueRecapCandidates } from './recap-workflow.mjs';
import { analyzeTextRecord, getAnalysisAgentStatus, runAnalysisAgentSyntheticSelfTest } from './analysis-agent-client.mjs';
import { decompressCodexSessionBytes, extractQuestionTitle, listCodexSessionFiles, mergeCodexSessions, parseCodexSession } from './codex-session.mjs';
import { sessionDetail, sessionSummary } from './session-view.mjs';
import { analysisChunksForConversation, conversationMessageChunks, conversationTurnRanges, createConversationSummaryInput } from './conversation-analysis.mjs';
import { codexAnalysisScreeningVersion, screenCodexArtifact, screenCodexConversation, screenStoredCodexConversation } from './codex-analysis-screen.mjs';
import { codexObjectTypeForFile, listCodexToolConfigFiles, listWorkspaceFiles, redactSensitiveText } from './codex-file-sources.mjs';

const appDirectory = fileURLToPath(new URL('.', import.meta.url));
const {version: appVersion} = JSON.parse(await readFile(join(appDirectory, 'package.json'), 'utf8'));
const publicDirectory = join(appDirectory, 'public');
const dataRoot = process.env.AI_INFRA_DATA_ROOT || join(appDirectory, '..', 'data');
const originalDirectory = join(dataRoot, '01_信息库', '原件', 'codex');
const recordDirectory = join(dataRoot, '_管理', 'import_records');
const logDirectory = join(dataRoot, '01_信息库', '运行记录');
const managementDirectory = join(dataRoot, '_管理');
const objectStoreDirectory = join(managementDirectory, 'object_store');
const derivativeDirectory = join(dataRoot, '01_信息库', '解析产物');
const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
const codexSettingsPath = join(managementDirectory, 'codex_sync_settings.json');
const codexStatePath = join(managementDirectory, 'codex_sync_state.json');
const analysisApiKeyPath = join(managementDirectory, 'agent_secrets', 'analysis_api_key');
const port = Number(process.env.PORT || 4173);
const maximumUploadBytes = 200 * 1024 * 1024;
const objectStorageThresholdBytes = 50 * 1024 * 1024;
const maximumCodexSessionBytes = 512 * 1024 * 1024;
const codexSessionParserVersion = 3;
const codexSessionTitleVersion = 3;
const textExtractionVersion = 4;
const mediaProcessingVersion = 2;
const analysisContractFailureMessages = new Set([
  '认知信号或非分流分类不能生成条目草稿。',
  '无候选状态不应包含分类结果。',
]);
const analysisInputVersion = '0.2.1';
const analysisBatchVersion = `${analysisInputVersion}-turn-batch`;
const selectedConversationAnalysisVersion = 'conversation-selection-v1';
const codexPollIntervalMs = 60 * 1000;
const codexQuietPeriodMs = 2 * 60 * 1000;
const maximumWorkspaceFileBytes = 200 * 1024 * 1024;
const maximumCollectedFilesPerRun = 500;
const workspaceCollectionGraceMs = 10 * 60 * 1000;
const approvedWorkspaceRoots = process.env.AI_BRAIN_CODEX_WORKSPACES
  ? process.env.AI_BRAIN_CODEX_WORKSPACES.split('|').filter(Boolean)
  : [dataRoot];
const workspacePathBindings = [
  [process.env.AI_INFRA_DATA_DIR, dataRoot],
  [process.env.MOTIONHARNESS_WORKSPACE_DIR, '/workspaces/motionharness'],
  [process.env.VIDEO_WORKSPACE_DIR, '/workspaces/video'],
  [process.env.Y_PLAN_WORKSPACE_DIR, '/workspaces/yplan'],
  ...(process.env.AI_BRAIN_CODEX_WORKSPACE_MAP || '')
    .split('|')
    .map((entry) => entry.split('=>'))
    .filter(([host, runtime]) => host && runtime)
    .map(([host, runtime]) => [host, runtime]),
].filter(([host, runtime]) => host && runtime && (process.platform === 'win32' || existsSync(runtime)));

function normalizedWindowsPath(value) {
  return win32Path.normalize(String(value || '').replace(/\//g, '\\')).replace(/[\\]+$/, '').toLowerCase();
}

function mapCodexPathToRuntime(pathValue, basePath = '') {
  const value = String(pathValue || '').trim();
  if (!value) return '';
  const isWindowsAbsolute = /^[a-z]:[\\/]/i.test(value) || win32Path.isAbsolute(value);
  if (isWindowsAbsolute) {
    const normalizedValue = normalizedWindowsPath(value);
    for (const [hostRoot, runtimeRoot] of workspacePathBindings) {
      const normalizedRoot = normalizedWindowsPath(hostRoot);
      if (normalizedValue !== normalizedRoot && !normalizedValue.startsWith(`${normalizedRoot}\\`)) continue;
      const relativePath = win32Path.relative(hostRoot, value);
      return relativePath ? join(runtimeRoot, ...relativePath.split(win32Path.sep)) : resolve(runtimeRoot);
    }
    return process.platform === 'win32' ? resolve(value) : value;
  }
  if (value.startsWith('/')) return resolve(value);
  const mappedBase = basePath ? mapCodexPathToRuntime(basePath) : '';
  return mappedBase ? resolve(mappedBase, value) : resolve(value);
}

function runtimeWorkspaceEntries() {
  return (codexSyncSettings?.workspace_roots || [])
    .map((configuredRoot) => ({ configuredRoot, runtimeRoot: mapCodexPathToRuntime(configuredRoot) }))
    .filter(({ runtimeRoot }) => runtimeRoot && existsSync(runtimeRoot));
}

function isPathInsideRoot(pathValue, rootValue) {
  const filePath = resolve(pathValue).toLowerCase();
  const rootPath = resolve(rootValue).toLowerCase();
  return filePath === rootPath || filePath.startsWith(`${rootPath}${sep}`);
}
const textExtensions = new Set([
  '.json', '.jsonl', '.jsonc', '.md', '.txt', '.html', '.htm', '.csv', '.xml', '.yaml', '.yml', '.log',
  '.svg', '.sql', '.css', '.toml', '.ini', '.conf', '.cfg', '.properties', '.sh', '.bat', '.ps1',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
]);
const imageExtensionSet = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.tif', '.tiff', '.webp']);
const mimeTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.jpg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
]);
let codexSyncRunning = false;
let codexCollectionRunning = false;
let codexCollectionStopRequested = false;
let codexCollectionOperationId = null;
let mediaProcessingCurrentDataId = null;
let analysisRunRunning = false;
let analysisRunCurrentItem = null;
let lastAutomaticAnalysis = null;
let codexSyncSettings;
let codexSyncState;
let operationLogWriteQueue = Promise.resolve();

async function readJsonFile(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  }
}

async function writeJsonFileAtomically(path, value) {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  await rename(temporaryPath, path);
}

async function writeAnalysisApiKeyAtomically(apiKey) {
  await mkdir(dirname(analysisApiKeyPath), { recursive: true });
  const temporaryPath = `${analysisApiKeyPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, apiKey ? `${apiKey}\n` : '', { flag: 'wx', mode: 0o600 });
  await rename(temporaryPath, analysisApiKeyPath);
}

async function initializeCodexSync() {
  await mkdir(managementDirectory, { recursive: true });
  codexSyncSettings = await readJsonFile(codexSettingsPath, null);
  if (!codexSyncSettings) {
    codexSyncSettings = { auto_enabled: true, auto_after: new Date().toISOString(), workspace_roots: approvedWorkspaceRoots };
    await writeJsonFileAtomically(codexSettingsPath, codexSyncSettings);
  } else {
    if (typeof codexSyncSettings.auto_enabled !== 'boolean') codexSyncSettings.auto_enabled = true;
    if (!Number.isFinite(Date.parse(codexSyncSettings.auto_after))) {
      codexSyncSettings.auto_after = new Date().toISOString();
    }
    if (!Array.isArray(codexSyncSettings.workspace_roots)) {
      codexSyncSettings.workspace_roots = approvedWorkspaceRoots;
    }
    const configuredRoots = [];
    for (const root of codexSyncSettings.workspace_roots.filter(Boolean)) {
      const mappedRoot = mapCodexPathToRuntime(root);
      const comparisonKey = mappedRoot && existsSync(mappedRoot) ? resolve(mappedRoot).toLowerCase() : String(root).toLowerCase();
      if (configuredRoots.some((existingRoot) => {
        const existingMappedRoot = mapCodexPathToRuntime(existingRoot);
        const existingKey = existingMappedRoot && existsSync(existingMappedRoot) ? resolve(existingMappedRoot).toLowerCase() : String(existingRoot).toLowerCase();
        return existingKey === comparisonKey;
      })) continue;
      configuredRoots.push(root);
    }
    for (const approvedRoot of approvedWorkspaceRoots) {
      const runtimeRoot = mapCodexPathToRuntime(approvedRoot);
      if (!runtimeRoot || !existsSync(runtimeRoot)) continue;
      const alreadyConfigured = configuredRoots.some((root) => {
        const mappedRoot = mapCodexPathToRuntime(root);
        return mappedRoot && resolve(mappedRoot).toLowerCase() === resolve(runtimeRoot).toLowerCase();
      });
      if (!alreadyConfigured) configuredRoots.push(approvedRoot);
    }
    codexSyncSettings.workspace_roots = configuredRoots;
    await writeJsonFileAtomically(codexSettingsPath, codexSyncSettings);
  }
  codexSyncState = await readJsonFile(codexStatePath, { files: {}, last_run: null });
  codexSyncState.files ||= {};
  const migrateHistory = !codexSyncState.history_initialized;
  codexSyncState.operation_logs ||= [];
  codexSyncState.histories ||= {};
  for (const type of ['codex', 'project_materials', 'media', 'storage']) {
    codexSyncState.histories[type] ||= [];
  }
  if (migrateHistory && !codexSyncState.histories.codex.length && codexSyncState.last_run) {
    codexSyncState.histories.codex.push(codexSyncState.last_run);
  }
  if (migrateHistory && !codexSyncState.histories.project_materials.length && codexSyncState.last_project_material_import) {
    codexSyncState.histories.project_materials.push(codexSyncState.last_project_material_import);
  }
  if (migrateHistory && !codexSyncState.histories.media.length && codexSyncState.last_media_backfill) {
    codexSyncState.histories.media.push(codexSyncState.last_media_backfill);
  }
  if (codexSyncState.last_run?.mode === 'manual' && !codexSyncState.last_manual_run) {
    codexSyncState.last_manual_run = codexSyncState.last_run;
  }
  if (codexSyncState.last_run?.mode === 'automatic' && !codexSyncState.last_automatic_run) {
    codexSyncState.last_automatic_run = codexSyncState.last_run;
  }
  for (const log of codexSyncState.operation_logs) {
    if (log.status === 'completed' && Number.isFinite(log.progress?.total)) log.progress.completed = log.progress.total;
    if (log.status === 'running') {
      const at = new Date().toISOString();
      const interrupted = finishOperationLog(log, { status: 'interrupted', summary: 'AI Brain 重启时任务仍未结束。可重新运行该任务。', at });
      Object.assign(log, interrupted);
    }
  }
  // Older records predate operation IDs. Assign stable keys once so pagination never uses a row index.
  for (const history of Object.values(codexSyncState.histories)) {
    for (const item of history) item.operation_id ||= 'legacy_' + randomUUID();
  }
  codexSyncState.history_initialized = true;
  if (migrateHistory && !codexSyncState.operation_logs.length) {
    for (const [type, history] of Object.entries(codexSyncState.histories)) {
      if (!OPERATION_TYPE_LABELS[type]) continue;
      for (const result of history) {
        const operationId = result.operation_id || 'legacy_' + type + '_' + randomUUID();
        const summary = result.failed ? '历史运行结束，失败 ' + result.failed + ' 项' : '历史运行已完成';
        let log = createOperationLog({ operationId, type, title: OPERATION_TYPE_LABELS[type], mode: result.mode || null, total: result.selected || result.found || null, startedAt: result.started_at || result.completed_at || new Date().toISOString() });
        log = updateOperationLog(log, { message: summary, current: '', completed: result.selected || result.found || 0, tone: result.failed ? 'error' : 'success', at: result.completed_at || result.started_at || new Date().toISOString() });
        log.status = result.failed ? 'failed' : 'completed';
        log.completed_at = result.completed_at || result.started_at || null;
        log.result = compactOperationResult(result);
        log.item_results = (result.item_results || []).slice(-200);
        log.events = [...log.events, ...(result.errors || []).slice(0, 20).map((message) => ({ time: result.completed_at || result.started_at, message, tone: 'error' }))];
        codexSyncState.operation_logs.push(log);
      }
    }
    codexSyncState.operation_logs.sort((left, right) => (right.started_at || '').localeCompare(left.started_at || ''));
    codexSyncState.operation_logs = codexSyncState.operation_logs.slice(0, 200);
  }
  await writeJsonFileAtomically(codexStatePath, codexSyncState);
}

async function startOperationLog(type, { title, mode = null, total = null } = {}) {
  const operationId = 'op_' + type + '_' + randomUUID();
  try {
    const log = createOperationLog({ operationId, type, title: title || OPERATION_TYPE_LABELS[type], mode, total });
    await saveOperationLog(log);
    return operationId;
  } catch (error) {
    console.warn('Unable to start operation log: ' + error.message);
    return null;
  }
}

function activeOperationLog(operationId) {
  return (codexSyncState.operation_logs || []).find((item) => item.operation_id === operationId) || null;
}

function persistOperationState() {
  operationLogWriteQueue = operationLogWriteQueue.catch(() => {}).then(() => writeJsonFileAtomically(codexStatePath, codexSyncState));
  return operationLogWriteQueue;
}

function saveOperationLog(log) {
  codexSyncState.operation_logs ||= [];
  const index = codexSyncState.operation_logs.findIndex((item) => item.operation_id === log.operation_id);
  if (index < 0) codexSyncState.operation_logs.unshift(log);
  else codexSyncState.operation_logs[index] = log;
  codexSyncState.operation_logs.sort((left, right) => (right.started_at || '').localeCompare(left.started_at || ''));
  codexSyncState.operation_logs = codexSyncState.operation_logs.slice(0, 200);
  return persistOperationState();
}

async function advanceOperationLog(operationId, update) {
  if (!operationId) return;
  const log = activeOperationLog(operationId);
  if (!log) return;
  try { await saveOperationLog(updateOperationLog(log, update)); }
  catch (error) { console.warn('Unable to update operation log: ' + error.message); }
}

async function closeOperationLog(operationId, { status = 'completed', summary, result } = {}) {
  if (!operationId) return;
  const log = activeOperationLog(operationId);
  if (!log) return;
  try { await saveOperationLog(finishOperationLog(log, { status, summary, result })); }
  catch (error) { console.warn('Unable to finish operation log: ' + error.message); }
}

async function recordOperationHistory(type, result) {
  codexSyncState.histories ||= {};
  const history = codexSyncState.histories[type] || [];
  const entry = result.operation_id ? result : { ...result, operation_id: 'history_' + randomUUID() };
  codexSyncState.histories[type] = [entry, ...history].slice(0, 200);
  const isQuietAutomaticCollection = type === 'codex' && result.mode === 'automatic'
    && !(result.collected || result.updated || result.artifacts_collected || result.artifacts_updated || result.tools_collected || result.tools_updated || result.failed);
  if (result.operation_id && !isQuietAutomaticCollection) {
    const status = result.interrupted ? 'interrupted' : result.failed ? 'failed' : 'completed';
    const summary = result.interrupted ? '已按请求停止采集，已完成部分已保留' : result.failed ? '运行结束，仍有 ' + result.failed + ' 项失败' : '任务已完成';
    await closeOperationLog(result.operation_id, { status, summary, result });
  }
  else if (isQuietAutomaticCollection) codexSyncState.operation_logs = codexSyncState.operation_logs.filter((item) => item.operation_id !== result.operation_id);
  await persistOperationState();
}

async function deleteHistory(scope, items) {
  const ids = validateSelection(items);
  const logs = scope === 'operations';
  const key = logs ? 'operation_logs' : scope.slice('history:'.length);
  if (!logs && !['codex','project_materials','storage','media'].includes(key)) {
    throw Object.assign(new Error('请选择有效的运行记录。'), {status:400});
  }
  const owner = logs ? codexSyncState : codexSyncState.histories;
  // Serialize with polling and collection updates. Publish the change only after the file is saved.
  operationLogWriteQueue = operationLogWriteQueue.catch(() => {}).then(async () => {
    const entries = owner[key];
    const removed = entries.filter(item => ids.has(item.operation_id) && item.status !== 'running');
    if (removed.length !== ids.size) throw Object.assign(new Error('记录已变化或仍在运行，请刷新后重新选择。'), {status:409});
    const keep = item => !ids.has(item.operation_id);
    const snapshot = logs ? { ...codexSyncState, operation_logs: entries.filter(keep) }
      : { ...codexSyncState, histories: { ...owner, [key]: entries.filter(keep) } };
    await writeJsonFileAtomically(codexStatePath, snapshot);
    owner[key] = owner[key].filter(keep);
  });
  await operationLogWriteQueue;
  return { deleted: ids.size, scope };
}

function jsonResponse(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

function safeFileName(name) {
  const extension = extname(name).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12);
  const stem = name.slice(0, Math.max(0, name.length - extname(name).length))
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 100) || 'codex-file';
  return `${stem}${extension}`;
}

function contentDisposition(fileName) {
  const fallbackName = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`;
}

function dependencyInfoFor(title, sourceUri, sourceObjectType) {
  const fileName = basename(sourceUri || title).toLowerCase();
  const vendorPath = (sourceUri || '').toLowerCase().split(/[\\/]+/).includes('vendor');
  const likelyBundledLibrary = fileName.endsWith('.min.js')
    && (vendorPath || ['codex_project_file', 'codex_task_output'].includes(sourceObjectType));
  return likelyBundledLibrary
    ? {
      analysis_disposition: 'skip_dependency',
      analysis_label: 'dependency_library',
      analysis_reason: '压缩的第三方 JavaScript 依赖库，无需逐字分析。',
    }
    : null;
}

function originalStorageLocation(contentHash, byteSize) {
  const largeFile = byteSize >= objectStorageThresholdBytes;
  const relativeFilePath = largeFile
    ? join('_管理', 'object_store', 'sha256', contentHash.slice(0, 2), contentHash)
    : join('01_信息库', '原件', 'codex', 'sha256', contentHash.slice(0, 2), contentHash);
  return {
    relativeFilePath,
    storageBackend: largeFile ? 'local_object_store' : 'information_library',
    objectUri: largeFile ? `local-object://sha256/${contentHash}` : null,
  };
}

function objectStoreRelativePath(contentHash) {
  return join('_管理', 'object_store', 'sha256', contentHash.slice(0, 2), contentHash);
}

function allowedOriginalPath(filePath) {
  const resolvedPath = resolve(filePath);
  return [resolve(originalDirectory), resolve(objectStoreDirectory)]
    .some((root) => resolvedPath.startsWith(`${root}${sep}`));
}

function resolveDataFilePath(relativeFilePath) {
  const portablePath = String(relativeFilePath || '').replace(/[\\/]+/g, sep);
  return resolve(dataRoot, portablePath);
}

async function storeOriginalBytes(bytes, contentHash) {
  const storage = originalStorageLocation(contentHash, bytes.length);
  const targetPath = resolve(dataRoot, storage.relativeFilePath);
  if (!allowedOriginalPath(targetPath)) throw new Error('生成的原件位置不在允许的本机存储目录内。');
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await stat(targetPath);
  } catch {
    const alternateStorage = originalStorageLocation(contentHash, bytes.length >= objectStorageThresholdBytes ? 0 : objectStorageThresholdBytes);
    const alternatePath = resolve(dataRoot, alternateStorage.relativeFilePath);
    try {
      await stat(alternatePath);
      return { ...storage, relativeFilePath: alternateStorage.relativeFilePath, storageBackend: 'information_library', objectUri: null };
    } catch {
      await writeFile(targetPath, bytes, { flag: 'wx' });
    }
  }
  return storage;
}

async function migrateLargeOriginalGroup(records) {
  if (!records.length) return false;
  const contentHash = records[0].content_hash?.replace(/^sha256:/, '');
  if (!contentHash || records.some((record) => record.content_hash?.replace(/^sha256:/, '') !== contentHash)) {
    throw new Error('同一对象组的内容校验值不一致。');
  }
  const targetRelativePath = objectStoreRelativePath(contentHash);
  const targetPath = resolve(dataRoot, targetRelativePath);
  if (!allowedOriginalPath(targetPath)) throw new Error('对象存储目标目录无效。');
  await mkdir(dirname(targetPath), { recursive: true });

  let sourcePath = null;
  for (const record of records) {
    const candidatePath = resolveDataFilePath(record.file_ref);
    if (!allowedOriginalPath(candidatePath)) throw new Error(`原件 ${record.title} 的当前位置不在允许目录中。`);
    try {
      await stat(candidatePath);
      sourcePath = candidatePath;
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  try {
    await stat(targetPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!sourcePath) throw new Error('找不到待迁移原件。');
    const bytes = await readFile(sourcePath);
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== contentHash) throw new Error('原件校验值不匹配，为保护资料，本次没有迁移。');
    await rename(sourcePath, targetPath);
  }

  const storedBytes = await readFile(targetPath);
  if (createHash('sha256').update(storedBytes).digest('hex') !== contentHash) {
    throw new Error('对象存储中的原件校验失败。');
  }

  for (const record of records) {
    const previousPath = resolveDataFilePath(record.file_ref);
    if (previousPath !== targetPath) {
      try {
        const previousBytes = await readFile(previousPath);
        if (createHash('sha256').update(previousBytes).digest('hex') !== contentHash) {
          throw new Error(`原件 ${record.title} 的旧副本校验失败，保留该文件并停止迁移。`);
        }
        await rm(previousPath, { force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    record.file_ref = targetRelativePath;
    record.source = {
      ...record.source,
      storage_backend: 'local_object_store',
      object_uri: `local-object://sha256/${contentHash}`,
      storage_migrated_at: new Date().toISOString(),
    };
    record.trace_id = `tr_${randomUUID()}`;
    record.updated_at = new Date().toISOString();
    await updateInformationRecordMetadata(record, 'large_original_moved_to_object_store', {
      storage_backend: 'local_object_store',
      object_uri: record.source.object_uri,
      content_hash: record.content_hash,
    });
    await writeJsonFileAtomically(join(recordDirectory, `${record.data_id}.json`), record);
    await appendImportEvent(record, 'large_original_moved_to_object_store');
  }
  return true;
}

async function organizeInformationStorage({ limit = 10 } = {}) {
  if (codexSyncRunning || analysisRunRunning) {
    throw Object.assign(new Error('另一项资料处理任务正在运行，请稍后重试。'), { status: 409 });
  }
  if (await pingDatabase() !== 'ready') {
    throw Object.assign(new Error('数据库尚未就绪，暂时不能整理信息库存储。'), { status: 503 });
  }
  codexSyncRunning = true;
  const result = { started_at: new Date().toISOString(), limit: Math.max(1, Math.min(10, Number(limit) || 10)), migrated_objects: 0, tagged_dependencies: 0, failed: 0, errors: [] };
  result.operation_id = await startOperationLog('storage', { title: '大型原件与依赖整理', mode: '手动整理' });
  await advanceOperationLog(result.operation_id, { message: '正在检查大型原件与依赖库' });
  try {
    const records = await loadSidecarRecords();
    const largeGroups = new Map();
    for (const record of records) {
      if (record.byte_size < objectStorageThresholdBytes || record.source?.storage_backend === 'local_object_store') continue;
      const hash = (record.content_hash || '').replace(/^sha256:/, '');
      if (!hash) continue;
      const group = largeGroups.get(hash) || [];
      group.push(record);
      largeGroups.set(hash, group);
    }
    const batchLimit = Math.max(1, Math.min(10, Number(limit) || 10));
    const selectedGroups = [...largeGroups.entries()].slice(0, batchLimit);
    await advanceOperationLog(result.operation_id, { message: '开始移动大型原件', completed: 0, total: selectedGroups.length });
    for (const [index, [hash, group]] of selectedGroups.entries()) {
      await advanceOperationLog(result.operation_id, { message: '正在整理大型原件', current: group[0].title, completed: index, total: selectedGroups.length });
      try {
        if (await migrateLargeOriginalGroup(group)) {
          result.migrated_objects += 1;
          await advanceOperationLog(result.operation_id, { message: '大型原件已移入对象存储', current: '', completed: index + 1, total: selectedGroups.length, item: { data_id: group[0].data_id, title: group[0].title, status: 'completed', detail: '原件改由本机对象存储保存' }, tone: 'success' });
        }
      } catch (error) {
        result.failed += 1;
        result.errors.push(`${group[0].title}：${error.message}`);
        await advanceOperationLog(result.operation_id, { message: '大型原件整理失败', current: '', completed: index + 1, total: selectedGroups.length, item: { title: group[0].title, status: 'failed', detail: error.message }, tone: 'error' });
      }
      if (index === selectedGroups.length - 1) await advanceOperationLog(result.operation_id, { message: '大型原件整理阶段完成', current: '', completed: selectedGroups.length, total: selectedGroups.length });
    }

    const tagged = records.filter((record) => {
      const dependencyInfo = dependencyInfoFor(record.title, record.source?.source_uri, record.source?.source_object_type);
      if (!dependencyInfo) return false;
      return record.source?.analysis_disposition !== 'skip_dependency'
        || record.extraction_status !== 'skipped_dependency'
        || Boolean(record.extracted_text)
        || Boolean(record.derivative);
    });
    for (const [index, record] of tagged.entries()) {
      await advanceOperationLog(result.operation_id, { message: '正在标记依赖库文件', current: record.title, completed: index, total: tagged.length });
      const dependencyInfo = dependencyInfoFor(record.title, record.source?.source_uri, record.source?.source_object_type);
      record.source = { ...record.source, ...dependencyInfo };
      if (record.derivative?.file_ref) {
        const derivativePath = resolve(dataRoot, record.derivative.file_ref);
        const allowedDerivativeRoot = resolve(derivativeDirectory);
        if (derivativePath.startsWith(`${allowedDerivativeRoot}${sep}`)) await rm(derivativePath, { force: true });
      }
      record.extracted_text = '';
      record.extraction_status = 'skipped_dependency';
      record.record_status = 'retained_dependency';
      record.derivative = null;
      record.trace_id = `tr_${randomUUID()}`;
      record.updated_at = new Date().toISOString();
      try {
        await updateInformationRecordMetadata(record, 'dependency_library_tagged_no_text_analysis', dependencyInfo);
        await writeJsonFileAtomically(join(recordDirectory, `${record.data_id}.json`), record);
        await appendImportEvent(record, 'dependency_library_tagged_no_text_analysis');
        result.tagged_dependencies += 1;
        await advanceOperationLog(result.operation_id, { message: '已标记依赖库文件', current: '', completed: index + 1, total: tagged.length, item: { data_id: record.data_id, title: record.title, status: 'completed', detail: '保留原件并跳过逐字分析' }, tone: 'success' });
      } catch (error) {
        result.failed += 1;
        result.errors.push(`${record.title}：${error.message}`);
        await advanceOperationLog(result.operation_id, { message: '依赖库标记失败', current: '', completed: index + 1, total: tagged.length, item: { data_id: record.data_id, title: record.title, status: 'failed', detail: error.message }, tone: 'error' });
      }
    }
  } catch (error) {
    result.failed += 1;
    result.errors.push('整理任务无法完成：' + error.message);
    throw error;
  } finally {
    result.completed_at = new Date().toISOString();
    await recordOperationHistory('storage', result);
    codexSyncRunning = false;
  }
  return result;
}

function extractText(buffer, extension) {
  if (!textExtensions.has(extension)) return { text: '', status: 'unsupported_format' };

  const source = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (extension === '.json') {
    try {
      const parsed = JSON.parse(source);
      return { text: JSON.stringify(parsed, null, 2), status: 'ready' };
    } catch {
      return { text: source, status: 'needs_review' };
    }
  }
  if (extension === '.jsonl') {
    const lines = source.split(/\r?\n/).filter(Boolean);
    const normalizedLines = lines.map((line) => {
      try { return JSON.stringify(JSON.parse(line)); }
      catch { return line; }
    });
    return { text: normalizedLines.join('\n'), status: 'ready' };
  }
  if (extension === '.html' || extension === '.htm') {
    return { text: source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim(), status: 'ready' };
  }
  return { text: source, status: 'ready' };
}

async function extractFileContent(buffer, extension, fileName) {
  if (textExtensions.has(extension)) return { ...extractText(buffer, extension), parser_name: 'ai-brain-basic-text', parser_version: '1' };
  if (fileParserSupports(extension)) {
    const parsed = await parseDocumentFile(fileName, buffer);
    if (extension !== '.pdf' || !['needs_ocr', 'partial'].includes(parsed.status) || !parsed.empty_pages?.length) return parsed;
    const ocr = await runImageOCR(fileName, buffer, parsed.empty_pages);
    if (!shouldIndexText(ocr)) {
      return {
        ...parsed,
        status: parsed.text ? 'partial' : ocr.status,
        detail: [parsed.detail, ocr.detail || ocr.error].filter(Boolean).join(' '),
        ocr_parser_name: ocr.parser_name,
        ocr_parser_version: ocr.parser_version,
        ocr_empty_pages: ocr.empty_pages,
      };
    }
    return {
      ...parsed,
      text: [parsed.text, ocr.text].filter(Boolean).join('\n\n'),
      status: parsed.status === 'partial' && !ocr.empty_pages?.length ? 'ready' : ocr.status,
      detail: ocr.detail || null,
      parser_name: `${parsed.parser_name}+${ocr.parser_name}`,
      parser_version: `${parsed.parser_version}+${ocr.parser_version}`,
      ocr_page_count: ocr.processed_pages,
      ocr_empty_pages: ocr.empty_pages,
      lines: ocr.lines,
    };
  }
  if (mediaProcessingSupports(extension)) {
    return imageExtensionSet.has(extension)
      ? runImageOCR(fileName, buffer)
      : transcribeMedia(fileName, buffer);
  }
  return { ...extractText(buffer, extension), parser_name: null, parser_version: null };
}

function shouldIndexText(extraction) {
  return Boolean(extraction.text) && ['ready', 'partial'].includes(extraction.status);
}

function recordStatusFor(extraction) {
  if (extraction.status === 'skipped_dependency') return 'retained_dependency';
  return shouldIndexText(extraction) ? 'ready' : 'retained_needs_review';
}

function skippedDependencyExtraction(dependencyInfo) {
  return {
    text: '',
    status: 'skipped_dependency',
    detail: dependencyInfo.analysis_reason,
    parser_name: 'dependency-library-registry',
    parser_version: '1',
  };
}

function mediaExtensionForRecord(record) {
  const extension = extname(record.source?.source_uri || record.title || '').toLowerCase();
  return mediaProcessingSupports(extension) || extension === '.pdf' ? extension : null;
}

function mediaProcessingVersionMetadata(extension, extraction) {
  if (!mediaProcessingSupports(extension) && extension !== '.pdf') return {};
  if (['parser_unavailable', 'failed', 'unsupported_format', 'too_large'].includes(extraction.status)) return {};
  return { media_processing_version: mediaProcessingVersion };
}

async function reprocessExistingMediaRecord(record) {
  const extension = mediaExtensionForRecord(record);
  if (!extension) return { changed: false, reason: 'not_supported' };
  const filePath = resolveDataFilePath(record.file_ref);
  if (!allowedOriginalPath(filePath)) throw new Error('待解析原件不在信息库或本机对象存储允许目录中。');

  const bytes = await readFile(filePath);
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  const expectedHash = (record.content_hash || '').replace(/^sha256:/, '');
  if (actualHash !== expectedHash) throw new Error('原件校验值不匹配，为保护原件，本次没有处理。');

  const extraction = await extractFileContent(bytes, extension, record.title);
  if (['parser_unavailable', 'failed', 'unsupported_format', 'too_large'].includes(extraction.status)) {
    throw new Error(extraction.detail || extraction.error || '文件处理没有成功。');
  }

  const version = record.asset_version + 1;
  const derivative = await derivativeMetadata(record.data_id, version, extraction);
  const source = {
    ...record.source,
    text_extraction_version: textExtractionVersion,
    media_processing_version: mediaProcessingVersion,
    media_processing: {
      status: extraction.status,
      parser_name: extraction.parser_name,
      parser_version: extraction.parser_version,
      completed_at: new Date().toISOString(),
      language: extraction.language || null,
      model: extraction.model || null,
      device: extraction.device || null,
    },
  };
  const updatedRecord = {
    ...record,
    asset_version: version,
    source,
    extraction_status: extraction.status,
    record_status: recordStatusFor(extraction),
    extracted_text: (extraction.text || '').slice(0, 500_000),
    derivative,
    updated_at: new Date().toISOString(),
    trace_id: `tr_${randomUUID()}`,
  };
  await writeJsonFileAtomically(join(recordDirectory, `${record.data_id}.json`), updatedRecord);
  await appendImportEvent(updatedRecord, 'media_textification_completed');
  try {
    await saveCodexSessionToDatabase(updatedRecord);
  } catch (error) {
    console.warn(`Media processing database write deferred for ${record.data_id}: ${error.code || error.message}`);
  }
  return { changed: true, data_id: record.data_id, status: extraction.status, characters: updatedRecord.extracted_text.length };
}

async function runMediaBackfill({ limit = 12, dataIds = null } = {}) {
  if (codexSyncRunning || deletingRows) {
    throw Object.assign(new Error('另一项采集任务正在运行，请稍后再处理多媒体资料。'), { status: 409 });
  }
  codexSyncRunning = true;
  let pendingRecords;
  let selectedRecords;
  try {
    const records = await loadMediaQueueRecords();
    pendingRecords = records
      .filter((record) => record.source?.media_processing_version !== mediaProcessingVersion)
      .sort((left, right) => {
        const priority = (record) => {
          const extension = mediaExtensionForRecord(record);
          return imageExtensionSet.has(extension) ? 0 : extension === '.pdf' ? 1 : 2;
        };
        return priority(left) - priority(right) || left.ingested_at.localeCompare(right.ingested_at);
      });

    if (Array.isArray(dataIds)) {
      const requestedIds = [...new Set(dataIds)];
      const recordsById = new Map(pendingRecords.map((record) => [record.data_id, record]));
      selectedRecords = requestedIds.map((dataId) => recordsById.get(dataId)).filter(Boolean);
      if (selectedRecords.length !== requestedIds.length) {
        throw Object.assign(new Error('部分所选资料已完成或不存在，请刷新列表后重新选择。'), { status: 409 });
      }
    } else {
      selectedRecords = pendingRecords.slice(0, Math.min(12, Math.max(1, Number(limit) || 12)));
    }
  } catch (error) {
    codexSyncRunning = false;
    throw error;
  }

  const operationId = await startOperationLog('media', { title: 'OCR 与音视频转写', mode: '批次处理', total: selectedRecords.length });
  const result = {
    operation_id: operationId,
    mode: 'media_textification_backfill',
    started_at: new Date().toISOString(),
    selected: selectedRecords.length,
    processed: 0,
    extracted: 0,
    partial: 0,
    no_speech: 0,
    needs_ocr: 0,
    unchanged: 0,
    failed: 0,
    remaining: Math.max(0, pendingRecords.length - selectedRecords.length),
    errors: [],
    item_results: [],
  };
  try {
    for (const [index, record] of selectedRecords.entries()) {
      mediaProcessingCurrentDataId = record.data_id;
      await advanceOperationLog(operationId, { message: '正在文本化处理资料', current: record.title, completed: index, total: selectedRecords.length });
      try {
        const outcome = await reprocessExistingMediaRecord(record);
        if (outcome.changed) {
          result.processed += 1;
          if (outcome.status === 'ready') result.extracted += 1;
          else if (outcome.status === 'partial') result.partial += 1;
          else if (outcome.status === 'no_speech') result.no_speech += 1;
          else if (outcome.status === 'needs_ocr') result.needs_ocr += 1;
          result.item_results.push({
            data_id: record.data_id,
            title: record.title,
            status: 'completed',
            result: outcome.status,
            completed_at: new Date().toISOString(),
          });
        } else {
          result.unchanged += 1;
          result.item_results.push({ data_id: record.data_id, title: record.title, status: 'pending' });
        }
        const itemResult = result.item_results.at(-1);
        await advanceOperationLog(operationId, { message: '已处理 ' + (index + 1) + ' / ' + selectedRecords.length + ' 份资料', current: '', completed: index + 1, total: selectedRecords.length, item: { data_id: record.data_id, title: record.title, status: itemResult.status, detail: itemResult.result || itemResult.detail || '' }, tone: itemResult.status === 'failed' ? 'error' : 'success' });
      } catch (error) {
        result.failed += 1;
        result.errors.push(`${record.title}：${error.message}`);
        result.item_results.push({
          data_id: record.data_id,
          title: record.title,
          status: 'failed',
          detail: error.message,
          completed_at: new Date().toISOString(),
        });
        await advanceOperationLog(operationId, { message: '资料处理失败：' + record.title, current: '', completed: index + 1, total: selectedRecords.length, item: { data_id: record.data_id, title: record.title, status: 'failed', detail: error.message }, tone: 'error' });
      } finally {
        mediaProcessingCurrentDataId = null;
      }
    }
  } catch (error) {
    result.failed += 1;
    result.errors.push('文本化处理任务无法完成：' + error.message);
    throw error;
  } finally {
    mediaProcessingCurrentDataId = null;
    result.completed_at = new Date().toISOString();
    codexSyncState.last_media_backfill = result;
    try { await recordOperationHistory('media', result); } catch (error) { console.warn(`Unable to save media history: ${error.message}`); }
    try {
      await persistOperationState();
    } finally {
      codexSyncRunning = false;
    }
  }
  return result;
}

async function loadMediaQueueRecords() {
  const [records, existing] = await Promise.all([loadSidecarRecords(), mediaQueueEntries()]);
  const media = records.filter(record => record.source?.source_object_type !== 'codex_system_storage_copy'
    && mediaExtensionForRecord(record));
  // Pick up imports written to disk while PostgreSQL was unavailable before assigning queue revisions.
  const missing = existing ? media.filter(record => !existing.has(record.data_id)) : [];
  if (missing.length) await syncSidecarRecords(missing);
  const entries = missing.length ? await mediaQueueEntries() : existing;
  return media.filter(record => !entries?.get(record.data_id)?.excluded).map(record => {
    const entry = entries?.get(record.data_id);
    return { ...record, row_revision: entry?.current_version === record.asset_version ? entry.row_revision : null };
  });
}

async function mediaProcessingStatus() {
  const [services, records] = await Promise.all([getMediaProcessingStatus(), loadMediaQueueRecords()]);
  const lastRunItems = codexSyncState.last_media_backfill?.item_results || [];
  const items = records
    .map((record) => {
      const previousResult = lastRunItems.find((item) => item.data_id === record.data_id);
      const previousError = codexSyncState.last_media_backfill?.errors?.find((error) => error.startsWith(`${record.title}：`));
      const completed = record.source?.media_processing_version === mediaProcessingVersion;
      const status = record.data_id === mediaProcessingCurrentDataId
        ? 'processing'
        : completed
          ? 'completed'
          : previousResult?.status === 'failed' || previousError
            ? 'failed'
            : 'pending';
      const mediaResult = record.source?.media_processing;
      const resultLabel = mediaResult?.status === 'ready'
        ? '已提取可检索文字'
        : mediaResult?.status === 'partial'
          ? '已提取部分文字'
          : mediaResult?.status === 'needs_ocr'
            ? '仍有页面待 OCR'
            : mediaResult?.status === 'no_speech'
              ? '未识别到语音'
              : null;
      return {
        data_id: record.data_id,
        row_revision: record.row_revision,
        title: record.title,
        extension: extname(record.source?.source_uri || record.title || '').toLowerCase(),
        ingested_at: record.ingested_at || null,
        status,
        status_detail: status === 'processing'
          ? '正在识别或转写'
          : status === 'completed'
            ? resultLabel || '处理已完成'
            : status === 'failed'
              ? previousResult?.detail || previousError?.slice(record.title.length + 1) || '上次处理失败，可重试'
              : '等待处理',
        completed_at: mediaResult?.completed_at || previousResult?.completed_at || null,
        extraction_status: record.extraction_status || null,
      };
    })
    .sort((left, right) => {
      const rank = { processing: 0, failed: 1, pending: 2, completed: 3 };
      return rank[left.status] - rank[right.status]
        || String(right.ingested_at || '').localeCompare(String(left.ingested_at || ''));
    });
  const counts = items.reduce((total, item) => {
    total[item.status] += 1;
    return total;
  }, { processing: 0, pending: 0, completed: 0, failed: 0 });
  return {
    ...services,
    items,
    total_count: items.length,
    ...counts,
    pending_count: counts.pending + counts.failed,
    running: codexSyncRunning,
    last_run: codexSyncState.last_media_backfill || null,
  };
}

function isCodexConversationRecord(record) {
  return record?.source?.source_object_type === 'codex_conversation';
}

function analysisChunksForRecord(record, startOffset = 0) {
  if (isCodexConversationRecord(record)) return analysisChunksForConversation(record, startOffset);
  const fullText = record.extracted_text || '';
  const maximumChunkCharacters = 3_000;
  const maximumChunks = 4;
  const segmentStart = Math.max(0, Number(startOffset) || 0);
  const segmentEnd = Math.min(segmentStart + maximumChunkCharacters * maximumChunks, fullText.length);
  const segmentText = fullText.slice(segmentStart, segmentEnd);
  const chunks = [];
  for (let localStart = 0; localStart < segmentText.length && chunks.length < maximumChunks; localStart += maximumChunkCharacters) {
    const localEnd = Math.min(localStart + maximumChunkCharacters, segmentText.length);
    const text = segmentText.slice(localStart, localEnd);
    if (!text.trim()) continue;
    const start = segmentStart + localStart;
    const end = segmentStart + localEnd;
    const chunkId = `chunk_${createHash('sha256').update(`${record.data_id}:${record.asset_version}:${start}:${end}`).digest('hex').slice(0, 20)}`;
    chunks.push({ chunk_id: chunkId, source_locator: `character_range:${start}-${end}`, text });
  }
  return { chunks, input_start: segmentStart, input_end: segmentEnd, input_truncated: segmentEnd < fullText.length, turn_count: 0, turn_numbers: [], analysis_end: fullText.length };
}

async function analysisQueueStatus() {
  const [agent, counts] = await Promise.all([getAnalysisAgentStatus(), getAnalysisQueueCounts()]);
  return {
    agent,
    counts: counts || { pending_count: 0, review_count: 0, cognition_signal_count: 0, failed_run_count: 0 },
    running: analysisRunRunning,
    current_item: analysisRunCurrentItem,
    automatic_run: lastAutomaticAnalysis,
  };
}

async function startAnalysisBatch({ limit = 1, dataIds = null, automaticMode = null, includeCompleted = false } = {}) {
  if (codexSyncRunning || analysisRunRunning || deletingRows) {
    throw Object.assign(new Error('另一项资料处理任务正在运行，请稍后重试。'), { status: 409 });
  }
  analysisRunRunning = true;
  const result = {
    started_at: new Date().toISOString(),
    selected: 0,
    completed: 0,
    partial_segments: 0,
    proposals_created: 0,
    failed: 0,
    auto_transferred_to_transit: 0,
    remaining: 0,
    errors: [],
    finished_items: 0,
    completed_items: 0,
    skipped_items: 0,
    turn_batches: 0,
    turns_analyzed: 0,
    session_summaries: 0,
    repaired_quotes: 0,
    skipped_quotes: 0,
    skipped_batch_routes: 0,
    skipped_routes: 0,
    skipped_tags: 0,
  };
  try {
    if (await pingDatabase() !== 'ready') {
      throw Object.assign(new Error('数据库尚未就绪，暂时不能保存分析结果。'), { status: 503 });
    }
    const agentStatus = await getAnalysisAgentStatus();
    if (!agentStatus.analysis_enabled) {
      throw Object.assign(new Error('真实资料分析尚未启用，请检查模型接口和资料外发设置。'), { status: 409 });
    }
    const boundedLimit = Math.max(1, Math.min(5, Number(limit) || 1));
    const requestedIds = Array.isArray(dataIds) ? [...new Set(dataIds)] : null;
    const automatic = automaticMode !== null;
    const selectionLimit = automatic
      ? automaticMode === 'all' ? null : automaticMode
      : requestedIds?.length ?? boundedLimit;
    const pending = await listPendingAnalysisDataIds(selectionLimit, requestedIds, { includeCompleted });
    if (requestedIds && pending.length !== requestedIds.length) {
      throw Object.assign(new Error('部分所选资料已完成或不在待分析队列中，请刷新列表后重新选择。'), { status: 409 });
    }
    const records = await loadSidecarRecords();
    const recordsById = new Map(records.map((record) => [record.data_id, record]));
    const selectedRecords = pending
      .map((item) => ({ record: recordsById.get(item.data_id), ...item }))
      .filter(({ record, source_version }) => record
        && record.asset_version === source_version
        && record.extraction_status === 'ready'
        && record.extracted_text);
    result.selected = automatic ? pending.length : selectedRecords.length;
    result.operation_id = await startOperationLog('analysis', { title: '知识与工具分析', mode: automatic ? '自动分析' : '手动分析', total: selectedRecords.length });
    result.skipped_items = result.selected - selectedRecords.length;
    result.finished_items = result.skipped_items;
    if (automatic) lastAutomaticAnalysis = result;
    await advanceOperationLog(result.operation_id, { message: '已加入分析队列', current: '', completed: 0, total: selectedRecords.length });
    const completion = processAnalysisBatch({ selectedRecords, agentStatus, automatic, result, operationId: result.operation_id })
      .catch(async (error) => {
        result.error = error.message || '分析任务未能完成';
        result.failed += 1;
        result.errors.push(result.error);
        await advanceOperationLog(result.operation_id, { message: result.error, current: '', tone: 'error' });
      })
      .finally(async () => {
        result.completed_at = new Date().toISOString();
        analysisRunCurrentItem = null;
        analysisRunRunning = false;
        const hasFailures = result.failed > 0 || Boolean(result.error);
        await closeOperationLog(result.operation_id, { status: hasFailures ? 'failed' : 'completed', summary: result.error || (result.failed ? '分析结束，失败 ' + result.failed + ' 份' : '分析已完成，共处理 ' + result.finished_items + ' 份资料'), result });
      });
    return { result, completion };
  } catch (error) {
    analysisRunRunning = false;
    throw error;
  }
}

async function markManualConversationAnalysisRequested(dataIds) {
  const records = await loadSidecarRecords();
  const recordsById = new Map(records.map((record) => [record.data_id, record]));
  const selected = dataIds.map((dataId) => recordsById.get(dataId));
  if (selected.some((record) => !record || !isCodexConversationRecord(record)
      || !record.extracted_text || record.record_status === 'transit' || record.record_status === 'deleted')) {
    throw Object.assign(new Error('部分会话已变更、移出信息库或不可分析，请刷新会话列表后重试。'), { status: 409 });
  }
  for (const record of selected) {
    record.source = {
      ...record.source,
      manual_analysis_requested: true,
      manual_analysis_requested_at: new Date().toISOString(),
    };
    await writeJsonFileAtomically(join(recordDirectory, record.data_id + '.json'), record);
    await updateInformationRecordMetadata(record, 'codex_conversation_manual_analysis_requested', {
      screening_reason: record.source.analysis_screening?.reason || '',
    });
  }
  return selected;
}

async function startConversationMessageAnalysis(selections) {
  if (codexSyncRunning || analysisRunRunning || deletingRows) {
    throw Object.assign(new Error('另一项资料处理任务正在运行，请稍后重试。'), { status: 409 });
  }
  analysisRunRunning = true;
  try {
  if (await pingDatabase() !== 'ready') {
    throw Object.assign(new Error('数据库尚未就绪，暂时不能保存分析结果。'), { status: 503 });
  }
  const agentStatus = await getAnalysisAgentStatus();
  if (!agentStatus.analysis_enabled) {
    throw Object.assign(new Error('真实资料分析尚未启用，请检查模型接口和资料外发设置。'), { status: 409 });
  }

  const records = await loadSidecarRecords();
  const recordsById = new Map(records.map((record) => [record.data_id, record]));
  const grouped = new Map();
  for (const selection of selections) {
    const record = recordsById.get(selection.data_id);
    if (!record || !isCodexConversationRecord(record) || record.extraction_status !== 'ready'
        || record.record_status === 'transit' || record.record_status === 'deleted') {
      throw Object.assign(new Error('所选会话已变更、移出信息库或不可分析，请刷新后重试。'), { status: 409 });
    }
    const current = grouped.get(record.data_id) || { record, selections: [] };
    current.selections.push(...selection.messages);
    grouped.set(record.data_id, current);
  }
  const selectedRecords = [...grouped.values()].map(({ record, selections: messages }) => ({
    record,
    chunks: conversationMessageChunks(record, messages),
    messages,
  }));
  const operationId = await startOperationLog('analysis', {
    title: '会话片段分析', mode: '手动勾选问答', total: selectedRecords.length,
  });
  const result = {
    started_at: new Date().toISOString(),
    selected: selectedRecords.length,
    selected_messages: selectedRecords.reduce((sum, item) => sum + item.chunks.length, 0),
    completed: 0,
    failed: 0,
    proposals_created: 0,
    errors: [],
    operation_id: operationId,
  };
  const completion = (async () => {
    try {
      for (const [index, item] of selectedRecords.entries()) {
        const { record, chunks, messages } = item;
        const runId = 'anrun_' + randomUUID();
        const traceId = 'tr_' + randomUUID();
        await advanceOperationLog(operationId, {
          message: '正在分析所选会话内容', current: record.title, completed: index, total: selectedRecords.length,
        });
        try {
          const requestPayload = {
            data_id: record.data_id,
            trace_id: traceId,
            source_version: record.asset_version,
            input_start: 0,
            input_end: 0,
            title: record.title,
            source_object_type: 'codex_conversation',
            preferred_bucket: record.source?.manual_routing?.mode === 'direct_target'
              ? record.source.manual_routing.target_bucket : null,
            input_truncated: false,
            selection_mode: true,
            selected_messages: chunks.map(({ turn_number, role }) => ({ turn_number, role })),
            chunks,
          };
          const requestHash = createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex');
          await createAnalysisRun({
            run_id: runId,
            data_id: record.data_id,
            source_version: record.asset_version,
            trace_id: traceId,
            model_name: agentStatus.model,
            analysis_version: selectedConversationAnalysisVersion,
            input_hash: requestHash,
            input_truncated: false,
            input_start: 0,
            input_end: 0,
          });
          analysisRunCurrentItem = { data_id: record.data_id, title: record.title, started_at: new Date().toISOString() };
          const modelResult = await analyzeTextRecord(requestPayload);
          const persistedResult = {
            ...modelResult,
            analysis_stage: 'manual_message_selection',
            selected_messages: chunks.map(({ turn_number, role }) => ({ turn_number, role })),
            routes: modelResult.routes.map((route) => ({
              ...route,
              evidence: evidenceForRoute(route, chunks, record),
            })),
          };
          const proposals = proposalRecordsFromResult(record, traceId, persistedResult);
          await completeAnalysisRun(runId, persistedResult, proposals);
          await logEvidenceCheck(operationId, result, modelResult.evidence_check, '所选会话片段');
          result.completed += 1;
          result.proposals_created += proposals.length;
          await advanceOperationLog(operationId, {
            message: '已完成所选会话片段分析', current: '', completed: index + 1, total: selectedRecords.length,
            item: { data_id: record.data_id, title: record.title, status: 'completed', detail: chunks.length + ' 个所选片段 · 新增候选 ' + proposals.length + ' 条' },
            tone: 'success',
          });
        } catch (error) {
          await failAnalysisRun(runId, error.status ? 'http_' + error.status : 'analysis_failed', error.message || '所选会话分析失败。');
          result.failed += 1;
          result.errors.push(record.title + '：' + (error.message || '所选会话分析失败。'));
          await advanceOperationLog(operationId, {
            message: '所选会话片段分析失败', current: '', completed: index + 1, total: selectedRecords.length,
            item: { data_id: record.data_id, title: record.title, status: 'failed', detail: error.message || '所选会话分析失败。' },
            tone: 'error',
          });
        } finally {
          analysisRunCurrentItem = null;
        }
      }
    } finally {
      result.completed_at = new Date().toISOString();
      analysisRunCurrentItem = null;
      analysisRunRunning = false;
      await closeOperationLog(operationId, {
        status: result.failed ? 'failed' : 'completed',
        summary: result.failed ? '会话片段分析完成，失败 ' + result.failed + ' 份' : '会话片段分析已完成，共处理 ' + result.completed + ' 份',
        result,
      });
    }
  })();
  return { result, completion };
  } catch (error) {
    analysisRunRunning = false;
    throw error;
  }
}

async function logEvidenceCheck(operationId, result, check, stage, provisional = false) {
  if (!check) return;
  const skipped = check.skipped_routes || [];
  result.repaired_quotes += check.repaired_quotes || 0;
  result.skipped_quotes += check.skipped_quotes || 0;
  result.skipped_tags += check.skipped_tags || 0;
  if (provisional) result.skipped_batch_routes += skipped.length;
  else result.skipped_routes += skipped.length;

  const notes = [];
  if (check.repaired_quotes) notes.push('已还原 ' + check.repaired_quotes + ' 处原文');
  if (check.skipped_quotes) notes.push('略过 ' + check.skipped_quotes + ' 处无效引文');
  if (skipped.length) {
    const labels = { knowledge: '知识', tool: '工具', cognition_signal: '认知线索' };
    const reasons = skipped.slice(0, 6).map((entry) => '第 ' + entry.number + ' 条' + labels[entry.label] + '（' + entry.reason + '）');
    notes.push('跳过 ' + skipped.length + ' 条' + (provisional ? '初筛线索' : '候选') + '，' + reasons.join('、'));
  }
  if (check.skipped_tags) notes.push('略过 ' + check.skipped_tags + ' 个关联标签');
  if (check.retry_from_source) notes.push('汇总时将重新核对这批会话原文');
  if (notes.length) await advanceOperationLog(operationId, { message: [stage, ...notes].join(' · ') });
}

function evidenceForRoute(route, chunks, record) {
  const chunkById = new Map(chunks.map((chunk) => [chunk.chunk_id, chunk]));
  return (route.evidence || []).map((item) => ({
    ...item,
    source_data_id: record.data_id,
    source_version: record.asset_version,
    source_locator: item.source_locator || chunkById.get(item.chunk_id)?.source_locator || null,
  }));
}

function proposalRecordsFromResult(record, traceId, modelResult) {
  return (modelResult.routes || []).map((route, index) => ({
    proposal_id: `ap_${randomUUID()}`,
    source_data_id: record.data_id,
    source_version: record.asset_version,
    label: route.label,
    confidence: route.confidence,
    title: route.candidate?.title || null,
    summary: route.candidate?.summary || null,
    candidate: route.candidate || null,
    rationale: route.rationale,
    evidence: route.evidence || [],
    status: route.label === 'cognition_signal'
      ? 'pending_cognition'
      : route.label === 'no_action'
        ? 'no_action'
        : 'pending_review',
    trace_id: traceId,
    route_index: index,
  }));
}

async function processCodexConversationRecord({ record, agentStatus, result, operationId }) {
  const turns = conversationTurnRanges(record);
  const analysisEnd = turns.at(-1)?.end || record.extracted_text.length;
  if (!turns.length || analysisEnd <= 0) {
    throw new Error('没有找到完整的“用户提问 + Codex 最终答复”轮次，暂不能分析。');
  }

  const batchResults = [];
  let analysisOffset = 0;
  let batchNumber = 0;
  while (analysisOffset < analysisEnd) {
    const batch = analysisChunksForConversation(record, analysisOffset);
    await advanceOperationLog(operationId, { message: '正在分析会话问答轮次 · 第 ' + (batchNumber + 1) + ' 批，共 ' + batch.turn_count + ' 轮', current: record.title });
    if (!batch.chunks.length || batch.input_end <= analysisOffset) {
      throw new Error('会话轮次切分未能继续前进，请检查会话原文格式。');
    }
    const runId = `anrun_${randomUUID()}`;
    const traceId = `tr_${randomUUID()}`;
    const requestPayload = {
      data_id: record.data_id,
      trace_id: traceId,
      source_version: record.asset_version,
      input_start: batch.input_start,
      input_end: batch.input_end,
      title: record.title,
      source_object_type: 'codex_conversation',
      preferred_bucket: record.source?.manual_routing?.mode === 'direct_target'
        ? record.source.manual_routing.target_bucket
        : null,
      input_truncated: batch.input_truncated,
      conversation_batch: {
        batch_number: batchNumber + 1,
        turn_numbers: batch.turn_numbers,
        turn_count: batch.turn_count,
        turn_split: batch.turn_split,
      },
      chunks: batch.chunks,
    };
    const requestHash = createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex');
    await createAnalysisRun({
      run_id: runId,
      data_id: record.data_id,
      source_version: record.asset_version,
      trace_id: traceId,
      model_name: agentStatus.model,
      analysis_version: analysisBatchVersion,
      input_hash: requestHash,
      input_truncated: batch.input_truncated,
      input_start: 0,
      input_end: 0,
    });
    analysisRunCurrentItem = {
      data_id: record.data_id,
      title: record.title,
      started_at: new Date().toISOString(),
      batch: batchNumber + 1,
      turn_count: batch.turn_count,
    };
    try {
      const modelResult = await analyzeTextRecord(requestPayload);
      await completeAnalysisRun(runId, {
        ...modelResult,
        analysis_stage: 'conversation_batch',
        batch_number: batchNumber + 1,
        input_start: batch.input_start,
        input_end: batch.input_end,
        turn_numbers: batch.turn_numbers,
        turn_split: batch.turn_split,
      }, []);
      await logEvidenceCheck(operationId, result, modelResult.evidence_check, '会话初筛第 ' + (batchNumber + 1) + ' 批', true);
      batchResults.push({ result: modelResult, chunks: batch.chunks, turn_numbers: batch.turn_numbers });
      result.completed += 1;
      result.partial_segments += batch.input_truncated ? 1 : 0;
      result.turn_batches += 1;
      result.turns_analyzed += batch.turn_count;
      analysisOffset = batch.input_end;
      batchNumber += 1;
    } catch (error) {
      await failAnalysisRun(runId, error.status ? `http_${error.status}` : 'analysis_failed', error.message || '分析失败。');
      throw error;
    } finally {
      analysisRunCurrentItem = null;
    }
  }

  await advanceOperationLog(operationId, { message: '正在汇总整场会话分析结果', current: record.title + ' · 汇总' });
  const summaryInput = createConversationSummaryInput(record, batchResults);
  if (!summaryInput.chunks.length) throw new Error('分批分析已完成，但没有可核验的原文片段用于整场汇总。');
  const summaryTraceId = `tr_${randomUUID()}`;
  const summaryRunId = `anrun_${randomUUID()}`;
  const summaryRequest = {
    data_id: record.data_id,
    trace_id: summaryTraceId,
    source_version: record.asset_version,
    input_start: 0,
    input_end: record.extracted_text.length,
    title: record.title,
    source_object_type: 'codex_conversation',
    preferred_bucket: record.source?.manual_routing?.mode === 'direct_target'
      ? record.source.manual_routing.target_bucket
      : null,
    input_truncated: false,
    ...summaryInput,
  };
  const summaryRequestHash = createHash('sha256').update(JSON.stringify(summaryRequest)).digest('hex');
  await createAnalysisRun({
    run_id: summaryRunId,
    data_id: record.data_id,
    source_version: record.asset_version,
    trace_id: summaryTraceId,
    model_name: agentStatus.model,
    analysis_version: analysisInputVersion,
    input_hash: summaryRequestHash,
    input_truncated: false,
    input_start: 0,
    input_end: record.extracted_text.length,
  });
  analysisRunCurrentItem = {
    data_id: record.data_id,
    title: record.title,
    started_at: new Date().toISOString(),
    stage: '整场会话汇总',
    batch_count: batchResults.length,
  };
  try {
    const summaryResult = await analyzeTextRecord(summaryRequest);
    if (batchResults.every((batch) => batch.result.evidence_check?.retry_from_source)
        && !summaryResult.routes.some((route) => route.evidence?.length && ['knowledge', 'tool', 'cognition_signal'].includes(route.label))) {
      throw new Error('初筛引文均未核实，整场汇总后仍缺少可核实的候选，请重新分析。');
    }
    const persistedResult = {
      ...summaryResult,
      routes: summaryResult.routes.map((route) => ({
        ...route,
        evidence: evidenceForRoute(route, summaryInput.chunks, record),
      })),
      analysis_stage: 'conversation_summary',
      session_summary: {
        batch_count: batchResults.length,
        turn_count: turns.length,
        analysis_mode: 'complete_turn_batches_then_session_synthesis',
      },
    };
    const proposals = proposalRecordsFromResult(record, summaryTraceId, persistedResult);
    await completeAnalysisRun(summaryRunId, persistedResult, proposals);
    await logEvidenceCheck(operationId, result, persistedResult.evidence_check, '整场会话汇总');
    result.completed += 1;
    result.session_summaries += 1;
    result.proposals_created += proposals.length;
    result.completed_items += 1;
    return turns.length + ' 轮问答 · ' + batchResults.length + ' 批 · 整场汇总 1 次 · 新增候选 ' + proposals.length + ' 条';
  } catch (error) {
    await failAnalysisRun(summaryRunId, error.status ? `http_${error.status}` : 'analysis_failed', error.message || '整场会话汇总失败。');
    throw error;
  } finally {
    analysisRunCurrentItem = null;
  }
}

async function processAnalysisBatch({ selectedRecords, agentStatus, automatic, result, operationId }) {
  for (const [index, { record, source_version, analysis_offset }] of selectedRecords.entries()) {
    await advanceOperationLog(operationId, { message: '正在分析资料', current: record.title, completed: index, total: selectedRecords.length });
    try {
      let startOffset = analysis_offset;
      if (automatic) {
        const [current] = await listPendingAnalysisDataIds(1, [record.data_id]);
        if (current?.source_version !== source_version) {
          result.skipped_items += 1;
          result.finished_items += 1;
          await advanceOperationLog(operationId, { message: '资料版本已更新，跳过旧版本', current: '', completed: index + 1, total: selectedRecords.length, item: { data_id: record.data_id, title: record.title, status: 'skipped', detail: '资料版本已更新' } });
          continue;
        }
        startOffset = current.analysis_offset;
      }

      if (isCodexConversationRecord(record)) {
        const detail = await processCodexConversationRecord({ record, agentStatus, result, operationId });
        result.finished_items += 1;
        await advanceOperationLog(operationId, { message: '已完成整场会话分析', current: '', completed: index + 1, total: selectedRecords.length, item: { data_id: record.data_id, title: record.title, status: 'completed', detail }, tone: 'success' });
        continue;
      }

      const proposalsBefore = result.proposals_created;
      let analysisOffset = startOffset;
      do {
        const { chunks, input_start, input_end, input_truncated } = analysisChunksForRecord(record, analysisOffset);
        if (!chunks.length || input_end <= analysisOffset) break;
        const runId = `anrun_${randomUUID()}`;
        const traceId = `tr_${randomUUID()}`;
        const requestPayload = {
          data_id: record.data_id,
          trace_id: traceId,
          source_version: record.asset_version,
          input_start,
          input_end,
          title: record.title,
          source_object_type: record.source?.source_object_type || 'unknown',
          preferred_bucket: record.source?.manual_routing?.mode === 'direct_target'
            ? record.source.manual_routing.target_bucket
            : null,
          input_truncated,
          chunks,
        };
        const requestHash = createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex');
        await createAnalysisRun({
          run_id: runId,
          data_id: record.data_id,
          source_version: record.asset_version,
          trace_id: traceId,
          model_name: agentStatus.model,
          analysis_version: analysisInputVersion,
          input_hash: requestHash,
          input_truncated,
          input_start,
          input_end,
        });
        analysisRunCurrentItem = { data_id: record.data_id, title: record.title, started_at: new Date().toISOString() };
        try {
          const modelResult = await analyzeTextRecord(requestPayload);
          const persistedResult = {
            ...modelResult,
            routes: modelResult.routes.map((route) => ({
              ...route,
              evidence: evidenceForRoute(route, chunks, record),
            })),
          };
          const proposals = proposalRecordsFromResult(record, traceId, persistedResult);
          await completeAnalysisRun(runId, persistedResult, proposals);
          await logEvidenceCheck(operationId, result, persistedResult.evidence_check, '资料分析');
          result.completed += 1;
          result.partial_segments += input_truncated ? 1 : 0;
          result.proposals_created += proposals.length;
          if (!input_truncated) result.completed_items += 1;
          analysisOffset = input_end;
        } catch (error) {
          await failAnalysisRun(runId, error.status ? `http_${error.status}` : 'analysis_failed', error.message || '分析失败。');
          throw error;
        } finally {
          analysisRunCurrentItem = null;
        }
      } while (automatic && analysisOffset < record.extracted_text.length);
      result.finished_items += 1;
      await advanceOperationLog(operationId, { message: '已完成资料分析', current: '', completed: index + 1, total: selectedRecords.length, item: { data_id: record.data_id, title: record.title, status: 'completed', detail: '新增候选 ' + (result.proposals_created - proposalsBefore) + ' 条' }, tone: 'success' });
    } catch (error) {
      result.failed += 1;
      result.errors.push(`${record.title}：${error.message || '分析失败。'}`);
      if (analysisContractFailureMessages.has(error.message)) {
        try {
          const moved = await moveEntryToTransit({ dataId: record.data_id });
          if (moved?.status === 'transit') result.auto_transferred_to_transit += 1;
        } catch (moveError) {
          result.errors.push(`${record.title} 自动移入中转区失败：${moveError.message}`);
        }
      }
      result.finished_items += 1;
      await advanceOperationLog(operationId, { message: '分析失败：' + record.title, current: '', completed: index + 1, total: selectedRecords.length, item: { data_id: record.data_id, title: record.title, status: 'failed', detail: error.message || '分析失败' }, tone: 'error' });
    }
  }
  result.remaining = (await getAnalysisQueueCounts())?.pending_count || 0;
  return result;
}

async function derivativeMetadata(dataId, version, extraction) {
  const derivativeRef = await saveTextDerivative(dataId, version, extraction);
  if (!derivativeRef && !extraction.parser_name && !extraction.detail) return null;
  return {
    derivative_type: 'normalized_text',
    file_ref: derivativeRef,
    parser_name: extraction.parser_name || null,
    parser_version: extraction.parser_version || null,
    quality_status: extraction.status,
    detail: extraction.detail || null,
    source_locator_type: extraction.segments?.length
      ? 'media_timestamp'
      : extraction.lines?.length
        ? 'ocr_polygon'
        : extraction.page_count
          ? 'pdf_page'
          : extraction.sheet_count
            ? 'worksheet_cell'
            : extraction.slide_count
              ? 'presentation_slide'
              : 'character_range',
    source_locator_count: extraction.segments?.length || extraction.lines?.length || extraction.page_count || extraction.sheet_count || extraction.slide_count || null,
    language: extraction.language || null,
    model: extraction.model || null,
    device: extraction.device || null,
    compute_type: extraction.compute_type || null,
    segment_count: extraction.segments?.length || null,
    character_count: extraction.text?.length || 0,
  };
}

async function saveTextDerivative(dataId, version, extraction) {
  if (!extraction.text) return null;
  const relativePath = join('01_信息库', '解析产物', dataId, String(version), 'text.md');
  const path = resolve(dataRoot, relativePath);
  const allowedRoot = resolve(derivativeDirectory);
  if (!path.startsWith(`${allowedRoot}${sep}`)) throw new Error('生成的文字解析产物位置无效。');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, extraction.text, 'utf8');
  return relativePath;
}

function tokenize(value) {
  return value.toLocaleLowerCase('zh-CN').match(/[\p{L}\p{N}_-]+/gu) || [];
}

function scoreText(query, content) {
  const terms = tokenize(query).filter((term) => term.length > 1);
  if (!terms.length) return 0;
  const lowerContent = content.toLocaleLowerCase('zh-CN');
  return terms.reduce((score, term) => score + (lowerContent.includes(term) ? 1 : 0), 0) / terms.length;
}

async function loadSidecarRecords() {
  await mkdir(recordDirectory, { recursive: true });
  const fileNames = await readdir(recordDirectory).catch(() => []);
  const records = [];
  for (const fileName of fileNames.filter((name) => name.endsWith('.json'))) {
    try {
      records.push(JSON.parse(await readFile(join(recordDirectory, fileName), 'utf8')));
    } catch {
      // A damaged sidecar should not prevent other imported records from appearing.
    }
  }
  return records.sort((left, right) => right.ingested_at.localeCompare(left.ingested_at));
}


async function persistCodexAnalysisScreening(record, screening, eventType = 'codex_analysis_screening_updated') {
  const updated = {
    ...record,
    source: { ...record.source, ...screening },
    updated_at: new Date().toISOString(),
  };
  await writeJsonFileAtomically(join(recordDirectory, updated.data_id + '.json'), updated);
  try {
    await updateInformationRecordMetadata(updated, eventType, {
      eligibility: screening.analysis_eligibility,
      reason: screening.analysis_screening?.reason || '',
    });
  } catch (error) {
    console.warn('Codex analysis screening database sync deferred for ' + updated.data_id + ': ' + (error.code || error.message));
  }
  return updated;
}

async function backfillCodexAnalysisScreening() {
  // Manual uploads follow the routing chosen at import, including after an upgrade.
  const records = (await loadSidecarRecords()).filter((record) => record.source?.permission_ref !== 'user_selected_file');
  const recordsById = new Map(records.map((record) => [record.data_id, record]));
  let updated = 0;
  for (const record of records.filter((item) => item.source?.source_object_type === 'codex_conversation')) {
    if (record.source.analysis_screening_version === codexAnalysisScreeningVersion) continue;
    const screenedRecord = await persistCodexAnalysisScreening(record, screenStoredCodexConversation(record), 'codex_conversation_analysis_screened');
    recordsById.set(record.data_id, screenedRecord);
    updated += 1;
  }
  for (const record of records.filter((item) => item.source?.source_object_type === 'codex_task_output')) {
    if (record.source.analysis_screening_version === codexAnalysisScreeningVersion) continue;
    const relatedSessions = (record.source.related_sessions || []).map((entry) => recordsById.get(entry.data_id)).filter(Boolean);
    await persistCodexAnalysisScreening(record, screenCodexArtifact({
      sourceObjectType: 'codex_task_output',
      path: record.source.source_uri || record.title,
      relatedSessions,
    }), 'codex_task_output_analysis_screened');
    updated += 1;
  }
  return updated;
}

async function loadRecords(filters = {}) {
  const sidecarRecords = await loadSidecarRecords();
  if (await pingDatabase() !== 'ready') return sidecarRecords;
  await syncSidecarRecords(sidecarRecords);
  return await listDatabaseRecords(filters) || sidecarRecords;
}

function informationPreview({ extracted_text, ...record }) {
  const preview = (extracted_text || '').slice(0, 300);
  if (!isCodexConversationRecord(record)) return { ...record, preview };
  const state = codexSyncState?.files[record.source.source_uri?.toLowerCase()];
  const modifiedAt = state?.data_id === record.data_id ? state.modified_at : null;
  const session_summary = sessionSummary({ ...record, extracted_text }, modifiedAt);
  return { ...record, preview, session_summary };
}

async function addSessionView(item) {
  let original;
  if (item.source?.ingestion_mode === 'automatic_codex_session_sync' && item.file_ref) {
    const path = resolveDataFilePath(item.file_ref);
    if (allowedOriginalPath(path) && item.byte_size <= maximumCodexSessionBytes) {
      original = await readCodexSessionText(path, item.media_type).catch(() => null);
    }
  }
  const session = sessionDetail(item, original);
  if (session.turns.length) delete item.extracted_text;
  item.session = session;
}

async function readCodexSessionText(filePath, mediaType = '', maxBytes = maximumCodexSessionBytes) {
  const bytes = await readFile(filePath);
  if (String(mediaType).includes('zstd') || /\.jsonl\.zst$/i.test(filePath)) {
    const decoded = await decompressCodexSessionBytes(bytes, maxBytes);
    if (decoded.tooLarge || !decoded.bytes) throw new Error('Codex 压缩会话解压后超过大小限制。');
    return decoded.bytes.toString('utf8');
  }
  if (bytes.length > maxBytes) throw new Error('Codex 会话超过大小限制。');
  return bytes.toString('utf8');
}

async function appendImportEvent(record, result) {
  const year = record.ingested_at.slice(0, 4);
  const month = record.ingested_at.slice(5, 7);
  const directory = join(logDirectory, year, month);
  await mkdir(directory, { recursive: true });
  const event = {
    event_id: `evt_${randomUUID()}`,
    event_type: record.source.ingestion_mode === 'automatic_codex_session_sync'
      ? 'codex_session_collected'
      : 'codex_file_imported',
    data_id: record.data_id,
    source_id: record.source.source_id,
    trace_id: record.trace_id,
    result,
    occurred_at: record.ingested_at,
  };
  await writeFile(join(directory, 'codex-imports.jsonl'), `${JSON.stringify(event)}\n`, { flag: 'a' });
}

function localDate(value) {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function dateRangeFor(startDate, endDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw Object.assign(new Error('请选择有效的开始日期和结束日期。'), { status: 400 });
  }
  const start = localDate(startDate);
  const end = localDate(endDate);
  if (
    Number.isNaN(start.getTime())
    || Number.isNaN(end.getTime())
    || `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}` !== startDate
    || `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}` !== endDate
    || start > end
  ) {
    throw Object.assign(new Error('结束日期不能早于开始日期。'), { status: 400 });
  }
  end.setHours(23, 59, 59, 999);
  return { start, end };
}

function isLegacyAttachmentTitle(title) {
  return /^\s*#?\s*(?:Files mentioned by (?:the )?user|Browser comments)\s*:/i.test(String(title || ''));
}
function codexSourceFilePath(sourceUri) {
  if (typeof sourceUri !== 'string') return null;
  const base = resolve(codexHome);
  let relative;
  if (sourceUri.startsWith('/codex/')) {
    relative = sourceUri.slice('/codex/'.length);
  } else {
    const normalized = sourceUri.replaceAll('\\', '/');
    const marker = '/.codex/';
    const index = normalized.toLowerCase().lastIndexOf(marker);
    if (index < 0) return null;
    relative = normalized.slice(index + marker.length);
  }
  const path = resolve(base, relative.split('/').join(sep));
  return path.startsWith(`${base}${sep}`) ? path : null;
}

async function refreshLegacyCodexSessionTitles() {
  const records = await loadSidecarRecords();
  let refreshed = 0;
  for (const record of records) {
    if (record.source?.source_object_type !== 'codex_conversation'
        || Number(record.source.title_parser_version || 0) >= codexSessionTitleVersion
        || !isLegacyAttachmentTitle(record.title)) continue;

    let correctedTitle = '';
    const sourcePath = codexSourceFilePath(record.source.source_uri);
    if (sourcePath) {
      try {
        const details = await stat(sourcePath);
        if (details.size <= maximumCodexSessionBytes) {
          const source = await readCodexSessionText(sourcePath, record.media_type);
          const parsed = parseCodexSession(source, {
            sessionId: record.source.source_object_id,
            title: record.title,
            createdAt: record.source.source_created_at,
            cwd: record.source.workspace_id,
          });
          if (!isLegacyAttachmentTitle(parsed.title)) correctedTitle = parsed.title;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          console.warn(`Codex session title refresh source unavailable for ${record.data_id}: ${error.message}`);
        }
      }
    }
    if (!correctedTitle) {
      const savedTurns = sessionDetail(record, null).turns;
      for (const turn of savedTurns) {
        const rawQuestion = turn.question || turn.user || '';
        if (!rawQuestion || /^\s*<(?:skill|send_user_message_question_reply|environment_context)\b/i.test(rawQuestion)) continue;
        const title = extractQuestionTitle(rawQuestion);
        if (title && !isLegacyAttachmentTitle(title)) {
          correctedTitle = title;
          break;
        }
      }
    }

    const previousTitle = record.title;
    record.source.title_parser_version = codexSessionTitleVersion;
    if (correctedTitle) {
      record.title = correctedTitle.slice(0, 120);
      record.updated_at = new Date().toISOString();
    }
    await writeJsonFileAtomically(join(recordDirectory, `${record.data_id}.json`), record);
    if (!correctedTitle) continue;
    try {
      await updateCodexSessionDisplayTitle(record, previousTitle);
    } catch (error) {
      console.warn(`Codex session title database sync deferred for ${record.data_id}: ${error.message}`);
    }
    refreshed += 1;
  }
  if (refreshed) console.log(`Refreshed ${refreshed} legacy Codex session titles.`);
}
function codexSessionDataIdForPath(filePath) {
  const canonicalPath = resolve(filePath).toLowerCase().replace(/\.jsonl\.zst$/i, '.jsonl');
  return `mat_${createHash('sha256').update(canonicalPath).digest('hex').slice(0, 32)}`;
}

async function existingCodexRecord(dataId) {
  try {
    return JSON.parse(await readFile(join(recordDirectory, `${dataId}.json`), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function saveCodexSessionRecord(file, parsedSession, bytes, contentHash, dataId, previousRecord, libraryState, { sourceFiles = [], mediaType = null } = {}) {
  const now = new Date().toISOString();
  const storage = await storeOriginalBytes(bytes, contentHash);
  // Keep the safety cap aligned to complete turns instead of cutting a question or answer in half.
  const maximumSessionCharacters = 500_000;
  const retainedTurns = (parsedSession.turns || [])
    .filter((turn) => Number.isInteger(turn.start) && Number.isInteger(turn.end) && turn.end <= maximumSessionCharacters)
    .map((turn) => ({ turn_number: turn.turn_number, start: turn.start, end: turn.end, complete: true }));
  const retainedEnd = retainedTurns.at(-1)?.end || (parsedSession.turns?.length ? 0 : Math.min(maximumSessionCharacters, parsedSession.extractedText.length));
  const sessionText = parsedSession.extractedText.slice(0, retainedEnd);

  const fallbackTime = file.modifiedAt.toISOString();
  const record = {
    data_id: dataId,
    asset_version: Math.max(previousRecord?.asset_version || 0, libraryState.current_version || 0) + 1,
    bucket: 'information',
    asset_type: 'conversation',
    title: parsedSession.title,
    source: {
      source_id: `src_${dataId.slice(4)}`,
      source_system: 'codex',
      source_object_type: 'codex_conversation',
      source_object_id: parsedSession.sessionId || file.path,
      source_uri: file.path,
      source_uris: (sourceFiles.length ? sourceFiles : [file]).map((sourceFile) => sourceFile.path),
      source_file_count: sourceFiles.length || 1,
      source_created_at: parsedSession.createdAt || fallbackTime,
      source_updated_at: parsedSession.lastActivityAt || fallbackTime,
      workspace_id: parsedSession.cwd,
      submitted_by: 'local_user',
      permission_ref: 'automatic_codex_session_collection',
      received_at: now,
      ingestion_mode: 'automatic_codex_session_sync',
      archived: file.archived,
      parser_version: codexSessionParserVersion,
      title_parser_version: codexSessionTitleVersion,
      conversation_turns: retainedTurns,
      conversation_turn_count: retainedTurns.length,
      conversation_truncated: retainedEnd < parsedSession.extractedText.length,
      ...screenCodexConversation(parsedSession),
      storage_backend: storage.storageBackend,
      object_uri: storage.objectUri,
    },
    media_type: mediaType || (file.compressed ? 'application/zstd' : 'application/x-ndjson'),
    file_ref: storage.relativeFilePath,
    content_hash: `sha256:${contentHash}`,
    byte_size: bytes.length,
    classification: 'internal',
    acl_ref: 'local_user_only',
    record_status: 'ready',
    extraction_status: 'ready',
    extracted_text: sessionText,
    created_at: parsedSession.createdAt || fallbackTime,
    ingested_at: now,
    updated_at: now,
    trace_id: `tr_${randomUUID()}`,
    schema_version: '1.0',
  };

  await mkdir(recordDirectory, { recursive: true });
  await writeJsonFileAtomically(join(recordDirectory, `${dataId}.json`), record);
  await appendImportEvent(record, 'stored_in_information_library');
  try {
    await saveCodexSessionToDatabase(record, { restoreDeleted: libraryState.status === 'deleted' });
  } catch (error) {
    console.warn(`Codex session database write deferred for ${dataId}: ${error.code || error.message}`);
  }
  return record;
}

function sourceObjectTitle(path, sourceObjectType) {
  const fileName = basename(path);
  if (sourceObjectType === 'codex_project_instruction') return `${basename(dirname(path))} · ${fileName}`;
  if (sourceObjectType === 'codex_skill') return `${basename(dirname(dirname(path)))} · ${fileName}`;
  return fileName;
}

async function saveCodexFileRecord(file, sourceObjectType, relatedSessions = [], forceUpdate = false) {
  const rawBytes = await readFile(file.path);
  const extension = extname(file.path).toLowerCase();
  let storedBytes = rawBytes;
  let sensitiveFieldsRedacted = false;

  if (textExtensions.has(extension)) {
    const originalText = rawBytes.toString('utf8').replace(/^\uFEFF/, '');
    const safeText = redactSensitiveText(originalText);
    sensitiveFieldsRedacted = originalText !== safeText;
    storedBytes = Buffer.from(safeText, 'utf8');
  }

  const contentHash = createHash('sha256').update(storedBytes).digest('hex');
  const pathKey = resolve(file.path).toLowerCase();
  const dataId = `mat_${createHash('sha256').update(pathKey).digest('hex').slice(0, 32)}`;
  const previousRecord = await existingCodexRecord(dataId);
  const libraryState = await getCodexRecordLibraryState(dataId);
  const inTransit = libraryState.configured
    ? libraryState.status === 'transit'
    : previousRecord?.record_status === 'transit';
  if (inTransit) return { changed: false, dataId, transit: true };
  const activeLibraryRecord = libraryState.configured
    ? Boolean(libraryState.status && libraryState.status !== 'deleted')
    : Boolean(previousRecord);
  const assetVersion = Math.max(previousRecord?.asset_version || 0, libraryState.current_version || 0) + 1;
  const priorHash = libraryState.configured
    ? (activeLibraryRecord ? libraryState.content_hash?.replace(/^sha256:/, '') : null)
    : (activeLibraryRecord ? previousRecord?.content_hash?.replace(/^sha256:/, '') : null);
  const analysisScreening = screenCodexArtifact({ sourceObjectType, path: file.path, relatedSessions });
  const supportedMedia = mediaProcessingSupports(extension);
  const needsMediaBackfill = supportedMedia && previousRecord?.source?.media_processing_version !== mediaProcessingVersion;
  const needsScannedPdfBackfill = extension === '.pdf'
    && previousRecord?.source?.media_processing_version !== mediaProcessingVersion;
  if (
    !forceUpdate
    && !needsMediaBackfill
    && !needsScannedPdfBackfill
    && priorHash === contentHash
    && previousRecord?.source?.parser_version === codexSessionParserVersion
  ) {
    if (previousRecord.source?.analysis_screening_version !== codexAnalysisScreeningVersion) {
      await persistCodexAnalysisScreening(previousRecord, analysisScreening, 'codex_task_output_analysis_screened');
    }
    return { changed: false, dataId };
  }

  const dependencyInfo = dependencyInfoFor(basename(file.path), file.path, sourceObjectType);
  const extraction = dependencyInfo
    ? skippedDependencyExtraction(dependencyInfo)
    : await extractFileContent(storedBytes, extension, basename(file.path));

  const now = new Date().toISOString();
  const storage = await storeOriginalBytes(storedBytes, contentHash);

  const workspaceRoot = runtimeWorkspaceEntries().find(({ runtimeRoot }) => {
    const resolvedRoot = resolve(runtimeRoot).toLowerCase();
    return pathKey === resolvedRoot || pathKey.startsWith(`${resolvedRoot}${sep}`);
  })?.configuredRoot || null;
  const record = {
    data_id: dataId,
    asset_version: assetVersion,
    bucket: 'information',
    asset_type: sourceObjectType === 'codex_skill' || sourceObjectType === 'codex_mcp_config' || sourceObjectType === 'codex_project_instruction' ? 'structured_record' : 'file',
    title: sourceObjectTitle(file.path, sourceObjectType),
    source: {
      source_id: `src_${dataId.slice(4)}`,
      source_system: 'codex',
      source_object_type: sourceObjectType,
      source_object_id: pathKey,
      source_uri: file.path,
      source_created_at: file.createdAt?.toISOString() || file.modifiedAt.toISOString(),
      workspace_id: workspaceRoot || null,
      submitted_by: 'local_user',
      permission_ref: 'approved_workspace_collection',
      received_at: now,
      ingestion_mode: 'automatic_codex_workspace_sync',
      related_sessions: relatedSessions.map((session) => ({
        data_id: session.data_id,
        relation_type: sourceObjectType === 'codex_task_output' ? 'codex_session_produced_file' : 'codex_session_modified_file',
      })),
      ...analysisScreening,
      parser_version: codexSessionParserVersion,
      text_extraction_version: textExtractionVersion,
      ...mediaProcessingVersionMetadata(extension, extraction),
      ...(dependencyInfo || {}),
      storage_backend: storage.storageBackend,
      object_uri: storage.objectUri,
      sensitive_fields_redacted: sensitiveFieldsRedacted,
      redacted_storage: sensitiveFieldsRedacted,
    },
    media_type: fileType(file.path),
    file_ref: storage.relativeFilePath,
    content_hash: `sha256:${contentHash}`,
    byte_size: storedBytes.length,
    classification: 'internal',
    acl_ref: 'local_user_only',
    record_status: recordStatusFor(extraction),
    extraction_status: extraction.status,
    extracted_text: (extraction.text || '').slice(0, 500_000),
    derivative: await derivativeMetadata(dataId, assetVersion, extraction),
    created_at: file.createdAt?.toISOString() || now,
    ingested_at: now,
    updated_at: now,
    trace_id: `tr_${randomUUID()}`,
    schema_version: '1.0',
  };

  await mkdir(recordDirectory, { recursive: true });
  await writeJsonFileAtomically(join(recordDirectory, `${dataId}.json`), record);
  await appendImportEvent(record, 'stored_in_information_library');
  try {
    await saveCodexSessionToDatabase(record, { restoreDeleted: libraryState.status === 'deleted' });
  } catch (error) {
    console.warn(`Codex file database write deferred for ${dataId}: ${error.code || error.message}`);
  }
  return { changed: true, dataId, version: record.asset_version };
}

function fileType(path) {
  const types = new Map([
    ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
    ['.bmp', 'image/bmp'], ['.tif', 'image/tiff'], ['.tiff', 'image/tiff'], ['.webp', 'image/webp'],
    ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'],
    ['.flac', 'audio/flac'], ['.ogg', 'audio/ogg'], ['.opus', 'audio/opus'], ['.wma', 'audio/x-ms-wma'],
    ['.mp4', 'video/mp4'], ['.mov', 'video/quicktime'], ['.mkv', 'video/x-matroska'],
    ['.webm', 'video/webm'], ['.avi', 'video/x-msvideo'], ['.m4v', 'video/x-m4v'],
    ['.pdf', 'application/pdf'],
    ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['.md', 'text/markdown'], ['.json', 'application/json'], ['.jsonl', 'application/x-ndjson'],
    ['.txt', 'text/plain'], ['.html', 'text/html'], ['.htm', 'text/html'], ['.csv', 'text/csv'],
    ['.xml', 'application/xml'], ['.yaml', 'application/yaml'], ['.yml', 'application/yaml'],
    ['.toml', 'application/toml'], ['.ini', 'text/plain'], ['.conf', 'text/plain'], ['.cfg', 'text/plain'],
    ['.ps1', 'text/plain'], ['.sh', 'text/plain'], ['.py', 'text/x-python'], ['.js', 'text/javascript'],
    ['.mjs', 'text/javascript'], ['.cjs', 'text/javascript'], ['.ts', 'text/typescript'], ['.tsx', 'text/typescript'],
    ['.jsx', 'text/javascript'], ['.css', 'text/css'], ['.sql', 'application/sql'], ['.log', 'text/plain'],
  ]);
  return types.get(extname(path).toLowerCase()) || 'application/octet-stream';
}

function sessionsForWorkspace(sessions, file) {
  const normalizedPath = resolve(file.path).toLowerCase();
  return sessions.filter((session) => {
    if (!session.parsed.cwd || !session.parsed.createdAt || !session.parsed.lastActivityAt) return false;
    const workspacePath = mapCodexPathToRuntime(session.parsed.cwd);
    if (!workspacePath) return false;
    const workspace = resolve(workspacePath).toLowerCase();
    if (normalizedPath !== workspace && !normalizedPath.startsWith(`${workspace}${sep}`)) return false;
    const start = Date.parse(session.parsed.createdAt) - 2 * 60 * 1000;
    const end = Date.parse(session.parsed.lastActivityAt) + workspaceCollectionGraceMs;
    return file.modifiedAt.getTime() >= start && file.modifiedAt.getTime() <= end;
  });
}

function markCodexCollectionInterrupted(result) {
  result.interrupted = true;
  result.interrupted_at ||= new Date().toISOString();
  result.interruption_reason = 'user_requested';
}

function codexCollectionShouldStop(result = null) {
  if (!codexCollectionStopRequested) return false;
  if (result) markCodexCollectionInterrupted(result);
  return true;
}

async function collectWorkspaceArtifacts(sessions, result, includeUnchangedSessions = false, includeWorkspaceScan = true) {
  if (codexCollectionShouldStop(result)) return;
  const entries = runtimeWorkspaceEntries();
  const changedSessions = sessions.filter((session) => session.changed || includeUnchangedSessions || session.parsed.fileCitations?.length);
  const candidates = new Map();

  const addCandidate = (file, linkedSessions, explicit = false) => {
    const pathKey = resolve(file.path).toLowerCase();
    const current = candidates.get(pathKey);
    if (current) {
      current.linkedSessions = [...new Map([...current.linkedSessions, ...linkedSessions].map((session) => [session.data_id, session])).values()];
      current.explicit ||= explicit;
      return;
    }
    candidates.set(pathKey, { file, linkedSessions, explicit });
  };

  for (const session of changedSessions) {
    if (codexCollectionShouldStop(result)) return;
    for (const citation of session.parsed.fileCitations || []) {
      if (codexCollectionShouldStop(result)) return;
      if (citation.purpose && citation.purpose !== 'output') continue;
      const citedPath = mapCodexPathToRuntime(citation.path, session.parsed.cwd);
      const entry = entries.find(({ runtimeRoot }) => isPathInsideRoot(citedPath, runtimeRoot));
      if (!entry) {
        result.artifacts_skipped_outside_workspace = (result.artifacts_skipped_outside_workspace || 0) + 1;
        result.artifact_warnings ||= [];
        result.artifact_warnings.push(`${citation.path}：引用的任务产出不在已挂载工作区内`);
        continue;
      }
      try {
        const details = await stat(citedPath);
        if (!details.isFile()) continue;
        addCandidate({ path: citedPath, size: details.size, modifiedAt: details.mtime, modifiedAtMs: details.mtimeMs, createdAt: details.birthtime }, [session], true);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
        result.artifact_warnings ||= [];
        result.artifact_warnings.push(`${citation.path}：引用的任务产出文件当前不可访问`);
      }
    }
  }

  if (!includeWorkspaceScan) {
    result.workspace_scan_mode = 'explicit_citations_only';
    return;
  }
  result.workspace_scan_mode = 'workspace_roots';

  const workspaceRootMap = new Map();
  for (const session of changedSessions) {
    const workspace = mapCodexPathToRuntime(session.parsed.cwd || '');
    if (!workspace || !entries.some(({ runtimeRoot }) => isPathInsideRoot(workspace, runtimeRoot))) continue;
    const resolvedWorkspace = resolve(workspace);
    workspaceRootMap.set(resolvedWorkspace.toLowerCase(), resolvedWorkspace);
  }
  const possibleRoots = [...workspaceRootMap.values()].sort((left, right) => left.length - right.length);
  const scanRoots = possibleRoots.filter((root, index) =>
    !possibleRoots.slice(0, index).some((parent) => isPathInsideRoot(root, parent)));
  const workspaceScanLimit = 30_000;
  result.workspace_scan_roots = scanRoots.map((root) => basename(root));

  for (const workspaceRoot of scanRoots) {
    if (codexCollectionShouldStop(result)) return;
    const rootSessions = changedSessions.filter((session) => {
      const workspace = mapCodexPathToRuntime(session.parsed.cwd || '');
      return workspace && isPathInsideRoot(workspace, workspaceRoot);
    });
    const scan = await listWorkspaceFiles(workspaceRoot, workspaceScanLimit, {
      shouldStop: () => codexCollectionStopRequested,
      progressEvery: 1_000,
      onProgress: async (fileCount) => {
        await advanceOperationLog(result.operation_id, {
          message: '正在扫描工作区 ' + basename(workspaceRoot) + '，已检查 ' + fileCount + ' 个文件',
          current: basename(workspaceRoot),
          completed: fileCount,
          total: workspaceScanLimit,
        });
      },
    });
    result.workspace_files_scanned += scan.files.length;
    result.workspace_files_truncated ||= scan.truncated;
    if (scan.stopped || codexCollectionShouldStop(result)) return;

    for (const file of scan.files) {
      if (codexCollectionShouldStop(result)) return;
      const sourceType = codexObjectTypeForFile(file.path);
      if (['codex_skill', 'codex_mcp_config', 'codex_project_instruction'].includes(sourceType)) continue;
      const linkedSessions = sessionsForWorkspace(rootSessions, file);
      if (!linkedSessions.length) continue;
      addCandidate(file, linkedSessions, false);
    }
  }

  for (const [pathKey, candidate] of candidates) {
    if (codexCollectionShouldStop(result)) return;
    if (result.artifacts_collected + result.artifacts_updated >= maximumCollectedFilesPerRun) {
      result.workspace_files_truncated = true;
      break;
    }
    if (candidate.file.size > maximumWorkspaceFileBytes) {
      result.artifacts_skipped_large += 1;
      continue;
    }
    try {
      const outcome = await saveCodexFileRecord(candidate.file, 'codex_task_output', candidate.linkedSessions);
      codexSyncState.files[pathKey] = {
        content_hash: outcome.changed ? (await existingCodexRecord(outcome.dataId))?.content_hash?.replace(/^sha256:/, '') : codexSyncState.files[pathKey]?.content_hash,
        data_id: outcome.dataId,
        modified_at: candidate.file.modifiedAt.toISOString(),
        parser_version: codexSessionParserVersion,
      };
      if (outcome.changed && outcome.version > 1) result.artifacts_updated += 1;
      else if (outcome.changed) result.artifacts_collected += 1;
      else result.artifacts_unchanged += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push(`${basename(candidate.file.path)}：${error.message}`);
    }
  }
}
async function collectCodexToolConfigurations(result) {
  if (codexCollectionShouldStop(result)) return;
  const files = await listCodexToolConfigFiles(codexHome, runtimeWorkspaceEntries().map(({ runtimeRoot }) => runtimeRoot));
  for (const file of files) {
    if (codexCollectionShouldStop(result)) return;
    if (file.size > maximumWorkspaceFileBytes) {
      result.tools_skipped_large += 1;
      continue;
    }
    try {
      const sourceType = codexObjectTypeForFile(file.path);
      const outcome = await saveCodexFileRecord(file, sourceType);
      const pathKey = resolve(file.path).toLowerCase();
      const record = outcome.changed ? await existingCodexRecord(outcome.dataId) : null;
      codexSyncState.files[pathKey] = {
        content_hash: record?.content_hash?.replace(/^sha256:/, '') || codexSyncState.files[pathKey]?.content_hash,
        data_id: outcome.dataId,
        modified_at: file.modifiedAt.toISOString(),
        parser_version: codexSessionParserVersion,
      };
      if (outcome.changed && outcome.version > 1) result.tools_updated += 1;
      else if (outcome.changed) result.tools_collected += 1;
      else result.tools_unchanged += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push(`${basename(file.path)}：${error.message}`);
    }
  }
}

async function runProjectMaterialImport() {
  if (codexSyncRunning) {
    throw Object.assign(new Error('正在采集 Codex 资料，请等当前任务完成后再试。'), { status: 409 });
  }
  codexSyncRunning = true;
  const result = {
    mode: 'project_material_baseline',
    started_at: new Date().toISOString(),
    found: 0,
    imported: 0,
    updated: 0,
    unchanged: 0,
    skipped_existing: 0,
    skipped_large: 0,
    skipped_tool_config: 0,
    workspace_files_scanned: 0,
    workspace_scan_roots: [],
    workspace_scan_mode: 'workspace_roots',
    workspace_files_truncated: false,
    failed: 0,
    errors: [],
  };
  result.item_results = [];
  result.operation_id = await startOperationLog('project_materials', { title: '项目材料导入', mode: '手动扫描' });
  await advanceOperationLog(result.operation_id, { message: '正在扫描 Codex 会话与项目文件' });

  let lastLoggedItemCount = 0;
  try {
    const candidates = new Map();
    const sessionFiles = await listCodexSessionFiles(codexHome);
    const sessionContexts = [];
    for (const sessionFile of sessionFiles) {
      if (sessionFile.size > maximumCodexSessionBytes) continue;
      try {
        const source = await readCodexSessionText(
          sessionFile.path,
          sessionFile.compressed ? 'application/zstd' : '',
          maximumCodexSessionBytes,
        );
        const afterRead = await stat(sessionFile.path);
        if (afterRead.size !== sessionFile.size || afterRead.mtimeMs !== sessionFile.modifiedAtMs) continue;
        const parsed = parseCodexSession(source, {
          sessionId: basename(sessionFile.path).replace(/\.jsonl(?:\.zst)?$/i, ''),
          createdAt: sessionFile.modifiedAt.toISOString(),
        });
        if (parsed.messages.length === 0) continue;
        sessionContexts.push({
          data_id: codexSessionDataIdForPath(sessionFile.path),
          file: sessionFile,
          parsed,
          changed: false,
        });
      } catch (error) {
        result.failed += 1;
        result.errors.push(`${basename(sessionFile.path)}：${error.message}`);
      }
    }

    for (const { runtimeRoot } of runtimeWorkspaceEntries()) {
      const scan = await listWorkspaceFiles(runtimeRoot);
      result.workspace_files_truncated ||= scan.truncated;
      for (const file of scan.files) candidates.set(resolve(file.path).toLowerCase(), file);
    }
    result.found = candidates.size;

    let candidateIndex = 0;
    for (const [pathKey, file] of candidates) {
      candidateIndex += 1;
      if (candidateIndex === 1 || candidateIndex % 10 === 0 || candidateIndex === candidates.size) {
        await advanceOperationLog(result.operation_id, { message: '正在登记项目材料', current: basename(file.path), completed: candidateIndex - 1, total: candidates.size });
      }
      if (file.size > maximumWorkspaceFileBytes) {
        result.skipped_large += 1;
        continue;
      }
      const sourceType = codexObjectTypeForFile(file.path);
      if (['codex_skill', 'codex_mcp_config', 'codex_project_instruction'].includes(sourceType)) {
        result.skipped_tool_config += 1;
        continue;
      }
      const dataId = `mat_${createHash('sha256').update(pathKey).digest('hex').slice(0, 32)}`;
      const previousRecord = await existingCodexRecord(dataId);
      const relatedSessions = sessionsForWorkspace(sessionContexts, file);
      const sourceObjectType = relatedSessions.length ? 'codex_task_output' : 'codex_project_file';
      const previousSessionIds = (previousRecord?.source?.related_sessions || [])
        .map((session) => session.data_id)
        .sort();
      const currentSessionIds = relatedSessions.map((session) => session.data_id).sort();
      const relationsChanged = JSON.stringify(previousSessionIds) !== JSON.stringify(currentSessionIds);
      if (previousRecord?.source?.ingestion_mode === 'automatic_codex_workspace_sync'
          && previousRecord.source.source_object_type === 'codex_task_output'
          && sourceObjectType === 'codex_task_output'
          && !relationsChanged) {
        result.skipped_existing += 1;
        continue;
      }

      try {
        const outcome = await saveCodexFileRecord(file, sourceObjectType, relatedSessions, relationsChanged);
        const record = outcome.changed ? await existingCodexRecord(dataId) : previousRecord;
        codexSyncState.files[pathKey] = {
          content_hash: record?.content_hash?.replace(/^sha256:/, '') || codexSyncState.files[pathKey]?.content_hash,
          data_id: dataId,
          modified_at: file.modifiedAt.toISOString(),
          parser_version: codexSessionParserVersion,
        };
        let itemStatus = 'unchanged';
        if (!outcome.changed) result.unchanged += 1;
        else if (outcome.version > 1) { result.updated += 1; itemStatus = 'updated'; }
        else { result.imported += 1; itemStatus = 'imported'; }
        result.item_results.push({ data_id: dataId, title: basename(file.path), status: itemStatus });
      } catch (error) {
        result.failed += 1;
        result.errors.push(`${basename(file.path)}：${error.message}`);
        result.item_results.push({ title: basename(file.path), status: 'failed', detail: error.message });
        await advanceOperationLog(result.operation_id, { message: '项目材料登记失败', current: '', completed: candidateIndex, total: candidates.size, item: { title: basename(file.path), status: 'failed', detail: error.message }, tone: 'error' });
      }
      if (candidateIndex === candidates.size || candidateIndex % 10 === 0) {
        const items = result.item_results.slice(lastLoggedItemCount);
        lastLoggedItemCount = result.item_results.length;
        await advanceOperationLog(result.operation_id, { message: '已检查 ' + candidateIndex + ' / ' + candidates.size + ' 份项目材料', current: '', completed: candidateIndex, total: candidates.size, items });
      }
    }
  } catch (error) {
    result.failed += 1;
    result.errors.push('项目材料扫描无法完成：' + error.message);
    throw error;
  } finally {
    result.completed_at = new Date().toISOString();
    codexSyncState.last_project_material_import = result;
    try { await recordOperationHistory('project_materials', result); } catch (error) { console.warn(`Unable to save project material history: ${error.message}`); }
    try {
      await persistOperationState();
    } finally {
      codexSyncRunning = false;
    }
  }
  return result;
}

async function runCodexCollection({ automatic = false, startDate, endDate, includeWorkspaceScan = true } = {}) {
  if (codexSyncRunning) {
    throw Object.assign(new Error('正在采集 Codex 会话，请等当前任务完成后再试。'), { status: 409 });
  }
  codexSyncRunning = true;
  codexCollectionRunning = true;
  codexCollectionStopRequested = false;
  const result = {
    mode: automatic ? 'automatic' : 'manual',
    started_at: new Date().toISOString(),
    found: 0,
    found_files: 0,
    conversation_found: 0,
    compressed_found: 0,
    collected: 0,
    updated: 0,
    unchanged: 0,
    skipped_recent: 0,
    skipped_before_auto_after: 0,
    skipped_internal: 0,
    skipped_large: 0,
    skipped_empty: 0,
    skipped_outside_range: 0,
    skipped_transit: 0,
    date_range_matched: 0,
    artifacts_collected: 0,
    artifacts_updated: 0,
    artifacts_unchanged: 0,
    artifacts_skipped_large: 0,
    artifacts_skipped_outside_workspace: 0,
    artifact_warnings: [],
    tools_collected: 0,
    tools_updated: 0,
    tools_unchanged: 0,
    tools_skipped_large: 0,
    workspace_files_truncated: false,
    failed: 0,
    errors: [],
  };
  result.operation_id = await startOperationLog('codex', { title: 'Codex 会话采集', mode: automatic ? '自动采集' : '手动采集' });
  codexCollectionOperationId = result.operation_id;
  await advanceOperationLog(result.operation_id, { message: '正在查找 Codex 会话记录与关联文件' });

  try {
    const range = automatic ? null : dateRangeFor(startDate, endDate);
    const files = await listCodexSessionFiles(codexHome);
    const now = Date.now();
    const sessionsForArtifactLinking = [];
    result.found_files = files.length;
    result.compressed_found = files.filter((file) => file.compressed).length;
    result.date_range = range ? { start_date: startDate, end_date: endDate, basis: 'last_activity_at' } : null;
    result.item_results = [];

    const sessionRecordsById = new Map();
    for (const record of await loadSidecarRecords()) {
      if (record.source?.source_object_type !== 'codex_conversation'
          || record.source?.source_system !== 'codex'
          || !record.source?.source_object_id) continue;
      const current = sessionRecordsById.get(record.source.source_object_id);
      if (!current || Date.parse(record.updated_at || '') > Date.parse(current.updated_at || '')) {
        sessionRecordsById.set(record.source.source_object_id, record);
      }
    }

    const sessionGroupsById = new Map();
    let fileIndex = 0;
    let lastLoggedItemCount = 0;
    for (const file of files) {
      if (codexCollectionShouldStop(result)) break;
      fileIndex += 1;
      const pathKey = resolve(file.path).toLowerCase();

      if (file.size > maximumCodexSessionBytes) {
        result.skipped_large += 1;
        result.item_results.push({ title: basename(file.path), status: 'skipped', reason: 'file_too_large' });
        continue;
      }

      try {
        const sourceBytes = await readFile(file.path);
        const afterRead = await stat(file.path);
        if (afterRead.size !== file.size || afterRead.mtimeMs !== file.modifiedAtMs) {
          result.skipped_recent += 1;
          result.item_results.push({ title: basename(file.path), status: 'skipped', reason: 'changed_while_reading' });
          continue;
        }
        const decoded = file.compressed
          ? await decompressCodexSessionBytes(sourceBytes, maximumCodexSessionBytes)
          : { bytes: sourceBytes, tooLarge: sourceBytes.length > maximumCodexSessionBytes };
        if (decoded.tooLarge) {
          result.skipped_large += 1;
          result.item_results.push({ title: basename(file.path), status: 'skipped', reason: 'expanded_file_too_large' });
          continue;
        }
        const contentHash = createHash('sha256').update(sourceBytes).digest('hex');
        const parsedSession = parseCodexSession(decoded.bytes.toString('utf8'), {
          sessionId: basename(file.path).replace(/\.jsonl(?:\.zst)?$/i, ''),
          createdAt: file.modifiedAt.toISOString(),
          cwd: null,
        });
        if (parsedSession.isInternal) {
          result.skipped_internal += 1;
          result.item_results.push({ title: basename(file.path), status: 'skipped', reason: 'internal_rollout', detail: parsedSession.internalRole || parsedSession.threadSource || 'internal' });
          continue;
        }
        if (parsedSession.messages.length === 0) {
          result.skipped_empty += 1;
          result.item_results.push({ title: basename(file.path), status: 'skipped', reason: 'no_conversation_messages' });
          continue;
        }

        const sessionId = parsedSession.sessionId || basename(file.path).replace(/\.jsonl(?:\.zst)?$/i, '');
        const group = sessionGroupsById.get(sessionId) || { sessionId, candidates: [] };
        group.candidates.push({ file, pathKey, contentHash, parsed: parsedSession });
        sessionGroupsById.set(sessionId, group);
      } catch (error) {
        result.failed += 1;
        result.errors.push(`${basename(file.path)}：${error.message}`);
        result.item_results.push({ title: basename(file.path), status: 'failed', detail: error.message });
        await advanceOperationLog(result.operation_id, { message: '会话文件读取失败', current: basename(file.path), completed: fileIndex, total: files.length, item: { title: basename(file.path), status: 'failed', detail: error.message }, tone: 'error' });
      }

      if (fileIndex === 1 || fileIndex === files.length || fileIndex % 10 === 0) {
        const items = result.item_results.slice(lastLoggedItemCount);
        lastLoggedItemCount = result.item_results.length;
        await advanceOperationLog(result.operation_id, { message: '已扫描 ' + fileIndex + ' / ' + files.length + ' 个 rollout 文件', current: basename(file.path), completed: fileIndex, total: files.length, items });
      }
    }

    const choosePrimaryCandidate = (group) => {
      const normalizedSessionId = String(group.sessionId || '').toLowerCase();
      const rootCandidates = group.candidates.filter((candidate) => {
        const name = basename(candidate.file.path).toLowerCase();
        return name.endsWith(`-${normalizedSessionId}.jsonl`) || name.endsWith(`-${normalizedSessionId}.jsonl.zst`);
      });
      return [...(rootCandidates.length ? rootCandidates : group.candidates)].sort((left, right) => left.file.modifiedAtMs - right.file.modifiedAtMs).at(-1);
    };
    const logicalSessions = [...sessionGroupsById.values()]
      .map((group) => {
        const candidates = [...group.candidates].sort((left, right) => left.file.modifiedAtMs - right.file.modifiedAtMs);
        const primary = choosePrimaryCandidate({ ...group, candidates });
        const parsed = mergeCodexSessions(candidates.map((candidate) => candidate.parsed), { sessionId: group.sessionId });
        const groupHash = createHash('sha256')
          .update(JSON.stringify(candidates.map((candidate) => ({ path: candidate.pathKey, content_hash: candidate.contentHash }))))
          .digest('hex');
        // Keep only parsed conversation content during grouping. The raw source is read
        // after date and state filters select a logical session for persistence.
        const sourceMediaType = primary.file.compressed ? 'application/zstd' : 'application/x-ndjson';
        return { ...group, candidates, primary, parsed, contentHash: groupHash, sourceMediaType };
      })
      .sort((left, right) => Date.parse(left.parsed.lastActivityAt || '') - Date.parse(right.parsed.lastActivityAt || ''));

    result.conversation_found = logicalSessions.length;
    result.found = logicalSessions.length;
    const rememberCandidateState = (group, dataId) => {
      for (const candidate of group.candidates) {
        codexSyncState.files[candidate.pathKey] = {
          content_hash: candidate.contentHash,
          data_id: dataId,
          modified_at: candidate.file.modifiedAt.toISOString(),
          parser_version: codexSessionParserVersion,
        };
      }
    };
    const findExistingRecord = async (group, preferredRecord = null) => {
      if (preferredRecord) return { dataId: preferredRecord.data_id, record: preferredRecord };
      for (const candidate of [group.primary, ...group.candidates.filter((item) => item !== group.primary)]) {
        const candidateDataId = codexSessionDataIdForPath(candidate.file.path);
        const record = await existingCodexRecord(candidateDataId);
        if (record) return { dataId: candidateDataId, record };
      }
      return { dataId: codexSessionDataIdForPath(group.primary.file.path), record: null };
    };

    let sessionIndex = 0;
    lastLoggedItemCount = result.item_results.length;
    for (const group of logicalSessions) {
      if (codexCollectionShouldStop(result)) break;
      sessionIndex += 1;
      const parsedSession = group.parsed;
      const previousBySessionId = sessionRecordsById.get(group.sessionId) || null;
      const existing = await findExistingRecord(group, previousBySessionId);
      const dataId = existing.dataId;
      let previousRecord = existing.record;
      const libraryState = await getCodexRecordLibraryState(dataId);
      const activityTime = Date.parse(parsedSession.lastActivityAt || '') || group.primary.file.modifiedAt.getTime();

      if (automatic) {
        const autoAfter = new Date(codexSyncSettings.auto_after).getTime();
        const knownFileState = group.candidates.some((candidate) => codexSyncState.files[candidate.pathKey]);
        const knownSession = Boolean(previousBySessionId || previousRecord || libraryState.status === 'deleted');
        if (activityTime < autoAfter && !knownFileState && !knownSession) {
          result.skipped_before_auto_after += 1;
          result.item_results.push({ title: parsedSession.title, status: 'skipped', reason: 'before_auto_after', source_file_count: group.candidates.length });
          continue;
        }
        if (now - activityTime < codexQuietPeriodMs) {
          result.skipped_recent += 1;
          result.item_results.push({ title: parsedSession.title, status: 'skipped', reason: 'recently_modified', source_file_count: group.candidates.length });
          continue;
        }
      }

      const activityDate = new Date(parsedSession.lastActivityAt || group.primary.file.modifiedAt);
      const sessionDate = Number.isNaN(activityDate.getTime()) ? group.primary.file.modifiedAt : activityDate;
      if (range && (sessionDate < range.start || sessionDate > range.end)) {
        result.skipped_outside_range += 1;
        result.item_results.push({ title: parsedSession.title, status: 'skipped', reason: 'outside_date_range', source_file_count: group.candidates.length });
        continue;
      }
      result.date_range_matched += 1;

      const inTransit = libraryState.configured
        ? libraryState.status === 'transit'
        : previousRecord?.record_status === 'transit';
      if (inTransit) {
        result.skipped_transit += 1;
        result.item_results.push({ data_id: dataId, title: parsedSession.title, status: 'skipped', reason: 'in_transit', source_file_count: group.candidates.length });
        continue;
      }

      const analysisScreening = screenCodexConversation(parsedSession);
      if (previousRecord && previousRecord.source?.analysis_screening_version !== codexAnalysisScreeningVersion) {
        previousRecord = await persistCodexAnalysisScreening(previousRecord, analysisScreening, 'codex_conversation_analysis_screened');
      }
      const activeLibraryRecord = libraryState.configured
        ? Boolean(libraryState.status && libraryState.status !== 'deleted')
        : Boolean(previousRecord);
      const priorHash = libraryState.configured
        ? (activeLibraryRecord ? libraryState.content_hash?.replace(/^sha256:/, '') : null)
        : (activeLibraryRecord ? previousRecord?.content_hash?.replace(/^sha256:/, '') : null);
      const needsTitleRefresh = priorHash === group.contentHash
        && previousRecord
        && Number(previousRecord.source?.title_parser_version || 0) < codexSessionTitleVersion
        && isLegacyAttachmentTitle(previousRecord.title)
        && previousRecord.title !== parsedSession.title;

      if (priorHash === group.contentHash && !needsTitleRefresh) {
        result.unchanged += 1;
        sessionsForArtifactLinking.push({ data_id: dataId, file: group.primary.file, parsed: parsedSession, changed: false });
        result.item_results.push({ data_id: dataId, title: previousRecord?.title || parsedSession.title, status: 'unchanged', source_file_count: group.candidates.length });
        if (parsedSession.sessionId) sessionRecordsById.set(parsedSession.sessionId, previousRecord || { data_id: dataId });
        rememberCandidateState(group, dataId);
        continue;
      }

      if (needsTitleRefresh) {
        const previousTitle = previousRecord.title;
        previousRecord.title = parsedSession.title;
        previousRecord.source.title_parser_version = codexSessionTitleVersion;
        previousRecord.updated_at = new Date().toISOString();
        await writeJsonFileAtomically(join(recordDirectory, `${dataId}.json`), previousRecord);
        try {
          await updateCodexSessionDisplayTitle(previousRecord, previousTitle);
        } catch (error) {
          console.warn(`Codex session title sync deferred for ${dataId}: ${error.message}`);
        }
        result.updated += 1;
        sessionsForArtifactLinking.push({ data_id: dataId, file: group.primary.file, parsed: parsedSession, changed: true });
        result.item_results.push({ data_id: dataId, title: parsedSession.title, status: 'title_updated', source_file_count: group.candidates.length });
        if (parsedSession.sessionId) sessionRecordsById.set(parsedSession.sessionId, previousRecord);
        rememberCandidateState(group, dataId);
        continue;
      }

      const primarySourceBytes = await readFile(group.primary.file.path);
      const primaryAfterRead = await stat(group.primary.file.path);
      if (primaryAfterRead.size !== group.primary.file.size || primaryAfterRead.mtimeMs !== group.primary.file.modifiedAtMs) {
        result.skipped_recent += 1;
        result.item_results.push({ data_id: dataId, title: parsedSession.title, status: 'skipped', reason: 'changed_while_reading', source_file_count: group.candidates.length });
        continue;
      }
      const record = await saveCodexSessionRecord(
        group.primary.file,
        parsedSession,
        primarySourceBytes,
        group.contentHash,
        dataId,
        previousRecord,
        libraryState,
        {
          sourceFiles: group.candidates.map((candidate) => candidate.file),
          mediaType: group.sourceMediaType,
        },
      );
      sessionsForArtifactLinking.push({ data_id: dataId, file: group.primary.file, parsed: parsedSession, changed: true });
      if (parsedSession.sessionId) sessionRecordsById.set(parsedSession.sessionId, record);
      rememberCandidateState(group, dataId);
      if (!activeLibraryRecord) {
        result.collected += 1;
        result.item_results.push({ data_id: dataId, title: record.title, status: 'collected', source_file_count: group.candidates.length });
      } else {
        result.updated += 1;
        result.item_results.push({ data_id: dataId, title: record.title, status: 'updated', source_file_count: group.candidates.length });
      }

      if (sessionIndex === 1 || sessionIndex === logicalSessions.length || sessionIndex % 10 === 0) {
        const items = result.item_results.slice(lastLoggedItemCount);
        lastLoggedItemCount = result.item_results.length;
        await advanceOperationLog(result.operation_id, { message: '已处理 ' + sessionIndex + ' / ' + logicalSessions.length + ' 个逻辑会话', current: parsedSession.title, completed: sessionIndex, total: logicalSessions.length, items });
      }
    }

    if (!codexCollectionShouldStop(result)) {
      await advanceOperationLog(result.operation_id, { message: '正在采集会话关联的任务产出文件', current: '', completed: logicalSessions.length, total: logicalSessions.length });
      await collectWorkspaceArtifacts(sessionsForArtifactLinking, result, !automatic, includeWorkspaceScan);
    }
    if (!codexCollectionShouldStop(result)) {
      await advanceOperationLog(result.operation_id, { message: '正在登记 Skill 与 MCP 配置' });
      await collectCodexToolConfigurations(result);
    }
  } catch (error) {
    result.failed += 1;
    result.errors.push('Codex 采集任务无法完成：' + error.message);
    throw error;
  } finally {
    if (codexCollectionStopRequested) markCodexCollectionInterrupted(result);
    result.completed_at = new Date().toISOString();
    codexSyncState.last_run = result;
    if (automatic) codexSyncState.last_automatic_run = result;
    else codexSyncState.last_manual_run = result;
    try { await recordOperationHistory('codex', result); } catch (error) { console.warn(`Unable to save Codex history: ${error.message}`); }
    try {
      await persistOperationState();
    } finally {
      codexSyncRunning = false;
      codexCollectionRunning = false;
      codexCollectionStopRequested = false;
      codexCollectionOperationId = null;
    }
  }
  return result;
}
function codexSyncStatus() {
  return {
    auto_enabled: codexSyncSettings.auto_enabled,
    auto_after: codexSyncSettings.auto_after,
    running: codexSyncRunning,
    collection_running: codexCollectionRunning,
    stopping: codexCollectionRunning && codexCollectionStopRequested,
    codex_home: codexHome,
    session_directories: [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')],
    workspace_roots: codexSyncSettings.workspace_roots,
    poll_interval_seconds: codexPollIntervalMs / 1000,
    quiet_period_seconds: codexQuietPeriodMs / 1000,
    last_run: codexSyncState.last_run,
    last_manual_run: codexSyncState.last_manual_run,
    last_automatic_run: codexSyncState.last_automatic_run,
    last_project_material_import: codexSyncState.last_project_material_import,
    last_media_backfill: codexSyncState.last_media_backfill,
    histories: codexSyncState.histories,
  };
}

async function readRequestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求内容无法读取。'), { status: 400 });
  }
}

async function importFile(formData) {
  const uploadedFile = formData.get('file');
  const operationId = await startOperationLog('manual_import', { title: uploadedFile?.name || '本地文件上传', mode: '手动上传' });
  try {
    await advanceOperationLog(operationId, { message: '正在读取上传文件', current: uploadedFile?.name || '' });
    const record = await importFileCore(formData, operationId);
    await advanceOperationLog(operationId, { message: '文件已登记到信息库', current: '', completed: 1, total: 1, item: { data_id: record.data_id, title: record.title, status: 'completed', detail: record.source.manual_routing.mode === 'direct_target' ? '已指定目标库，等待 Agent 分析' : '已进入信息库待分析队列' }, tone: 'success' });
    await closeOperationLog(operationId, { status: 'completed', summary: '上传并登记完成', result: { data_id: record.data_id, title: record.title, bucket: record.bucket, extraction_status: record.extraction_status, manual_routing: record.source.manual_routing } });
    return record;
  } catch (error) {
    await closeOperationLog(operationId, { status: 'failed', summary: '上传或登记失败：' + error.message, result: { error: error.message } });
    throw error;
  }
}

async function importFileCore(formData, operationId) {
  const uploadedFile = formData.get('file');
  const sourceKind = formData.get('source_kind');
  const intakeMode = formData.get('intake_mode') || 'analysis_queue';
  const targetBucket = formData.get('target_bucket');
  if (!uploadedFile || typeof uploadedFile.arrayBuffer !== 'function') {
    throw Object.assign(new Error('没有收到文件。请先选择一个文件。'), { status: 400 });
  }
      if (!['codex_conversation', 'codex_task_output', 'codex_project_file', 'codex_skill', 'codex_mcp_config', 'codex_project_instruction', 'other'].includes(sourceKind)) {
    throw Object.assign(new Error('请选择资料类型。'), { status: 400 });
  }
  if (uploadedFile.size > maximumUploadBytes) {
    throw Object.assign(new Error('单个文件不能超过 200 MB。'), { status: 413 });
  }
  if (!['analysis_queue', 'direct_target'].includes(intakeMode)) {
    throw Object.assign(new Error('请选择有效的资料处理方式。'), { status: 400 });
  }
  if (intakeMode === 'direct_target' && !['knowledge', 'tool', 'cognition'].includes(targetBucket)) {
    throw Object.assign(new Error('请选择知识库、工具库或认知库作为目标库。'), { status: 400 });
  }

  const fileBytes = Buffer.from(await uploadedFile.arrayBuffer());
  const hash = createHash('sha256').update(fileBytes).digest('hex');
  const extension = extname(uploadedFile.name).toLowerCase();
  const dependencyInfo = dependencyInfoFor(uploadedFile.name, '', sourceKind);
  await advanceOperationLog(operationId, { message: dependencyInfo ? '已识别依赖库文件，跳过逐字文本化' : '正在提取文件文字', current: uploadedFile.name });
  const extracted = dependencyInfo
    ? skippedDependencyExtraction(dependencyInfo)
    : await extractFileContent(fileBytes, extension, uploadedFile.name);
  const now = new Date().toISOString();
  const dataId = `mat_${randomUUID()}`;
  const sourceId = `src_${randomUUID()}`;
  const traceId = `tr_${randomUUID()}`;
  const storage = await storeOriginalBytes(fileBytes, hash);

  const record = {
    data_id: dataId,
    asset_version: 1,
    bucket: 'information',
    asset_type: 'file',
    title: uploadedFile.name,
    source: {
      source_id: sourceId,
      source_system: sourceKind === 'other' ? 'manual_upload' : 'codex',
      source_object_type: sourceKind,
      submitted_by: 'local_user',
      permission_ref: 'user_selected_file',
      received_at: now,
      manual_routing: intakeMode === 'direct_target'
        ? { mode: 'direct_target', target_bucket: targetBucket, assigned_at: now, assigned_by: 'local_user' }
        : { mode: 'analysis_queue', assigned_at: now, assigned_by: 'local_user' },
      text_extraction_version: textExtractionVersion,
      ...mediaProcessingVersionMetadata(extension, extracted),
      ...(dependencyInfo || {}),
      storage_backend: storage.storageBackend,
      object_uri: storage.objectUri,
    },
    media_type: uploadedFile.type || fileType(uploadedFile.name),
    file_ref: storage.relativeFilePath,
    content_hash: `sha256:${hash}`,
    byte_size: fileBytes.length,
    classification: 'internal',
    acl_ref: 'local_user_only',
    record_status: recordStatusFor(extracted),
    extraction_status: extracted.status,
    extracted_text: (extracted.text || '').slice(0, 500_000),
    derivative: await derivativeMetadata(dataId, 1, extracted),
    ingested_at: now,
    trace_id: traceId,
    schema_version: '1.0',
  };

  await advanceOperationLog(operationId, { message: '文字提取完成，正在保存原件和登记信息', current: uploadedFile.name, completed: 0, total: 1 });
  await mkdir(recordDirectory, { recursive: true });
  await writeFile(join(recordDirectory, `${dataId}.json`), JSON.stringify(record, null, 2), { flag: 'wx' });
  await appendImportEvent(record, 'stored_in_information_library');
  try {
    await saveRecordToDatabase(record);
  } catch (error) {
    console.warn(`Database write deferred for ${dataId}: ${error.code || error.message}`);
  }
  return record;
}

function serveStatic(requestPath, response) {
  const pathname = requestPath === '/' ? '/index.html' : requestPath;
  const normalized = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const target = resolve(publicDirectory, normalized);
  if (!target.startsWith(`${resolve(publicDirectory)}${sep}`)) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }
  createReadStream(target)
    .on('error', () => {
      response.writeHead(404);
      response.end('Not found');
    })
    .on('open', async () => {
      const extension = extname(target).toLowerCase();
      const type = mimeTypes.get(extension) || 'application/octet-stream';
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    })
    .pipe(response);
}

async function editInformation(dataId, version, changes) {
  if (!/^mat_[a-f0-9-]+$/i.test(dataId) || !Number.isInteger(version) || !changes || typeof changes!=='object' ||
      !Object.keys(changes).length || Object.entries(changes).some(([key,value]) =>
        !['title','extracted_text'].includes(key) || typeof value!=='string' || value.includes('\0') ||
        (key==='title' ? !value.trim() || value.length>512 : value.length>500000)))
    throw Error('信息库支持修改资料标题及最多 50 万字的文本化正文。');
  if (codexSyncRunning || analysisRunRunning) throw Error('采集或分析任务正在运行，结束后可重试修改。');
  codexSyncRunning=true;
  try {
    const old=await existingCodexRecord(dataId);
    if (!old || old.asset_version!==version) throw Error('这份资料已更新或缺少登记文件，请重新读取。');
    if ('extracted_text' in changes && old.source?.analysis_disposition==='skip_dependency')
      throw Error('该依赖文件按设置仅做登记，不能写入文本化正文。');
    const next={...old, ...changes, asset_version:version+1, edited_in_chat_version:version+1,
      updated_at:new Date().toISOString(), trace_id:'tr_'+randomUUID()};
    if ('extracted_text' in changes) {
      next.extraction_status=next.extracted_text.trim()?'ready':'needs_review';
      next.record_status=recordStatusFor({status:next.extraction_status,text:next.extracted_text});
    }
    await saveInformationEdit(next,async()=>{
      if ('extracted_text' in changes) next.derivative=await derivativeMetadata(dataId,version+1,
        {text:next.extracted_text,status:next.extraction_status,parser_name:'think_editor',parser_version:'1'});
    },()=>writeJsonFileAtomically(join(recordDirectory,dataId+'.json'),next));
    return {saved:true,data_id:dataId,title:next.title,version:next.asset_version,changed:Object.keys(changes)};
  } finally { codexSyncRunning=false; }
}
async function trackCognitionOperation(operationId) {
  try {
    while (true) {
      const queue = await dashboard({ compact: true });
      const batch = queue.batch;
      if (!queue.running || !batch) break;
      const current = batch.current_item?.title || '';
      await advanceOperationLog(operationId, {
        message: current ? '正在提炼认知候选' : '正在处理认知提炼队列',
        current,
        completed: batch.processed || 0,
        total: batch.total || 0,
      });
      if (batch.finished_at) {
        const failed = (batch.failed || 0) + (batch.needs_evidence || 0);
        await closeOperationLog(operationId, {
          status: failed > 0 ? 'failed' : 'completed',
          summary: '已提炼 ' + (batch.processed || 0) + ' / ' + (batch.total || 0) + ' 条，失败或缺少证据 ' + failed + ' 条',
          result: { total: batch.total, processed: batch.processed, completed: batch.completed, failed: batch.failed, needs_evidence: batch.needs_evidence, skipped: batch.skipped, error: batch.error },
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const queue = await dashboard({ compact: true });
    const batch = queue.batch;
    await closeOperationLog(operationId, {
      status: batch?.error || (batch && ((batch.failed || 0) + (batch.needs_evidence || 0) > 0)) ? 'failed' : 'completed',
      summary: batch?.error || '认知提炼任务已结束',
      result: batch ? { total: batch.total, processed: batch.processed, completed: batch.completed, failed: batch.failed, needs_evidence: batch.needs_evidence, skipped: batch.skipped } : null,
    });
  } catch (error) {
    await closeOperationLog(operationId, { status: 'failed', summary: '无法读取认知提炼进度：' + error.message });
  }
}

const handleThink = thinkRouter({managementDirectory, codexHome, extractFileContent, jsonResponse, analysisApiKeyPath, port,
  dataServices:{editInformation,listMedia:mediaProcessingStatus,history:type=>{
    if (!['codex','project_materials','media','storage'].includes(type)) throw Error('请选择操作记录类型。');
    return codexSyncState.histories?.[type] || [];
  }}});
let deletingRows = false;
async function deleteSelection({scope, items, recap_id}) {
  if (typeof scope !== 'string') throw Object.assign(new Error('请选择删除范围。'), {status:400});
  if (scope === 'operations' || scope.startsWith('history:')) return deleteHistory(scope, items);
  if (deletingRows || (['information','media'].includes(scope) && codexSyncRunning)
      || (['information','analysis'].includes(scope) && analysisRunRunning)
      || (['information','signals','proposals'].includes(scope) && extractionBusy)) {
    throw Object.assign(new Error('相关任务正在运行，请在处理结束后再删除。'), {status:409});
  }
  deletingRows = true;
  try {
    if (scope === 'media') {
      const ids = validateSelection(items);
      const records = await loadMediaQueueRecords();
      const available = records.filter(record => ids.has(record.data_id));
      if (available.length !== ids.size) throw Object.assign(new Error('媒体资料已变化，请刷新后重试。'), {status:409});
    }
    return await deleteDatabaseSelection(scope, items, recap_id);
  } finally {
    deletingRows = false;
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (request.method === 'POST' && url.pathname === '/api/records/delete') {
      if (!request.headers['content-type']?.startsWith('application/json') ||
          (request.headers.origin && !['http://127.0.0.1:' + port, 'http://localhost:' + port].includes(request.headers.origin))) {
        return jsonResponse(response, 403, { error: '请从本机 AI Brain 页面操作。' });
      }
      const result = await deleteSelection(await readRequestJson(request) || {});
      return jsonResponse(response, 200, result);
    }
    if (url.pathname.startsWith('/api/think/')) return await handleThink(request, response, url);
    if (request.method === 'GET' && url.pathname === '/api/intake-trend') {
      try {
        jsonResponse(response, 200, await getIntakeTrend());
      } catch {
        jsonResponse(response, 503, { error: '暂时无法读取数据库中的入库记录。' });
      }
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/version') {
      return jsonResponse(response, 200, { version: appVersion, windows: process.env.AI_BRAIN_DISTRIBUTION === 'windows' });
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      const schema = !pool ? 'offline' : await Promise.all([ensureDeletionSchema(), ensureAssociationSchema(), ensureStructuredRelationsSchema()])
        .then(() => 'ready', () => 'error');
      const [fileParser, mediaProcessing, analysisAgent] = await Promise.all([
        getFileParserStatus(),
        getMediaProcessingStatus(),
        getAnalysisAgentStatus(),
      ]);
      jsonResponse(response, 200, {
        status: 'ok',
        version: appVersion, schema,
        storage: 'local-files',
        database: await pingDatabase(),
        embedding: await getEmbeddingStatus(),
        file_parser: fileParser,
        media_processing: mediaProcessing,
        analysis_agent: analysisAgent,
      });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/media-processing/status') {
      jsonResponse(response, 200, await mediaProcessingStatus());
      return;
    }

    if (url.pathname.startsWith('/api/cognition-agent/')) {
      const action = url.pathname.slice('/api/cognition-agent/'.length);
      if (request.method === 'GET' && action === 'queue') {
        jsonResponse(response, 200, await dashboard({ compact: url.searchParams.get('view') === 'summary' }));
        return;
      }
      if (request.method === 'GET' && action === 'candidate') {
        jsonResponse(response, 200, await cognitionCandidate(url.searchParams.get('id')));
        return;
      }
      if (request.method === 'POST') {
        if (!request.headers['content-type']?.startsWith('application/json') ||
            (request.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(request.headers.origin))) {
          jsonResponse(response, 403, { error: '请从本机 AI Brain 页面操作' });
          return;
        }
        const body = await readRequestJson(request);
        if (action === 'run') {
          if (deletingRows) return jsonResponse(response, 409, {error:'正在更新列表，请稍后重试。'});
          const automatic = body.automatic_mode !== undefined;
          const operationId = await startOperationLog('cognition', { title: '认知提炼', mode: automatic ? '自动提炼' : body.proposal_ids ? '批量提炼' : '单条提炼', total: Array.isArray(body.proposal_ids) ? body.proposal_ids.length : automatic && Number.isInteger(body.automatic_mode) ? body.automatic_mode : 1 });
          await advanceOperationLog(operationId, { message: '正在准备认知提炼任务' });
          try {
            const { status, result } = await runCognitionExtraction(body);
            if (status === 202) {
              trackCognitionOperation(operationId).catch((error) => console.warn('Cognition operation tracking failed: ' + error.message));
            } else {
              await closeOperationLog(operationId, { status: result?.error ? 'failed' : 'completed', summary: result?.error || '认知提炼已完成', result: { status: result?.status, proposal_id: result?.proposal_id, cognition_id: result?.cognition_id } });
            }
            jsonResponse(response, status, result);
          } catch (error) {
            await closeOperationLog(operationId, { status: 'failed', summary: '认知提炼未能启动：' + error.message });
            throw error;
          }
          return;
        }
        if (action === 'review') {
          jsonResponse(response, 200, await reviewCognition(body.cognition_id, body));
          return;
        }
        if (action === 'restore') {
          jsonResponse(response, 200, await restoreCognitionCandidate(body.cognition_id, body.version));
          return;
        }
      }
      jsonResponse(response, 404, { error: '认知接口不存在' });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/analysis-agent/status') {
      jsonResponse(response, 200, await getAnalysisAgentStatus());
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/analysis-agent/key') {
      const body = await readRequestJson(request);
      const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
      if (apiKey.length < 20 || apiKey.length > 4096) {
        jsonResponse(response, 400, { error: '请粘贴有效的 API Key。此字段不会在保存后回显。' });
        return;
      }
      await writeAnalysisApiKeyAtomically(apiKey);
      jsonResponse(response, 200, { saved: true, status: await getAnalysisAgentStatus() });
      return;
    }

    if (request.method === 'DELETE' && url.pathname === '/api/analysis-agent/key') {
      await writeAnalysisApiKeyAtomically('');
      jsonResponse(response, 200, { saved: true, status: await getAnalysisAgentStatus() });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/analysis-agent/self-test') {
      const result = await runAnalysisAgentSyntheticSelfTest();
      jsonResponse(response, result.status, result.payload);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/analysis-agent/queue') {
      jsonResponse(response, 200, await analysisQueueStatus());
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/analysis-agent/records') {
      const status = url.searchParams.get('status') || 'all';
      if (!['all', 'pending', 'processing', 'completed', 'failed', 'processed'].includes(status)) {
        jsonResponse(response, 400, { error: '资料列表状态无效。' });
        return;
      }
      const items = await listAnalysisRecords({ status, limit: null });
      jsonResponse(response, 200, { items: items || [], total: items?.length || 0, status });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/analysis-agent/proposals') {
      const status = url.searchParams.get('status') || 'pending_review';
      const limit = Number(url.searchParams.get('limit') || 50);
      const page = Number(url.searchParams.get('page') || 1);
      const proposals = await listAnalysisProposals({ status, limit, page, includeSelection: url.searchParams.get('selection') === '1' });
      jsonResponse(response, 200, proposals || { items: [], selection: [], total: 0, page: 1, page_size: 10 });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/analysis-agent/conversation-selection') {
      const body = await readRequestJson(request);
      if (!Array.isArray(body.selections) || body.selections.length < 1 || body.selections.length > 20) {
        jsonResponse(response, 400, { error: '请选择 1 到 20 个会话记录中的问答内容。' });
        return;
      }
      const validSelections = body.selections.every((selection) => selection
        && typeof selection.data_id === 'string' && /^mat_[a-f0-9-]+$/i.test(selection.data_id)
        && Array.isArray(selection.messages) && selection.messages.length > 0
        && selection.messages.every((message) => Number.isInteger(message.turn_number) && message.turn_number > 0
          && Array.isArray(message.roles) && message.roles.length > 0
          && message.roles.every((role) => role === 'user' || role === 'assistant')));
      if (!validSelections) {
        jsonResponse(response, 400, { error: '所选轮次或消息格式无效，请刷新会话后重试。' });
        return;
      }
      const { result, completion } = await startConversationMessageAnalysis(body.selections);
      completion.catch((error) => { result.error = error.message || '所选会话分析中断。'; });
      jsonResponse(response, 202, { result });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/analysis-agent/run') {
      const body = await readRequestJson(request);
      if (body.automatic_mode !== undefined) {
        if (!['all', 5, 10, 20, 30, 40, 50].includes(body.automatic_mode)
          || body.data_ids !== undefined || body.limit !== undefined) {
          jsonResponse(response, 400, { error: '请选择有效的自动分析数量。' });
          return;
        }
        const { result, completion } = await startAnalysisBatch({ automaticMode: body.automatic_mode });
        completion.catch((error) => {
          result.error = error.message || '自动分析中断。';
        });
        jsonResponse(response, 202, { result });
        return;
      }
      if (body.manual_selection !== undefined && typeof body.manual_selection !== 'boolean') {
        jsonResponse(response, 400, { error: '手动分析选择标记无效。' });
        return;
      }
      if (body.data_ids !== undefined && (!Array.isArray(body.data_ids)
        || body.data_ids.length === 0
        || body.data_ids.some((dataId) => typeof dataId !== 'string' || !dataId.trim()))) {
        jsonResponse(response, 400, { error: '请至少选择一份有效的待处理资料。' });
        return;
      }
      if (body.manual_selection === true && !Array.isArray(body.data_ids)) {
        jsonResponse(response, 400, { error: '请先选择要送入分析队列的会话。' });
        return;
      }
      if (body.manual_selection === true) {
        if (body.automatic_mode !== undefined || body.limit !== undefined || new Set(body.data_ids).size !== body.data_ids.length) {
          jsonResponse(response, 400, { error: '手动会话选择需要不重复的资料编号。' });
          return;
        }
        await markManualConversationAnalysisRequested(body.data_ids);
        const { result, completion } = await startAnalysisBatch({ dataIds: body.data_ids, includeCompleted: true });
        completion.catch((error) => { result.error = error.message || '手动会话分析中断。'; });
        jsonResponse(response, 202, { result });
        return;
      }
      const { completion } = await startAnalysisBatch({ limit: body.limit, dataIds: body.data_ids });
      const result = await completion;
      jsonResponse(response, 200, { result, status: await analysisQueueStatus() });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/storage/organization/status') {
      const records = await loadSidecarRecords();
      const pendingLarge = records.filter((record) => record.byte_size >= objectStorageThresholdBytes
        && record.source?.storage_backend !== 'local_object_store').length;
      const pendingDependencies = records.filter((record) => !record.source?.analysis_disposition
        && dependencyInfoFor(record.title, record.source?.source_uri, record.source?.source_object_type)).length;
      jsonResponse(response, 200, {
        large_file_threshold_bytes: objectStorageThresholdBytes,
        pending_large_objects: pendingLarge,
        pending_dependency_tags: pendingDependencies,
        running: codexSyncRunning,
      });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/storage/organization/run') {
      const body = await readRequestJson(request);
      const result = await organizeInformationStorage({ limit: body.limit });
      jsonResponse(response, 200, { result });
      return;
    }

    const analysisReviewMatch = url.pathname.match(/^\/api\/analysis-agent\/proposals\/(ap_[0-9a-f-]+)\/review$/i);
    if (request.method === 'POST' && analysisReviewMatch) {
      const body = await readRequestJson(request);
      const reviewed = body.decision === 'accept'
        ? await acceptAnalysisProposal({ proposalId: analysisReviewMatch[1], reviewer: 'local_user' })
        : await reviewAnalysisProposal({
          proposalId: analysisReviewMatch[1],
          decision: body.decision,
          reviewer: 'local_user',
          note: body.note || '',
        });
      if (!reviewed) {
        jsonResponse(response, 404, { error: '候选不存在或已经处理。' });
        return;
      }
      jsonResponse(response, 200, { item: reviewed, status: await analysisQueueStatus() });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/codex-sync/status') {
      jsonResponse(response, 200, codexSyncStatus());
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/operations/logs') {
      const type = url.searchParams.get('type') || 'all';
      const status = url.searchParams.get('status') || 'all';
      const page = Number(url.searchParams.get('page') || 1);
      const pageSize = Number(url.searchParams.get('page_size') || 10);
      if (type !== 'all' && !OPERATION_TYPE_LABELS[type]) {
        jsonResponse(response, 400, { error: '操作日志类别无效。' });
        return;
      }
      if (!['all', 'running', 'completed', 'failed', 'interrupted'].includes(status)) {
        jsonResponse(response, 400, { error: '操作日志状态无效。' });
        return;
      }
      if (!Number.isSafeInteger(page) || page < 1 || ![10, 20, 50].includes(pageSize)) {
        jsonResponse(response, 400, { error: '操作日志分页参数无效。' });
        return;
      }
      const all = codexSyncState.operation_logs || [];
      const paged = filterAndPageOperationLogs(all, { type, status, page, pageSize });
      const counts = all.reduce((value, log) => {
        value.total += 1;
        value[log.status] = (value[log.status] || 0) + 1;
        return value;
      }, { total: 0, running: 0, completed: 0, failed: 0, interrupted: 0 });
      const selection = all.filter(item => item.status !== 'running' && (type === 'all' || item.type === type)
        && (status === 'all' || item.status === status)).map(item => ({operation_id:item.operation_id}));
      jsonResponse(response, 200, { ...paged, counts, selection, types: OPERATION_TYPE_LABELS });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/operations/history') {
      const type = url.searchParams.get('type') || '';
      const histories = codexSyncState.histories || {};
      if (!['codex', 'project_materials', 'media', 'storage'].includes(type)) {
        jsonResponse(response, 400, { error: '操作记录类型无效。' });
        return;
      }
      jsonResponse(response, 200, { items: histories[type] || [], total: (histories[type] || []).length, type });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/codex-sync/settings') {
      const body = await readRequestJson(request);
      if (typeof body.auto_enabled !== 'boolean') {
        jsonResponse(response, 400, { error: '请设置自动采集开关状态。' });
        return;
      }
      if (body.auto_enabled && !codexSyncSettings.auto_enabled) {
        // The installer's first scan skips files that are still being written.
        const overlap = body.include_recent === true ? codexQuietPeriodMs : 0;
        codexSyncSettings.auto_after = new Date(Date.now() - overlap).toISOString();
      }
      codexSyncSettings.auto_enabled = body.auto_enabled;
      await writeJsonFileAtomically(codexSettingsPath, codexSyncSettings);
      jsonResponse(response, 200, codexSyncStatus());
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/codex-sync/stop') {
      if (!codexCollectionRunning) {
        jsonResponse(response, 409, { error: '当前没有正在运行的 Codex 采集任务。', status: codexSyncStatus() });
        return;
      }
      codexCollectionStopRequested = true;
      await advanceOperationLog(codexCollectionOperationId, { message: '已请求停止采集，正在完成当前文件并安全退出。', current: '', tone: 'info' });
      jsonResponse(response, 202, { stopping: true, status: codexSyncStatus() });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/codex-sync/run') {
      const body = await readRequestJson(request);
      const result = await runCodexCollection({ startDate: body.start_date, endDate: body.end_date, includeWorkspaceScan: body.include_workspace_scan !== false });
      jsonResponse(response, 200, { result, status: codexSyncStatus() });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/codex-sync/project-materials/run') {
      const result = await runProjectMaterialImport();
      jsonResponse(response, 200, { result, status: codexSyncStatus() });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/media-processing/run') {
      const body = await readRequestJson(request);
      if (body.data_ids !== undefined && (!Array.isArray(body.data_ids) || body.data_ids.length === 0 || body.data_ids.some((dataId) => typeof dataId !== 'string' || !dataId.trim()))) {
        jsonResponse(response, 400, { error: '请至少选择一份有效的待处理资料。' });
        return;
      }
      const result = await runMediaBackfill({ limit: body.limit, dataIds: body.data_ids });
      jsonResponse(response, 200, { result, status: codexSyncStatus() });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/search') {
      const query = (url.searchParams.get('q') || '').trim();
      const bucket = url.searchParams.get('bucket') || 'information';
      const kind = url.searchParams.get('kind') || 'all';
      if (!query) {
        jsonResponse(response, 400, { error: '请输入要搜索的问题或关键词。' });
        return;
      }
      if (query.length > 2000) {
        jsonResponse(response, 413, { error: '搜索内容不能超过 2000 个字符。' });
        return;
      }
      if (!['information', 'knowledge', 'cognition', 'tool'].includes(bucket)) {
        jsonResponse(response, 400, { error: '选择的资料库类型无效。' });
        return;
      }
      const embedding = await getEmbeddingStatus();
      if (embedding.status !== 'ready') {
        jsonResponse(response, 503, { error: '本机向量模型尚未就绪，请启动 Ollama 并确认 BGE-M3 已安装。' });
        return;
      }
      const database = await pingDatabase();
      if (database !== 'ready') {
        jsonResponse(response, 503, { error: '本机数据库尚未就绪。' });
        return;
      }
      if (bucket === 'information' && !['all', 'codex_conversation', 'codex_task_output', 'codex_project_file', 'codex_skill', 'codex_mcp_config', 'codex_project_instruction', 'other'].includes(kind)) {
        jsonResponse(response, 400, { error: '选择的来源类型无效。' });
        return;
      }
      const items = await searchDatabaseSemantically({ query, bucket, kind });
      if (bucket === 'information') {
        const conversations = items.filter(isCodexConversationRecord);
        if (conversations.length) {
          const dataIds = conversations.map(item => item.data_id);
          const records = await listDatabaseRecords({ kind: 'codex_conversation', dataIds });
          const summaries = new Map(records.map(record => [record.data_id, informationPreview(record).session_summary]));
          for (const item of conversations) item.session_summary = summaries.get(item.data_id);
        }
      }
      jsonResponse(response, 200, {
        items,
        total: items.length,
        search_mode: 'semantic',
        model: embedding.model,
        dimensions: embedding.dimensions,
      });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/library') {
      const bucket = url.searchParams.get('bucket') || '';
      const query = (url.searchParams.get('q') || '').trim();
      if (!['knowledge', 'cognition', 'tool'].includes(bucket)) {
        jsonResponse(response, 400, { error: '选择的资料库类型无效。' });
        return;
      }
      if (query.length > 500) {
        jsonResponse(response, 413, { error: '筛选内容不能超过 500 个字符。' });
        return;
      }
      if (await pingDatabase() !== 'ready') {
        jsonResponse(response, 503, { error: '本机数据库尚未就绪。' });
        return;
      }
      const items = await listLibraryEntries({ bucket, query });
      jsonResponse(response, 200, { items, total: items.length, bucket, search_mode: query ? 'keyword_filter' : 'browse' });
      return;
    }

    if (url.pathname.startsWith('/api/recap/')) {
      const action = url.pathname.slice('/api/recap/'.length);
      if (request.method === 'GET' && action === 'list') {
        jsonResponse(response, 200, {items:await listRecaps(url.searchParams.get('chat_id'))});
        return;
      }
      if (request.method === 'POST' && ['run','queue'].includes(action)) {
        if (!request.headers['content-type']?.startsWith('application/json') ||
            request.headers['sec-fetch-site'] === 'cross-site' ||
            (request.headers.origin && !['http://127.0.0.1:' + port,'http://localhost:' + port].includes(request.headers.origin))) {
          jsonResponse(response, 403, {error:'请从本机 AI Brain 页面操作。'});
          return;
        }
        const body = await readRequestJson(request);
        const isRun = action === 'run';
        const operationId = await startOperationLog('recap', { title: isRun ? '关联复盘' : '复盘结果入库', mode: isRun ? 'AI 关联复盘' : '送入认知提炼队列', total: isRun ? Array.isArray(body.source_ids) ? body.source_ids.length : null : Array.isArray(body.candidate_indexes) ? body.candidate_indexes.length : null });
        await advanceOperationLog(operationId, { message: isRun ? '正在汇总主题资料并进行复盘' : '正在登记所选复盘候选' });
        try {
          const result = await (isRun ? runRecap(body) : queueRecapCandidates(body));
          await advanceOperationLog(operationId, { message: isRun ? '复盘结果已生成，等待人工选择入库' : '所选结果已进入认知提炼队列', current: '', completed: 1, total: 1, item: { title: isRun ? '关联复盘结果' : '所选认知候选', status: 'completed', detail: isRun ? '结果留在复盘列表，等待勾选入库' : '已交给认知提炼流程' }, tone: 'success' });
          await closeOperationLog(operationId, { status: 'completed', summary: isRun ? '复盘完成，结果等待人工选择入库' : '复盘结果已送入认知提炼队列' });
          jsonResponse(response, 200, result);
        } catch (error) {
          await closeOperationLog(operationId, { status: 'failed', summary: (isRun ? '关联复盘失败：' : '复盘结果入库失败：') + error.message });
          throw error;
        }
        return;
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/library/relation-sources') {
      jsonResponse(response, 200, { items: await listLibraryRelationSources() });
      return;
    }
    const relationMatch = url.pathname.match(/^\/api\/library\/(knowledge|tool|cognition)\/relations(?:\/([^/]+))?$/);
    if (relationMatch && ['POST','PATCH'].includes(request.method)) {
      if (!request.headers['content-type']?.startsWith('application/json') ||
          request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin && !['http://127.0.0.1:' + port,'http://localhost:' + port].includes(request.headers.origin))) {
        jsonResponse(response, 403, { error: '请从本机 AI Brain 页面操作。' });
        return;
      }
      const body = await readRequestJson(request);
      if (request.method === 'POST' && !relationMatch[2]) {
        const item = await createLibraryRelation(relationMatch[1], body);
        jsonResponse(response, 201, { item });
        return;
      }
      if (request.method === 'PATCH' && relationMatch[2]) {
        const item = await updateLibraryRelation(relationMatch[1], decodeURIComponent(relationMatch[2]), body);
        jsonResponse(response, 200, { item });
        return;
      }
      jsonResponse(response, 405, { error: '当前关系操作不受支持。' });
      return;
    }
    const graphMatch = url.pathname.match(/^\/api\/library\/(knowledge|tool|cognition)\/graph$/);
    if (request.method === 'GET' && graphMatch) {
      const offset = Number(url.searchParams.get('offset') || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        jsonResponse(response,400,{error:'图谱页码无效。'});
        return;
      }
      jsonResponse(response, 200, await libraryGraph(graphMatch[1],offset,url.searchParams.get('focus')));
      return;
    }

    const entryFieldsMatch = url.pathname.match(/^\/api\/library\/(knowledge|cognition)\/([^/]+)\/fields$/);
    if (request.method === 'PATCH' && entryFieldsMatch) {
      const item = await editLibraryEntry(entryFieldsMatch[1], decodeURIComponent(entryFieldsMatch[2]), await readRequestJson(request));
      jsonResponse(response, 200, { item });
      return;
    }

    const verifyToolMatch = url.pathname.match(/^\/api\/library\/tools\/(mat_[0-9a-f-]+)\/verify$/i);
    if (request.method === 'POST' && verifyToolMatch) {
      const body = await readRequestJson(request);
      if (body.confirmed !== true) {
        jsonResponse(response, 400, { error: '请先确认已人工核对该工具的用途与依赖。' });
        return;
      }
      const result = await verifyToolCandidate({ dataId: verifyToolMatch[1], reviewer: 'local_user' });
      if (!result) {
        jsonResponse(response, 404, { error: '没有找到对应的工具候选。' });
        return;
      }
      if (result.already_processed) {
        jsonResponse(response, 409, { error: '这条工具记录已处理，请刷新工具库查看最新状态。' });
        return;
      }
      jsonResponse(response, 200, { item: result });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/transit') {
      const query = (url.searchParams.get('q') || '').trim();
      if (query.length > 500) {
        jsonResponse(response, 413, { error: '筛选内容不能超过 500 个字符。' });
        return;
      }
      if (await pingDatabase() !== 'ready') {
        jsonResponse(response, 503, { error: '本机数据库尚未就绪。' });
        return;
      }
      const [entries, candidates] = await Promise.all([
        listTransitEntries({ query }),
        listCognitionCandidatesInTransit(query),
      ]);
      const items = [...entries, ...candidates].sort((a, b) =>
        new Date(b.moved_at || b.ingested_at) - new Date(a.moved_at || a.ingested_at),
      );
      jsonResponse(response, 200, { items, total: items.length, search_mode: query ? 'keyword_filter' : 'browse' });
      return;
    }

    const moveToTransitMatch = url.pathname.match(/^\/api\/items\/(mat_[0-9a-f-]+)\/transit$/i);
    if (request.method === 'POST' && moveToTransitMatch) {
      const moved = await moveEntryToTransit({ dataId: moveToTransitMatch[1] });
      if (!moved) {
        jsonResponse(response, 404, { error: '没有找到这条已入库资料。' });
        return;
      }
      jsonResponse(response, 200, { item: moved });
      return;
    }

    const restoreTransitMatch = url.pathname.match(/^\/api\/transit\/(mat_[0-9a-f-]+)\/restore$/i);
    if (request.method === 'POST' && restoreTransitMatch) {
      const restored = await restoreEntryFromTransit({ dataId: restoreTransitMatch[1] });
      if (!restored) {
        jsonResponse(response, 404, { error: '没有找到这条中转区资料。' });
        return;
      }
      jsonResponse(response, 200, { item: restored });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/items/detail') {
      const dataId = url.searchParams.get('data_id') || '';
      const sourceObjectId = url.searchParams.get('source_object_id') || '';
      if ((!dataId && !sourceObjectId) || dataId.length > 128 || sourceObjectId.length > 256) {
        jsonResponse(response, 400, { error: '请选择有效的信息库条目。' });
        return;
      }
      const records = await loadRecords(dataId ? { dataIds: [dataId] } : { kind: 'codex_conversation', sourceObjectId });
      const items = records.filter((record) => record.bucket === 'information' && (
        dataId
          ? record.data_id === dataId
          : record.source?.source_object_type === 'codex_conversation' && record.source?.source_object_id === sourceObjectId
      )).sort((left, right) => String(left.source?.source_created_at || left.ingested_at).localeCompare(String(right.source?.source_created_at || right.ingested_at)));
      if (!items.length) {
        jsonResponse(response, 404, { error: '没有找到这组信息库资料。' });
        return;
      }
      if (url.searchParams.get('session_view') === '1') {
        for (const item of items) {
          if (isCodexConversationRecord(item)) await addSessionView(item);
        }
      }
      jsonResponse(response, 200, { items });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/items') {
      const query = url.searchParams.get('q') || '';
      const kind = url.searchParams.get('kind') || 'all';
      const records = await loadRecords({ query, kind });
      const items = records
        .filter((record) => kind === 'all' || record.source.source_object_type === kind)
        .map(record => {
          if (!query) return { ...record, search_score: 0 };
          const fields = [record.title, record.extracted_text];
          if (isCodexConversationRecord(record)) fields.push(record.source.workspace_id, record.source.source_object_id);
          const content = fields.join('\n');
          const exact = isCodexConversationRecord(record) && content.toLowerCase().includes(query.toLowerCase());
          return { ...record, search_score: exact ? 1 : scoreText(query, content) };
        })
        .filter((record) => !query || record.search_score > 0)
        .sort((left, right) => right.search_score - left.search_score || right.ingested_at.localeCompare(left.ingested_at))
        .map(informationPreview);
      jsonResponse(response, 200, { items, total: items.length, search_mode: query ? 'keyword_prototype' : 'browse' });
      return;
    }

    const originalMatch = url.pathname.match(/^\/api\/items\/(mat_[0-9a-f-]+)\/original$/i);
    if (request.method === 'GET' && originalMatch) {
      let record = (await loadRecords()).find((item) => item.data_id === originalMatch[1]);
      if (!record) record = (await listTransitEntries() || []).find((item) => item.data_id === originalMatch[1]);
      if (!record) {
        jsonResponse(response, 404, { error: '没有找到对应的原件记录。' });
        return;
      }
      const filePath = resolveDataFilePath(record.file_ref);
      if (!allowedOriginalPath(filePath)) {
        jsonResponse(response, 403, { error: '原件引用不在允许的存储目录内。' });
        return;
      }
      const contentType = record.media_type.replace(/[\r\n]/g, '') || 'application/octet-stream';
      response.writeHead(200, {
        'content-type': contentType,
        'content-disposition': contentDisposition(safeFileName(record.title + (record.source.ingestion_mode === 'automatic_codex_session_sync' ? '.jsonl' : ''))),
        'content-length': String(record.byte_size),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      createReadStream(filePath).on('error', () => response.destroy()).pipe(response);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/import') {
      const contentLength = Number(request.headers['content-length'] || 0);
      if (contentLength > maximumUploadBytes + 256 * 1024) {
        jsonResponse(response, 413, { error: '单个文件不能超过 200 MB。' });
        return;
      }
      const multipartRequest = new Request(`http://127.0.0.1:${port}${url.pathname}`, {
        method: 'POST',
        headers: request.headers,
        body: request,
        duplex: 'half',
      });
      const formData = await multipartRequest.formData();
      const record = await importFile(formData);
      jsonResponse(response, 201, { item: record });
      return;
    }

    if (request.method === 'GET') {
      serveStatic(url.pathname, response);
      return;
    }

    jsonResponse(response, 404, { error: '没有找到对应的页面或接口。' });
  } catch (error) {
    jsonResponse(response, error.status || 500, { error: error.message || '处理请求时发生错误。' });
  }
});

await initializeCodexSync();
await Promise.all([ensureDeletionSchema(), ensureStructuredRelationsSchema()]).catch(error => console.warn('数据库暂未完成初始化，将在重连时重试。', error.message));

try {
  const screened = await backfillCodexAnalysisScreening();
  if (screened) console.log('Applied Codex analysis screening to ' + screened + ' existing records.');
} catch (error) {
  console.warn('Codex analysis screening backfill deferred:', error.message);
}
void refreshLegacyCodexSessionTitles().catch(error => console.warn('Codex session title refresh failed:', error.message));

server.listen(port, process.env.HOST || '0.0.0.0', () => {
  console.log(`AI Brain is running at http://127.0.0.1:${port}`);
  console.log(`Local data directory: ${dataRoot}`);
  console.log(`Codex automatic collection: ${codexSyncSettings.auto_enabled ? 'enabled' : 'disabled'}`);
});

const codexSyncTimer = setInterval(() => {
  if (!codexSyncSettings.auto_enabled || codexSyncRunning || analysisRunRunning) return;
  runCodexCollection({ automatic: true, includeWorkspaceScan: false }).catch((error) => {
    console.error(`Codex automatic collection failed: ${error.message}`);
  });
}, codexPollIntervalMs);
codexSyncTimer.unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(async () => {
    await closeDatabase();
    process.exit(0);
  }));
}
