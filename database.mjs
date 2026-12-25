import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { embedTexts, embeddingModel, vectorParameter } from './embedding.mjs';
import { editedEntryDetails, entryFields, entrySearchText } from './entry-fields.mjs';

const { Pool } = pg;
export const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 1500 })
  : null;

const analysisEligibilityPredicate = `AND (
  i.permission_ref = 'user_selected_file'
  OR m.source_object_type NOT IN ('codex_conversation','codex_task_output')
  OR coalesce(m.metadata->'source'->>'analysis_eligibility',
    CASE WHEN m.source_object_type='codex_task_output' THEN 'manual_only' ELSE 'automatic' END) <> 'manual_only'
  OR coalesce(m.metadata->'source'->>'manual_analysis_requested','false') = 'true'
)`;

// Upgrade existing local volumes as well as fresh installations. Only take DDL locks on the first upgrade.
let deletionSchema;
export function ensureDeletionSchema() {
  if (!pool) return Promise.resolve();
  deletionSchema ??= pool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='information_assets'::regclass AND attname='analysis_deleted_at' AND NOT attisdropped) THEN
      ALTER TABLE information_assets ADD COLUMN IF NOT EXISTS analysis_deleted_at timestamptz,
        ADD COLUMN IF NOT EXISTS media_deleted_at timestamptz;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='analysis_proposals'::regclass AND attname='deleted_at' AND NOT attisdropped) THEN
      ALTER TABLE analysis_proposals ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
        ADD COLUMN IF NOT EXISTS signal_deleted_at timestamptz;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='cognition_candidates'::regclass AND attname='deleted_at' AND NOT attisdropped) THEN
      ALTER TABLE cognition_candidates ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    END IF;
  END $$`).catch(error => { deletionSchema = null; throw error; });
  return deletionSchema;
}

let associationSchema;
export function ensureAssociationSchema() {
  if (!pool) return Promise.resolve();
  associationSchema ??= pool.query([
    "CREATE TABLE IF NOT EXISTS information_association_tags (data_id text NOT NULL REFERENCES metadata_main(data_id) ON DELETE CASCADE, version integer NOT NULL, tag text NOT NULL, evidence text NOT NULL DEFAULT '', origin text NOT NULL DEFAULT 'analysis_agent', created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(data_id,version,tag))",
    "CREATE INDEX IF NOT EXISTS information_association_tag_idx ON information_association_tags(tag)",
    "CREATE TABLE IF NOT EXISTS recap_sessions (recap_id text PRIMARY KEY, chat_id uuid NOT NULL, theme text NOT NULL, source_ids jsonb NOT NULL DEFAULT '[]'::jsonb, source_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb, result jsonb NOT NULL DEFAULT '{}'::jsonb, status text NOT NULL DEFAULT 'discovered', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())",
    "CREATE INDEX IF NOT EXISTS recap_sessions_chat_idx ON recap_sessions(chat_id,updated_at DESC)"
  ].join(";\n")).catch(error => { associationSchema = null; throw error; });
  return associationSchema;
}
export const libraryRelationTypes = Object.freeze({
  belongs_to: '属于',
  depends_on: '依赖于',
  produces: '产出',
  supports: '支持',
  contradicts: '反驳',
  applies_to: '适用于',
  derived_from: '来源于',
  related_to: '关联',
});

let structuredRelationsSchema;
export function ensureStructuredRelationsSchema() {
  if (!pool) return Promise.resolve();
  structuredRelationsSchema ??= pool.query([
    `CREATE TABLE IF NOT EXISTS library_relations (
      relation_id text PRIMARY KEY,
      subject_data_id text NOT NULL,
      subject_version integer NOT NULL CHECK (subject_version > 0),
      relation_type text NOT NULL CHECK (relation_type IN ('belongs_to','depends_on','produces','supports','contradicts','applies_to','derived_from','related_to')),
      object_data_id text NOT NULL,
      object_version integer NOT NULL CHECK (object_version > 0),
      evidence_data_id text,
      evidence_version integer,
      evidence_text text NOT NULL CHECK (length(trim(evidence_text)) > 0),
      source_locator text,
      origin text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','analysis_agent','import')),
      confidence numeric(4,3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
      review_status text NOT NULL DEFAULT 'confirmed' CHECK (review_status IN ('candidate','confirmed','disputed','rejected')),
      validity_status text NOT NULL DEFAULT 'active' CHECK (validity_status IN ('active','superseded','withdrawn')),
      review_note text NOT NULL DEFAULT '',
      created_by text NOT NULL DEFAULT 'local_user',
      reviewed_by text,
      reviewed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (subject_data_id <> object_data_id),
      CHECK ((evidence_data_id IS NULL) = (evidence_version IS NULL)),
      FOREIGN KEY (subject_data_id, subject_version) REFERENCES metadata_version(data_id, version) ON DELETE CASCADE,
      FOREIGN KEY (object_data_id, object_version) REFERENCES metadata_version(data_id, version) ON DELETE CASCADE,
      FOREIGN KEY (evidence_data_id, evidence_version) REFERENCES metadata_version(data_id, version) ON DELETE CASCADE
    )`,
    'CREATE INDEX IF NOT EXISTS library_relations_subject_idx ON library_relations(subject_data_id, subject_version, review_status)',
    'CREATE INDEX IF NOT EXISTS library_relations_object_idx ON library_relations(object_data_id, object_version, review_status)',
    'CREATE INDEX IF NOT EXISTS library_relations_evidence_idx ON library_relations(evidence_data_id, evidence_version) WHERE evidence_data_id IS NOT NULL',
  ].join(';\n')).catch(error => { structuredRelationsSchema = null; throw error; });
  return structuredRelationsSchema;
}
export async function getIntakeTrend() {
  if (!pool) throw new Error('数据库尚未连接');
  // Use the same local-day boundaries for grouping and for the calendar, independently of the DB session timezone.
  const { rows } = await pool.query(`
    WITH bounds AS (
      SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today,
             date_trunc('week', now() AT TIME ZONE 'Asia/Shanghai')::date - 49 AS first_day
    ), calendar AS (
      SELECT first_day + n AS day
      FROM bounds CROSS JOIN LATERAL generate_series(0, today - first_day) n
    ), counts AS (
      SELECT (ingested_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
             count(*) FILTER (WHERE bucket='information')::int AS information,
             count(*) FILTER (WHERE bucket='tool')::int AS tool,
             count(*) FILTER (WHERE bucket='knowledge')::int AS knowledge,
             count(*) FILTER (WHERE bucket='cognition')::int AS cognition
      FROM metadata_main CROSS JOIN bounds
      WHERE ingested_at >= (first_day::timestamp AT TIME ZONE 'Asia/Shanghai')
        AND ingested_at < ((today+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
      GROUP BY 1
    )
    SELECT to_char(day, 'YYYY-MM-DD') AS date,
           to_char(date_trunc('week', day::timestamp), 'YYYY-MM-DD') AS week,
           coalesce(information,0) AS information, coalesce(tool,0) AS tool,
           coalesce(knowledge,0) AS knowledge, coalesce(cognition,0) AS cognition
    FROM calendar LEFT JOIN counts USING(day) ORDER BY day`);
  const weeks = [];
  for (const day of rows) {
    if (weeks.at(-1)?.date !== day.week) {
      weeks.push({ date: day.week, information: 0, tool: 0, knowledge: 0, cognition: 0 });
    }
    const week = weeks.at(-1);
    week.end = day.date;
    for (const bucket of ['information', 'tool', 'knowledge', 'cognition']) week[bucket] += day[bucket];
  }
  return { days: rows.slice(-7), weeks };
}

export function splitText(text, maximumCharacters = 1200, overlap = 120) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + maximumCharacters, text.length);
    const content = text.slice(start, end).trim();
    if (content) chunks.push({ content, start, end });
    if (end === text.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

function typeCodeFor(record) {
  const typeCodes = {
    codex_conversation: 'DT-SRC-CODEX-CONVERSATION',
    codex_task_output: 'DT-SRC-CODEX-TASK-OUTPUT',
    codex_project_file: 'DT-SRC-CODEX-PROJECT-FILE',
    codex_skill: 'DT-SRC-CODEX-SKILL',
    codex_mcp_config: 'DT-SRC-CODEX-MCP-CONFIG',
    codex_project_instruction: 'DT-SRC-CODEX-PROJECT-INSTRUCTION',
    other: 'DT-SRC-OTHER',
  };
  return typeCodes[record.source.source_object_type] || 'DT-SRC-OTHER';
}

function metadataFor(record) {
  return {
    ...(record.edited_in_chat_version === record.asset_version && {library_edit_revision:record.trace_id}),
    asset_type: record.asset_type,
    source: record.source,
    classification: record.classification,
    acl_ref: record.acl_ref,
    derivative: record.derivative || null,
  };
}

async function insertRecord(client, record) {
  const metadata = metadataFor(record);
  const inserted = await client.query(
    `INSERT INTO metadata_main (
       data_id, trace_id, type_code, bucket, source_system, source_object_type,
       title, file_ref, content_hash, current_version, status, sensitivity,
       created_at, ingested_at, updated_at, schema_version, metadata
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
       $13, $14, $15, $16, $17::jsonb
     ) ON CONFLICT (data_id) DO NOTHING RETURNING data_id`,
    [
      record.data_id,
      record.trace_id,
      typeCodeFor(record),
      record.bucket,
      record.source.source_system,
      record.source.source_object_type,
      record.title,
      record.file_ref,
      record.content_hash,
      record.asset_version,
      record.record_status,
      record.classification,
      record.created_at || record.ingested_at,
      record.ingested_at,
      record.updated_at || record.ingested_at,
      record.schema_version,
      JSON.stringify(metadata),
    ],
  );

  if (inserted.rowCount === 0) return false;

  await client.query(
    `INSERT INTO metadata_version (data_id, version, change_type, operator_ref, snapshot, created_at, trace_id)
     VALUES ($1, $2, 'initial_import', 'local_user', $3::jsonb, $4, $5)`,
    [record.data_id, record.asset_version, JSON.stringify(metadata), record.ingested_at, record.trace_id],
  );

  for (const relation of record.source.related_sessions || []) {
    await client.query(
      `INSERT INTO metadata_ref (
         ref_id, from_data_id, from_version, to_data_id, target_ref,
         relation_type, source_locator, created_at, trace_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (ref_id) DO NOTHING`,
      [
        `ref_${createHash('sha256').update(`${record.data_id}:${record.asset_version}:${relation.data_id}`).digest('hex').slice(0, 32)}`,
        record.data_id,
        record.asset_version,
        relation.data_id,
        null,
        relation.relation_type || 'codex_session_produced_file',
        record.source.source_uri || null,
        record.ingested_at,
        record.trace_id,
      ],
    );
  }

  await client.query(
    `INSERT INTO information_assets (
       data_id, version, source_id, permission_ref, media_type, byte_size,
       extraction_status, extracted_text, source_created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      record.data_id,
      record.asset_version,
      record.source.source_id,
      record.source.permission_ref,
      record.media_type,
      record.byte_size,
      record.extraction_status,
      record.extracted_text,
      record.source.source_created_at || null,
    ],
  );

  if (record.extraction_status === 'ready') {
    const chunks = splitText(record.extracted_text);
    for (const [chunkNumber, chunk] of chunks.entries()) {
      await client.query(
        `INSERT INTO search_chunks (
           chunk_id, data_id, version, collection_code, chunk_number,
           search_text, source_locator, created_at
         ) VALUES ($1, $2, $3, 'information', $4, $5, $6, $7)`,
        [
          `${record.data_id}_v${record.asset_version}_${chunkNumber}`,
          record.data_id,
          record.asset_version,
          chunkNumber,
           `${record.title}\n${chunk.content}`,
          `character_range:${chunk.start}-${chunk.end}`,
          record.ingested_at,
        ],
      );
    }
  }

  await client.query(
    `INSERT INTO audit_events (
       event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data, occurred_at
     ) VALUES ($1, 'codex_file_imported', $2, $3, 'local_user', 'user_selected_codex_file_import',
               'stored_in_information_library', $4::jsonb, $5)`,
    [
      `audit_${record.source.source_id}`,
      record.data_id,
      record.trace_id,
      JSON.stringify({ source_id: record.source.source_id, content_hash: record.content_hash }),
      record.ingested_at,
    ],
  );
  return true;
}

let embeddingBackfillRunning = false;
const pendingEmbeddingDataIds = new Set();

function scheduleEmbeddingBackfill(dataIds) {
  if (!pool || !Array.isArray(dataIds)) return;
  for (const dataId of dataIds) {
    if (typeof dataId === 'string' && dataId.trim()) pendingEmbeddingDataIds.add(dataId.trim());
  }
  if (embeddingBackfillRunning) return;
  embeddingBackfillRunning = true;
  void (async () => {
    try {
      while (pendingEmbeddingDataIds.size > 0) {
        const batch = [...pendingEmbeddingDataIds].slice(0, 16);
        batch.forEach((dataId) => pendingEmbeddingDataIds.delete(dataId));
        try {
          await createMissingEmbeddings(batch);
        } catch (error) {
          console.warn(`Embedding backfill deferred for ${batch.length} record(s): ${error.message}`);
        }
      }
    } finally {
      embeddingBackfillRunning = false;
    }
  })();
}

async function createMissingEmbeddings(dataIds) {
  if (dataIds.length === 0) return;
  const missing = await pool.query(
    `SELECT chunk_id, search_text
       FROM search_chunks
     WHERE data_id = ANY($1::text[]) AND embedding IS NULL
       AND version = (SELECT current_version FROM metadata_main WHERE data_id = search_chunks.data_id)
      ORDER BY data_id, chunk_number`,
    [dataIds],
  );

  const batchSize = 16;
  for (let start = 0; start < missing.rows.length; start += batchSize) {
    const batch = missing.rows.slice(start, start + batchSize);
    const embeddings = await embedTexts(batch.map((row) => row.search_text));
    for (const [index, row] of batch.entries()) {
      await pool.query(
        `UPDATE search_chunks
            SET embedding = $2::vector, embedding_model = $3
          WHERE chunk_id = $1 AND embedding IS NULL`,
        [row.chunk_id, vectorParameter(embeddings[index]), embeddingModel],
      );
    }
  }
}

async function insertUpdatedCodexSession(client, record, { restoreDeleted = false } = {}) {
  const metadata = metadataFor(record);
  const isChatEdit = record.edited_in_chat_version === record.asset_version;
  await client.query(
    `UPDATE metadata_main
        SET trace_id = $2, type_code = $3, source_object_type = $4, title = $5,
            file_ref = $6, content_hash = $7, current_version = $8,
            status = CASE
              WHEN metadata_main.status = 'transit' THEN 'transit'
              WHEN metadata_main.status = 'deleted' AND NOT $14::boolean THEN 'deleted'
              ELSE $9 END,
            sensitivity = $10, updated_at = $11, schema_version = $12,
            metadata = CASE WHEN metadata_main.status = 'transit'
                  OR (metadata_main.status = 'deleted' AND NOT $14::boolean)
              THEN metadata_main.metadata || $13::jsonb
              ELSE $13::jsonb END
      WHERE data_id = $1`,
    [
      record.data_id,
      record.trace_id,
      typeCodeFor(record),
      record.source.source_object_type,
      record.title,
      record.file_ref,
      record.content_hash,
      record.asset_version,
      record.record_status,
      record.classification,
      record.updated_at || record.ingested_at,
      record.schema_version,
      JSON.stringify(metadata),
      restoreDeleted,
    ],
  );

  await client.query(
    `INSERT INTO metadata_version (data_id, version, change_type, operator_ref, snapshot, created_at, trace_id)
     VALUES ($1, $2, $6, $7, $3::jsonb, $4, $5)
     ON CONFLICT (data_id, version) DO NOTHING`,
    [record.data_id, record.asset_version, JSON.stringify(metadata), record.updated_at || record.ingested_at, record.trace_id,
      isChatEdit ? 'information_edited' : 'codex_session_updated', isChatEdit ? 'think_agent' : 'local_user'],
  );

  for (const relation of record.source.related_sessions || []) {
    await client.query(
      `INSERT INTO metadata_ref (
         ref_id, from_data_id, from_version, to_data_id, target_ref,
         relation_type, source_locator, created_at, trace_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (ref_id) DO NOTHING`,
      [
        `ref_${createHash('sha256').update(`${record.data_id}:${record.asset_version}:${relation.data_id}`).digest('hex').slice(0, 32)}`,
        record.data_id,
        record.asset_version,
        relation.data_id,
        null,
        relation.relation_type || 'codex_session_produced_file',
        record.source.source_uri || null,
        record.ingested_at,
        record.trace_id,
      ],
    );
  }

  await client.query(
    `INSERT INTO information_assets (
       data_id, version, source_id, permission_ref, media_type, byte_size,
       extraction_status, extracted_text, source_created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (data_id, version) DO UPDATE SET
       source_id = EXCLUDED.source_id,
       permission_ref = EXCLUDED.permission_ref,
       media_type = EXCLUDED.media_type,
       byte_size = EXCLUDED.byte_size,
       extraction_status = EXCLUDED.extraction_status,
       extracted_text = EXCLUDED.extracted_text,
       source_created_at = EXCLUDED.source_created_at`,
    [
      record.data_id,
      record.asset_version,
      record.source.source_id,
      record.source.permission_ref,
      record.media_type,
      record.byte_size,
      record.extraction_status,
      record.extracted_text,
      record.source.source_created_at || null,
    ],
  );

  const chunks = record.extraction_status === 'ready' ? splitText(record.extracted_text) : [];
  for (const [chunkNumber, chunk] of chunks.entries()) {
    await client.query(
      `INSERT INTO search_chunks (
         chunk_id, data_id, version, collection_code, chunk_number,
         search_text, source_locator, created_at
       ) VALUES ($1, $2, $3, 'information', $4, $5, $6, $7)
       ON CONFLICT (data_id, version, chunk_number) DO NOTHING`,
      [
        `${record.data_id}_v${record.asset_version}_${chunkNumber}`,
        record.data_id,
        record.asset_version,
        chunkNumber,
        `${record.title}\n${chunk.content}`,
        `character_range:${chunk.start}-${chunk.end}`,
        record.ingested_at,
      ],
    );
  }

  await client.query(
    `INSERT INTO audit_events (
       event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data, occurred_at
     ) VALUES ($1, $6, $2, $3, $7, $8,
               'updated_in_information_library', $4::jsonb, $5)`,
    [
      `audit_${randomUUID()}`,
      record.data_id,
      record.trace_id,
      JSON.stringify({ source_id: record.source.source_id, content_hash: record.content_hash }),
      record.updated_at || record.ingested_at,
      isChatEdit ? 'information_edited' : 'codex_session_updated',
      isChatEdit ? 'think_agent' : 'local_user',
      isChatEdit ? 'edit_information_record' : 'automatic_codex_session_collection',
    ],
  );
}

function legacyAttachmentTitle(title) {
  return /^\s*#?\s*(?:Files mentioned by (?:the )?user|Browser comments)\s*:/i.test(String(title || ''));
}

async function refreshLegacyCodexTitle(client, record, existing, expectedTitle = existing.title) {
  const currentParserVersion = Number(existing.metadata?.source?.title_parser_version || 0);
  const incomingParserVersion = Number(record.source?.title_parser_version || 0);
  if (existing.title !== expectedTitle || existing.title === record.title
      || !legacyAttachmentTitle(existing.title) || incomingParserVersion <= currentParserVersion) return false;

  const updated = await client.query(
    `UPDATE metadata_main
        SET title = $2,
            metadata = jsonb_set(metadata, '{source,title_parser_version}', to_jsonb($3::integer), true),
            updated_at = now()
      WHERE data_id = $1 AND current_version = $4 AND title = $5
      RETURNING data_id`,
    [record.data_id, record.title, incomingParserVersion, record.asset_version, expectedTitle],
  );
  if (!updated.rowCount) return false;
  await client.query(
    `INSERT INTO audit_events (
       event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
     ) VALUES ($1, 'codex_session_title_refreshed', $2, $3, 'local_user', 'refresh_codex_session_title',
               'updated_in_information_library', $4::jsonb)`,
    [`audit_${randomUUID()}`, record.data_id, record.trace_id,
      JSON.stringify({ previous_title: expectedTitle, title: record.title })],
  );
  return true;
}

async function upsertCodexSession(client, record, { restoreDeleted = false } = {}) {
  const existing = await client.query(
    'SELECT current_version, title, metadata, status FROM metadata_main WHERE data_id = $1 FOR UPDATE',
    [record.data_id],
  );
  if (existing.rowCount === 0) return insertRecord(client, record);
  const current = existing.rows[0];
  if (Number(current.current_version) >= record.asset_version) {
    if (Number(current.current_version) === record.asset_version) {
      await refreshLegacyCodexTitle(client, record, current);
    }
    return false;
  }
  await insertUpdatedCodexSession(client, record, { restoreDeleted: restoreDeleted && current.status === 'deleted' });
  return true;
}

export async function updateCodexSessionDisplayTitle(record, previousTitle) {
  if (!pool) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT current_version, title, metadata FROM metadata_main
        WHERE data_id = $1 AND source_object_type = 'codex_conversation' FOR UPDATE`,
      [record.data_id],
    );
    if (!existing.rowCount || Number(existing.rows[0].current_version) !== record.asset_version) {
      await client.query('ROLLBACK');
      return false;
    }
    const changed = await refreshLegacyCodexTitle(client, record, existing.rows[0], previousTitle);
    await client.query('COMMIT');
    return changed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function pingDatabase() {
  if (!pool) return 'not_configured';
  try {
    await ensureDeletionSchema();
    await pool.query('SELECT 1');
    return 'ready';
  } catch {
    return 'unavailable';
  }
}

export async function saveRecordToDatabase(record) {
  if (!pool) return false;
  const client = await pool.connect();
  let inserted;
  try {
    await client.query('BEGIN');
    inserted = await insertRecord(client, record);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  try {
    await createMissingEmbeddings([record.data_id]);
  } catch (error) {
    console.warn(`Embedding generation deferred for ${record.data_id}: ${error.message}`);
  }
  return inserted;
}

export async function getCodexRecordLibraryState(dataId) {
  if (!pool) return { configured: false, status: null, current_version: null, content_hash: null };
  const { rows: [record] } = await pool.query(
    "SELECT status, current_version, content_hash FROM metadata_main WHERE data_id = $1 AND bucket = 'information'",
    [dataId],
  );
  return {
    configured: true,
    status: record?.status || null,
    current_version: record ? Number(record.current_version) : null,
    content_hash: record?.content_hash || null,
  };
}

export async function saveCodexSessionToDatabase(record, { restoreDeleted = false } = {}) {
  if (!pool) return false;
  const client = await pool.connect();
  let changed;
  try {
    await client.query('BEGIN');
    changed = await upsertCodexSession(client, record, { restoreDeleted });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (changed) scheduleEmbeddingBackfill([record.data_id]);
  return changed;
}

export async function saveInformationEdit(record, prepareDerivative, persistSidecar) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows:[current] } = await db.query(
      "SELECT current_version,status FROM metadata_main WHERE data_id=$1 AND bucket='information' FOR UPDATE", [record.data_id]);
    if (!current || ['transit','deleted'].includes(current.status) || current.current_version !== record.asset_version - 1)
      throw new Error('资料已变更或移入中转区，请重新读取后再修改。');
    await prepareDerivative();
    await insertUpdatedCodexSession(db,record);
    // The versioned sidecar can replay this revision if the process stops before COMMIT.
    await persistSidecar();
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}

export async function syncSidecarRecords(records) {
  if (!pool || records.length === 0) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const record of records) {
      if (record.edited_in_chat_version === record.asset_version || record.source?.ingestion_mode === 'automatic_codex_session_sync') {
        await upsertCodexSession(client, record);
      } else {
        await insertRecord(client, record);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  scheduleEmbeddingBackfill(records.map((record) => record.data_id));
}

export async function listDatabaseRecords({ query = '', kind = 'all', dataIds, sourceObjectId } = {}) {
  if (!pool) return null;
  const parameters = [];
  const filters = ["m.status NOT IN ('transit','deleted')"];
  if (dataIds) {
    parameters.push(dataIds);
    filters.push(`m.data_id = ANY($${parameters.length}::text[])`);
  }
  if (sourceObjectId) {
    parameters.push(sourceObjectId);
    filters.push(`m.metadata->'source'->>'source_object_id' = $${parameters.length}`);
  }
  if (kind !== 'all') {
    parameters.push(kind);
    filters.push(`m.source_object_type = $${parameters.length}`);
  }
  if (query) {
    // Search literal file and project names, including Windows path separators.
    const literal = query.replace(/[\\%_]/g, '\\$&');
    parameters.push(`%${literal}%`);
    filters.push(`(m.title ILIKE $${parameters.length} OR i.extracted_text ILIKE $${parameters.length}
      OR (m.source_object_type = 'codex_conversation' AND (
        m.metadata->'source'->>'workspace_id' ILIKE $${parameters.length}
        OR m.metadata->'source'->>'source_object_id' ILIKE $${parameters.length})))`);
  }
  const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT m.data_id, m.xmin::text AS row_revision, m.trace_id, m.bucket, m.source_object_type,
            m.title, m.file_ref, m.content_hash, m.current_version,
            m.status AS record_status, m.sensitivity, m.ingested_at,
            m.schema_version, m.metadata, i.source_id, i.permission_ref,
            i.media_type, i.byte_size, i.extraction_status, i.extracted_text
       FROM metadata_main m
       JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
       ${whereClause}
       ORDER BY m.ingested_at DESC`,
    parameters,
  );

  return result.rows.map((row) => ({
    data_id: row.data_id,
    row_revision: row.row_revision,
    asset_version: row.current_version,
    bucket: row.bucket,
    asset_type: row.metadata.asset_type,
    title: row.title,
    source: row.metadata.source,
    media_type: row.media_type,
    file_ref: row.file_ref,
    content_hash: row.content_hash,
    byte_size: Number(row.byte_size),
    classification: row.sensitivity,
    acl_ref: row.metadata.acl_ref,
    record_status: row.record_status,
    extraction_status: row.extraction_status,
    derivative: row.metadata.derivative || null,
    extracted_text: row.extracted_text,
    ingested_at: row.ingested_at.toISOString(),
    trace_id: row.trace_id,
    schema_version: row.schema_version,
  }));
}

const cognitionSourceVisible = `NOT EXISTS (
            SELECT 1 FROM metadata_ref ref
            LEFT JOIN metadata_main src ON src.data_id=ref.to_data_id
            LEFT JOIN information_assets a ON a.data_id=ref.to_data_id AND a.version=ref.to_version
            WHERE ref.from_data_id=c.data_id AND ref.from_version=c.version AND ref.relation_type='derived_from'
              AND (src.status IS DISTINCT FROM 'ready' OR src.metadata->>'acl_ref' IS DISTINCT FROM 'local_user_only'
                OR a.permission_ref IS NULL OR a.permission_ref NOT IN ('user_selected_file','approved_workspace_collection','automatic_codex_session_collection'))
          )`;

export const libraryBuckets = {
    knowledge: {
      status: "k.data_id IS NOT NULL AND m.status = 'published'",
      content: 'k.summary',
      detail: `jsonb_build_object(
        'entry_type', k.knowledge_type,
        'domain', k.domain,
        'content', k.content,
        'scope', k.scope,
        'limitations', k.limitations,
        'conflict_status', k.conflict_status
      )`,
      join: 'LEFT JOIN knowledge_entries k ON k.data_id = m.data_id AND k.version = m.current_version',
    },
    cognition: {
      status: `c.data_id IS NOT NULL AND c.proposal_status = 'confirmed' AND ${cognitionSourceVisible}`,
      content: 'c.claim',
      detail: `jsonb_build_object(
        'entry_type', c.cognition_type,
        'context', c.context,
        'trigger_conditions', c.trigger_conditions,
        'exceptions', c.exceptions,
        'confidence', c.confidence,
        'evidence_refs', c.evidence_refs,
        'subject', m.metadata->'cognition'->>'subject_id',
        'operationalization', m.metadata->'cognition'->>'operationalization',
        'decision_effect', m.metadata->'cognition'->>'decision_effect',
        'inference_basis', m.metadata->'cognition'->>'inference_basis',
        'known_limitations', m.metadata->'cognition'->'known_limitations'
      )`,
      join: 'LEFT JOIN cognition_entries c ON c.data_id = m.data_id AND c.version = m.current_version',
    },
    tool: {
      status: 't.data_id IS NOT NULL',
      content: `concat_ws(' ', m.title, t.component_type, t.publisher,
        t.capabilities::text, t.dependencies::text, t.side_effect_class)`,
      detail: `jsonb_build_object(
        'entry_type', t.component_type,
        'publisher', t.publisher,
        'capabilities', t.capabilities,
        'dependencies', t.dependencies,
        'side_effect_class', t.side_effect_class,
        'release_status', t.release_status,
        'validation_refs', t.validation_refs,
        'analysis_rationale', m.metadata->'analysis'->>'rationale',
        'source_evidence', m.metadata->'source'->'evidence'
      )`,
      join: 'LEFT JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version',
    },
};

export async function listLibraryEntries({ bucket, query = '' } = {}) {
  if (!pool) return null;
  const bucketConfig = libraryBuckets[bucket];
  if (!bucketConfig) throw new Error('选择的资料库类型无效。');

  const parameters = [bucket];
  let queryClause = '';
  if (query.trim()) {
    parameters.push(`%${query.trim()}%`);
    queryClause = `AND (m.title ILIKE $2 OR ${bucketConfig.content} ILIKE $2 OR ${bucketConfig.detail}::text ILIKE $2)`;
  }
  const result = await pool.query(
    `SELECT m.data_id, m.xmin::text AS row_revision, m.trace_id, m.title, m.current_version,
            m.status AS record_status, m.sensitivity, m.ingested_at,
            m.metadata, ${bucketConfig.content} AS search_text,
            ${bucketConfig.detail} AS details
       FROM metadata_main m
       ${bucketConfig.join}
      WHERE m.bucket = $1 AND m.status NOT IN ('transit','deleted') AND ${bucketConfig.status} ${queryClause}
      ORDER BY m.updated_at DESC, m.title ASC, m.data_id`,
    parameters,
  );

  return result.rows.map((row) => ({
    data_id: row.data_id,
    trace_id: row.trace_id,
    bucket,
    title: row.title,
    row_revision: row.row_revision,
    asset_version: row.current_version,
    record_status: row.record_status,
    classification: row.sensitivity,
    ingested_at: row.ingested_at.toISOString(),
    source: row.metadata.source || { source_system: 'ai_brain' },
    preview: bucket === 'tool'
      ? [
        row.details.capabilities?.length ? `能力：${row.details.capabilities.join('、')}` : '',
        row.details.dependencies?.length ? `依赖：${row.details.dependencies.join('、')}` : '',
        row.details.side_effect_class && row.details.side_effect_class !== 'unknown'
          ? `影响范围：${row.details.side_effect_class}` : '',
      ].filter(Boolean).join(' · ') || '暂无工具说明。'
      : row.search_text || row.metadata.description || '暂无摘要，打开条目可查看结构化信息。',
    details: row.details,
    ...(bucket !== 'tool' && {
      editable_fields: entryFields(bucket, row.details),
      edit_revision: row.metadata.library_edit_revision ?? null,
    }),
  }));
}

export const recapSourceFilter = `m.bucket='information' AND m.status='ready'
  AND m.metadata->>'acl_ref'='local_user_only'
  AND i.permission_ref IN ('user_selected_file','approved_workspace_collection','automatic_codex_session_collection')
  AND m.source_object_type<>'codex_system_storage_copy'
  AND coalesce(m.metadata->'source'->>'analysis_disposition','')<>'skip_dependency'
  AND i.extraction_status='ready' AND length(i.extracted_text)>0`;

export async function findRecapSources(theme, terms, limit = 24) {
  if (!pool) return [];
  const [queryEmbedding] = await embedTexts([theme]);
  const result = await pool.query(
    `WITH sources AS (
       SELECT m.data_id,m.title,m.current_version AS version
         FROM metadata_main m JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version
        WHERE ${recapSourceFilter}
     ), hits AS (
       SELECT m.data_id,m.title,m.version,s.search_text,s.source_locator,
              1-(s.embedding <=> $1::vector) AS similarity, coalesce(tags.names,'{}') AS tags,
              EXISTS (SELECT 1 FROM unnest($3::text[]) AS term
                      WHERE strpos(lower(m.title || E'\n' || s.search_text),lower(term))>0) AS keyword
         FROM search_chunks s JOIN sources m ON m.data_id=s.data_id AND m.version=s.version
         LEFT JOIN LATERAL (
           SELECT array_agg(t.tag ORDER BY t.tag) AS names FROM information_association_tags t
           WHERE t.data_id=m.data_id AND t.version=m.version
             AND (strpos(lower($4),lower(t.tag))>0 OR EXISTS (
               SELECT 1 FROM unnest($3::text[]) AS term
               WHERE strpos(lower(t.tag),lower(term))>0 OR strpos(lower(term),lower(t.tag))>0))
         ) tags ON true
        WHERE s.collection_code='information'
     ), scored AS (
       SELECT *, coalesce(similarity,0) + 0.08*least(cardinality(tags),3) + CASE WHEN keyword THEN 0.10 ELSE 0 END AS score
         FROM hits WHERE similarity>=0.43 OR keyword OR cardinality(tags)>0
     ), ranked AS (
       SELECT *,row_number() OVER (PARTITION BY data_id ORDER BY score DESC,source_locator) AS passage_rank FROM scored
     ), direct AS (
       SELECT *,null::text AS related_title FROM ranked WHERE passage_rank=1
        ORDER BY score DESC,data_id LIMIT greatest(2,$2::int-4)
     ), linked AS (
       SELECT DISTINCT ON (m.data_id) m.*,s.search_text,s.source_locator,null::float8 AS similarity,
              '{}'::text[] AS tags,false AS keyword,-1::float8 AS score,0::bigint AS passage_rank,d.title AS related_title
         FROM direct d JOIN metadata_ref r ON d.data_id IN (r.from_data_id,r.to_data_id)
         JOIN sources m ON m.data_id=CASE WHEN r.from_data_id=d.data_id THEN r.to_data_id ELSE r.from_data_id END
         JOIN LATERAL (
           SELECT search_text,source_locator FROM search_chunks s
            WHERE s.data_id=m.data_id AND s.version=m.version AND s.collection_code='information'
            ORDER BY s.embedding <=> $1::vector NULLS LAST,s.chunk_number LIMIT 1
         ) s ON true
        WHERE (r.from_data_id=d.data_id AND r.from_version=d.version AND coalesce(r.to_version,m.version)=m.version
               OR r.to_data_id=d.data_id AND r.from_version=m.version AND coalesce(r.to_version,d.version)=d.version)
          AND NOT EXISTS (SELECT 1 FROM direct x WHERE x.data_id=m.data_id)
        ORDER BY m.data_id,d.score DESC,d.data_id
     ), combined AS (
       SELECT * FROM direct UNION ALL SELECT * FROM (SELECT * FROM linked LIMIT 4) AS linked_sample
     )
     SELECT data_id,title,version,left(search_text,420) AS preview,source_locator,similarity,tags,keyword,related_title
       FROM combined ORDER BY score DESC,data_id LIMIT $2`,
    [vectorParameter(queryEmbedding), limit, terms, theme],
  );
  return result.rows.map(row => ({
    ...row,
    similarity: row.similarity === null ? null : Number(row.similarity),
    association_reason: [row.tags.length && '匹配标签：' + row.tags.join('、'),
      row.keyword && '关键词命中', row.similarity >= 0.43 && '语义相近',
      row.related_title && '关联来源：' + row.related_title].filter(Boolean).join(' · '),
  }));
}

export function validateLibraryRelationInput(body) {
  const subjectDataId = typeof body?.subject_data_id === 'string' ? body.subject_data_id.trim() : '';
  const objectDataId = typeof body?.object_data_id === 'string' ? body.object_data_id.trim() : '';
  const relationType = typeof body?.relation_type === 'string' ? body.relation_type.trim() : '';
  const evidenceText = typeof body?.evidence_text === 'string' ? body.evidence_text.trim() : '';
  const evidenceDataId = typeof body?.evidence_data_id === 'string' ? body.evidence_data_id.trim() : '';
  const sourceLocator = typeof body?.source_locator === 'string' ? body.source_locator.trim() : '';
  if (!subjectDataId || subjectDataId.length > 160 || !objectDataId || objectDataId.length > 160
      || subjectDataId === objectDataId || !Object.hasOwn(libraryRelationTypes, relationType)
      || !evidenceText || evidenceText.length > 4000 || evidenceDataId.length > 160 || sourceLocator.length > 1000) {
    throw Object.assign(new Error('请填写两个不同条目、关系类型和不超过 4000 字的关系依据。'), { status: 400 });
  }
  return {
    subject_data_id: subjectDataId,
    object_data_id: objectDataId,
    relation_type: relationType,
    evidence_data_id: evidenceDataId || null,
    evidence_text: evidenceText,
    source_locator: sourceLocator || null,
  };
}

export async function listLibraryRelationSources(limit = 200) {
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });
  await ensureStructuredRelationsSchema();
  const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(500, limit)) : 200;
  const { rows } = await pool.query(
    `SELECT m.data_id,m.title,m.current_version AS version,m.updated_at
       FROM metadata_main m JOIN information_assets i
         ON i.data_id=m.data_id AND i.version=m.current_version
      WHERE m.bucket='information' AND m.status='ready' AND i.extraction_status='ready'
        AND length(i.extracted_text)>0
      ORDER BY m.updated_at DESC,m.data_id LIMIT $1`,
    [safeLimit],
  );
  return rows;
}
export async function createLibraryRelation(bucket, body, actor = 'local_user') {
  if (!libraryBuckets[bucket]) throw Object.assign(new Error('选择的资料库类型无效。'), { status: 400 });
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });
  await ensureStructuredRelationsSchema();
  const input = validateLibraryRelationInput(body);
  const client = await pool.connect();
  const relationId = 'rel_' + randomUUID();
  try {
    await client.query('BEGIN');
    const ids = [input.subject_data_id, input.object_data_id, ...(input.evidence_data_id ? [input.evidence_data_id] : [])];
    const { rows } = await client.query(
      `SELECT data_id,bucket,current_version,status,trace_id
         FROM metadata_main WHERE data_id=ANY($1::text[]) FOR SHARE`, [ids]);
    const records = new Map(rows.map(row => [row.data_id, row]));
    const subject = records.get(input.subject_data_id);
    const target = records.get(input.object_data_id);
    const evidence = input.evidence_data_id ? records.get(input.evidence_data_id) : null;
    const visibleStatuses = new Set(['ready','published','confirmed','candidate']);
    if (!subject || subject.bucket !== bucket || !visibleStatuses.has(subject.status)
        || !target || !visibleStatuses.has(target.status)
        || (input.evidence_data_id && (!evidence || evidence.bucket !== 'information' || !visibleStatuses.has(evidence.status)))) {
      throw Object.assign(new Error('关系中的条目或来源已变化，请刷新图谱后重试。'), { status: 409 });
    }
    const { rows: [relation] } = await client.query(
      `INSERT INTO library_relations (
         relation_id,subject_data_id,subject_version,relation_type,object_data_id,object_version,
         evidence_data_id,evidence_version,evidence_text,source_locator,origin,confidence,
         review_status,created_by,reviewed_by,reviewed_at,review_note
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual',1,'confirmed',$11,$11,now(),'由用户在数据图谱中手动建立')
       RETURNING *`,
      [relationId,input.subject_data_id,subject.current_version,input.relation_type,input.object_data_id,target.current_version,
        input.evidence_data_id,evidence?.current_version ?? null,input.evidence_text,input.source_locator,actor]);
    await client.query(
      `INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data)
       VALUES($1,'library_relation_created',$2,$3,$4,'create_structured_library_relation','confirmed',$5::jsonb)`,
      ['audit_' + randomUUID(),subject.data_id,subject.trace_id,actor,JSON.stringify({
        relation_id:relationId,object_data_id:target.data_id,relation_type:input.relation_type,
        evidence_data_id:evidence?.data_id ?? null,evidence_text:input.evidence_text,source_locator:input.source_locator,
      })]);
    await client.query('COMMIT');
    return relation;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
export async function updateLibraryRelation(bucket, relationId, body, actor = 'local_user') {
  if (!libraryBuckets[bucket]) throw Object.assign(new Error('选择的资料库类型无效。'), { status: 400 });
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });
  await ensureStructuredRelationsSchema();
  if (typeof relationId !== 'string' || relationId.length > 200 || typeof body?.updated_at !== 'string'
      || !Number.isFinite(Date.parse(body.updated_at))) {
    throw Object.assign(new Error('关系记录已变化，请刷新图谱后重试。'), { status: 409 });
  }
  const action = body.action;
  if (!['edit','confirm','dispute','reject'].includes(action)) {
    throw Object.assign(new Error('请选择有效的关系操作。'), { status: 400 });
  }
  const reviewNote = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reviewNote.length > 2000) throw Object.assign(new Error('审核说明不能超过 2000 字。'), { status: 400 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [current] } = await client.query(
      `SELECT r.*,m.bucket AS subject_bucket,m.status AS subject_status,m.trace_id AS subject_trace_id,
              target.status AS object_status
         FROM library_relations r
         JOIN metadata_main m ON m.data_id=r.subject_data_id
         JOIN metadata_main target ON target.data_id=r.object_data_id
        WHERE r.relation_id=$1 FOR UPDATE OF r`, [relationId]);
    if (!current || current.subject_bucket !== bucket) {
      throw Object.assign(new Error('这条关系已不存在或不属于当前资料库。'), { status: 404 });
    }
    const visibleStatuses = new Set(['ready','published','confirmed','candidate']);
    if (!visibleStatuses.has(current.subject_status) || !visibleStatuses.has(current.object_status)) {
      throw Object.assign(new Error('关系主体或对象已不在可编辑状态，请刷新图谱后重试。'), { status: 409 });
    }
    if (new Date(current.updated_at).getTime() !== Date.parse(body.updated_at)) {
      throw Object.assign(new Error('这条关系已被其他操作更新，请刷新后重试。'), { status: 409 });
    }
    let updated;
    if (action === 'edit') {
      const input = validateLibraryRelationInput({
        subject_data_id:current.subject_data_id,
        object_data_id:body.object_data_id ?? current.object_data_id,
        relation_type:body.relation_type,
        evidence_data_id:Object.hasOwn(body, 'evidence_data_id') ? body.evidence_data_id : current.evidence_data_id,
        evidence_text:body.evidence_text,
        source_locator:Object.hasOwn(body, 'source_locator') ? body.source_locator : (current.source_locator || ''),
      });
      const ids = [input.object_data_id, ...(input.evidence_data_id ? [input.evidence_data_id] : [])];
      const { rows } = await client.query(
        `SELECT data_id,bucket,current_version,status FROM metadata_main
          WHERE data_id=ANY($1::text[]) FOR SHARE`, [ids]);
      const records = new Map(rows.map(row => [row.data_id,row]));
      const target = records.get(input.object_data_id);
      const evidence = input.evidence_data_id ? records.get(input.evidence_data_id) : null;
      if (!target || !visibleStatuses.has(target.status)
          || (input.evidence_data_id && (!evidence || evidence.bucket !== 'information' || !visibleStatuses.has(evidence.status)))) {
        throw Object.assign(new Error('关系目标或来源资料已变化，请刷新后重试。'), { status: 409 });
      }
      const { rows: [row] } = await client.query(
        `UPDATE library_relations SET object_data_id=$2,object_version=$3,relation_type=$4,
           evidence_data_id=$5,evidence_version=$6,evidence_text=$7,source_locator=$8,updated_at=now()
         WHERE relation_id=$1 RETURNING *`,
        [relationId,input.object_data_id,target.current_version,input.relation_type,input.evidence_data_id,
          evidence?.current_version ?? null,input.evidence_text,input.source_locator]);
      updated = row;
    } else {
      const reviewAllowed = {
        confirm: ['candidate','disputed'],
        dispute: ['candidate','confirmed'],
        reject: ['candidate','confirmed','disputed'],
      }[action];
      if (!reviewAllowed.includes(current.review_status)) {
        throw Object.assign(new Error('当前关系状态不支持这项审核操作。'), { status: 409 });
      }
      const status = {confirm:'confirmed',dispute:'disputed',reject:'rejected'}[action];
      const note = reviewNote || ({confirm:'人工确认关系',dispute:'人工标记为有争议',reject:'人工拒绝关系'}[action]);
      const { rows: [row] } = await client.query(
        `UPDATE library_relations SET review_status=$2,review_note=$3,reviewed_by=$4,
           reviewed_at=now(),updated_at=now() WHERE relation_id=$1 RETURNING *`,
        [relationId,status,note,actor]);
      updated = row;
    }
    await client.query(
      `INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data)
       VALUES($1,'library_relation_updated',$2,$3,$4,'review_structured_library_relation',$5,$6::jsonb)`,
      ['audit_' + randomUUID(),current.subject_data_id,current.subject_trace_id,actor,
        action === 'edit' ? 'edited' : updated.review_status,
        JSON.stringify({relation_id:relationId,action,before:current,after:updated,reason:reviewNote})]);
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
export async function libraryGraph(bucket, offset = 0, focus = null) {
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'),{status:503});
  const config = libraryBuckets[bucket];
  if (!config) throw new Error('选择的资料库类型无效。');
  await ensureStructuredRelationsSchema();
  const nodesResult = await pool.query(
    `SELECT m.data_id,m.title,m.current_version AS version,m.bucket,
            left(coalesce(${config.content},''),260) AS summary,
            coalesce((${config.detail})->>'domain',(${config.detail})->'context'->>'domain',
              (${config.detail})->>'entry_type','') AS group_name, count(*) OVER()::int AS total
       FROM metadata_main m ${config.join}
      WHERE m.bucket=$1 AND m.status NOT IN ('transit','deleted') AND ${config.status}
      ORDER BY m.updated_at DESC,m.data_id LIMIT 72 OFFSET $2`,
    [bucket, offset],
  );
  const nodes = nodesResult.rows;
  if (!nodes.length) return {nodes,edges:[],total:0,relation_types:libraryRelationTypes};
  const scopeIds = focus ? [focus] : nodes.map(node => node.data_id);
  const explicitResult = await pool.query(
    `SELECT DISTINCT r.from_data_id,r.to_data_id,r.relation_type,a.title AS from_title,b.title AS to_title,
            a.bucket AS from_bucket,b.bucket AS to_bucket
       FROM metadata_ref r JOIN metadata_main a ON a.data_id=r.from_data_id
       JOIN metadata_main b ON b.data_id=r.to_data_id
      WHERE (a.data_id=ANY($1::text[]) OR b.data_id=ANY($1::text[]))
        AND a.status IN ('ready','published','confirmed','candidate') AND b.status IN ('ready','published','confirmed','candidate')
        AND r.from_version=a.current_version AND coalesce(r.to_version,b.current_version)=b.current_version
      ORDER BY r.from_data_id,r.to_data_id,r.relation_type LIMIT 360`,
    [scopeIds],
  );
  const semanticResult = await pool.query(
    `SELECT r.relation_id,r.subject_data_id,r.subject_version,r.relation_type,
            r.object_data_id,r.object_version,r.evidence_data_id,r.evidence_version,
            r.evidence_text,r.source_locator,r.origin,r.confidence,r.review_status,r.review_note,r.updated_at,
            a.title AS subject_title,a.bucket AS subject_bucket,a.current_version AS current_subject_version,
            b.title AS object_title,b.bucket AS object_bucket,b.current_version AS current_object_version,
            e.title AS evidence_title,e.current_version AS current_evidence_version
       FROM library_relations r
       JOIN metadata_main a ON a.data_id=r.subject_data_id
       JOIN metadata_main b ON b.data_id=r.object_data_id
       LEFT JOIN metadata_main e ON e.data_id=r.evidence_data_id
      WHERE (a.data_id=ANY($1::text[]) OR b.data_id=ANY($1::text[]))
        AND a.status NOT IN ('transit','deleted') AND b.status NOT IN ('transit','deleted')
        AND r.validity_status='active'
      ORDER BY CASE r.review_status WHEN 'candidate' THEN 0 WHEN 'disputed' THEN 1 WHEN 'confirmed' THEN 2 ELSE 3 END,
               r.updated_at DESC,r.relation_id LIMIT 360`,
    [scopeIds],
  );
  const inferredResult = await pool.query(
    `WITH vectors AS (
       SELECT DISTINCT ON (m.data_id) m.data_id,s.embedding
         FROM metadata_main m JOIN search_chunks s ON s.data_id=m.data_id AND s.version=m.current_version
        ${config.join}
        WHERE s.collection_code=$1 AND m.bucket=$1 AND s.embedding IS NOT NULL AND m.status NOT IN ('transit','deleted') AND ${config.status}
          AND ($3::text IS NOT NULL OR m.data_id=ANY($2::text[]))
        ORDER BY m.data_id,s.chunk_number
     ), pairs AS (
       SELECT a.data_id AS source_id,b.data_id AS target_id,1-(a.embedding <=> b.embedding) AS score
         FROM vectors a JOIN vectors b ON a.data_id<b.data_id
        WHERE 1-(a.embedding <=> b.embedding)>=0.72 AND ($3::text IS NULL OR $3 IN (a.data_id,b.data_id))
        ORDER BY a.embedding <=> b.embedding LIMIT 200
     ) SELECT p.*,a.title AS source_title,b.title AS target_title
         FROM pairs p JOIN metadata_main a ON a.data_id=p.source_id JOIN metadata_main b ON b.data_id=p.target_id`,
    [bucket, nodes.map(node => node.data_id),focus],
  );
  const visible = new Map(nodes.map(node => [node.data_id,node]));
  const connections = new Map();
  function add(id,title,bucketName) {
    if (!visible.has(id) && !connections.has(id)) connections.set(id,{data_id:id,title,bucket:bucketName});
  }
  const sourceLabels = {derived_from:'溯源原件',codex_session_produced_file:'Codex 会话产出'};
  const edges = [
    ...explicitResult.rows.map(edge => {
      add(edge.from_data_id,edge.from_title,edge.from_bucket);
      add(edge.to_data_id,edge.to_title,edge.to_bucket);
      return {id:'source:'+edge.from_data_id+':'+edge.to_data_id+':'+edge.relation_type,
        source:edge.from_data_id,target:edge.to_data_id,type:'source',
        label:sourceLabels[edge.relation_type] || '来源关联'};
    }),
    ...semanticResult.rows.map(edge => {
      add(edge.subject_data_id,edge.subject_title,edge.subject_bucket);
      add(edge.object_data_id,edge.object_title,edge.object_bucket);
      return {id:edge.relation_id,source:edge.subject_data_id,target:edge.object_data_id,type:'semantic',
        label:libraryRelationTypes[edge.relation_type] || edge.relation_type,review_status:edge.review_status,
        subject_bucket:edge.subject_bucket,object_bucket:edge.object_bucket,
        review_note:edge.review_note,evidence_data_id:edge.evidence_data_id,evidence_title:edge.evidence_title,
        evidence_text:edge.evidence_text,source_locator:edge.source_locator,origin:edge.origin,
        confidence:edge.confidence===null?null:Number(edge.confidence),updated_at:edge.updated_at,
        stale:Boolean(edge.subject_version!==edge.current_subject_version || edge.object_version!==edge.current_object_version
          || (edge.evidence_data_id && edge.evidence_version!==edge.current_evidence_version))};
    }),
    ...inferredResult.rows.map(edge => {
      add(edge.source_id,edge.source_title,bucket);
      add(edge.target_id,edge.target_title,bucket);
      return {id:'similarity:'+edge.source_id+':'+edge.target_id,source:edge.source_id,target:edge.target_id,
        type:'similarity',score:Number(edge.score),label:'内容相似'};
    }),
  ];
  return {nodes,edges,connections:[...connections.values()],total:nodes[0].total,relation_types:libraryRelationTypes};
}
export async function editLibraryEntry(bucket, dataId, body, actor = 'local_user') {
  const config = libraryBuckets[bucket];
  const changes = body?.changes;
  const admin = actor === 'think_agent';
  const fieldsAllowed = admin ? {
    knowledge: ['title','summary','content','domain','scope','limitations'],
    cognition: ['title','claim','domain','scope','limitations','trigger_conditions','exceptions','decision_effect','operationalization'],
    tool: ['title','capabilities','dependencies','publisher','component_type','side_effect_class'],
  }[bucket] : ['knowledge','cognition'].includes(bucket) && ['domain','scope','limitations'];
  const listFields = ['capabilities','dependencies','trigger_conditions','exceptions'];
  if (!fieldsAllowed || !Number.isInteger(body?.version)
      || !(body.revision === null || typeof body.revision === 'string')
      || !changes || typeof changes !== 'object' || Array.isArray(changes)
      || !Object.keys(changes).length || Object.entries(changes).some(([key, value]) =>
        !fieldsAllowed.includes(key) || (listFields.includes(key)
          ? !Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim() || item.includes('\0'))
          : typeof value !== 'string' || value.includes('\0') || (['title','claim','summary'].includes(key) && !value.trim())))) {
    throw Object.assign(new Error('请从条目重新打开编辑，并填写要修改的内容。'), { status: 400 });
  }
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [row] } = await db.query(
      `SELECT m.current_version, m.title, m.trace_id, m.metadata,
              ${config.content} AS summary, ${config.detail} AS details
         FROM metadata_main m ${config.join}
        WHERE m.data_id=$1 AND m.bucket=$2 AND m.status NOT IN ('transit','deleted') AND ${config.status}
        FOR UPDATE OF m`, [dataId, bucket]);
    if (!row) throw Object.assign(new Error('这条资料已移出当前库或暂不可编辑，请刷新列表。'), { status: 404 });
    if (row.current_version !== body.version || (row.metadata.library_edit_revision ?? null) !== body.revision) {
      throw Object.assign(new Error('这条资料已有更新，请重新打开资料库后再修改。'), { status: 409 });
    }
    const before = entryFields(bucket, row.details);
    const patch = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, Array.isArray(value) ? value.map(item=>item.trim()) : value.trim()]));
    const title = patch.title ?? row.title;
    const summary = patch.summary ?? patch.claim ?? row.summary;
    const details = bucket === 'tool' ? { ...row.details } : editedEntryDetails(bucket, row.details, patch);
    const revision = randomUUID();
    const metadata = { ...row.metadata, library_edit_revision: revision };
    if (bucket === 'knowledge') {
      if ('content' in patch) {
        const original = details.content && typeof details.content==='object' && !Array.isArray(details.content) ? details.content : {};
        details.content = {...original,text:patch.content};
      }
      await db.query(
        'UPDATE knowledge_entries SET scope=$3, domain=$4, limitations=$5, summary=$6, content=coalesce($7::jsonb,content) WHERE data_id=$1 AND version=$2',
        [dataId, body.version, JSON.stringify(details.scope), details.domain, JSON.stringify(details.limitations),summary,
          'content' in patch ? JSON.stringify(details.content) : null]);
    } else if (bucket === 'cognition') {
      for (const key of ['trigger_conditions','exceptions','decision_effect','operationalization']) if (key in patch) details[key]=patch[key];
      metadata.cognition = { ...metadata.cognition, name:title, claim:summary, context:details.context, known_limitations:details.known_limitations,
        trigger_conditions:details.trigger_conditions, exceptions:details.exceptions, decision_effect:details.decision_effect, operationalization:details.operationalization };
      await db.query('UPDATE cognition_entries SET context=$3, claim=$4, trigger_conditions=$5, exceptions=$6 WHERE data_id=$1 AND version=$2',
        [dataId, body.version, JSON.stringify(details.context),summary,JSON.stringify(details.trigger_conditions),JSON.stringify(details.exceptions)]);
    } else {
      for (const key of ['publisher','capabilities','dependencies','side_effect_class']) if (key in patch) details[key]=patch[key];
      details.entry_type=patch.component_type ?? details.entry_type;
      await db.query('UPDATE tool_components SET capabilities=$3, dependencies=$4, publisher=$5, component_type=$6, side_effect_class=$7 WHERE data_id=$1 AND version=$2',
        [dataId,body.version,JSON.stringify(details.capabilities),JSON.stringify(details.dependencies),details.publisher,details.entry_type,details.side_effect_class]);
    }
    await db.query('UPDATE metadata_main SET metadata=$2, title=$3, updated_at=now() WHERE data_id=$1', [dataId, metadata, title]);
    await db.query('DELETE FROM search_chunks WHERE data_id=$1 AND version=$2 AND collection_code=$3', [dataId, body.version, bucket]);
    const searchText = bucket === 'tool' ? [title,details.entry_type,details.publisher,...details.capabilities,...details.dependencies,details.side_effect_class].join('\n') : entrySearchText(bucket,title,summary,details);
    const chunks = bucket === 'tool' && details.release_status !== 'released' ? [] : splitText(searchText);
    for (const [index, chunk] of chunks.entries()) {
      await db.query(
        `INSERT INTO search_chunks(chunk_id, data_id, version, collection_code, chunk_number, search_text, source_locator)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [revision + '_' + index, dataId, body.version, bucket, index, chunk.content, 'library_entry:' + dataId]);
    }
    const fields = entryFields(bucket, details);
    await db.query(
      `INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data)
       VALUES($1,'library_fields_edited',$2,$3,$5,'edit_library_fields','saved',$4)`,
      ['audit_' + revision, dataId, row.trace_id, { version: body.version, fields: Object.keys(changes), before:admin ? { title:row.title,summary:row.summary,details:row.details } : before, after:admin ? patch : fields }, actor]);
    await db.query('COMMIT');
    return { details, editable_fields: fields, edit_revision: revision };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function deleteLibraryEntry(bucket, dataId, body, actor = 'think_agent') {
  const config = bucket === 'information'
    ? { join: 'JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version', status: 'true' }
    : libraryBuckets[bucket];
  const title = body?.title;
  if (!config || typeof dataId !== 'string' || !dataId.trim()
      || typeof title !== 'string' || !title.trim() || title.includes('\0')
      || !Number.isInteger(body?.version) || body.version < 1
      || !(body.revision === null || typeof body.revision === 'string')) {
    throw Object.assign(new Error('删除需要正确的资料库、标题、编号、版本和修订号。'), { status: 400 });
  }
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const selectSql = 'SELECT m.title,m.trace_id,m.status,m.current_version,m.metadata FROM metadata_main m '
      + config.join + " WHERE m.data_id=$1 AND m.bucket=$2 AND m.status NOT IN ('transit','deleted') AND "
      + config.status + ' FOR UPDATE OF m';
    const { rows: [row] } = await db.query(selectSql, [dataId, bucket]);
    if (!row) throw Object.assign(new Error('没有找到该库中可删除的这条资料，请刷新目录核对。'), { status: 404 });
    if (row.title !== title || row.current_version !== body.version
        || (row.metadata.library_edit_revision ?? null) !== body.revision) {
      throw Object.assign(new Error('条目标题或版本已变化，请重新读取目录后再操作。'), { status: 409 });
    }

    const deletedAt = new Date().toISOString();
    const metadata = {
      ...row.metadata,
      library_deleted: {
        deleted_at: deletedAt,
        deleted_by: actor,
        original_status: row.status,
        version: row.current_version,
      },
    };
    await db.query("UPDATE metadata_main SET status='deleted',metadata=$2::jsonb,updated_at=$3 WHERE data_id=$1",
      [dataId, JSON.stringify(metadata), deletedAt]);
    await db.query(
      'INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data) '
        + "VALUES($1,'library_entry_deleted',$2,$3,$4,'delete_library_entry','removed_from_library',$5::jsonb)",
      ['audit_' + randomUUID(), dataId, row.trace_id, actor,
        JSON.stringify({ bucket, title: row.title, version: row.current_version, reversible: true })],
    );
    await db.query('COMMIT');
    return { deleted: true, bucket, data_id: dataId, title: row.title, deleted_at: deletedAt, reversible: true };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function restoreDeletedLibraryEntry(bucket, dataId, body, actor = 'think_agent') {
  const config = bucket === 'information'
    ? { join: 'JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version' }
    : libraryBuckets[bucket];
  if (!config || typeof dataId !== 'string' || !dataId.trim()
      || typeof body?.title !== 'string' || !body.title.trim()
      || !Number.isInteger(body.version) || body.version < 1
      || !(body.revision === null || typeof body.revision === 'string')) {
    throw Object.assign(new Error('恢复需要正确的资料库、标题、编号、版本和修订号。'), { status: 400 });
  }
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const selectSql = 'SELECT m.title,m.trace_id,m.current_version,m.metadata FROM metadata_main m '
      + config.join + " WHERE m.data_id=$1 AND m.bucket=$2 AND m.status='deleted' FOR UPDATE OF m";
    const { rows: [row] } = await db.query(selectSql, [dataId, bucket]);
    if (!row?.metadata.library_deleted) throw Object.assign(new Error('没有找到可恢复的已删除条目。'), { status: 404 });
    if (row.title !== body.title || row.current_version !== body.version
        || (row.metadata.library_edit_revision ?? null) !== body.revision) {
      throw Object.assign(new Error('已删除条目的标题或版本已变化，请重新读取目录后再操作。'), { status: 409 });
    }
    const originalStatus = row.metadata.library_deleted.original_status;
    if (typeof originalStatus !== 'string' || originalStatus === 'deleted' || (originalStatus === 'transit' && !row.metadata.transit)) {
      throw Object.assign(new Error('原始入库状态缺失，无法安全恢复。'), { status: 409 });
    }
    const metadata = { ...row.metadata };
    delete metadata.library_deleted;
    await db.query('UPDATE metadata_main SET status=$2,metadata=$3::jsonb,updated_at=now() WHERE data_id=$1',
      [dataId, originalStatus, JSON.stringify(metadata)]);
    await db.query(
      'INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data) '
        + "VALUES($1,'library_entry_restored_after_deletion',$2,$3,$4,'restore_deleted_library_entry','restored',$5::jsonb)",
      ['audit_' + randomUUID(), dataId, row.trace_id, actor,
        JSON.stringify({ bucket, title: row.title, version: row.current_version })],
    );
    await db.query('COMMIT');
    return { restored: true, bucket, data_id: dataId, title: row.title };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function listTransitEntries({ query = '' } = {}) {
  if (!pool) return null;
  const parameters = [];
  let queryClause = '';
  if (query.trim()) {
    parameters.push(`%${query.trim()}%`);
    queryClause = `AND (m.title ILIKE $1 OR coalesce(i.extracted_text, '') ILIKE $1 OR
      coalesce(k.summary, '') ILIKE $1 OR coalesce(c.claim, '') ILIKE $1 OR
      coalesce(t.capabilities::text, '') ILIKE $1)`;
  }
  const result = await pool.query(
    `SELECT m.data_id, m.xmin::text AS row_revision, m.trace_id, m.bucket, m.title, m.file_ref, m.current_version,
            m.status, m.sensitivity, m.ingested_at, m.metadata,
            i.media_type, i.byte_size, i.extraction_status, left(i.extracted_text, 300) AS extracted_text,
            k.summary AS knowledge_summary, c.claim AS cognition_claim,
            t.component_type, t.release_status, t.capabilities, t.dependencies
       FROM metadata_main m
       LEFT JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
       LEFT JOIN knowledge_entries k ON k.data_id = m.data_id AND k.version = m.current_version
       LEFT JOIN cognition_entries c ON c.data_id = m.data_id AND c.version = m.current_version
       LEFT JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version
      WHERE m.status = 'transit' ${queryClause}
      ORDER BY m.updated_at DESC, m.data_id`,
    parameters,
  );
  return result.rows.map((row) => ({
    data_id: row.data_id,
    trace_id: row.trace_id,
    bucket: 'transit',
    original_bucket: row.metadata.transit?.original_bucket || row.bucket,
    moved_at: row.metadata.transit?.moved_at || null,
    title: row.title,
    row_revision: row.row_revision,
    asset_version: row.current_version,
    record_status: row.status,
    classification: row.sensitivity,
    ingested_at: row.ingested_at.toISOString(),
    source: row.metadata.source || { source_system: 'ai_brain' },
    media_type: row.media_type,
    file_ref: row.file_ref || null,
    byte_size: Number(row.byte_size || 0),
    extraction_status: row.extraction_status,
    preview: row.extracted_text?.slice(0, 300) || row.knowledge_summary || row.cognition_claim ||
      (row.capabilities || []).join('、') || '已暂存，原始条目和来源信息均保留。',
    details: { original_bucket: row.metadata.transit?.original_bucket || row.bucket },
  }));
}

export async function mediaQueueEntries() {
  if (!pool) return null;
  const {rows} = await pool.query(`SELECT m.data_id, m.current_version,
      m.xmin::text || ':' || i.xmin::text AS row_revision,
      m.status IN ('transit','deleted') OR i.media_deleted_at IS NOT NULL AS excluded
    FROM metadata_main m JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version
    WHERE m.bucket='information'`);
  return new Map(rows.map(row => [row.data_id, row]));
}

export async function moveEntryToTransit({ dataId, actor = 'local_user' }) {
  if (!pool) return null;
  const client = await pool.connect();
  let entry;
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT m.data_id, m.trace_id, m.bucket, m.status, m.current_version,
              m.metadata, t.release_status AS tool_release_status,
              c.proposal_status AS cognition_proposal_status
         FROM metadata_main m
         LEFT JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version
         LEFT JOIN cognition_entries c ON c.data_id = m.data_id AND c.version = m.current_version
        WHERE m.data_id = $1 AND m.status <> 'deleted'
        FOR UPDATE OF m`,
      [dataId],
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    entry = selected.rows[0];
    if (entry.status === 'transit') {
      await client.query('ROLLBACK');
      return { data_id: dataId, status: 'transit', already_processed: true };
    }
    const transit = {
      original_bucket: entry.bucket,
      original_status: entry.status,
      tool_release_status: entry.tool_release_status || null,
      cognition_proposal_status: entry.cognition_proposal_status || null,
      moved_at: new Date().toISOString(),
    };
    const metadata = { ...entry.metadata, transit };
    await client.query(
      `UPDATE metadata_main SET status = 'transit', metadata = $2::jsonb, updated_at = $3 WHERE data_id = $1`,
      [dataId, JSON.stringify(metadata), transit.moved_at],
    );
    await client.query(
      `INSERT INTO audit_events (
         event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
       ) VALUES ($1, 'library_entry_moved_to_transit', $2, $3, $4,
                 'withdraw_entry_to_transit', 'stored_in_transit', $5::jsonb)`,
      [`audit_${randomUUID()}`, dataId, entry.trace_id, actor,
        JSON.stringify({ original_bucket: entry.bucket, original_status: entry.status })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return { data_id: dataId, status: 'transit', original_bucket: entry.bucket };
}

export async function moveAnalysisQueueToTransit({ dataIds, actor = 'local_user' } = {}) {
  const targeted = dataIds !== undefined;
  if (targeted && (!Array.isArray(dataIds) || dataIds.length === 0
      || dataIds.some(id => typeof id !== 'string' || !id.trim()))) {
    throw Object.assign(new Error('批量转入中转区需要有效的资料编号。'), { status: 400 });
  }
  const uniqueIds = targeted ? [...new Set(dataIds)] : null;
  if (targeted && uniqueIds.length !== dataIds.length) {
    throw Object.assign(new Error('资料编号重复，请刷新队列后重试。'), { status: 400 });
  }
  if (!pool) throw Object.assign(new Error('本机数据库尚未就绪。'), { status: 503 });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const idFilter = targeted ? 'AND m.data_id = ANY($1::text[])' : '';
    const { rows } = await client.query(
      `SELECT m.data_id, m.trace_id, m.bucket, m.status, m.metadata, m.title
         FROM metadata_main m
         JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
        WHERE m.bucket = 'information'
          AND m.status NOT IN ('transit', 'deleted')
          AND i.analysis_deleted_at IS NULL AND m.source_object_type <> 'codex_system_storage_copy'
          AND coalesce(m.metadata->'source'->>'analysis_disposition', '') <> 'skip_dependency'
          ${analysisEligibilityPredicate}
          AND i.extraction_status = 'ready'
          AND length(i.extracted_text) > 0
          ${idFilter}
        ORDER BY m.updated_at DESC, m.data_id
        FOR UPDATE OF m`,
      targeted ? [uniqueIds] : [],
    );
    if (targeted && rows.length !== uniqueIds.length) {
      throw Object.assign(new Error('部分资料已离开分析队列或暂不可转入中转区，请刷新目录后重试。'), { status: 409 });
    }

    const movedAt = new Date().toISOString();
    for (const row of rows) {
      const metadata = {
        ...row.metadata,
        transit: {
          original_bucket: row.bucket,
          original_status: row.status,
          tool_release_status: null,
          cognition_proposal_status: null,
          moved_at: movedAt,
        },
      };
      await client.query(
        `UPDATE metadata_main SET status = 'transit', metadata = $2::jsonb, updated_at = $3 WHERE data_id = $1`,
        [row.data_id, JSON.stringify(metadata), movedAt],
      );
      await client.query(
        `INSERT INTO audit_events (
           event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
         ) VALUES ($1, 'library_entry_moved_to_transit', $2, $3, $4,
                   'withdraw_entry_to_transit', 'stored_in_transit', $5::jsonb)`,
        ['audit_' + randomUUID(), row.data_id, row.trace_id, actor,
          JSON.stringify({ original_bucket: row.bucket, original_status: row.status, bulk: true })],
      );
    }
    await client.query('COMMIT');
    return {
      moved: rows.length,
      items: rows.slice(0, 20).map(row => ({ data_id: row.data_id, title: row.title })),
      omitted: Math.max(0, rows.length - 20),
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
export async function restoreEntryFromTransit({ dataId, actor = 'local_user' }) {
  if (!pool) return null;
  const client = await pool.connect();
  let entry;
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT m.trace_id, m.current_version, m.metadata,
              t.release_status AS tool_release_status,
              c.proposal_status AS cognition_proposal_status
         FROM metadata_main m
         LEFT JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version
         LEFT JOIN cognition_entries c ON c.data_id = m.data_id AND c.version = m.current_version
        WHERE m.data_id = $1 AND m.status = 'transit'
        FOR UPDATE OF m`,
      [dataId],
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    entry = selected.rows[0];
    const transit = entry.metadata.transit || {};
    const originalBucket = transit.original_bucket || 'information';
    const originalStatus = transit.original_status || 'ready';
    const metadata = { ...entry.metadata };
    delete metadata.transit;
    await client.query(
      `UPDATE metadata_main SET bucket = $2, status = $3, metadata = $4::jsonb, updated_at = now() WHERE data_id = $1`,
      [dataId, originalBucket, originalStatus, JSON.stringify(metadata)],
    );
    if (transit.tool_release_status) {
      await client.query(
        `UPDATE tool_components SET release_status = $2 WHERE data_id = $1 AND version = $3`,
        [dataId, transit.tool_release_status, entry.current_version],
      );
    }
    if (transit.cognition_proposal_status) {
      await client.query(
        `UPDATE cognition_entries SET proposal_status = $2 WHERE data_id = $1 AND version = $3`,
        [dataId, transit.cognition_proposal_status, entry.current_version],
      );
    }
    await client.query(
      `INSERT INTO audit_events (
         event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
       ) VALUES ($1, 'library_entry_restored_from_transit', $2, $3, $4,
                 'restore_entry_from_transit', 'restored', $5::jsonb)`,
      [`audit_${randomUUID()}`, dataId, entry.trace_id, actor,
        JSON.stringify({ original_bucket: originalBucket, original_status: originalStatus })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return { data_id: dataId, status: 'restored', bucket: entry.metadata.transit?.original_bucket || 'information' };
}

export async function verifyToolCandidate({ dataId, reviewer }) {
  if (!pool) return null;
  const client = await pool.connect();
  let tool;
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT m.trace_id, m.current_version, m.title, m.metadata,
              t.component_type, t.publisher, t.capabilities, t.dependencies,
              t.side_effect_class, t.release_status
         FROM metadata_main m
         JOIN tool_components t ON t.data_id = m.data_id AND t.version = m.current_version
        WHERE m.data_id = $1 AND m.bucket = 'tool' AND m.status NOT IN ('transit','deleted')
        FOR UPDATE OF m, t`,
      [dataId],
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    tool = selected.rows[0];
    if (tool.release_status !== 'candidate') {
      await client.query('ROLLBACK');
      return { data_id: dataId, status: tool.release_status, already_processed: true };
    }

    const searchText = [
      tool.title,
      tool.component_type,
      tool.publisher,
      ...(tool.capabilities || []),
      ...(tool.dependencies || []),
      tool.side_effect_class,
    ].filter(Boolean).join('\n');
    const chunks = splitText(searchText);
    const now = new Date().toISOString();
    await client.query(
      `UPDATE metadata_main SET status = 'published', updated_at = $2 WHERE data_id = $1`,
      [dataId, now],
    );
    await client.query(
      `UPDATE tool_components SET release_status = 'released',
              validation_refs = jsonb_build_array($2::text)
        WHERE data_id = $1 AND version = $3`,
      [dataId, `manual_confirmation:${reviewer}:${now}`, tool.current_version],
    );
    for (const [index, chunk] of chunks.entries()) {
      await client.query(
        `INSERT INTO search_chunks (
           chunk_id, data_id, version, collection_code, chunk_number,
           search_text, source_locator, created_at
         ) VALUES ($1, $2, $3, 'tool', $4, $5, 'manual_tool_verification', $6)
         ON CONFLICT (data_id, version, chunk_number) DO UPDATE
           SET collection_code = 'tool', search_text = EXCLUDED.search_text,
               source_locator = EXCLUDED.source_locator, embedding = NULL,
               embedding_model = NULL`,
        [`${dataId}_v${tool.current_version}_tool_${index}`, dataId, tool.current_version, index, chunk.content, now],
      );
    }
    await client.query(
      `INSERT INTO audit_events (
         event_id, event_type, data_id, trace_id, actor_ref, purpose,
         result, event_data, occurred_at
       ) VALUES ($1, 'tool_candidate_verified', $2, $3, $4,
                 'verify_and_publish_tool_candidate', 'released', $5::jsonb, $6)`,
      [`audit_${randomUUID()}`, dataId, tool.trace_id, reviewer,
        JSON.stringify({ title: tool.title, prior_status: tool.release_status }), now],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  try {
    await createMissingEmbeddings([dataId]);
  } catch (error) {
    console.warn(`Tool embedding generation deferred for ${dataId}: ${error.message}`);
  }
  return { data_id: dataId, status: 'released', title: tool.title };
}

export async function searchDatabaseSemantically({ query, bucket, kind = 'all', limit = 10 }) {
  if (!pool) return null;
  if (['information','knowledge','cognition','tool'].includes(bucket)) {
    // Edits are durable even while the local embedding model is offline.
    const pending = await pool.query(
      `SELECT DISTINCT s.data_id FROM search_chunks s
       JOIN metadata_main m ON m.data_id=s.data_id AND m.current_version=s.version
       WHERE s.collection_code=$1 AND s.embedding IS NULL AND m.status NOT IN ('transit','deleted')
         AND m.metadata ? 'library_edit_revision'`, [bucket]);
    await createMissingEmbeddings(pending.rows.map(row => row.data_id));
  }
  const [queryEmbedding] = await embedTexts([query]);
  const result = await pool.query(
    `SELECT m.data_id, m.xmin::text AS row_revision, m.title, m.bucket, m.current_version,
            m.status AS record_status, m.sensitivity, m.ingested_at,
            m.file_ref, m.content_hash,
            m.trace_id, m.metadata, s.search_text,
            s.source_locator, i.media_type, i.byte_size,
            i.extraction_status,
            CASE $2 WHEN 'knowledge' THEN k.summary WHEN 'cognition' THEN c.claim END AS entry_text,
            CASE $2
              WHEN 'knowledge' THEN ${libraryBuckets.knowledge.detail}
              WHEN 'cognition' THEN ${libraryBuckets.cognition.detail}
            END AS entry_details,
            1 - (s.embedding <=> $1::vector) AS similarity
       FROM search_chunks s
       JOIN metadata_main m ON m.data_id = s.data_id
       LEFT JOIN information_assets i
         ON i.data_id = s.data_id AND i.version = s.version
       LEFT JOIN knowledge_entries k
         ON k.data_id = s.data_id AND k.version = s.version
       LEFT JOIN cognition_entries c
         ON c.data_id = s.data_id AND c.version = s.version
       LEFT JOIN tool_components t
         ON t.data_id = s.data_id AND t.version = s.version
      WHERE s.collection_code = $2
        AND m.status NOT IN ('transit','deleted')
        AND s.version = m.current_version
        AND ($2 <> 'information' OR $3 = 'all' OR m.source_object_type = $3)
        AND s.embedding IS NOT NULL
        AND (
          ($2 = 'information' AND i.extraction_status = 'ready') OR
          ($2 = 'knowledge' AND k.data_id IS NOT NULL AND m.status = 'published') OR
          ($2 = 'cognition' AND c.proposal_status = 'confirmed' AND ${cognitionSourceVisible}) OR
          ($2 = 'tool' AND t.release_status = 'released')
        )
      ORDER BY s.embedding <=> $1::vector
      LIMIT $4`,
    [vectorParameter(queryEmbedding), bucket, kind, limit],
  );

  const items = result.rows.map((row) => ({
    data_id: row.data_id,
    row_revision: row.row_revision,
    asset_version: row.current_version,
    bucket: row.bucket,
    title: row.title,
    source: row.metadata.source || { source_system: 'ai_brain' },
    media_type: row.media_type || 'application/json',
    file_ref: row.file_ref,
    content_hash: row.content_hash,
    byte_size: Number(row.byte_size || 0),
    classification: row.sensitivity,
    record_status: row.record_status,
    extraction_status: row.extraction_status || row.record_status,
    derivative: row.metadata.derivative || null,
    ingested_at: row.ingested_at.toISOString(),
    trace_id: row.trace_id,
    preview: row.search_text.slice(0, 420),
    ...(row.entry_details && {
      entry_text: row.entry_text, details: row.entry_details,
      editable_fields: entryFields(row.bucket, row.entry_details),
      edit_revision: row.metadata.library_edit_revision ?? null,
    }),
    source_locator: row.source_locator,
    similarity: Number(row.similarity),
  }));

  await pool.query(
    `INSERT INTO audit_events (
       event_id, event_type, trace_id, actor_ref, purpose, result, event_data
     ) VALUES ($1, 'semantic_search', $2, 'local_user', 'search_local_knowledge', $3, $4::jsonb)`,
    [
      `audit_${randomUUID()}`,
      `search_${randomUUID()}`,
      items.length ? 'results_returned' : 'no_results',
      JSON.stringify({
        bucket,
        query_hash: createHash('sha256').update(query).digest('hex'),
        result_count: items.length,
        embedding_model: embeddingModel,
      }),
    ],
  );
  return items;
}

export async function listPendingAnalysisDataIds(limit = 5, dataIds = null, { includeCompleted = false } = {}) {
  if (!pool) return null;
  const selectionFilter = Array.isArray(dataIds) ? 'AND m.data_id = ANY($2::text[])' : '';
  const progressFilter = includeCompleted ? '' : 'AND coalesce(progress.analyzed_end, 0) < length(i.extracted_text)';
  const parameters = Array.isArray(dataIds) ? [limit, dataIds] : [limit];
  const result = await pool.query(
    `SELECT m.data_id, m.current_version, coalesce(progress.analyzed_end, 0) AS analysis_offset
       FROM metadata_main m
       JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
       LEFT JOIN LATERAL (
         SELECT max(r.input_end) AS analyzed_end, max(r.completed_at) AS last_completed
           FROM agent_analysis_runs r
          WHERE r.data_id = m.data_id AND r.source_version = m.current_version AND r.status = 'completed' AND r.analysis_version NOT IN ('recap-v1','conversation-selection-v1')
       ) progress ON true
      WHERE m.bucket = 'information'
        AND m.status NOT IN ('transit','deleted')
        AND i.analysis_deleted_at IS NULL AND m.source_object_type <> 'codex_system_storage_copy'
        AND coalesce(m.metadata->'source'->>'analysis_disposition', '') <> 'skip_dependency'
          ${analysisEligibilityPredicate}
        AND i.extraction_status = 'ready'
        AND length(i.extracted_text) > 0
        ${progressFilter}
        ${selectionFilter}
      ORDER BY length(i.extracted_text), coalesce(progress.last_completed, m.ingested_at), m.ingested_at, m.data_id
      LIMIT $1`,
    parameters,
  );
  return result.rows.map((row) => ({
    data_id: row.data_id,
    source_version: row.current_version,
    analysis_offset: row.analysis_offset,
  }));
}

export async function listAnalysisRecords({ status = 'pending', limit = 200, offset = 0 } = {}) {
  if (!pool) return null;
  if (!['all', 'pending', 'processing', 'completed', 'failed', 'processed'].includes(status)) {
    throw new Error('分析资料列表类型无效。');
  }
  const completed = status === 'completed' || status === 'processed';
  const statusFilter = status === 'all'
    ? 'TRUE'
    : completed
      ? 'coalesce(progress.analyzed_end, 0) >= length(i.extracted_text)'
      : status === 'processing'
        ? "coalesce(progress.analyzed_end, 0) < length(i.extracted_text) AND progress.latest_run_status = 'running'"
        : status === 'failed'
          ? "coalesce(progress.analyzed_end, 0) < length(i.extracted_text) AND progress.latest_run_status = 'failed'"
          : "coalesce(progress.analyzed_end, 0) < length(i.extracted_text) AND progress.latest_run_status IS DISTINCT FROM 'running' AND progress.latest_run_status IS DISTINCT FROM 'failed'";
  const result = await pool.query(
    `SELECT m.data_id, m.xmin::text || ':' || i.xmin::text || ':' || coalesce(progress.last_revision,'') AS row_revision,
            m.title, m.current_version, m.ingested_at, m.status,
            coalesce(
              (m.metadata->'source'->'media_processing'->>'completed_at')::timestamptz,
              m.updated_at,
              m.ingested_at
            ) AS analysis_ready_at,
            m.metadata->'source'->'manual_routing' AS manual_routing,
            i.media_type, i.byte_size, length(i.extracted_text)::integer AS text_length,
            coalesce(progress.analyzed_end, 0)::integer AS analyzed_end,
            progress.last_completed,
            progress.latest_run_status,
            progress.latest_run_error,
            coalesce(routes.items, '[]'::jsonb) AS routes
       FROM metadata_main m
       JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
       LEFT JOIN LATERAL (
         SELECT max(r.input_end) FILTER (WHERE r.status = 'completed') AS analyzed_end,
                max(r.completed_at) FILTER (WHERE r.status = 'completed') AS last_completed,
                (array_agg(r.status ORDER BY r.started_at DESC, r.run_id DESC))[1] AS latest_run_status,
                (array_agg(r.xmin::text ORDER BY r.started_at DESC, r.run_id DESC))[1] AS last_revision,
                (array_agg(r.error_message ORDER BY r.started_at DESC)
                  FILTER (WHERE r.status = 'failed'))[1] AS latest_run_error
           FROM agent_analysis_runs r
          WHERE r.data_id = m.data_id AND r.source_version = m.current_version AND r.analysis_version NOT IN ('recap-v1','conversation-selection-v1')
       ) progress ON true
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object(
           'label', p.label,
           'status', p.status,
           'target_bucket', target.bucket,
           'target_title', target.title,
           'ingested_at', target.ingested_at,
           'proposal_title', p.title
         ) ORDER BY p.created_at DESC) AS items
           FROM analysis_proposals p
           LEFT JOIN metadata_main target ON target.data_id = p.target_data_id
          WHERE p.source_data_id = m.data_id AND p.source_version = m.current_version AND p.deleted_at IS NULL
       ) routes ON true
      WHERE m.bucket = 'information'
        AND m.status NOT IN ('transit','deleted')
        AND i.analysis_deleted_at IS NULL AND m.source_object_type <> 'codex_system_storage_copy'
        AND coalesce(m.metadata->'source'->>'analysis_disposition', '') <> 'skip_dependency'
          ${analysisEligibilityPredicate}
        AND i.extraction_status = 'ready'
        AND length(i.extracted_text) > 0
        AND ${statusFilter}
      ORDER BY ${status === 'all'
        ? `CASE
             WHEN coalesce(progress.analyzed_end, 0) < length(i.extracted_text) AND progress.latest_run_status = 'running' THEN 0
             WHEN coalesce(progress.analyzed_end, 0) < length(i.extracted_text) AND progress.latest_run_status = 'failed' THEN 1
             WHEN coalesce(progress.analyzed_end, 0) < length(i.extracted_text) THEN 2
             ELSE 3
           END, coalesce((m.metadata->'source'->'media_processing'->>'completed_at')::timestamptz, m.updated_at, m.ingested_at) DESC`
        : completed
          ? 'progress.last_completed DESC'
          : "coalesce((m.metadata->'source'->'media_processing'->>'completed_at')::timestamptz, m.updated_at, m.ingested_at) DESC, m.ingested_at DESC"}
      , m.data_id LIMIT $1 OFFSET $2`,
    [limit === null ? null : Math.max(1, Math.min(300, Number(limit) || 200)), offset],
  );
  return result.rows.map((row) => ({
    data_id: row.data_id,
    title: row.title,
    row_revision: row.row_revision,
    asset_version: row.current_version,
    ingested_at: row.ingested_at.toISOString(),
    analysis_ready_at: row.analysis_ready_at.toISOString(),
    byte_size: Number(row.byte_size || 0),
    media_type: row.media_type,
    text_length: Number(row.text_length || 0),
    analyzed_end: Number(row.analyzed_end || 0),
    analysis_progress: row.text_length ? Math.min(1, Number(row.analyzed_end || 0) / Number(row.text_length)) : 0,
    analysis_status: row.analyzed_end >= row.text_length
      ? 'completed'
      : row.latest_run_status === 'running'
        ? 'processing'
        : row.latest_run_status === 'failed'
          ? 'failed'
          : 'pending',
    analysis_error: row.latest_run_status === 'failed' ? row.latest_run_error : null,
    last_analyzed_at: row.last_completed?.toISOString() || null,
    routes: row.routes,
    manual_routing: row.manual_routing,
  }));
}

export async function getAnalysisQueueCounts() {
  if (!pool) return null;
  const result = await pool.query(
    `SELECT
       (SELECT count(*)::integer
          FROM metadata_main m
          JOIN information_assets i ON i.data_id = m.data_id AND i.version = m.current_version
          LEFT JOIN LATERAL (
            SELECT max(r.input_end) AS analyzed_end
              FROM agent_analysis_runs r
             WHERE r.data_id = m.data_id AND r.source_version = m.current_version AND r.status = 'completed' AND r.analysis_version NOT IN ('recap-v1','conversation-selection-v1')
          ) progress ON true
         WHERE m.bucket = 'information'
           AND m.status NOT IN ('transit','deleted')
           AND i.analysis_deleted_at IS NULL AND m.source_object_type <> 'codex_system_storage_copy'
           AND coalesce(m.metadata->'source'->>'analysis_disposition', '') <> 'skip_dependency'
          ${analysisEligibilityPredicate}
           AND i.extraction_status = 'ready'
           AND length(i.extracted_text) > 0
           AND coalesce(progress.analyzed_end, 0) < length(i.extracted_text)) AS pending_count,
       (SELECT count(*)::integer FROM analysis_proposals WHERE status = 'pending_review' AND deleted_at IS NULL) AS review_count,
       (SELECT count(*)::integer FROM analysis_proposals p JOIN metadata_main src ON src.data_id=p.source_data_id AND src.current_version=p.source_version AND src.status='ready' WHERE p.status = 'pending_cognition' AND p.signal_deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM cognition_extraction_runs r WHERE r.proposal_id=p.proposal_id)) AS cognition_signal_count,
       (SELECT count(*)::integer
          FROM agent_analysis_runs failed
          JOIN metadata_main m ON m.data_id=failed.data_id AND m.current_version=failed.source_version
          JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version
         WHERE failed.status = 'failed' AND failed.analysis_version <> 'conversation-selection-v1'
           AND m.status NOT IN ('deleted','transit') AND i.analysis_deleted_at IS NULL
           ${analysisEligibilityPredicate}
           AND NOT EXISTS (
             SELECT 1 FROM agent_analysis_runs succeeded
              WHERE succeeded.data_id = failed.data_id
                AND succeeded.source_version = failed.source_version
                AND succeeded.analysis_version NOT IN ('recap-v1','conversation-selection-v1')
                AND succeeded.input_start = failed.input_start
                AND succeeded.input_end > succeeded.input_start
                AND succeeded.status = 'completed'
           )) AS failed_run_count`,
  );
  return result.rows[0];
}

export async function createAnalysisRun(run) {
  if (!pool) return false;
  await pool.query(
    `INSERT INTO agent_analysis_runs (
       run_id, data_id, source_version, trace_id, model_name, analysis_version,
       status, input_hash, input_truncated, input_start, input_end
     ) VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $8, $9, $10)`,
    [run.run_id, run.data_id, run.source_version, run.trace_id, run.model_name,
      run.analysis_version, run.input_hash, run.input_truncated, run.input_start, run.input_end],
  );
  return true;
}

export async function completeAnalysisRun(runId, result, proposals) {
  if (!pool) return false;
  await ensureAssociationSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updatedRun = await client.query(
      `UPDATE agent_analysis_runs
          SET status = 'completed', result = $2::jsonb, model_name = coalesce($2::jsonb->>'model', model_name), completed_at = now()
        WHERE run_id = $1
        RETURNING data_id, trace_id`,
      [runId, JSON.stringify(result)],
    );
    for (const proposal of proposals) {
      await client.query(
        `INSERT INTO analysis_proposals (
           proposal_id, run_id, source_data_id, source_version, label,
           confidence, title, summary, candidate, rationale, evidence,
           status, trace_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13)`,
        [proposal.proposal_id, runId, proposal.source_data_id, proposal.source_version,
          proposal.label, proposal.confidence, proposal.title || null, proposal.summary || null,
          proposal.candidate ? JSON.stringify(proposal.candidate) : null,
          proposal.rationale, JSON.stringify(proposal.evidence), proposal.status, proposal.trace_id],
      );
    }
    for (const { tag, evidence } of result.association_tags || []) {
      await client.query(
        `INSERT INTO information_association_tags(data_id,version,tag,evidence)
         SELECT data_id,source_version,$2,$3 FROM agent_analysis_runs WHERE run_id=$1
         ON CONFLICT(data_id,version,tag) DO UPDATE SET evidence=excluded.evidence`,
        [runId, tag, evidence],
      );
    }
    await client.query(
      `INSERT INTO audit_events (
         event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
       ) VALUES ($1, 'analysis_run_completed', $2, $3, 'analysis_agent', 'classify_information_asset', 'proposals_saved', $4::jsonb)`,
      [`audit_${randomUUID()}`, updatedRun.rows[0].data_id, updatedRun.rows[0].trace_id,
        JSON.stringify({ run_id: runId, proposal_count: proposals.length })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return true;
}

export async function failAnalysisRun(runId, errorCode, errorMessage) {
  if (!pool) return false;
  await pool.query(
    `UPDATE agent_analysis_runs
        SET status = 'failed', error_code = $2, error_message = $3, completed_at = now()
      WHERE run_id = $1`,
    [runId, errorCode, errorMessage],
  );
  return true;
}

export async function updateInformationRecordMetadata(record, eventType, eventData = {}) {
  if (!pool) return false;
  const metadata = metadataFor(record);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE metadata_main
          SET file_ref = $2, metadata = metadata || $3::jsonb, updated_at = now()
        WHERE data_id = $1`,
      [record.data_id, record.file_ref, JSON.stringify(metadata)],
    );
    if (record.source?.analysis_disposition === 'skip_dependency') {
      await client.query(
        `UPDATE information_assets
            SET extraction_status = 'skipped_dependency', extracted_text = ''
          WHERE data_id = $1`,
        [record.data_id],
      );
      await client.query('DELETE FROM search_chunks WHERE data_id = $1 AND collection_code = \'information\'', [record.data_id]);
    }
    await client.query(
      `INSERT INTO audit_events (
         event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
       ) VALUES ($1, $2, $3, $4, 'local_user', 'manage_information_storage', $5, $6::jsonb)`,
      [`audit_${randomUUID()}`, eventType, record.data_id, record.trace_id, eventType, JSON.stringify(eventData)],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return true;
}

export async function listAnalysisProposals({ status = 'pending_review', limit = 50, page = 1, includeSelection = false } = {}) {
  if (!pool) return null;
  const allowedStatuses = new Set(['pending_review', 'accepted', 'rejected', 'pending_cognition', 'no_action', 'all']);
  if (!allowedStatuses.has(status)) {
    throw Object.assign(new Error('分析分流记录类别无效。'), { status: 400 });
  }
  const pageSize = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 50));
  const requestedPage = Number.isSafeInteger(page) && page > 0 ? page : 1;
  const result = await pool.query(
    `WITH matching AS (
       SELECT p.*, p.xmin::text AS row_revision,
              tool_entry.status AS target_tool_status,
              tool.release_status AS target_tool_release_status,
              greatest(p.created_at, p.reviewed_at, tool_entry.updated_at) AS updated_at
         FROM analysis_proposals p
         LEFT JOIN metadata_main tool_entry
           ON p.status = 'accepted' AND p.label = 'tool'
          AND tool_entry.data_id = p.target_data_id AND tool_entry.bucket = 'tool'
         LEFT JOIN tool_components tool
           ON tool.data_id = tool_entry.data_id AND tool.version = tool_entry.current_version
        WHERE p.deleted_at IS NULL AND ($1 = 'all' OR p.status = $1)
     ), pagination AS (
       SELECT count(*)::integer AS total,
              least($3::bigint, greatest(1, ceil(count(*)::numeric / $2::integer)))::integer AS page
         FROM matching
     )
     SELECT pagination.*, page_items.*,
            CASE WHEN $4 AND row_number() OVER () = 1 THEN
              (SELECT jsonb_agg(jsonb_build_object('proposal_id',proposal_id,'row_revision',row_revision)) FROM matching)
            END AS selection
       FROM pagination
       LEFT JOIN LATERAL (
         SELECT p.*, m.title AS source_title, m.metadata->'source' AS source_metadata,
                r.input_truncated, r.model_name, r.analysis_version
           FROM matching p
           JOIN metadata_main m ON m.data_id = p.source_data_id
           JOIN agent_analysis_runs r ON r.run_id = p.run_id
          ORDER BY p.updated_at DESC, p.created_at DESC, p.proposal_id
          LIMIT $2 OFFSET ((pagination.page - 1)::bigint * $2::integer)
       ) page_items ON true
      ORDER BY page_items.updated_at DESC, page_items.created_at DESC, page_items.proposal_id`,
    [status, pageSize, requestedPage, includeSelection],
  );
  const { total, page: currentPage } = result.rows[0];
  const items = result.rows.filter((row) => row.proposal_id).map((row) => ({
    proposal_id: row.proposal_id,
    row_revision: row.row_revision,
    run_id: row.run_id,
    source_data_id: row.source_data_id,
    source_version: row.source_version,
    source_title: row.source_title,
    source_metadata: row.source_metadata,
    label: row.label,
    confidence: Number(row.confidence),
    title: row.title,
    summary: row.summary,
    candidate: row.candidate,
    rationale: row.rationale,
    evidence: row.evidence,
    target_data_id: row.target_data_id,
    target_tool_status: row.target_tool_status,
    target_tool_release_status: row.target_tool_release_status,
    input_truncated: row.input_truncated,
    model: row.model_name,
    analysis_version: row.analysis_version,
    status: row.status,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    trace_id: row.trace_id,
  }));
  return { items, total, page: currentPage, page_size: pageSize,
    ...(includeSelection && { selection: result.rows.find(row => row.selection)?.selection || [] }) };
}

export async function reviewAnalysisProposal({ proposalId, decision, reviewer, note = '' }) {
  if (!pool) return null;
  const nextStatus = { accept: 'accepted', reject: 'rejected', cognition: 'pending_cognition' }[decision];
  if (!nextStatus) throw new Error('审核决定无效。');
  const result = await pool.query(
    `UPDATE analysis_proposals
        SET status = $2, reviewed_by = $3, review_note = $4, reviewed_at = now()
      WHERE proposal_id = $1 AND deleted_at IS NULL AND status IN ('pending_review', 'pending_cognition')
      RETURNING proposal_id, run_id, label, status, source_data_id, trace_id`,
    [proposalId, nextStatus, reviewer, note.slice(0, 2000)],
  );
  const reviewed = result.rows[0];
  if (!reviewed) return null;
  await pool.query(
    `INSERT INTO audit_events (
       event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data
     ) VALUES ($1, 'analysis_proposal_reviewed', $2, $3, $4, 'review_analysis_classification', $5, $6::jsonb)`,
    [`audit_${randomUUID()}`, reviewed.source_data_id, reviewed.trace_id, reviewer,
      nextStatus, JSON.stringify({ proposal_id: reviewed.proposal_id, run_id: reviewed.run_id, label: reviewed.label })],
  );
  return reviewed;
}

export async function acceptAnalysisProposal({ proposalId, reviewer }) {
  if (!pool) return null;
  const client = await pool.connect();
  let accepted;
  let knowledgeDataId = null;
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT p.*, s.model_name, s.analysis_version, m.sensitivity AS source_sensitivity,
              m.current_version AS latest_source_version
         FROM analysis_proposals p
         JOIN agent_analysis_runs s ON s.run_id = p.run_id
         JOIN metadata_main m ON m.data_id = p.source_data_id
        WHERE p.proposal_id = $1 AND p.deleted_at IS NULL AND p.status = 'pending_review'
          AND m.status <> 'deleted'
        FOR UPDATE OF p FOR SHARE OF m`,
      [proposalId],
    );
    if (!selected.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    const proposal = selected.rows[0];
    if (!['knowledge', 'tool'].includes(proposal.label) || !proposal.candidate) {
      throw new Error('只有知识或工具候选可以进入对应库。');
    }
    if (Number(proposal.latest_source_version) !== Number(proposal.source_version)) {
      throw new Error('来源资料已更新，请对新版本重新分析后再确认。');
    }

    const candidate = proposal.candidate;
    const now = new Date().toISOString();
    const dataId = `mat_${randomUUID()}`;
    const contentText = [candidate.summary, candidate.content, candidate.limitations].filter(Boolean).join('\n\n');
    const contentHash = createHash('sha256').update(contentText).digest('hex');
    const sourceType = proposal.label === 'knowledge' ? 'ai_analysis_knowledge' : 'ai_analysis_tool';
    const status = proposal.label === 'knowledge' ? 'published' : 'candidate';
    const metadata = {
      asset_type: 'structured_record',
      source: {
        source_system: 'ai_brain',
        source_object_type: sourceType,
        source_data_id: proposal.source_data_id,
        source_version: proposal.source_version,
        analysis_run_id: proposal.run_id,
        analysis_proposal_id: proposal.proposal_id,
        source_trace_id: proposal.trace_id,
        evidence: proposal.evidence,
        submitted_by: reviewer,
        received_at: now,
      },
      classification: proposal.source_sensitivity,
      acl_ref: 'local_user_only',
      analysis: {
        model: proposal.model_name,
        version: proposal.analysis_version,
        confidence: Number(proposal.confidence),
        rationale: proposal.rationale,
      },
    };
    await client.query(
      `INSERT INTO metadata_main (
         data_id, trace_id, type_code, bucket, source_system, source_object_id,
         source_object_type, title, file_ref, content_hash, current_version,
         status, sensitivity, owner_id, created_at, ingested_at, updated_at,
         schema_version, metadata
       ) VALUES ($1, $2, $3, $4, 'ai_brain', $5, $6, $7, NULL, $8, 1, $9, $10, $11, $12, $12, $12, '1.0', $13::jsonb)`,
      [dataId, proposal.trace_id, `AI-${proposal.label.toUpperCase()}`, proposal.label,
        proposal.source_data_id, sourceType, candidate.title, `sha256:${contentHash}`,
        status, proposal.source_sensitivity, reviewer, now, JSON.stringify(metadata)],
    );
    await client.query(
      `INSERT INTO metadata_version (data_id, version, change_type, operator_ref, snapshot, created_at, trace_id)
       VALUES ($1, 1, 'analysis_candidate_accepted', $2, $3::jsonb, $4, $5)`,
      [dataId, reviewer, JSON.stringify(metadata), now, proposal.trace_id],
    );
    const sourceLocator = proposal.evidence?.[0]?.source_locator || null;
    await client.query(
      `INSERT INTO metadata_ref (
         ref_id, from_data_id, from_version, to_data_id, to_version,
         relation_type, source_locator, created_at, trace_id
       ) VALUES ($1, $2, 1, $3, $4, 'derived_from', $5, $6, $7)`,
      [`ref_${randomUUID()}`, dataId, proposal.source_data_id, proposal.source_version, sourceLocator, now, proposal.trace_id],
    );

    if (proposal.label === 'knowledge') {
      await client.query(
        `INSERT INTO knowledge_entries (
           data_id, version, knowledge_type, domain, summary, content, scope,
           conflict_status, limitations
         ) VALUES ($1, 1, $2, $3, $4, $5::jsonb, $6::jsonb, 'none_known', $7::jsonb)`,
        [dataId, candidate.subtype || 'method', candidate.domain || '未分类', candidate.summary,
          JSON.stringify({ text: candidate.content }), JSON.stringify({ description: candidate.scope || '' }),
          JSON.stringify(candidate.limitations ? [candidate.limitations] : [])],
      );
      const chunks = splitText(`${candidate.title}\n${contentText}`);
      for (const [index, chunk] of chunks.entries()) {
        await client.query(
          `INSERT INTO search_chunks (
             chunk_id, data_id, version, collection_code, chunk_number,
             search_text, source_locator, created_at
           ) VALUES ($1, $2, 1, 'knowledge', $3, $4, $5, $6)`,
          [`${dataId}_v1_${index}`, dataId, index, chunk.content,
            sourceLocator || `analysis_proposal:${proposal.proposal_id}`, now],
        );
      }
      knowledgeDataId = dataId;
    } else {
      await client.query(
        `INSERT INTO tool_components (
           data_id, version, component_type, publisher, content_hash,
           input_schema, output_schema, capabilities, side_effect_class,
           dependencies, release_status, validation_refs
         ) VALUES ($1, 1, $2, $3, $4, '{}'::jsonb, '{}'::jsonb, $5::jsonb, $6, $7::jsonb, 'candidate', '[]'::jsonb)`,
        [dataId, candidate.component_type || candidate.subtype || 'unclassified',
          candidate.publisher || 'unknown', `sha256:${contentHash}`,
          JSON.stringify(candidate.capabilities || []), candidate.side_effect_class || 'unknown',
          JSON.stringify(candidate.dependencies || [])],
      );
    }

    await client.query(
      `UPDATE analysis_proposals
          SET status = 'accepted', reviewed_by = $2, reviewed_at = $3, target_data_id = $4
        WHERE proposal_id = $1`,
      [proposalId, reviewer, now, dataId],
    );
    await client.query(
      `INSERT INTO audit_events (
         event_id, event_type, data_id, trace_id, actor_ref, purpose, result, event_data, occurred_at
       ) VALUES ($1, 'analysis_candidate_accepted', $2, $3, $4, 'route_analysis_candidate', $5, $6::jsonb, $7)`,
      [`audit_${randomUUID()}`, dataId, proposal.trace_id, reviewer,
        proposal.label === 'knowledge' ? 'published_knowledge_entry' : 'stored_tool_candidate',
        JSON.stringify({ source_data_id: proposal.source_data_id, proposal_id: proposalId, label: proposal.label }), now],
    );
    await client.query('COMMIT');
    accepted = { proposal_id: proposalId, data_id: dataId, bucket: proposal.label, status };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (knowledgeDataId) {
    try {
      await createMissingEmbeddings([knowledgeDataId]);
    } catch (error) {
      console.warn(`Knowledge embedding deferred for ${knowledgeDataId}: ${error.message}`);
    }
  }
  return accepted;
}

export async function closeDatabase() {
  if (pool) await pool.end();
}
