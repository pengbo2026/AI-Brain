import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import {
  acceptAnalysisProposal,
  completeAnalysisRun,
  createAnalysisRun,
  getAnalysisQueueCounts,
  listTransitEntries,
  moveEntryToTransit,
  restoreEntryFromTransit,
  saveRecordToDatabase,
  verifyToolCandidate,
} from '../database.mjs';

const { Client } = pg;
const databaseUrl = process.env.DATABASE_URL;

test('analysis proposals preserve evidence and route approved knowledge/tool candidates into their buckets', {
  skip: !databaseUrl && 'Set DATABASE_URL to run the database integration check',
}, async () => {
  const database = new Client({ connectionString: databaseUrl });
  const sourceId = `mat_${randomUUID()}`;
  const runId = `anrun_${randomUUID()}`;
  const traceId = `tr_${randomUUID()}`;
  const content = '使用 PostgreSQL 保存业务记录，并以 pgvector 做语义检索。';
  const hash = createHash('sha256').update(content).digest('hex');
  let acceptedIds = [];
  await database.connect();
  try {
    const record = {
      data_id: sourceId,
      asset_version: 1,
      bucket: 'information',
      asset_type: 'file',
      title: 'analysis-agent-test.txt',
      source: {
        source_id: `src_${randomUUID()}`,
        source_system: 'codex',
        source_object_type: 'codex_task_output',
        permission_ref: 'user_selected_file',
      },
      media_type: 'text/plain',
      file_ref: null,
      content_hash: `sha256:${hash}`,
      byte_size: Buffer.byteLength(content),
      classification: 'internal',
      acl_ref: 'local_user_only',
      record_status: 'ready',
      extraction_status: 'ready',
      extracted_text: content,
      ingested_at: new Date().toISOString(),
      trace_id: traceId,
      schema_version: '1.0',
    };
    await saveRecordToDatabase(record);
    await createAnalysisRun({
      run_id: runId,
      data_id: sourceId,
      source_version: 1,
      trace_id: traceId,
      model_name: 'synthetic-test-model',
      analysis_version: 'test',
      input_hash: hash,
      input_truncated: false,
      input_start: 0,
      input_end: content.length,
    });
    await completeAnalysisRun(runId, { status: 'classified', routes: [] }, [
      {
        proposal_id: `ap_${randomUUID()}`,
        source_data_id: sourceId,
        source_version: 1,
        label: 'knowledge',
        confidence: 0.95,
        title: 'PostgreSQL 与 pgvector',
        summary: '用 PostgreSQL 保存记录并用 pgvector 检索。',
        candidate: {
          title: 'PostgreSQL 与 pgvector',
          summary: '用 PostgreSQL 保存记录并用 pgvector 检索。',
          content,
          subtype: 'method',
          domain: 'data_infrastructure',
          scope: '',
          limitations: '',
          capabilities: [],
          dependencies: [],
          side_effect_class: 'none',
          publisher: '',
        },
        rationale: '合成集成测试。',
        evidence: [{ chunk_id: 'chunk_1', quote: '用 pgvector 做语义检索', source_locator: 'character_range:0-30' }],
        status: 'pending_review',
        trace_id: traceId,
      },
      {
        proposal_id: `ap_${randomUUID()}`,
        source_data_id: sourceId,
        source_version: 1,
        label: 'tool',
        confidence: 0.94,
        title: '数据搜索 Skill',
        summary: '用于受控检索数据。',
        candidate: {
          title: '数据搜索 Skill',
          summary: '用于受控检索数据。',
          content: '只读检索工具',
          subtype: 'skill',
          domain: 'data_infrastructure',
          scope: '',
          limitations: '',
          capabilities: ['read_search'],
          dependencies: [],
          side_effect_class: 'none',
          publisher: 'local_user',
        },
        rationale: '合成集成测试。',
        evidence: [{ chunk_id: 'chunk_1', quote: '使用 PostgreSQL 保存业务记录', source_locator: 'character_range:0-30' }],
        status: 'pending_review',
        trace_id: traceId,
      },
    ]);

    const proposals = await database.query(
      'SELECT proposal_id, label FROM analysis_proposals WHERE run_id = $1 ORDER BY label',
      [runId],
    );
    const knowledgeProposal = proposals.rows.find((row) => row.label === 'knowledge');
    const toolProposal = proposals.rows.find((row) => row.label === 'tool');
    const acceptedKnowledge = await acceptAnalysisProposal({ proposalId: knowledgeProposal.proposal_id, reviewer: 'integration_test' });
    const acceptedTool = await acceptAnalysisProposal({ proposalId: toolProposal.proposal_id, reviewer: 'integration_test' });
    assert.ok(acceptedKnowledge);
    assert.ok(acceptedTool);
    acceptedIds.push(acceptedKnowledge.data_id, acceptedTool.data_id);
    const knowledgeRow = await database.query(
      `SELECT m.bucket, m.status, k.summary, count(s.embedding)::integer AS vectors
         FROM metadata_main m
         JOIN knowledge_entries k ON k.data_id = m.data_id AND k.version = m.current_version
         LEFT JOIN search_chunks s ON s.data_id = m.data_id AND s.version = m.current_version
        WHERE m.data_id = $1
        GROUP BY m.data_id, k.summary`,
      [acceptedKnowledge.data_id],
    );
    assert.equal(knowledgeRow.rows[0].bucket, 'knowledge');
    assert.equal(knowledgeRow.rows[0].status, 'published');
    assert.equal(knowledgeRow.rows[0].vectors, 1);
    const toolRow = await database.query(
      `SELECT m.bucket, m.status, t.release_status
         FROM metadata_main m
         JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version
        WHERE m.data_id = $1`,
      [acceptedTool.data_id],
    );
    assert.equal(toolRow.rows[0].bucket, 'tool');
    assert.equal(toolRow.rows[0].status, 'candidate');
    assert.equal(toolRow.rows[0].release_status, 'candidate');
  } finally {
    await database.query('BEGIN');
    try {
      if (acceptedIds.length) {
        await database.query('DELETE FROM metadata_ref WHERE from_data_id = ANY($1::text[]) OR to_data_id = ANY($1::text[])', [acceptedIds]);
        await database.query('DELETE FROM search_chunks WHERE data_id = ANY($1::text[])', [acceptedIds]);
        await database.query('DELETE FROM knowledge_entries WHERE data_id = ANY($1::text[])', [acceptedIds]);
        await database.query('DELETE FROM tool_components WHERE data_id = ANY($1::text[])', [acceptedIds]);
        await database.query('DELETE FROM metadata_version WHERE data_id = ANY($1::text[])', [acceptedIds]);
        await database.query('DELETE FROM metadata_main WHERE data_id = ANY($1::text[])', [acceptedIds]);
      }
      await database.query('DELETE FROM metadata_ref WHERE from_data_id = $1 OR to_data_id = $1', [sourceId]);
      await database.query('DELETE FROM search_chunks WHERE data_id = $1', [sourceId]);
      await database.query('DELETE FROM analysis_proposals WHERE source_data_id = $1', [sourceId]);
      await database.query('DELETE FROM agent_analysis_runs WHERE data_id = $1', [sourceId]);
      await database.query('DELETE FROM audit_events WHERE data_id = $1 OR trace_id = $2', [sourceId, traceId]);
      await database.query('DELETE FROM information_assets WHERE data_id = $1', [sourceId]);
      await database.query('DELETE FROM metadata_version WHERE data_id = $1', [sourceId]);
      await database.query('DELETE FROM metadata_main WHERE data_id = $1', [sourceId]);
      await database.query('COMMIT');
    } catch (error) {
      await database.query('ROLLBACK');
      throw error;
    } finally {
      await database.end();
    }
  }
});

