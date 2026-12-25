import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { availablePort } from '../test-support/available-port.mjs';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));

test('Codex collection merges multiple rollout files into one logical session record', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-multi-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-multi-source-'));
  const sessionId = 'multi-rollout-session';
  const sessionDirectory = join(codexHome, 'sessions', '2026', '12', '23');
  const rootPath = join(sessionDirectory, `rollout-2026-12-23T08-00-00-${sessionId}.jsonl`);
  const continuationPath = join(sessionDirectory, `rollout-2026-12-23T08-10-00-${sessionId}_continuation.jsonl`);
  await mkdir(sessionDirectory, { recursive: true });

  const rootRecords = [
    { type: 'session_meta', payload: { session_id: sessionId, timestamp: '2026-12-23T08:00:00Z', cwd: 'D:\\multi-project' } },
    { type: 'response_item', timestamp: '2026-12-23T08:01:00Z', ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一轮问题：建立采集方案。' }] } },
    { type: 'response_item', timestamp: '2026-12-23T08:02:00Z', ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '第一轮回答：已经建立方案。' }] } },
  ];
  const continuationRecords = [
    { type: 'session_meta', payload: { session_id: sessionId, timestamp: '2026-12-23T08:00:00Z', cwd: 'D:\\multi-project' } },
    { type: 'response_item', timestamp: '2026-12-23T08:03:00Z', ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二轮问题：补充校验步骤。' }] } },
    { type: 'response_item', timestamp: '2026-12-23T08:04:00Z', ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '第二轮回答：已经补充校验。' }] } },
  ];
  await writeFile(rootPath, rootRecords.map((record) => JSON.stringify(record)).join(String.fromCharCode(10)) + String.fromCharCode(10));
  await writeFile(continuationPath, continuationRecords.map((record) => JSON.stringify(record)).join(String.fromCharCode(10)) + String.fromCharCode(10));
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(rootPath, quietTime, quietTime);
  await utimes(continuationPath, quietTime, quietTime);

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

  const run = async () => fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: '2026-12-23', end_date: '2026-12-23', include_workspace_scan: false }),
  }).then(async (response) => {
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).result;
  });

  const first = await run();
  assert.equal(first.found_files, 2);
  assert.equal(first.found, 1, JSON.stringify(first));
  assert.equal(first.conversation_found, 1);
  assert.equal(first.collected, 1, JSON.stringify(first));
  assert.equal(first.updated, 0, JSON.stringify(first));
  assert.equal(first.item_results.find((item) => item.status === 'collected').source_file_count, 2);

  const records = await fetch(`${baseUrl}/api/items?q=第一轮问题`).then((response) => response.json());
  assert.equal(records.total, 1);
  assert.match(records.items[0].preview, /第二轮问题/);

  const detail = await fetch(`${baseUrl}/api/items/detail?data_id=${records.items[0].data_id}&session_view=1`).then((response) => response.json());
  assert.equal(detail.items[0].session.turns.length, 2);

  const second = await run();
  assert.equal(second.found, 1);
  assert.equal(second.collected, 0, JSON.stringify(second));
  assert.equal(second.updated, 0, JSON.stringify(second));
  assert.equal(second.unchanged, 1, JSON.stringify(second));
});
