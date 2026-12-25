import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { availablePort } from '../test-support/available-port.mjs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const appDirectory = fileURLToPath(new URL('..', import.meta.url));
const databaseUrl = process.env.DATABASE_URL;
const pdfFixture = Buffer.from(
  'JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjguMgoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvSW5mbzw8L1Byb2R1Y2VyKE11UERGIDEuMjguMik+Pj4+CmVuZG9iagoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1s0IDAgUl0+PgplbmRvYmoKCjMgMCBvYmoKPDwvRm9udDw8L2hlbHYgNSAwIFI+Pj4+CmVuZG9iagoKNCAwIG9iago8PC9UeXBlL1BhZ2UvTWVkaWFCb3hbMCAwIDU5NSA4NDJdL1JvdGF0ZSAwL1Jlc291cmNlcyAzIDAgUi9QYXJlbnQgMiAwIFIvQ29udGVudHNbNiAwIFJdPj4KZW5kb2JqCgo1IDAgb2JqCjw8L1R5cGUvRm9udC9TdWJ0eXBlL1R5cGUxL0Jhc2VGb250L0hlbHZldGljYS9FbmNvZGluZy9XaW5BbnNpRW5jb2Rpbmc+PgplbmRvYmoKCjYgMCBvYmoKPDwvTGVuZ3RoIDEwNS9GaWx0ZXIvRmxhdGVEZWNvZGU+PgpzdHJlYW0KeNoVirEKwkAQBfv9iv0Dd/cu7+VALAJp0gnbiY2QkEILG7/fO6YZhpGvLCmu1nFlKGmaH7mc+/un7pqHPq7VawurwYCjYQ+jwRksmBhho7FiAsfRreEYFwrmXgtet2dusqbc5Q+MDhksCmVuZHN0cmVhbQplbmRvYmoKCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDA0MiAwMDAwMCBuIAowMDAwMDAwMTIwIDAwMDAwIG4gCjAwMDAwMDAxNzIgMDAwMDAgbiAKMDAwMDAwMDIxMyAwMDAwMCBuIAowMDAwMDAwMzIwIDAwMDAwIG4gCjAwMDAwMDA0MDkgMDAwMDAgbiAKCnRyYWlsZXIKPDwvU2l6ZSA3L1Jvb3QgMSAwIFIvSURbPEMzOEVDMkEwNkE3MTMwQzM5MkMzODlDMjhFMUFDMjk0PjxFMzYxMjhGNUIyOTk4OTVEOUE1REJBQjRDMzA5RUJGRT5dPj4Kc3RhcnR4cmVmCjU4MwolJUVPRgo=',
  'base64',
);

