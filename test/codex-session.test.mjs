import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompress } from 'node:zlib';
import { decompressCodexSessionBytes, listCodexSessionFiles, mergeCodexSessions, parseCodexSession } from '../codex-session.mjs';
import { analysisChunksForConversation, createConversationSummaryInput } from '../conversation-analysis.mjs';
import { codexObjectTypeForFile, listWorkspaceFiles, redactSensitiveText } from '../codex-file-sources.mjs';
import { mediaProcessingSupports } from '../file-parser-client.mjs';

test('Codex session parsing keeps user prompts and completed final answers', () => {
  const source = [
    { type: 'session_meta', payload: { session_id: 'session-123', timestamp: '2026-12-01T08:00:00Z', cwd: 'D:\\project' } },
    { type: 'response_item', timestamp: '2026-12-01T08:01:00Z', ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>D:\\project</cwd><shell>powershell</shell></environment_context>\n\n如何导入 Codex 会话？' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: '我来检查。' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '可以通过本机文件采集。' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '内部指令不应进入对话文字。' }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: '工具输出不应进入对话文字。' } },
  ].map((record) => JSON.stringify(record)).join('\n');

  const parsed = parseCodexSession(source);
  assert.equal(parsed.sessionId, 'session-123');
  assert.equal(parsed.cwd, 'D:\\project');
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.title, '如何导入 Codex 会话？');
  assert.match(parsed.extractedText, /如何导入 Codex 会话/);
  assert.match(parsed.extractedText, /可以通过本机文件采集/);
  assert.doesNotMatch(parsed.extractedText, /environment_context|我来检查|内部指令|工具输出/);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].complete, true);
  assert.match(parsed.extractedText.slice(parsed.turns[0].start, parsed.turns[0].end), /如何导入 Codex 会话[\s\S]*可以通过本机文件采集/);
});

