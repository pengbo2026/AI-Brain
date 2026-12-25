import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availablePort } from '../test-support/available-port.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));

async function startTestServer(context, { dataRoot, codexHome, workspace }) {
  const port = await availablePort();
  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: {
      ...process.env,
      AI_INFRA_DATA_ROOT: dataRoot,
      CODEX_HOME: codexHome,
      AI_BRAIN_CODEX_WORKSPACES: workspace,
      PORT: String(port),
      DATABASE_URL: '',
    },
    stdio: 'ignore',
  });
  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/codex-sync/status`);
      if (response.ok) return baseUrl;
    } catch {
      // The service may still be starting.
    }
    await delay(50);
  }
  throw new Error('local service did not start');
}

function sessionJsonl({ sessionId, timestamp, cwd, assistantText }) {
  return [
    { type: 'session_meta', payload: { session_id: sessionId, timestamp, cwd } },
    { type: 'response_item', timestamp, ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请完成本次任务并保留产出文件。' }] } },
    { type: 'response_item', timestamp, ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: assistantText }] } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n';
}

async function runManualCollection(baseUrl) {
  const date = new Date();
  const dateValue = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const response = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result;
}

test('Codex collection imports an explicit output citation even when its mtime is outside the scan window', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-citation-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-citation-source-'));
  const workspace = await mkdtemp(join(tmpdir(), 'codex-citation-workspace-'));
  const sessionDirectory = join(codexHome, 'sessions', '2026', '12', '23');
  const sessionPath = join(sessionDirectory, 'rollout-explicit-output.jsonl');
  const outputPath = join(workspace, 'reports', '任务产出-调研报告.md');
  await mkdir(sessionDirectory, { recursive: true });
  await mkdir(join(workspace, 'reports'), { recursive: true });
  await writeFile(outputPath, '# 任务产出\n\n这份文件由 Codex 任务生成。');

  const oldTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await utimes(outputPath, oldTime, oldTime);
  const sessionTime = new Date(Date.now() - 8 * 60 * 1000).toISOString();
  const escapedPath = outputPath.replace(/\\/g, '\\\\');
  const citation = `:codex-file-citation{path="${escapedPath}" purpose="output"}`;
  await writeFile(sessionPath, sessionJsonl({
    sessionId: 'session-explicit-output',
    timestamp: sessionTime,
    cwd: workspace,
    assistantText: `任务完成。\n${citation}`,
  }));
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(sessionPath, quietTime, quietTime);

  const baseUrl = await startTestServer(context, { dataRoot, codexHome, workspace });
  const result = await runManualCollection(baseUrl);
  assert.equal(result.collected, 1);
  assert.equal(result.artifacts_collected, 1, JSON.stringify(result));
  assert.equal(result.failed, 0, JSON.stringify(result));

  const recordFiles = await readdir(join(dataRoot, '_管理', 'import_records'));
  const records = await Promise.all(recordFiles.map((name) => readFile(join(dataRoot, '_管理', 'import_records', name), 'utf8').then(JSON.parse)));
  const artifact = records.find((record) => record.source.source_object_type === 'codex_task_output');
  assert.ok(artifact, 'explicitly cited output should be registered');
  assert.equal(artifact.source.source_uri, outputPath);
  assert.equal(artifact.source.related_sessions[0].relation_type, 'codex_session_produced_file');
  assert.match(artifact.extracted_text, /这份文件由 Codex 任务生成/);
});

test('Codex collection does not import an explicit output citation outside approved workspaces', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-citation-denied-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-citation-denied-source-'));
  const workspace = await mkdtemp(join(tmpdir(), 'codex-citation-denied-workspace-'));
  const outsideWorkspace = await mkdtemp(join(tmpdir(), 'codex-citation-outside-'));
  const sessionDirectory = join(codexHome, 'sessions', '2026', '12', '23');
  const sessionPath = join(sessionDirectory, 'rollout-outside-output.jsonl');
  const outputPath = join(outsideWorkspace, 'not-approved.md');
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(outputPath, '# 不应采集');
  const sessionTime = new Date(Date.now() - 8 * 60 * 1000).toISOString();
  const escapedPath = outputPath.replace(/\\/g, '\\\\');
  const citation = `:codex-file-citation{path="${escapedPath}" purpose="output"}`;
  await writeFile(sessionPath, sessionJsonl({
    sessionId: 'session-outside-output',
    timestamp: sessionTime,
    cwd: workspace,
    assistantText: citation,
  }));
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(sessionPath, quietTime, quietTime);

  const baseUrl = await startTestServer(context, { dataRoot, codexHome, workspace });
  const result = await runManualCollection(baseUrl);
  assert.equal(result.collected, 1);
  assert.equal(result.artifacts_collected, 0, JSON.stringify(result));

  const recordFiles = await readdir(join(dataRoot, '_管理', 'import_records'));
  const records = await Promise.all(recordFiles.map((name) => readFile(join(dataRoot, '_管理', 'import_records', name), 'utf8').then(JSON.parse)));
  assert.equal(records.some((record) => record.source.source_uri === outputPath), false);

  await rm(outsideWorkspace, { recursive: true, force: true });
});