test('local import is persisted to PostgreSQL and returned from database search', {
  skip: !databaseUrl && 'Set DATABASE_URL to run the database integration check',
}, async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-db-flow-'));
  const port = await availablePort();
  const application = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, PORT: String(port) },
    stdio: 'ignore',
  });
  const database = new Client({ connectionString: databaseUrl });
  let importedRecord;

  context.after(async () => {
    application.kill();
    if (database._connected) {
      try {
        await database.query('BEGIN');
        if (importedRecord) {
          await database.query('DELETE FROM audit_events WHERE trace_id = $1', [importedRecord.trace_id]);
          await database.query('DELETE FROM search_chunks WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM information_assets WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM metadata_version WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM metadata_main WHERE data_id = $1', [importedRecord.data_id]);
        }
        await database.query('COMMIT');
      } catch {
        await database.query('ROLLBACK').catch(() => {});
      }
      await database.end();
    }
    await rm(dataRoot, { recursive: true, force: true });
  });

  await database.connect();
  const serviceUrl = `http://127.0.0.1:${port}`;
  let serviceReady = false;
  let embeddingReady = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${serviceUrl}/api/health`);
      const health = await response.json();
      if (health.database === 'ready') serviceReady = true;
      if (health.embedding?.status === 'ready') embeddingReady = true;
      break;
    } catch {
      await delay(100);
    }
  }
  assert.equal(serviceReady, true, 'service connects to the configured database');
  assert.equal(embeddingReady, true, 'service sees the local embedding model');

  const form = new FormData();
  form.set('file', new Blob(['# Database check\nThis record proves pgvector storage is ready.']), 'database-check.md');
  form.set('source_kind', 'codex_task_output');
  const importResponse = await fetch(`${serviceUrl}/api/import`, { method: 'POST', body: form });
  assert.equal(importResponse.status, 201);
  importedRecord = (await importResponse.json()).item;

  const databaseRow = await database.query(
    `SELECT m.data_id, m.bucket, i.extraction_status, count(s.chunk_id)::integer AS chunk_count,
            max(vector_dims(s.embedding)) AS vector_dimensions, max(s.embedding_model) AS embedding_model
       FROM metadata_main m
       JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
       LEFT JOIN search_chunks s ON s.data_id = m.data_id AND s.version = m.current_version
      WHERE m.data_id = $1
      GROUP BY m.data_id, m.bucket, i.extraction_status`,
    [importedRecord.data_id],
  );
  assert.equal(databaseRow.rows[0].bucket, 'information');
  assert.equal(databaseRow.rows[0].extraction_status, 'ready');
  assert.equal(databaseRow.rows[0].chunk_count, 1);
  assert.equal(databaseRow.rows[0].vector_dimensions, 1024);
  assert.equal(databaseRow.rows[0].embedding_model, 'bge-m3');

  const semanticResponse = await fetch(
    `${serviceUrl}/api/search?${new URLSearchParams({ bucket: 'information', q: 'Which file discusses vector database storage being ready?' })}`,
  );
  assert.equal(semanticResponse.status, 200);
  const semanticResult = await semanticResponse.json();
  assert.equal(semanticResult.search_mode, 'semantic');
  assert.equal(semanticResult.items[0].data_id, importedRecord.data_id);
  assert.ok(semanticResult.items[0].similarity > 0);

  const knowledgeResponse = await fetch(
    `${serviceUrl}/api/search?${new URLSearchParams({ bucket: 'knowledge', q: 'vector indexing method' })}`,
  );
  assert.equal(knowledgeResponse.status, 200);
  const knowledgeResult = await knowledgeResponse.json();
  assert.ok(knowledgeResult.items.every((item) => item.bucket === 'knowledge'));
  assert.equal(knowledgeResult.items.some((item) => item.data_id === importedRecord.data_id), false);

  const audit = await database.query(
    `SELECT event_data->>'query_hash' AS query_hash,
            event_data ? 'query' AS stores_raw_query
       FROM audit_events
      WHERE event_type = 'semantic_search'
        AND event_data->>'bucket' = 'knowledge'
      ORDER BY occurred_at DESC
      LIMIT 1`,
  );
  assert.match(audit.rows[0].query_hash, /^[a-f0-9]{64}$/);
  assert.equal(audit.rows[0].stores_raw_query, false);

  const searchResponse = await fetch(`${serviceUrl}/api/items?q=pgvector`);
  const searchResult = await searchResponse.json();
  assert.equal(searchResult.items[0].data_id, importedRecord.data_id);
  assert.equal(searchResult.search_mode, 'keyword_prototype');

  const { rows: [deleteTarget] } = await database.query(
    `SELECT title,current_version,metadata->>'library_edit_revision' AS revision
       FROM metadata_main WHERE data_id=$1`,
    [importedRecord.data_id],
  );
  const { deleteLibraryEntry, restoreDeletedLibraryEntry, moveAnalysisQueueToTransit, restoreEntryFromTransit } = await import('../database.mjs');
  const deleted = await deleteLibraryEntry('information', importedRecord.data_id, {
    title: deleteTarget.title,
    version: deleteTarget.current_version,
    revision: deleteTarget.revision,
  }, 'test');
  assert.equal(deleted.deleted, true);

  const hiddenResponse = await fetch(`${serviceUrl}/api/items?q=${encodeURIComponent(deleteTarget.title)}`);
  const hiddenResult = await hiddenResponse.json();
  assert.equal(hiddenResult.items.some((item) => item.data_id === importedRecord.data_id), false);

  const restored = await restoreDeletedLibraryEntry('information', importedRecord.data_id, {
    title: deleteTarget.title,
    version: deleteTarget.current_version,
    revision: deleteTarget.revision,
  }, 'test');
  assert.equal(restored.restored, true);
  const visibleResponse = await fetch(`${serviceUrl}/api/items?q=${encodeURIComponent(deleteTarget.title)}`);
  const visibleResult = await visibleResponse.json();
  assert.equal(visibleResult.items.some((item) => item.data_id === importedRecord.data_id), true);
  const moved = await moveAnalysisQueueToTransit({ dataIds: [importedRecord.data_id], actor: 'test' });
  assert.equal(moved.moved, 1);
  const { rows: [movedRow] } = await database.query(
    'SELECT status FROM metadata_main WHERE data_id=$1', [importedRecord.data_id],
  );
  assert.equal(movedRow.status, 'transit');
  const restoredFromTransit = await restoreEntryFromTransit({ dataId: importedRecord.data_id, actor: 'test' });
  assert.equal(restoredFromTransit.status, 'restored');
  assert.equal(restoredFromTransit.bucket, 'information');
});

test('Codex session updates advance the current database version and searchable chunks', {
  skip: !databaseUrl && 'Set DATABASE_URL to run the database integration check',
}, async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-codex-db-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-db-source-'));
  const workspace = await mkdtemp(join(tmpdir(), 'codex-db-workspace-'));
  const sessionPath = join(codexHome, 'sessions', '2026', '12', '01', 'rollout-db-test.jsonl');
  const outputPath = join(workspace, 'database-task-report.md');
  const port = await availablePort();
  await mkdir(join(codexHome, 'sessions', '2026', '12', '01'), { recursive: true });
  await writeFile(outputPath, '# Database task report\nThis output is associated with a Codex session.');
  const now = Date.now();
  const date = new Date(now);
  const dateValue = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const sessionStart = new Date(now - 8 * 60 * 1000).toISOString();
  const sessionEnd = new Date(now - 7 * 60 * 1000).toISOString();
  const makeSession = (includeUpdate) => [
    { type: 'session_meta', payload: { session_id: 'session-database-update', timestamp: sessionStart, cwd: workspace } },
    { type: 'response_item', timestamp: sessionStart, ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请建立本机语义搜索。' }] } },
    { type: 'response_item', timestamp: sessionEnd, ordinal: 2, payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '语义搜索保存在本机数据库。' }] } },
    ...(includeUpdate ? [{ type: 'response_item', timestamp: new Date(now - 5 * 60 * 1000).toISOString(), ordinal: 3, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '新增一条需要被索引的消息。' }] } }] : []),
  ].map((record) => JSON.stringify(record)).join('\n') + '\n';
  await writeFile(sessionPath, makeSession(false));
  const quietTime = new Date(Date.now() - 5 * 60 * 1000);
  await utimes(sessionPath, quietTime, quietTime);

  const portProcess = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: { ...process.env, AI_INFRA_DATA_ROOT: dataRoot, CODEX_HOME: codexHome, AI_BRAIN_CODEX_WORKSPACES: workspace, PORT: String(port), DATABASE_URL: databaseUrl },
    stdio: 'ignore',
  });
  const database = new Client({ connectionString: databaseUrl });
  let testDataIds = [];
  context.after(async () => {
    portProcess.kill();
    if (database._connected) {
      try {
        await database.query('BEGIN');
        if (testDataIds.length) {
          await database.query('DELETE FROM audit_events WHERE data_id = ANY($1::text[])', [testDataIds]);
          await database.query('DELETE FROM metadata_ref WHERE from_data_id = ANY($1::text[])', [testDataIds]);
          await database.query('DELETE FROM search_chunks WHERE data_id = ANY($1::text[])', [testDataIds]);
          await database.query('DELETE FROM information_assets WHERE data_id = ANY($1::text[])', [testDataIds]);
          await database.query('DELETE FROM metadata_version WHERE data_id = ANY($1::text[])', [testDataIds]);
          await database.query('DELETE FROM metadata_main WHERE data_id = ANY($1::text[])', [testDataIds]);
        }
        await database.query('COMMIT');
      } catch {
        await database.query('ROLLBACK').catch(() => {});
      }
      await database.end();
    }
    await rm(dataRoot, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  await database.connect();
  const serviceUrl = `http://127.0.0.1:${port}`;
  let serviceReady = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${serviceUrl}/api/health`);
      const health = await response.json();
      if (health.database === 'ready') serviceReady = true;
      if (serviceReady) break;
    } catch {
      await delay(100);
    }
  }
  assert.equal(serviceReady, true, 'service connects to the configured database');

  const collect = () => fetch(`${serviceUrl}/api/codex-sync/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start_date: dateValue, end_date: dateValue }),
  });
  const initialResponse = await collect();
  assert.equal(initialResponse.status, 200);
  const initialResult = await initialResponse.json();
  assert.equal(initialResult.result.collected, 1);
  assert.equal(initialResult.result.artifacts_collected, 1);
  const sidecars = await readdir(join(dataRoot, '_管理', 'import_records'));
  const sidecarRecords = await Promise.all(sidecars.map((name) => readFile(join(dataRoot, '_管理', 'import_records', name), 'utf8').then(JSON.parse)));
  testDataIds = sidecarRecords.map((record) => record.data_id);
  const syncedRecord = sidecarRecords.find((record) => record.source.source_object_type === 'codex_conversation');
  const artifactRecord = sidecarRecords.find((record) => record.source.source_object_type === 'codex_task_output');
  assert.ok(syncedRecord);
  assert.ok(artifactRecord);
  const { listPendingAnalysisDataIds } = await import('../database.mjs');
  assert.deepEqual(await listPendingAnalysisDataIds(2, testDataIds), [],
    'automatically collected sessions and outputs without approval stay out of the queue');
  const byWorkspace = await fetch(`${serviceUrl}/api/items?kind=codex_conversation&q=${encodeURIComponent(workspace)}`);
  assert.equal(byWorkspace.status, 200);
  assert.ok((await byWorkspace.json()).items.some(item => item.data_id === syncedRecord.data_id));

  await writeFile(sessionPath, makeSession(true));
  await utimes(sessionPath, quietTime, quietTime);
  const updatedResponse = await collect();
  assert.equal(updatedResponse.status, 200);
  assert.equal((await updatedResponse.json()).result.updated, 1);

  const readCurrentVersion = () => database.query(
    `SELECT m.current_version, count(s.chunk_id)::integer AS current_chunk_count,
            max(vector_dims(s.embedding)) AS vector_dimensions, max(s.embedding_model) AS embedding_model
       FROM metadata_main m
       JOIN search_chunks s ON s.data_id = m.data_id AND s.version = m.current_version
      WHERE m.data_id = $1
      GROUP BY m.data_id, m.current_version`,
    [syncedRecord.data_id],
  );
  // Collection returns as soon as the record is stored. Indexing continues in the background.
  const deadline = Date.now() + 30_000;
  let currentData = await readCurrentVersion();
  while (currentData.rows[0]?.vector_dimensions == null && Date.now() < deadline) {
    await delay(100);
    currentData = await readCurrentVersion();
  }
  assert.equal(currentData.rows[0].current_version, 2);
  assert.ok(currentData.rows[0].current_chunk_count > 0);
  assert.equal(currentData.rows[0].vector_dimensions, 1024);
  assert.equal(currentData.rows[0].embedding_model, 'bge-m3');

  const relationship = await database.query(
    `SELECT relation_type, to_data_id FROM metadata_ref
      WHERE from_data_id = $1
        AND from_version = (SELECT current_version FROM metadata_main WHERE data_id = $1)
        AND to_data_id = $2`,
    [artifactRecord.data_id, syncedRecord.data_id],
  );
  assert.equal(relationship.rows[0].relation_type, 'codex_session_produced_file');
});