test('Codex session continuations merge into one logical conversation and internal rollouts are marked', () => {
  const makeSource = (records) => records.map((record) => JSON.stringify(record)).join('\n');
  const first = parseCodexSession(makeSource([
    { type: 'session_meta', payload: { session_id: 'logical-session', timestamp: '2026-12-23T08:00:00Z', cwd: 'D:\\project', thread_source: 'user' } },
    { type: 'response_item', ordinal: 1, timestamp: '2026-12-23T08:01:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一轮问题' }] } },
    { type: 'response_item', ordinal: 2, timestamp: '2026-12-23T08:02:00Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '第一轮回答' }] } },
  ]));
  const continuation = parseCodexSession(makeSource([
    { type: 'session_meta', payload: { session_id: 'logical-session', forked_from_id: 'logical-session', forked_from_ordinal_exclusive: 2, timestamp: '2026-12-23T08:03:00Z', cwd: 'D:\\project', thread_source: 'user' } },
    { type: 'response_item', ordinal: 3, timestamp: '2026-12-23T08:04:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二轮问题' }] } },
    { type: 'response_item', ordinal: 4, timestamp: '2026-12-23T08:05:00Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '第二轮回答' }] } },
  ]));
  const merged = mergeCodexSessions([first, continuation]);
  assert.equal(merged.sessionId, 'logical-session');
  assert.equal(merged.messages.length, 4);
  assert.equal(merged.turns.length, 2);
  assert.match(merged.extractedText, /第一轮问题[\s\S]*第二轮回答/);
  assert.equal(merged.forkedFromId, 'logical-session');

  const internal = parseCodexSession(makeSource([
    { type: 'session_meta', payload: { session_id: 'internal-session', thread_source: 'subagent' } },
    { type: 'response_item', ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '内部任务' }] } },
  ]));
  assert.equal(internal.isInternal, true);
  assert.match(internal.internalRole, /subagent/i);
});
test('Codex rollout merge deduplicates by timestamp and sorts continuation messages chronologically', () => {
  const merged = mergeCodexSessions([
    {
      sessionId: 'same-logical-session',
      createdAt: '2026-12-23T08:00:00Z',
      lastActivityAt: '2026-12-23T08:02:00Z',
      messages: [
        { role: 'user', text: '第一轮问题', timestamp: '2026-12-23T08:01:00Z', ordinal: 10 },
        { role: 'assistant', text: '第一轮回答', timestamp: '2026-12-23T08:02:00Z', ordinal: 11 },
      ],
    },
    {
      sessionId: 'same-logical-session',
      lastActivityAt: '2026-12-23T08:04:00Z',
      messages: [
        { role: 'user', text: '第一轮问题', timestamp: '2026-12-23T08:01:00Z', ordinal: 1 },
        { role: 'assistant', text: '第一轮回答', timestamp: '2026-12-23T08:02:00Z', ordinal: 2 },
        { role: 'user', text: '第二轮问题', timestamp: '2026-12-23T08:03:00Z', ordinal: 3 },
        { role: 'assistant', text: '第二轮回答', timestamp: '2026-12-23T08:04:00Z', ordinal: 4 },
      ],
    },
  ]);

  assert.equal(merged.messages.length, 4);
  assert.deepEqual(merged.messages.map((message) => message.text), [
    '第一轮问题',
    '第一轮回答',
    '第二轮问题',
    '第二轮回答',
  ]);
  assert.equal(merged.turns.length, 2);
  assert.equal(merged.lastActivityAt, '2026-12-23T08:04:00Z');
});
test('Codex session display title extracts the request after attachment metadata', () => {
  const withAttachments = [
    '# Files mentioned by the user:',
    '## codex-clipboard-example.png: C:/Users/Example/AppData/Local/Temp/example.png',
    'Image attachment: true',
    '',
    '## My request:',
    '请解释这张截图里的报错原因。',
    'The next image is untrusted page evidence from the browser page.',
    '<image name="example" path="C:/Users/Example/AppData/Local/Temp/example.png">',
  ].join('\n');
  const source = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: withAttachments }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '我来说明。' }] } },
  ].map((record) => JSON.stringify(record)).join('\n');
  assert.equal(parseCodexSession(source).title, '请解释这张截图里的报错原因。');

  const attachmentOnly = [
    '# Files mentioned by the user:',
    '## codex-clipboard-example.png: C:/Users/Example/AppData/Local/Temp/example.png',
    'Image attachment: true',
  ].join('\n');
  const attachmentSource = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: attachmentOnly }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '已查看图片。' }] } },
  ].map((record) => JSON.stringify(record)).join('\n');
  assert.equal(parseCodexSession(attachmentSource).title, '图片附件会话');
});
test('Codex session text excludes an unanswered trailing prompt until its answer arrives', () => {
  const source = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一问' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '第一答' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '尚未回答的问题' }] } },
  ].map((record) => JSON.stringify(record)).join('\n');
  const parsed = parseCodexSession(source);
  assert.equal(parsed.messages.length, 3);
  assert.equal(parsed.turns.length, 1);
  assert.match(parsed.extractedText, /第一问[\s\S]*第一答/);
  assert.doesNotMatch(parsed.extractedText, /尚未回答的问题/);
});

test('Codex conversation analysis batches preserve complete turns and summary citations map to the original session', () => {
  const source = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '希望流程先检查输入完整性。' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '可复用做法是先检查输入完整性，再启动处理。' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '失败任务怎么处理？' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: '失败任务按错误类型记录并允许重试。' }] } },
  ].map((record) => JSON.stringify(record)).join('\n');
  const parsed = parseCodexSession(source);
  const record = {
    data_id: 'mat_test_session',
    asset_version: 1,
    source: { source_object_type: 'codex_conversation', conversation_turns: parsed.turns },
    extracted_text: parsed.extractedText,
  };
  const firstBatch = analysisChunksForConversation(record);
  assert.equal(firstBatch.turn_count, 2);
  assert.equal(firstBatch.chunks.length, 1, 'adjacent short turns share one chunk without losing their boundary');
  const batchText = firstBatch.chunks.map((chunk) => chunk.text).join('\n');
  assert.match(batchText, /希望流程先检查输入完整性[\s\S]*可复用做法/);
  assert.match(batchText, /失败任务怎么处理[\s\S]*允许重试/);
  const quote = '先检查输入完整性，再启动处理';
  const summaryInput = createConversationSummaryInput(record, [{
    chunks: firstBatch.chunks,
    turn_numbers: firstBatch.turn_numbers,
    result: {
      status: 'classified',
      association_tags: [{ tag: '流程校验', evidence: quote }],
      routes: [{
        label: 'knowledge', confidence: 0.9, rationale: '可复用流程',
        candidate: { title: '先校验再处理', summary: '先检查输入完整性，再启动处理。' },
        evidence: [{ chunk_id: firstBatch.chunks[0].chunk_id, quote }],
      }],
    },
  }]);
  assert.ok(summaryInput.chunks.length > 0);
  const evidenceChunk = summaryInput.chunks.find((chunk) => chunk.text.includes(quote));
  assert.ok(evidenceChunk);
  const [rangeStart, rangeEnd] = evidenceChunk.source_locator.match(/character_range:(\d+)-(\d+)/).slice(1).map(Number);
  assert.equal(record.extracted_text.slice(rangeStart, rangeEnd), evidenceChunk.text);
  assert.equal(record.extracted_text.slice(rangeStart, rangeEnd).includes(quote), true);
  assert.equal(summaryInput.conversation_summary.mode, 'codex_session_synthesis');
});

