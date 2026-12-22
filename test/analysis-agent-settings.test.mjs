import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));

async function availablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

test('analysis API key settings save locally without returning the secret and can clear it', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-analysis-settings-'));
  await mkdir(join(dataRoot, '_管理'), { recursive: true });
  const port = await availablePort();
  const application = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: {
      ...process.env,
      AI_INFRA_DATA_ROOT: dataRoot,
      DATABASE_URL: '',
      PORT: String(port),
      AI_BRAIN_CODEX_WORKSPACES: '',
      ANALYSIS_AGENT_BASE_URL: 'http://127.0.0.1:4177',
    },
    stdio: 'ignore',
  });
  context.after(async () => {
    application.kill();
    await rm(dataRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      await delay(100);
    }
  }
  assert.equal(ready, true);

  const testCredential = 'synthetic-test-credential-do-not-use';
  const saveResponse = await fetch(`${baseUrl}/api/analysis-agent/key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: testCredential }),
  });
  assert.equal(saveResponse.status, 200);
  const savePayload = await saveResponse.json();
  assert.equal(JSON.stringify(savePayload).includes(testCredential), false);
  assert.equal(await readFile(join(dataRoot, '_管理', 'agent_secrets', 'analysis_api_key'), 'utf8'), `${testCredential}\n`);

  const clearResponse = await fetch(`${baseUrl}/api/analysis-agent/key`, { method: 'DELETE' });
  assert.equal(clearResponse.status, 200);
  const clearPayload = await clearResponse.json();
  assert.equal(JSON.stringify(clearPayload).includes(testCredential), false);
  assert.equal(await readFile(join(dataRoot, '_管理', 'agent_secrets', 'analysis_api_key'), 'utf8'), '');
});
