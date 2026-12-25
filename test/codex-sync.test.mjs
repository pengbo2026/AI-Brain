import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { availablePort } from '../test-support/available-port.mjs';
import { join } from 'node:path';
import { zstdCompress } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));

test('manual date-range collection imports and updates Codex sessions', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-sync-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-sync-source-'));
  const sessionPath = join(codexHome, 'sessions', '2026', '12', '01', 'rollout-sample.jsonl');
  const port = await availablePort();
  await mkdir(join(codexHome, 'sessions', '2026', '12', '01'), { recursive: true });
  const sessionRecords = [
    { type: 'session_meta', payload: { session_id: 'session-sync-test', timestamp: '2026-12-01T08:00:00Z', cwd: 'D:\\sample-project' } },
    { type: 'response_item', timestamp: '2026-12-01T08:01:00Z', ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '测试自动采集资料入库。' }] } },
    { type: 'response_item', timestamp: '2026-12-01T08:02:00Z', ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '资料已保存并可搜索。' }] } },
  ];
  await writeFile(sessionPath, `${sessionRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(sessionPath, quietTime, quietTime);

  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, CODEX_HOME: codexHome, PORT: String(port), DATABASE_URL: '' },
    stdio: 'ignore',
  });
  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/codex-sync/status`);
      if (response.ok) ready = true;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(ready, true, 'local service starts');

  const collectionResponse = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: '2026-12-01', end_date: '2026-12-01' }),
  });
  assert.equal(collectionResponse.status, 200, await collectionResponse.clone().text());
  const collection = (await collectionResponse.json()).result;
  assert.equal(collection.collected, 1);
  assert.equal(collection.failed, 0);
  const syncStatus = await fetch(`${baseUrl}/api/codex-sync/status`).then((response) => response.json());
  assert.equal(syncStatus.last_manual_run.collected, 1);

  const recordsResponse = await fetch(`${baseUrl}/api/items?q=自动采集`);
  const records = await recordsResponse.json();
  assert.equal(records.total, 1);
  assert.match(records.items[0].preview, /测试自动采集资料入库/);
  assert.equal(records.items[0].source.analysis_eligibility, 'manual_only');
  assert.match(records.items[0].source.analysis_screening.reason, /未检测到明确认可/);
  const original = await fetch(`${baseUrl}/api/items/${records.items[0].data_id}/original`);
  assert.equal(original.status, 200);
  assert.match(await original.text(), /session-sync-test/);

  const unchangedResponse = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: '2026-12-01', end_date: '2026-12-01' }),
  });
  assert.equal((await unchangedResponse.json()).result.unchanged, 1);

  // A missing local record must be eligible again even when the persistent
  // collection-state file still contains its previous hash.
  await rm(join(dataRoot, '_管理', 'import_records', `${records.items[0].data_id}.json`));
  const reimportResponse = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: '2026-12-01', end_date: '2026-12-01' }),
  });
  const reimport = (await reimportResponse.json()).result;
  assert.equal(reimport.collected, 1, JSON.stringify(reimport));
  assert.equal(reimport.unchanged, 0, JSON.stringify(reimport));
  sessionRecords.push({ type: 'response_item', timestamp: '2026-12-01T08:03:00Z', ordinal: 3, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '追加一条新的用户消息。' }] } });
  sessionRecords.push({ type: 'response_item', timestamp: '2026-12-01T08:04:00Z', ordinal: 4, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '已保存这条新消息的答复。' }] } });
  await writeFile(sessionPath, `${sessionRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);
  await utimes(sessionPath, quietTime, quietTime);
  const updatedResponse = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: '2026-12-01', end_date: '2026-12-01' }),
  });
  assert.equal((await updatedResponse.json()).result.updated, 1);
  const sidecars = await readdir(join(dataRoot, '_管理', 'import_records'));
  assert.equal(sidecars.length, 1);
  const record = JSON.parse(await readFile(join(dataRoot, '_管理', 'import_records', sidecars[0]), 'utf8'));
  assert.equal(record.asset_version, 2);
  assert.match(record.extracted_text, /追加一条新的用户消息/);
  assert.match(record.extracted_text, /已保存这条新消息的答复/);
  assert.equal(record.source.conversation_turn_count, 2);

  const sessions = await fetch(`${baseUrl}/api/items?kind=codex_conversation&q=sample-project`).then(response => response.json());
  assert.equal(sessions.total, 1);
  assert.equal(sessions.items[0].session_summary.count, 2);
  assert.equal(sessions.items[0].session_summary.last, '已保存这条新消息的答复。');
  assert.equal(sessions.items[0].session_summary.updated_at, '2026-12-01T08:04:00Z');
  const detail = await fetch(`${baseUrl}/api/items/detail?source_object_id=session-sync-test&session_view=1`).then(response => response.json());
  const { turns } = detail.items[0].session;
  assert.equal(turns.length, 2);
  assert.equal(turns[1].user, '追加一条新的用户消息。');
  assert.equal(turns[1].answer, '已保存这条新消息的答复。');
  assert.equal(turns[1].answerTime, '2026-12-01T08:04:00Z');

  const settingsResponse = await fetch(`${baseUrl}/api/codex-sync/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auto_enabled: false }),
  });
  assert.equal((await settingsResponse.json()).auto_enabled, false);
});