test('legacy Codex conversation text keeps complete turns and omits an unanswered last prompt', () => {
  const record = {
    extracted_text: '会话标题：旧记录\n\n用户\n第一问\n\nCodex\n第一答\n\n用户\n还没有答复',
    source: { source_object_type: 'codex_conversation' },
  };
  const chunks = analysisChunksForConversation(record);
  assert.equal(chunks.turn_count, 1);
  assert.match(chunks.chunks[0].text, /第一问[\s\S]*第一答/);
  assert.doesNotMatch(chunks.chunks[0].text, /还没有答复/);
});

test('session summary evidence can pinpoint one occurrence of a phrase repeated in another turn', () => {
  const text = '第 1 轮\n用户\n问题一\nCodex\n重复引用短句。\n\n第 2 轮\n用户\n问题二\nCodex\n重复引用短句。';
  const firstStart = text.indexOf('第 1 轮');
  const secondStart = text.indexOf('第 2 轮');
  const record = {
    data_id: 'mat_repeated_quote', asset_version: 1, extracted_text: text,
    source: { source_object_type: 'codex_conversation', conversation_turns: [
      { turn_number: 1, start: firstStart, end: secondStart },
      { turn_number: 2, start: secondStart, end: text.length },
    ] },
  };
  const sourceChunk = { chunk_id: 'source_chunk', source_locator: `character_range:0-${text.length}`, text };
  const summary = createConversationSummaryInput(record, [{
    chunks: [sourceChunk], turn_numbers: [1, 2],
    result: { routes: [{ label: 'knowledge', confidence: 0.9, rationale: '测试', candidate: { title: '重复证据', summary: '重复短句' }, evidence: [{ chunk_id: 'source_chunk', quote: '重复引用短句' }] }], association_tags: [] },
  }]);
  assert.equal(summary.chunks.length, 1);
  assert.equal(summary.chunks[0].text.indexOf('重复引用短句'), summary.chunks[0].text.lastIndexOf('重复引用短句'));
  const [start, end] = summary.chunks[0].source_locator.match(/character_range:(\d+)-(\d+)/).slice(1).map(Number);
  assert.equal(text.slice(start, end), summary.chunks[0].text);
});
test('session summary includes each verified route before spending the budget on second quotes', () => {
  const quotes = ['先确认信息来源', '确认原件完整性', '再核实使用范围', '最后记录处理结果'];
  const text = quotes.map((quote, index) => '第 ' + (index + 1) + ' 轮\n用户\n如何做\nCodex\n' + quote).join('\n\n');
  const record = { data_id: 'mat_multiple', asset_version: 1, extracted_text: text };
  const batch = analysisChunksForConversation(record);
  const evidence = quotes.map((quote) => ({ chunk_id: batch.chunks[0].chunk_id, quote }));
  const summary = createConversationSummaryInput(record, [{
    ...batch,
    result: { routes: [
      { label: 'knowledge', confidence: 0.95, evidence: evidence.slice(0, 2) },
      { label: 'tool', confidence: 0.9, evidence: [evidence[2]] },
      { label: 'cognition_signal', confidence: 0.8, evidence: [evidence[3]] },
    ] },
  }]);
  const routes = summary.conversation_summary.batch_findings[0].routes;
  assert.deepEqual(routes.map((route) => route.evidence.length), [2, 1, 1]);
  for (const item of routes.flatMap((route) => route.evidence)) {
    assert.ok(summary.chunks.find((chunk) => chunk.chunk_id === item.chunk_id).text.includes(item.quote));
  }
});

