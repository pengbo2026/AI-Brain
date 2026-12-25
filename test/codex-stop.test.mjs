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

test('Codex collection can be stopped safely and records an interrupted operation', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-stop-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-stop-source-'));
  const sessionDirectory = join(codexHome, 'sessions', '2026', '12', '23');
  await mkdir(sessionDirectory, { recursive: true });
  const sessionTime = new Date(Date.now() - 8 * 60 * 1000).toISOString();
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  for (let index = 0; index < 180; index += 1) {
    const records = [
      { type: 'session_meta', payload: { session_id: `stop-session-${index}`, timestamp: sessionTime, cwd: 'D:\\stop-project' } },
      { type: 'response_item', timestamp: sessionTime, ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `停止采集测试 ${index}` }] } },
      { type: 'response_item', timestamp: sessionTime, ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: `测试答复 ${index}` }] } },
    ];
    const path = join(sessionDirectory, `rollout-stop-${String(index).padStart(3, '0')}.jsonl`);
    await writeFile(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    await utimes(path, quietTime, quietTime);
  }

  const port = await availablePort();
  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, CODEX_HOME: codexHome, PORT: String(port), DATABASE_URL: '', AI_BRAIN_CODEX_WORKSPACES: dataRoot },
    stdio: 'ignore',
  });
  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/codex-sync/status`);
      if (response.ok) break;
    } catch {
      await delay(50);
    }
  }
  const date = new Date();
  const dateValue = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const runPromise = fetch(`${baseUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });

  let running = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const status = await fetch(`${baseUrl}/api/codex-sync/status`).then((response) => response.json()).catch(() => null);
    if (status?.collection_running) {
      running = true;
      break;
    }
    await delay(10);
  }
  assert.equal(running, true, 'collection enters running state');

  const stopResponse = await fetch(baseUrl + '/api/codex-sync/stop', { method: 'POST' });
  const stopPayload = await stopResponse.json();
  assert.equal(stopResponse.status, 202, JSON.stringify(stopPayload));
  assert.equal(stopPayload.stopping, true);

  const runResponse = await runPromise;
  assert.equal(runResponse.status, 200, await runResponse.clone().text());
  const result = (await runResponse.json()).result;
  assert.equal(result.interrupted, true);
  assert.equal(result.interruption_reason, 'user_requested');
  assert.equal(result.failed, 0);

  const logs = await fetch(`${baseUrl}/api/operations/logs?type=codex&status=interrupted&page_size=10`).then((response) => response.json());
  assert.equal(logs.total >= 1, true);
  assert.equal(logs.items[0].status, 'interrupted');

  const finalStatus = await fetch(`${baseUrl}/api/codex-sync/status`).then((response) => response.json());
  assert.equal(finalStatus.collection_running, false);
  assert.equal(finalStatus.stopping, false);
});
