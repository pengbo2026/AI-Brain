import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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

test('large uploads use local object storage and minified vendor libraries skip text analysis', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-storage-organization-'));
  await mkdir(join(dataRoot, '_管理'), { recursive: true });
  await writeFile(join(dataRoot, '_管理', 'codex_sync_settings.json'), JSON.stringify({
    auto_enabled: false,
    auto_after: new Date().toISOString(),
    workspace_roots: [],
  }));
  const port = await availablePort();
  const application = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: {
      ...process.env,
      AI_INFRA_DATA_ROOT: dataRoot,
      DATABASE_URL: '',
      PORT: String(port),
      AI_BRAIN_CODEX_WORKSPACES: '',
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

  const largeBytes = Buffer.alloc(50 * 1024 * 1024, 97);
  const expectedHash = createHash('sha256').update(largeBytes).digest('hex');
  const largeForm = new FormData();
  largeForm.set('file', new Blob([largeBytes], { type: 'application/octet-stream' }), 'large-model.bin');
  largeForm.set('source_kind', 'codex_project_file');
  const largeResponse = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: largeForm, signal: AbortSignal.timeout(120_000) });
  const largeRecord = (await largeResponse.json()).item;
  assert.equal(largeResponse.status, 201);
  assert.equal(largeRecord.source.storage_backend, 'local_object_store');
  assert.equal(largeRecord.source.object_uri, `local-object://sha256/${expectedHash}`);
  assert.match(largeRecord.file_ref, /^_管理[\\/]object_store[\\/]sha256[\\/]/);
  assert.equal((await stat(join(dataRoot, largeRecord.file_ref))).size, largeBytes.length);
  await assert.rejects(access(join(dataRoot, '01_信息库', '原件', 'codex', 'sha256', expectedHash.slice(0, 2), expectedHash)));

  const dependencyForm = new FormData();
  dependencyForm.set('file', new Blob(['/*! bundled dependency */\nconst three = 3;']), 'three.min.js');
  dependencyForm.set('source_kind', 'codex_task_output');
  const dependencyResponse = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: dependencyForm });
  const dependencyRecord = (await dependencyResponse.json()).item;
  assert.equal(dependencyResponse.status, 201);
  assert.equal(dependencyRecord.source.analysis_disposition, 'skip_dependency');
  assert.equal(dependencyRecord.source.analysis_label, 'dependency_library');
  assert.equal(dependencyRecord.extraction_status, 'skipped_dependency');
  assert.equal(dependencyRecord.extracted_text, '');

  const originalResponse = await fetch(`${baseUrl}/api/items/${encodeURIComponent(largeRecord.data_id)}/original`);
  assert.equal(originalResponse.status, 200);
  assert.equal(Number(originalResponse.headers.get('content-length')), largeBytes.length);
});