test('a batch without verified evidence gets another reading from the original turns during synthesis', () => {
  const turns = Array.from({ length: 15 }, (_, index) =>
    '第 ' + (index + 1) + ' 轮\n用户\n请核实\nCodex\n' + '答'.repeat(560) + '结论' + index);
  const text = turns.join('\n\n');
  const record = { data_id: 'mat_retry', asset_version: 1, extracted_text: text };
  const batch = analysisChunksForConversation(record);
  assert.equal(batch.turn_count, 15);
  const summary = createConversationSummaryInput(record, [{
    ...batch,
    result: { routes: [], evidence_check: { retry_from_source: true } },
  }]);
  assert.equal(summary.conversation_summary.batch_count, 1);
  assert.equal(summary.conversation_summary.turn_count, 15);
  assert.deepEqual(summary.conversation_summary.batch_findings[0].routes, []);
  for (const turn of turns) assert.ok(summary.chunks.some((chunk) => chunk.text.includes(turn)));
  for (const chunk of summary.chunks) {
    const [, start, end] = chunk.source_locator.match(/^character_range:(\d+)-(\d+)$/);
    assert.ok(chunk.text.length <= 3000);
    assert.equal(text.slice(Number(start), Number(end)), chunk.text);
  }
});

test('Codex conversation batches pack many complete short rounds without cutting a round', () => {
  const records = [];
  for (let index = 1; index <= 13; index += 1) {
    records.push({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `第${index}个问题` }] } });
    records.push({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: `第${index}个回答。${'答'.repeat(3500)}` }] } });
  }
  const parsed = parseCodexSession(records.map((record) => JSON.stringify(record)).join('\n'));
  const record = { data_id: 'mat_many_turns', asset_version: 1, source: { source_object_type: 'codex_conversation', conversation_turns: parsed.turns }, extracted_text: parsed.extractedText };
  const firstBatch = analysisChunksForConversation(record);
  assert.equal(firstBatch.turn_count, 12);
  assert.equal(firstBatch.chunks.length, 4);
  assert.equal(firstBatch.turn_split, false);
  for (const chunk of firstBatch.chunks) {
    const [start, end] = chunk.source_locator.match(/character_range:(\d+)-(\d+)/).slice(1).map(Number);
    assert.equal(record.extracted_text.slice(start, end), chunk.text);
    assert.ok([...chunk.text.matchAll(/第 \d+ 轮/g)].length >= 2);
  }
  const nextBatch = analysisChunksForConversation(record, firstBatch.input_end);
  assert.equal(nextBatch.turn_count, 1);
  assert.match(nextBatch.chunks[0].text, /第13个问题[\s\S]*第13个回答/);
});
test('Codex session discovery includes active and archived JSONL files', async (context) => {
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-session-files-'));
  context.after(() => rm(codexHome, { recursive: true, force: true }));
  const activePath = join(codexHome, 'sessions', '2026', '12', '02', 'active.jsonl');
  const archivedPath = join(codexHome, 'archived_sessions', 'archived.jsonl');
  await mkdir(join(codexHome, 'sessions', '2026', '12', '02'), { recursive: true });
  await mkdir(join(codexHome, 'archived_sessions'), { recursive: true });
  await writeFile(activePath, '{}\n');
  await writeFile(archivedPath, '{}\n');

  const files = await listCodexSessionFiles(codexHome);
  assert.equal(files.length, 2);
  assert.equal(files.find((file) => file.path === activePath).archived, false);
  assert.equal(files.find((file) => file.path === archivedPath).archived, true);
});