test('manual tool verification releases only a human-confirmed candidate and adds it to the tool search index', {
  skip: !databaseUrl && 'Set DATABASE_URL to run the database integration check',
}, async () => {
  const database = new Client({ connectionString: databaseUrl });
  const dataId = `mat_${randomUUID()}`;
  const traceId = `tr_${randomUUID()}`;
  await database.connect();
  try {
    await database.query(
      `INSERT INTO metadata_main (
         data_id, trace_id, type_code, bucket, source_system, source_object_id,
         source_object_type, title, status, sensitivity, owner_id, metadata
       ) VALUES ($1, $2, 'AI-TOOL', 'tool', 'ai_brain', 'test_source',
                 'ai_analysis_tool', 'test-only tool candidate', 'candidate',
                 'internal', 'test_user', '{}'::jsonb)`,
      [dataId, traceId],
    );
    await database.query(
      `INSERT INTO metadata_version (data_id, version, change_type, operator_ref, snapshot, trace_id)
       VALUES ($1, 1, 'test_fixture', 'test_user', '{}'::jsonb, $2)`,
      [dataId, traceId],
    );
    await database.query(
      `INSERT INTO tool_components (
         data_id, version, component_type, publisher, content_hash,
         capabilities, side_effect_class, dependencies, release_status
       ) VALUES ($1, 1, 'skill', 'test', 'sha256:test',
                 '["test lookup"]'::jsonb, 'read_only', '["local test fixture"]'::jsonb, 'candidate')`,
      [dataId],
    );

    const published = await verifyToolCandidate({ dataId, reviewer: 'test_user' });
    assert.equal(published.status, 'released');
    const rows = await database.query(
      `SELECT m.status, t.release_status, count(s.chunk_id)::integer AS chunk_count
         FROM metadata_main m
         JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version
         LEFT JOIN search_chunks s ON s.data_id = m.data_id AND s.version = m.current_version
        WHERE m.data_id = $1
        GROUP BY m.status, t.release_status`,
      [dataId],
    );
    assert.equal(rows.rows[0].status, 'published');
    assert.equal(rows.rows[0].release_status, 'released');
    assert.ok(rows.rows[0].chunk_count > 0);
  } finally {
    await database.query('DELETE FROM audit_events WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM search_chunks WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM tool_components WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM metadata_version WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM metadata_main WHERE data_id = $1', [dataId]);
    await database.end();
  }
});