test('date-range collection rejects invalid and reversed dates', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-date-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-date-source-'));
  const port = await availablePort();
  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, CODEX_HOME: codexHome, PORT: String(port), DATABASE_URL: '' },
    stdio: 'ignore',
  });
  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/codex-sync/status`);
      if (response.ok) ready = true;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(ready, true, 'local service starts');
  const response = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: '2026-02-31', end_date: '2026-01-01' }),
  });
  assert.equal(response.status, 400);
});

test('Codex collection discovers session outputs inside approved workspaces', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-output-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-output-source-'));
  const workspace = await mkdtemp(join(tmpdir(), 'codex-output-workspace-'));
  const sessionDirectory = join(codexHome, 'sessions', '2026', '12', '02');
  const sessionPath = join(sessionDirectory, 'rollout-output.jsonl');
  const outputPath = join(workspace, 'session-report.md');
  const existingProjectPath = join(workspace, 'existing-project-spec.md');
  const toolConfigPath = join(workspace, '.codex', 'config.toml');
  const skillPath = join(workspace, '.codex', 'skills', 'demo', 'SKILL.md');
  const port = await availablePort();
  const now = Date.now();
  const sessionStart = new Date(now - 8 * 60 * 1000).toISOString();
  const sessionLastActivity = new Date(now - 7 * 60 * 1000).toISOString();
  await mkdir(sessionDirectory, { recursive: true });
  await mkdir(join(workspace, '.codex', 'skills', 'demo'), { recursive: true });
  await writeFile(outputPath, '# Codex session report\nThis file was created during the Codex task.');
  await writeFile(existingProjectPath, '# Existing project reference\nThis file predates the Codex session.');
  const oldTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await utimes(existingProjectPath, oldTime, oldTime);
  await writeFile(toolConfigPath, '[mcp_servers.demo]\ncommand = "node"\napi_key = "do-not-persist-this-token"\n');
  await writeFile(skillPath, '# Demo skill\nUse the demo project workflow.');
  await writeFile(sessionPath, [
    { type: 'session_meta', payload: { session_id: 'session-output-link', timestamp: sessionStart, cwd: workspace } },
    { type: 'response_item', timestamp: sessionStart, ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Create a report for this task.' }] } },
    { type: 'response_item', timestamp: sessionLastActivity, ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: 'The report is ready.' }] } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(sessionPath, quietTime, quietTime);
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
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/codex-sync/status`);
      if (response.ok) ready = true;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(ready, true, 'local service starts');
  const date = new Date();
  const dateValue = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const response = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });
  assert.equal(response.status, 200);
  const result = (await response.json()).result;
  assert.equal(result.collected, 1);
  assert.equal(result.artifacts_collected, 1, JSON.stringify(result));
  assert.equal(result.tools_collected, 2);
  const files = await readdir(join(dataRoot, '_管理', 'import_records'));
  const records = await Promise.all(files.map((name) => readFile(join(dataRoot, '_管理', 'import_records', name), 'utf8').then(JSON.parse)));
  const artifact = records.find((record) => record.source.source_object_type === 'codex_task_output');
  const config = records.find((record) => record.source.source_object_type === 'codex_mcp_config');
  const skill = records.find((record) => record.source.source_object_type === 'codex_skill');
  assert.ok(artifact);
  assert.ok(config);
  assert.ok(skill);
  assert.equal(artifact.source.related_sessions[0].relation_type, 'codex_session_produced_file');
  assert.match(artifact.extracted_text, /created during the Codex task/);
  assert.equal(config.source.sensitive_fields_redacted, true);
  assert.doesNotMatch(config.extracted_text, /do-not-persist-this-token/);
  assert.match(config.extracted_text, /\[已脱敏\]/);

  const baselineResponse = await fetch(`${baseUrl}/api/codex-sync/project-materials/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(baselineResponse.status, 200);
  const baseline = (await baselineResponse.json()).result;
  assert.equal(baseline.imported, 1);
  assert.equal(baseline.skipped_existing, 1);
  assert.equal(baseline.skipped_tool_config, 2);
  const afterBaselineFiles = await readdir(join(dataRoot, '_管理', 'import_records'));
  const afterBaseline = await Promise.all(afterBaselineFiles.map((name) => readFile(join(dataRoot, '_管理', 'import_records', name), 'utf8').then(JSON.parse)));
  assert.equal(afterBaseline.filter((record) => record.source.source_object_type === 'codex_project_file').length, 1);
});

test('Codex collection imports compressed sessions by last activity time', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-zstd-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-zstd-source-'));
  const sessionPath = join(codexHome, 'archived_sessions', 'compressed-session.jsonl.zst');
  const port = await availablePort();
  await mkdir(join(codexHome, 'archived_sessions'), { recursive: true });
  const now = new Date();
  const sessionRecords = [
    { type: 'session_meta', payload: { session_id: 'compressed-session', timestamp: new Date(now.getTime() - 10 * 60 * 1000).toISOString(), cwd: 'D:\\sample-project' } },
    { type: 'response_item', timestamp: new Date(now.getTime() - 9 * 60 * 1000).toISOString(), ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '压缩会话采集测试。' }] } },
    { type: 'response_item', timestamp: new Date(now.getTime() - 8 * 60 * 1000).toISOString(), ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '压缩会话已被发现。' }] } },
  ];
  const source = Buffer.from(sessionRecords.map((record) => JSON.stringify(record)).join('\n') + '\n');
  const compressed = await new Promise((resolve, reject) => zstdCompress(source, (error, output) => error ? reject(error) : resolve(output)));
  await writeFile(sessionPath, compressed);
  const oldTime = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  await utimes(sessionPath, oldTime, oldTime);

  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, CODEX_HOME: codexHome, PORT: String(port), DATABASE_URL: '' },
    stdio: 'ignore',
  });
  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/codex-sync/status`);
      if (response.ok) ready = true;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(ready, true, 'local service starts');
  const current = new Date();
  const dateValue = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`;
  const response = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const result = (await response.json()).result;
  assert.equal(result.compressed_found, 1);
  assert.equal(result.date_range_matched, 1);
  assert.equal(result.collected, 1, JSON.stringify(result));
  const dataId = result.item_results.find((item) => item.status === 'collected').data_id;
  const detail = await fetch(`${baseUrl}/api/items/detail?data_id=${dataId}&session_view=1`).then((itemResponse) => itemResponse.json());
  assert.equal(detail.items[0].session.turns.length, 1);
  assert.match(detail.items[0].session.turns[0].user, /压缩会话采集测试/);

  const repeatedResponse = await fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });
  const repeated = (await repeatedResponse.json()).result;
  assert.equal(repeated.collected, 0);
  assert.equal(repeated.unchanged, 1);
});
