import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { availablePort } from '../test-support/available-port.mjs';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));

test('manual Codex import keeps original, source trace, and searchable text', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-import-'));
  const port = await availablePort();
  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, PORT: String(port), DATABASE_URL: '' },
    stdio: 'ignore',
  });

  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let serviceReady = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const health = await fetch(`${baseUrl}/api/health`);
      if (health.ok) serviceReady = true;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(serviceReady, true, 'local service starts');

  const form = new FormData();
  form.set('file', new Blob(['# Launch checklist\nCheck import provenance and owner approval.']), 'codex-task.md');
  form.set('source_kind', 'codex_conversation');
  const importResponse = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: form });
  assert.equal(importResponse.status, 201);
  const imported = (await importResponse.json()).item;
  assert.equal(imported.source.source_system, 'codex');
  assert.equal(imported.source.source_object_type, 'codex_conversation');
  assert.equal(imported.extraction_status, 'ready');
  const importLogsResponse = await fetch(baseUrl + '/api/operations/logs?type=manual_import&status=all&page=1&page_size=10');
  assert.equal(importLogsResponse.status, 200);
  const importLogs = await importLogsResponse.json();
  assert.equal(importLogs.total, 1);
  assert.equal(importLogs.items[0].status, 'completed');
  assert.equal(importLogs.items[0].title, 'codex-task.md');
  assert.equal(importLogs.items[0].item_results[0].data_id, imported.data_id);
  assert.ok(importLogs.items[0].events.length >= 3);
  assert.match(imported.content_hash, /^sha256:[a-f0-9]{64}$/);
  assert.ok(imported.trace_id);

  const originalPath = join(dataRoot, imported.file_ref);
  assert.equal((await readFile(originalPath, 'utf8')).includes('Launch checklist'), true);
  const searchResponse = await fetch(`${baseUrl}/api/items?q=provenance`);
  const searchResult = await searchResponse.json();
  assert.equal(searchResult.total, 1);
  assert.equal(searchResult.items[0].data_id, imported.data_id);
  assert.equal(searchResult.search_mode, 'keyword_prototype');

  const originalResponse = await fetch(`${baseUrl}/api/items/${imported.data_id}/original`);
  assert.equal(originalResponse.status, 200);
  assert.match(originalResponse.headers.get('content-disposition'), /attachment/);
  assert.equal((await originalResponse.text()).includes('Launch checklist'), true);

  const duplicateForm = new FormData();
  duplicateForm.set('file', new Blob(['# Launch checklist\nCheck import provenance and owner approval.']), 'renamed-copy.md');
  duplicateForm.set('source_kind', 'codex_task_output');
  const duplicateResponse = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: duplicateForm });
  assert.equal(duplicateResponse.status, 201);
  const duplicate = (await duplicateResponse.json()).item;
  assert.notEqual(duplicate.data_id, imported.data_id);
  assert.equal(duplicate.content_hash, imported.content_hash);
  assert.equal(duplicate.source.source_object_type, 'codex_task_output');
  assert.equal(duplicate.file_ref, imported.file_ref);

  for (const sourceKind of ['codex_project_file', 'codex_skill', 'codex_mcp_config', 'codex_project_instruction', 'other']) {
    const sourceForm = new FormData();
    sourceForm.set('file', new Blob(['# Selected Codex source file']), `${sourceKind}.md`);
    sourceForm.set('source_kind', sourceKind);
    const sourceResponse = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: sourceForm });
    assert.equal(sourceResponse.status, 201);
    const sourceItem = (await sourceResponse.json()).item;
    assert.equal(sourceItem.source.source_object_type, sourceKind);
    if (sourceKind === 'other') assert.equal(sourceItem.source.source_system, 'manual_upload');
  }

  const targetedForm = new FormData();
  targetedForm.set('file', new Blob(['# Human selected knowledge\nThis material is intended for the knowledge library.']), 'targeted-knowledge.md');
  targetedForm.set('source_kind', 'codex_task_output');
  targetedForm.set('intake_mode', 'direct_target');
  targetedForm.set('target_bucket', 'knowledge');
  const targetedResponse = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: targetedForm });
  assert.equal(targetedResponse.status, 201);
  const targeted = (await targetedResponse.json()).item;
  assert.deepEqual(targeted.source.manual_routing, {
    mode: 'direct_target',
    target_bucket: 'knowledge',
    assigned_by: 'local_user',
    assigned_at: targeted.ingested_at,
  });

  const sidecarFiles = await readdir(join(dataRoot, '_管理', 'import_records'));
  assert.equal(sidecarFiles.length, 8);
  const sidecarRecords = await Promise.all(sidecarFiles.map((fileName) => readFile(join(dataRoot, '_管理', 'import_records', fileName), 'utf8').then(JSON.parse)));
  assert.ok(sidecarRecords.some((sidecar) => [imported.trace_id, duplicate.trace_id].includes(sidecar.trace_id)));
  const originalFiles = await readdir(join(dataRoot, '01_信息库', '原件', 'codex'), { recursive: true, withFileTypes: true });
  assert.equal(originalFiles.filter((entry) => entry.isFile()).length, 3);
  assert.equal((await stat(originalPath)).isFile(), true);
});

test('unsupported binary input is retained and clearly marked', async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-binary-'));
  const port = await availablePort();
  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, PORT: String(port), DATABASE_URL: '' },
    stdio: 'ignore',
  });

  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let serviceReady = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const health = await fetch(`${baseUrl}/api/health`);
      if (health.ok) serviceReady = true;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(serviceReady, true, 'local service starts');

  const form = new FormData();
  form.set('file', new Blob([Buffer.from([0, 1, 2, 3, 255])]), 'artifact.bin');
  form.set('source_kind', 'codex_task_output');
  const response = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: form });
  assert.equal(response.status, 201);
  const record = (await response.json()).item;
  assert.equal(record.extraction_status, 'unsupported_format');
  assert.equal(record.record_status, 'retained_needs_review');
  assert.deepEqual(await readFile(join(dataRoot, record.file_ref)), Buffer.from([0, 1, 2, 3, 255]));
});
