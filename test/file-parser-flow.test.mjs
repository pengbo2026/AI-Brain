import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const appDirectory = fileURLToPath(new URL('..', import.meta.url));
const pdfFixture = Buffer.from(
  'JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjguMgoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvSW5mbzw8L1Byb2R1Y2VyKE11UERGIDEuMjguMik+Pj4+CmVuZG9iagoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1s0IDAgUl0+PgplbmRvYmoKCjMgMCBvYmoKPDwvRm9udDw8L2hlbHYgNSAwIFI+Pj4+CmVuZG9iagoKNCAwIG9iago8PC9UeXBlL1BhZ2UvTWVkaWFCb3hbMCAwIDU5NSA4NDJdL1JvdGF0ZSAwL1Jlc291cmNlcyAzIDAgUi9QYXJlbnQgMiAwIFIvQ29udGVudHNbNiAwIFJdPj4KZW5kb2JqCgo1IDAgb2JqCjw8L1R5cGUvRm9udC9TdWJ0eXBlL1R5cGUxL0Jhc2VGb250L0hlbHZldGljYS9FbmNvZGluZy9XaW5BbnNpRW5jb2Rpbmc+PgplbmRvYmoKCjYgMCBvYmoKPDwvTGVuZ3RoIDEwNS9GaWx0ZXIvRmxhdGVEZWNvZGU+PgpzdHJlYW0KeNoVirEKwkAQBfv9iv0Dd/cu7+VALAJp0gnbiY2QkEILG7/fO6YZhpGvLCmu1nFlKGmaH7mc+/un7pqHPq7VawurwYCjYQ+jwRksmBhho7FiAsfRreEYFwrmXgtet2dusqbc5Q+MDhksCmVuZHN0cmVhbQplbmRvYmoKCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDA0MiAwMDAwMCBuIAowMDAwMDAwMTIwIDAwMDAwIG4gCjAwMDAwMDAxNzIgMDAwMDAgbiAKMDAwMDAwMDIxMyAwMDAwMCBuIAowMDAwMDAwMzIwIDAwMDAwIG4gCjAwMDAwMDA0MDkgMDAwMDAgbiAKCnRyYWlsZXIKPDwvU2l6ZSA3L1Jvb3QgMSAwIFIvSURbPEMzOEVDMkEwNkE3MTMwQzM5MkMzODlDMjhFMUFDMjk0PjxFMzYxMjhGNUIyOTk4OTVEOUE1REJBQjRDMzA5RUJGRT5dPj4Kc3RhcnR4cmVmCjU4MwolJUVPRgo=',
  'base64',
);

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

test('manual PDF import stores the original and searchable page text from the parser container', async (context) => {
  const parserUrl = process.env.FILE_PARSER_BASE_URL || 'http://127.0.0.1:4174';
  try {
    const parserHealth = await fetch(`${parserUrl}/health`);
    if (!parserHealth.ok) context.skip('Start the local file parser container to run this integration test');
  } catch {
    context.skip('Start the local file parser container to run this integration test');
  }

  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-brain-parser-import-'));
  const port = await availablePort();
  const processHandle = spawn(process.execPath, [join(appDirectory, 'server.mjs')], {
    cwd: appDirectory,
    env: {
      ...process.env,
      AI_INFRA_DATA_ROOT: dataRoot,
      FILE_PARSER_BASE_URL: parserUrl,
      DATABASE_URL: '',
      PORT: String(port),
    },
    stdio: 'inherit',
  });
  context.after(async () => {
    processHandle.kill();
    await rm(dataRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        const health = await response.json();
        if (health.file_parser?.status === 'ready') ready = true;
        if (ready) break;
      }
    } catch {
      await delay(100);
    }
  }
  assert.equal(ready, true, 'local AI Brain service starts');

  const form = new FormData();
  form.set('file', new Blob([pdfFixture], { type: 'application/pdf' }), 'parser-check.pdf');
  form.set('source_kind', 'codex_task_output');
  const response = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: form });
  assert.equal(response.status, 201);
  const record = (await response.json()).item;
  assert.equal(record.extraction_status, 'ready');
  assert.equal(record.derivative.parser_name, 'pymupdf');
  assert.match(record.derivative.file_ref, /解析产物/);
  assert.match(record.extracted_text, /AI Brain parser integration check/);
  assert.match(record.extracted_text, /第 1 页/);

  const original = await readFile(join(dataRoot, record.file_ref));
  assert.deepEqual(original, pdfFixture);
  const derivative = await readFile(join(dataRoot, record.derivative.file_ref), 'utf8');
  assert.match(derivative, /AI Brain parser integration check/);

  const search = await fetch(`${baseUrl}/api/items?q=parser integration check`);
  const results = await search.json();
  assert.equal(results.total, 1);
  assert.equal(results.items[0].data_id, record.data_id);
});