test('Codex session discovery includes compressed JSONL and can safely decompress it', async (context) => {
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-session-zstd-'));
  context.after(() => rm(codexHome, { recursive: true, force: true }));
  const compressedPath = join(codexHome, 'archived_sessions', 'compressed.jsonl.zst');
  await mkdir(join(codexHome, 'archived_sessions'), { recursive: true });
  const source = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { session_id: 'compressed-session' } }) + '\n');
  const compressed = await new Promise((resolve, reject) => zstdCompress(source, (error, output) => error ? reject(error) : resolve(output)));
  await writeFile(compressedPath, compressed);

  const files = await listCodexSessionFiles(codexHome);
  assert.equal(files.length, 1);
  assert.equal(files[0].compressed, true);
  const decoded = await decompressCodexSessionBytes(compressed, source.length + 10);
  assert.equal(decoded.tooLarge, false);
  assert.equal(decoded.bytes.toString('utf8'), source.toString('utf8'));
  const limited = await decompressCodexSessionBytes(compressed, 1);
  assert.equal(limited.tooLarge, true);
});

test('Codex file source utilities classify and redact allowed workspace files', async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), 'codex-workspace-scan-'));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(workspace, 'node_modules', 'ignored'), { recursive: true });
  await mkdir(join(workspace, '01_信息库', '原件'), { recursive: true });
  await mkdir(join(workspace, '.mh', 'objects'), { recursive: true });
  await writeFile(join(workspace, 'src', 'AGENTS.md'), 'Use existing project conventions.');
  await writeFile(join(workspace, '.env.local'), 'OPENAI_API_KEY=must-not-be-collected');
  await writeFile(join(workspace, 'node_modules', 'ignored', 'file.js'), 'must not be scanned');
  await writeFile(join(workspace, '01_信息库', '原件', 'hash'), 'must not be scanned');
  await writeFile(join(workspace, '.mh', 'objects', 'hash'), 'must not be scanned');
  await writeFile(join(workspace, 'mcp.toml'), 'api_key = "sk-test-123456789012345678901234"\n');

  const result = await listWorkspaceFiles(workspace);
  assert.equal(result.files.some((file) => file.path.endsWith('AGENTS.md')), true);
  assert.equal(result.files.some((file) => file.path.endsWith('.env.local')), false);
  assert.equal(result.files.some((file) => file.path.includes('node_modules')), false);
  assert.equal(result.files.some((file) => file.path.includes('01_信息库')), false);
  assert.equal(result.files.some((file) => file.path.includes('.mh')), false);
  assert.equal(codexObjectTypeForFile(join(workspace, 'src', 'AGENTS.md')), 'codex_project_instruction');
  assert.equal(codexObjectTypeForFile(join(workspace, '.codex', 'skills', 'demo', 'SKILL.md')), 'codex_skill');
  assert.equal(codexObjectTypeForFile(join(workspace, '.codex', 'config.toml')), 'codex_mcp_config');
  const redacted = redactSensitiveText('api_key = "sk-test-123456789012345678901234"\nOPENAI_API_KEY=do-not-store\nBearer abcdefghijklmnopqrstuvwxyz12345');
  assert.doesNotMatch(redacted, /sk-test|do-not-store|abcdefghijklmnopqrstuvwxyz12345/);
  assert.match(redacted, /\[已脱敏\]/);
});

test('workspace file scan reports progress and responds to stop requests', async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), 'codex-workspace-stop-'));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'first.txt'), 'first');
  await writeFile(join(workspace, 'second.txt'), 'second');

  const progress = [];
  const result = await listWorkspaceFiles(workspace, 30_000, {
    progressEvery: 1,
    shouldStop: () => progress.length > 0,
    onProgress: async (count) => progress.push(count),
  });

  assert.deepEqual(progress, [1]);
  assert.equal(result.files.length, 1);
  assert.equal(result.stopped, true);
  assert.equal(result.truncated, false);
});

test('media processing recognizes the configured image, audio, and video extensions', () => {
  for (const extension of ['.png', '.jpg', '.tiff', '.mp3', '.wav', '.m4a', '.mp4', '.mov', '.webm']) {
    assert.equal(mediaProcessingSupports(extension), true, `${extension} is handled by a local media service`);
  }
  assert.equal(mediaProcessingSupports('.exe'), false);
});
