import { randomUUID } from 'node:crypto';
import { pool, libraryBuckets } from './database.mjs';

const requestError = message => Object.assign(new Error(message), { status: 400 });
const stale = () => Object.assign(new Error('部分记录已变更、正在处理或已移出列表。请刷新后重新选择，本批未删除。'), { status: 409 });

export function validateSelection(items) {
  if (!Array.isArray(items) || !items.length) throw requestError('请先选择要删除的记录。');
  const seen = new Set();
  for (const item of items) {
    if (typeof item?.id !== 'string' || !item.id.trim() || item.id.length > 256 || item.id.includes('\0') || seen.has(item.id)) {
      throw requestError('所选记录编号无效或重复。');
    }
    seen.add(item.id);
  }
  return seen;
}

// A request always names a snapshot of rows, including for “all pages”. Never expand it to a live unbounded DELETE.
const selection = `jsonb_to_recordset($1::jsonb) AS picked(id text, revision text)`;

async function deleteEntries(db, scope, items) {
  const library = libraryBuckets[scope];
  const joined = library?.join || '';
  const visibility = scope === 'transit' ? "m.status = 'transit'" :
    `m.bucket=$2 AND m.status NOT IN ('transit','deleted') AND (${library?.status || 'TRUE'})`;
  const parameters = [JSON.stringify(items)];
  if (scope !== 'transit') parameters.push(scope);
  return db.query(`WITH targets AS (
      SELECT m.data_id, m.status FROM metadata_main m ${joined}
        JOIN ${selection} ON picked.id=m.data_id AND picked.revision=m.xmin::text
      WHERE ${visibility}
        AND NOT EXISTS (SELECT 1 FROM agent_analysis_runs a WHERE a.data_id=m.data_id AND a.source_version=m.current_version AND a.status='running')
        AND NOT EXISTS (SELECT 1 FROM analysis_proposals p JOIN cognition_extraction_runs r USING(proposal_id)
          WHERE p.source_data_id=m.data_id AND p.source_version=m.current_version AND r.status='running')
      ORDER BY m.data_id FOR UPDATE OF m
    )
    UPDATE metadata_main m SET status='deleted', updated_at=now(),
      metadata=m.metadata || jsonb_build_object('library_deleted',jsonb_build_object(
        'deleted_at', now(), 'deleted_by','local_user', 'original_status', targets.status, 'version',m.current_version))
    FROM targets WHERE m.data_id=targets.data_id
    RETURNING m.data_id, m.trace_id, m.bucket, m.title, m.current_version AS version`, parameters);
}

async function deleteQueueRows(db, scope, items) {
  // Queue membership belongs to one version. A new version of a source can be processed again.
  const field = scope === 'analysis' ? 'analysis_deleted_at' : 'media_deleted_at';
  const revision = scope === 'analysis'
    ? `m.xmin::text || ':' || i.xmin::text || ':' || coalesce((SELECT r.xmin::text FROM agent_analysis_runs r
        WHERE r.data_id=m.data_id AND r.source_version=m.current_version AND r.analysis_version<>'recap-v1'
        ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1),'')`
    : `m.xmin::text || ':' || i.xmin::text`;
  const eligibility = scope === 'analysis' ? `AND i.extraction_status='ready' AND length(i.extracted_text)>0
    AND coalesce(m.metadata->'source'->>'analysis_disposition','') <> 'skip_dependency'
    AND NOT EXISTS (SELECT 1 FROM agent_analysis_runs r WHERE r.data_id=m.data_id
      AND r.source_version=m.current_version AND r.status='running')` : '';
  return db.query(`UPDATE information_assets i SET ${field}=now()
    FROM metadata_main m JOIN ${selection} ON picked.id=m.data_id
    WHERE i.data_id=m.data_id AND i.version=m.current_version AND i.${field} IS NULL
      AND m.bucket='information' AND m.status NOT IN ('transit','deleted') AND m.source_object_type <> 'codex_system_storage_copy'
      AND picked.revision=${revision} ${eligibility}
    RETURNING m.data_id, m.trace_id, i.version`, [JSON.stringify(items)]);
}

async function deleteProposals(db, scope, items) {
  const signal = scope === 'signals';
  const field = signal ? 'signal_deleted_at' : 'deleted_at';
  const revision = signal
    ? `p.xmin::text || ':' || coalesce((SELECT r.xmin::text FROM cognition_extraction_runs r
        WHERE r.proposal_id=p.proposal_id ORDER BY r.started_at DESC,r.run_id DESC LIMIT 1),'')`
    : 'p.xmin::text';
  const eligibility = signal ? `AND p.status='pending_cognition' AND EXISTS (
    SELECT 1 FROM metadata_main m WHERE m.data_id=p.source_data_id AND m.current_version=p.source_version AND m.status='ready')` : '';
  return db.query(`UPDATE analysis_proposals p SET ${field}=now()
    FROM ${selection} WHERE p.proposal_id=picked.id AND ${revision}=picked.revision
      AND p.${field} IS NULL ${eligibility}
      AND NOT EXISTS (SELECT 1 FROM cognition_extraction_runs r WHERE r.proposal_id=p.proposal_id AND r.status='running')
    RETURNING p.source_data_id AS data_id, p.trace_id, p.proposal_id, p.source_version AS version`, [JSON.stringify(items)]);
}