test('PDF text derivatives are persisted and indexed in PostgreSQL', {
  skip: !databaseUrl && 'Set DATABASE_URL to run the database integration check',
}, async (context) => {
  const parserUrl = process.env.FILE_PARSER_BASE_URL || 'http://127.0.0.1:4174';
  try {
    const parserHealth = await fetch(`${parserUrl}/health`);
    if (!parserHealth.ok) context.skip('Start the local file parser container to run this integration test');
  } catch {
    context.skip('Start the local file parser container to run this integration test');
  }

  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-pdf-db-'));
  const port = await availablePort();
  const application = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: {
      ...process.env,
      AI_INFRA_DATA_ROOT: dataRoot,
      FILE_PARSER_BASE_URL: parserUrl,
      PORT: String(port),
      DATABASE_URL: databaseUrl,
    },
    stdio: 'ignore',
  });
  const database = new Client({ connectionString: databaseUrl });
  let importedRecord;
  context.after(async () => {
    application.kill();
    if (database._connected) {
      try {
        await database.query('BEGIN');
        if (importedRecord) {
          await database.query('DELETE FROM audit_events WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM search_chunks WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM information_assets WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM metadata_version WHERE data_id = $1', [importedRecord.data_id]);
          await database.query('DELETE FROM metadata_main WHERE data_id = $1', [importedRecord.data_id]);
        }
        await database.query('COMMIT');
      } catch {
        await database.query('ROLLBACK').catch(() => {});
      }
      await database.end();
    }
    await rm(dataRoot, { recursive: true, force: true });
  });

  await database.connect();
  const serviceUrl = `http://127.0.0.1:${port}`;
  let serviceReady = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${serviceUrl}/api/health`);
      const health = await response.json();
      if (health.database === 'ready' && health.file_parser?.status === 'ready') serviceReady = true;
      if (serviceReady) break;
    } catch {
      await delay(100);
    }
  }
  assert.equal(serviceReady, true, 'AI Brain can reach PostgreSQL and the parser container');

  const form = new FormData();
  form.set('file', new Blob([pdfFixture], { type: 'application/pdf' }), 'database-parser-check.pdf');
  form.set('source_kind', 'codex_task_output');
  const importResponse = await fetch(`${serviceUrl}/api/import`, { method: 'POST', body: form });
  assert.equal(importResponse.status, 201);
  importedRecord = (await importResponse.json()).item;
  assert.equal(importedRecord.extraction_status, 'ready');
  assert.equal(importedRecord.derivative.parser_name, 'pymupdf');
  assert.match(importedRecord.derivative.file_ref, /解析产物/);

  const row = await database.query(
    `SELECT i.extraction_status, m.metadata->'derivative'->>'parser_name' AS parser_name,
            count(s.chunk_id)::integer AS chunks,
            count(s.embedding)::integer AS vectors,
            max(vector_dims(s.embedding)) AS vector_dimensions
       FROM metadata_main m
       JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
       LEFT JOIN search_chunks s ON s.data_id = m.data_id AND s.version = m.current_version
      WHERE m.data_id = $1
      GROUP BY m.data_id, i.extraction_status`,
    [importedRecord.data_id],
  );
  assert.equal(row.rows[0].extraction_status, 'ready');
  assert.equal(row.rows[0].parser_name, 'pymupdf');
  assert.equal(row.rows[0].chunks, 1);
  assert.equal(row.rows[0].vectors, 1);
  assert.equal(row.rows[0].vector_dimensions, 1024);
});