test('moving an ingested entry to transit preserves it and restores its original bucket and status', {
  skip: !databaseUrl && 'Set DATABASE_URL to run the database integration check',
}, async () => {
  const database = new Client({ connectionString: databaseUrl });
  const dataId = `mat_${randomUUID()}`;
  const traceId = `tr_${randomUUID()}`;
  await database.connect();
  try {
    await database.query(
      `INSERT INTO metadata_main (
         data_id, trace_id, type_code, bucket, source_system, source_object_id,
         source_object_type, title, status, sensitivity, owner_id, metadata
       ) VALUES ($1, $2, 'DT-SRC-CODEX-TASK-OUTPUT', 'information', 'codex', 'test_source',
                 'codex_task_output', 'test-only transit record', 'ready',
                 'internal', 'test_user', '{"source":{"source_system":"codex"}}'::jsonb)`,
      [dataId, traceId],
    );
    await database.query(
      `INSERT INTO metadata_version (data_id, version, change_type, operator_ref, snapshot, trace_id)
       VALUES ($1, 1, 'test_fixture', 'test_user', '{}'::jsonb, $2)`,
      [dataId, traceId],
    );
    await database.query(
      `INSERT INTO information_assets (
         data_id, version, source_id, permission_ref, media_type, byte_size,
         extraction_status, extracted_text
       ) VALUES ($1, 1, 'test_source', 'user_selected_file', 'text/plain', 12, 'ready', 'temporary test content')`,
      [dataId],
    );

    const pendingBeforeMove = Number((await getAnalysisQueueCounts()).pending_count);
    const moved = await moveEntryToTransit({ dataId, actor: 'test_user' });
    assert.equal(moved.status, 'transit');
    assert.equal(Number((await getAnalysisQueueCounts()).pending_count), pendingBeforeMove - 1);
    const [transitRecord] = await listTransitEntries({ query: 'temporary test content' });
    assert.equal(transitRecord.data_id, dataId);
    assert.equal(transitRecord.original_bucket, 'information');

    const restored = await restoreEntryFromTransit({ dataId, actor: 'test_user' });
    assert.equal(restored.status, 'restored');
    assert.equal(Number((await getAnalysisQueueCounts()).pending_count), pendingBeforeMove);
    const row = await database.query(
      `SELECT bucket, status, metadata ? 'transit' AS still_in_transit
         FROM metadata_main WHERE data_id = $1`,
      [dataId],
    );
    assert.equal(row.rows[0].bucket, 'information');
    assert.equal(row.rows[0].status, 'ready');
    assert.equal(row.rows[0].still_in_transit, false);
  } finally {
    await database.query('DELETE FROM audit_events WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM search_chunks WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM information_assets WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM metadata_version WHERE data_id = $1', [dataId]);
    await database.query('DELETE FROM metadata_main WHERE data_id = $1', [dataId]);
    await database.end();
  }
});