async function deleteCandidates(db, scope, items) {
  return db.query(`UPDATE cognition_candidates c SET deleted_at=now(), updated_at=now()
    FROM ${selection}, cognition_extraction_runs r, analysis_proposals p, metadata_main m
    WHERE c.cognition_id=picked.id AND c.xmin::text=picked.revision AND c.deleted_at IS NULL
      AND c.owner_id='local_user' AND c.proposal_status<>'superseded' AND (c.snapshot ? 'transit')=$2
      AND r.run_id=c.run_id AND p.proposal_id=r.proposal_id AND m.data_id=p.source_data_id
      AND m.current_version=p.source_version AND m.status='ready'
    RETURNING p.source_data_id AS data_id, p.trace_id, c.cognition_id, c.version`,
    [JSON.stringify(items), scope === 'transit']);
}

async function deleteRecapItems(db, scope, items, recapId) {
  if (typeof recapId !== 'string' || !recapId) throw requestError('请选择复盘主题。');
  const {rows:[session]} = await db.query(`SELECT *, xmin::text AS revision FROM recap_sessions
    WHERE recap_id=$1 AND (status<>'running' OR updated_at < now()-interval '5 minutes') FOR UPDATE`, [recapId]);
  if (!session || items.some(item => item.revision !== session.revision)) throw stale();
  const ids = new Set(items.map(item => item.id));
  const result = session.result;
  if (scope === 'recap_sources') {
    const kept = session.source_snapshot.filter(item => !ids.has(item.data_id));
    if (session.source_snapshot.length - kept.length !== ids.size) throw stale();
    session.source_snapshot = kept;
    session.source_ids = session.source_ids.filter(id => !ids.has(id));
    if (result.selected_ids) result.selected_ids = result.selected_ids.filter(id => !ids.has(id));
  } else {
    // Keep the original positions so a pending review request can never resolve to a different result.
    for (const id of ids) {
      if (!/^(0|[1-9][0-9]*)$/.test(id) || !result.candidates?.[id]) throw stale();
      result.candidates[id] = null;
      if (result.queued) delete result.queued[id];
    }
  }
  await db.query(`UPDATE recap_sessions SET source_snapshot=$2, source_ids=$3, result=$4, updated_at=now(),
    status=CASE WHEN status='running' THEN 'failed' ELSE status END WHERE recap_id=$1`,
    [recapId, JSON.stringify(session.source_snapshot), JSON.stringify(session.source_ids), result]);
  return items.map(item => ({trace_id:recapId, recap_item:item.id}));
}

export async function deleteDatabaseSelection(scope, items, recapId) {
  validateSelection(items);
  if (items.some(item => typeof item.revision !== 'string' || !item.revision || item.revision.length > 100)) throw stale();
  if (!pool) throw Object.assign(new Error('请等待数据库就绪后再删除。'), { status: 503 });
  const db = await pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    let rows;
    if (scope === 'transit') {
      const candidates = items.filter(item => item.candidate === true);
      const entries = items.filter(item => item.candidate !== true);
      rows = [];
      if (entries.length) rows.push(...(await deleteEntries(db, scope, entries)).rows);
      if (candidates.length) rows.push(...(await deleteCandidates(db, scope, candidates)).rows);
    } else if (scope === 'information' || Object.hasOwn(libraryBuckets, scope)) {
      rows = (await deleteEntries(db, scope, items)).rows;
    } else if (scope === 'analysis' || scope === 'media') {
      rows = (await deleteQueueRows(db, scope, items)).rows;
    } else if (scope === 'proposals' || scope === 'signals') {
      rows = (await deleteProposals(db, scope, items)).rows;
    } else if (scope === 'recap_sources' || scope === 'recap_results') {
      rows = await deleteRecapItems(db, scope, items, recapId);
    } else if (scope === 'candidates') {
      rows = (await deleteCandidates(db, scope, items)).rows;
    } else {
      throw requestError('删除范围无效。');
    }
    if (rows.length !== items.length) throw stale();
    const events = rows.map(row => ({ ...row, scope, event_id: 'audit_' + randomUUID() }));
    await db.query(`INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data)
      SELECT e->>'event_id', CASE WHEN e ? 'bucket' THEN 'library_entry_deleted' ELSE 'workflow_entry_deleted' END,
        e->>'data_id',e->>'trace_id','local_user','delete_selected','deleted',e - 'event_id'
      FROM jsonb_array_elements($1::jsonb) e`, [JSON.stringify(events)]);
    await db.query('COMMIT');
    return { deleted: rows.length, scope };
  } catch (error) {
    await db.query('ROLLBACK');
    if (error.code === '40001' || error.code === '40P01') throw stale();
    throw error;
  } finally {
    db.release();
  }
}
