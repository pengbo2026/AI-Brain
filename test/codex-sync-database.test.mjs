import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { availablePort } from '../test-support/available-port.mjs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const appDirectory = fileURLToPath(new URL('..', import.meta.url));
const databaseUrl = process.env.CODEX_SYNC_TEST_DATABASE_URL;

test('Codex recollection follows the information library after soft deletion', {
  skip: !databaseUrl && 'Set CODEX_SYNC_TEST_DATABASE_URL to run the isolated database regression check',
}, async context => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-recollect-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-recollect-source-'));
  const port = await availablePort();
  const sessionDirectory = join(codexHome, 'sessions', '2026', '12', '23');
  const sessionPath = join(sessionDirectory, 'rollout-recollect-test.jsonl');
  const token = randomUUID();
  const workspace = `D:${String.fromCharCode(92)}codex-recollect-${token}`;
  const startedAt = new Date(Date.now() - 10 * 60 * 1000);
  const sessionRecords = [
    { type: 'session_meta', payload: { session_id: token, timestamp: startedAt.toISOString(), cwd: workspace } },
    { type: 'response_item', timestamp: startedAt.toISOString(), ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `recollection regression question ${token}` }] } },
    { type: 'response_item', timestamp: new Date(startedAt.getTime() + 60_000).toISOString(), ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: 'This session should return after information-library deletion.' }] } },
  ];
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(sessionPath, `${sessionRecords.map(record => JSON.stringify(record)).join('\n')}\n`);
  const oldMtime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(sessionPath, oldMtime, oldMtime);

  const application = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: {
      ...process.env,
      AI_INFRA_DATA_ROOT: dataRoot,
      CODEX_HOME: codexHome,
      AI_BRAIN_CODEX_WORKSPACES: '',
      MOTIONHARNESS_WORKSPACE_DIR: '',
      VIDEO_WORKSPACE_DIR: '',
      Y_PLAN_WORKSPACE_DIR: '',
      OLLAMA_BASE_URL: 'http://127.0.0.1:9',
      PORT: String(port),
      DATABASE_URL: databaseUrl,
    },
    stdio: 'ignore',
  });
  const database = new Client({ connectionString: databaseUrl });
  let dataId;
  context.after(async () => {
    application.kill();
    if (database._connected) {
      try {
        await database.query('BEGIN');
        if (dataId) {
          await database.query('DELETE FROM audit_events WHERE data_id=$1', [dataId]);
          await database.query('DELETE FROM metadata_ref WHERE from_data_id=$1 OR to_data_id=$1', [dataId]);
          await database.query('DELETE FROM search_chunks WHERE data_id=$1', [dataId]);
          await database.query('DELETE FROM information_assets WHERE data_id=$1', [dataId]);
          await database.query('DELETE FROM metadata_version WHERE data_id=$1', [dataId]);
          await database.query('DELETE FROM metadata_main WHERE data_id=$1', [dataId]);
        }
        await database.query('COMMIT');
      } catch {
        await database.query('ROLLBACK').catch(() => {});
      }
      await database.end();
    }
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  });

  await database.connect();
  const serviceUrl = `http://127.0.0.1:${port}`;
  let serviceReady = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${serviceUrl}/api/health`);
      const health = await response.json();
      if (health.database === 'ready') {
        serviceReady = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.equal(serviceReady, true, 'service connects to the isolated PostgreSQL database');

  const now = new Date();
  const dateValue = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const collect = () => fetch(`${serviceUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });
  const firstResponse = await collect();
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const firstResult = (await firstResponse.json()).result;
  assert.equal(firstResult.collected, 1, JSON.stringify(firstResult));
  dataId = firstResult.item_results.find(item => item.status === 'collected')?.data_id;
  assert.ok(dataId);

  const deleteTargetResponse = await fetch(`${serviceUrl}/api/items?kind=codex_conversation&q=${encodeURIComponent(token)}`);
  const deleteTarget = (await deleteTargetResponse.json()).items.find(item => item.data_id === dataId);
  assert.ok(deleteTarget?.row_revision);
  const deleteResponse = await fetch(`${serviceUrl}/api/records/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'information', items: [{ id: dataId, revision: deleteTarget.row_revision }] }),
  });
  assert.equal(deleteResponse.status, 200, await deleteResponse.clone().text());
  assert.equal((await deleteResponse.json()).deleted, 1);

  const { rows: [deletedRecord] } = await database.query('SELECT status,current_version FROM metadata_main WHERE data_id=$1', [dataId]);
  assert.equal(deletedRecord.status, 'deleted');
  assert.equal(deletedRecord.current_version, 1);

  const secondResponse = await collect();
  assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
  const secondResult = (await secondResponse.json()).result;
  assert.equal(secondResult.collected, 1, JSON.stringify(secondResult));
  assert.equal(secondResult.unchanged, 0, JSON.stringify(secondResult));
  const visibleAgain = await fetch(`${serviceUrl}/api/items?kind=codex_conversation&q=${encodeURIComponent(token)}`).then(response => response.json());
  assert.ok(visibleAgain.items.some(item => item.data_id === dataId));
  const { rows: [restoredRecord] } = await database.query('SELECT status,current_version FROM metadata_main WHERE data_id=$1', [dataId]);
  assert.equal(restoredRecord.status, 'ready');
  assert.equal(restoredRecord.current_version, 2);
});