import { createHash, randomUUID } from 'node:crypto';
import { pool, ensureAssociationSchema, findRecapSources, recapSourceFilter } from './database.mjs';
import { verifyRecap } from './cognition_agent/contract.mjs';
import { redactSensitiveText } from './codex-file-sources.mjs';

const agentUrl = (process.env.COGNITION_AGENT_BASE_URL || 'http://127.0.0.1:4178').replace(/\/$/, '');
const fail = message => Object.assign(new Error(message), { status: 400 });

async function readSources(ids, db = pool, lock = false) {
  const { rows } = await db.query(
    `SELECT m.data_id,m.title,m.current_version AS version,i.source_id,i.extracted_text
       FROM metadata_main m JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version
      WHERE m.data_id=ANY($1::text[]) AND ${recapSourceFilter} ORDER BY m.data_id ${lock ? 'FOR SHARE OF m,i' : ''}`,
    [ids],
  );
  return rows;
}

async function recapChat(chatId) {
  if (!pool) throw fail('数据库尚未就绪。');
  if (typeof chatId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(chatId)) throw fail('聊天编号无效。');
  await ensureAssociationSchema();
  const { rowCount } = await pool.query("SELECT 1 FROM think_chats WHERE id=$1 AND chat_type='recap'", [chatId]);
  if (!rowCount) throw fail('请打开一段智库复盘聊天。');
}

const view = row => ({
  recap_id:row.recap_id, row_revision:row.row_revision, theme:row.theme, items:row.source_snapshot, status:row.visible_status || row.status, result:row.result,
});

export async function listRecaps(chatId) {
  await recapChat(chatId);
  const { rows } = await pool.query(
    `SELECT *,xmin::text AS row_revision,CASE WHEN status='running' AND updated_at<now()-interval '5 minutes'
                 THEN 'failed' ELSE status END AS visible_status
       FROM recap_sessions WHERE chat_id=$1 ORDER BY created_at DESC,recap_id`, [chatId],
  );
  return rows.map(view);
}

export async function discoverRecap({ theme, terms = [], chat_id }, signal) {
  if (!pool) throw fail('数据库尚未就绪。');
  if (typeof theme !== 'string' || theme.trim().length < 2 || theme.length > 2000 ||
      typeof chat_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(chat_id)) throw fail('复盘主题或聊天编号无效。');
  await recapChat(chat_id);
  const keywords = [...new Set([
    ...theme.split(/[\s，。！？；、：,.!?;:]+/),
    ...(Array.isArray(terms) ? terms.filter(term => typeof term === 'string') : []),
  ].map(term => term.trim()).filter(term => term.length >= 2 && term.length <= 60))].slice(0, 16);
  const sources = await findRecapSources(theme.trim(), keywords);
  signal?.throwIfAborted();
  const recapId = 'recap_' + randomUUID();
  await pool.query("INSERT INTO recap_sessions(recap_id,chat_id,theme,source_ids,source_snapshot) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)",
    [recapId, chat_id, theme.trim(), JSON.stringify(sources.map(s => s.data_id)), JSON.stringify(sources)]);
  return { recap_id: recapId, theme: theme.trim(), items: sources };
}

export async function runRecap({ recap_id, source_ids }) {
  if (!pool) throw fail('数据库尚未就绪。');
  if (typeof recap_id !== 'string' || !Array.isArray(source_ids) || source_ids.length < 2 || source_ids.length > 12) throw fail('请至少选择 2 条、最多 12 条资料再开始复盘。');
  await ensureAssociationSchema();
  const ids = [...new Set(source_ids)];
  if (ids.length < 2 || ids.some(id => typeof id !== 'string')) throw fail('请选择至少两份不同的资料。');
  const { rows:[session] } = await pool.query(
    `UPDATE recap_sessions SET status='running',updated_at=now()
      WHERE recap_id=$1 AND (status IN ('discovered','failed') OR
        (status='running' AND updated_at<now()-interval '5 minutes')) RETURNING *`, [recap_id],
  );
  if (!session) throw fail('本次资料集正在复盘或已完成。如需重新复盘，请在聊天中再次查找资料。');
  try {
    const sources = await readSources(ids);
    const discovered = new Map(session.source_snapshot.map(source => [source.data_id,source]));
    if (sources.length !== ids.length || sources.some(source => discovered.get(source.data_id)?.version !== source.version))
      throw fail('部分资料版本已变化，请在聊天中重新查找资料。');
    const chunks = sources.map((source, index) => {
      const matched = discovered.get(source.data_id);
      const located = Number(/^character_range:(\d+)-/.exec(matched.source_locator || '')?.[1]);
      const start = Number.isFinite(located) ? Math.max(0, located - 500) : 0;
      const text = source.extracted_text.slice(start, start + 3000);
      return {chunk_id:'recap_' + index, source_data_id:source.data_id, source_version:source.version,
        title:source.title, source_locator:'character_range:' + start + '-' + (start + text.length), text};
    });
    const input = {theme:redactSensitiveText(session.theme),chunks};
    const modelInput = {...input,chunks:chunks.map(chunk => ({...chunk,title:redactSensitiveText(chunk.title),
      text:redactSensitiveText(chunk.text)}))};
    const response = await fetch(agentUrl + '/recap', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify(modelInput), signal:AbortSignal.timeout(175000),
    });
    const raw = await response.json().catch(() => ({}));
    if (!response.ok) throw fail(raw.error || '认知复盘 Agent 暂时不可用。');
    const result = {...verifyRecap(raw,input), selected_ids:ids, queued:{}};
    const { rows:[updated] } = await pool.query(
      `UPDATE recap_sessions SET result=$2::jsonb,source_ids=$3::jsonb,status='result',updated_at=now() WHERE recap_id=$1
         AND status='running' RETURNING *,xmin::text AS row_revision`,
      [recap_id,JSON.stringify(result),JSON.stringify(ids)],
    );
    if (!updated) throw fail('复盘任务状态已变化。');
    return view(updated);
  } catch (error) {
    await pool.query("UPDATE recap_sessions SET status='failed',updated_at=now() WHERE recap_id=$1 AND status='running'", [recap_id]);
    throw error;
  }
}

export async function queueRecapCandidates({ recap_id, candidate_indexes }) {
  if (!pool) throw fail('数据库尚未就绪。');
  if (!Array.isArray(candidate_indexes) || !candidate_indexes.length) throw fail('请至少勾选一条复盘结果。');
  await ensureAssociationSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows:[session] } = await client.query("SELECT * FROM recap_sessions WHERE recap_id=$1 AND status='result' FOR UPDATE", [recap_id]);
    if (!session) throw fail('找不到可送审的复盘结果。');
    const result = session.result;
    const indexes = [...new Set(candidate_indexes)];
    if (indexes.some(index => !Number.isInteger(index) || index < 0 || !result.candidates[index])) throw fail('所选复盘结果已不存在。');
    const pending = indexes.filter(index => !result.queued[index]);
    const evidenceIds = new Set(pending.flatMap(index => [
      ...result.candidates[index].evidence_refs,...result.candidates[index].counterevidence_refs,
    ]));
    const sources = await readSources([...new Set(result.evidence.filter(e => evidenceIds.has(e.evidence_id)).map(e => e.source_data_id))],client,true);
    const sourceById = new Map(sources.map(source => [source.data_id,source]));
    for (const index of pending) {
      const candidate = result.candidates[index];
      const evidenceRows = result.evidence.filter(item =>
        candidate.evidence_refs?.includes(item.evidence_id) ||
        candidate.counterevidence_refs?.includes(item.evidence_id));
      if (!evidenceRows.length) throw fail('复盘候选缺少原文证据。');
      const primaryEvidence = evidenceRows.find(item => candidate.evidence_refs.includes(item.evidence_id));
      const primary = sourceById.get(primaryEvidence?.source_data_id);
      if (!primary) throw fail('复盘证据来源已变化，请重新复盘。');
      const runId = 'ar_' + randomUUID();
      const proposalId = 'ap_' + randomUUID();
      const traceId = 'trace_' + randomUUID();
      const inputHash = createHash('sha256').update(JSON.stringify(evidenceRows)).digest('hex');
      const model = result.model_name || 'recap-agent';
      await client.query(
        "INSERT INTO agent_analysis_runs(run_id,data_id,source_version,trace_id,model_name,analysis_version,status,input_hash,input_truncated,input_start,input_end,completed_at) VALUES($1,$2,$3,$4,$5,'recap-v1','completed',$6,false,0,0,now())",
        [runId, primary.data_id, primary.version, traceId, model, inputHash],
      );
      await client.query(
        "INSERT INTO analysis_proposals(proposal_id,run_id,source_data_id,source_version,label,confidence,title,summary,candidate,rationale,evidence,status,trace_id) VALUES($1,$2,$3,$4,'cognition_signal',$5,$6,$7,NULL,$8,$9::jsonb,'pending_cognition',$10)",
        [proposalId, runId, primary.data_id, primary.version, candidate.confidence, candidate.name || candidate.claim.slice(0,80), candidate.claim, '跨资料主题复盘：' + session.theme,
          JSON.stringify([{chunk_id:'recap_primary',quote:primaryEvidence.excerpt,source_data_id:primary.data_id,source_version:primary.version,source_locator:primaryEvidence.source_locator}]), traceId],
      );
      const extractionId = 'ce_' + randomUUID();
      await client.query(
        "INSERT INTO cognition_extraction_runs(run_id,proposal_id,trace_id,status,prompt_version,model_name,result,completed_at) VALUES($1,$2,$3,'completed','recap-v1',$4,$5::jsonb,now())",
        [extractionId, proposalId, traceId, model, JSON.stringify({reason:result.reason,missing_items:result.missing_items})],
      );
      const stable = new Map();
      for (const evidence of evidenceRows) {
        const source = sourceById.get(evidence.source_data_id);
        const range = /^character_range:(\d+)-(\d+)$/.exec(evidence.location);
        if (!source || source.version !== evidence.source_version || !range ||
            source.extracted_text.slice(Number(range[1]),Number(range[2])) !== evidence.excerpt)
          throw fail('复盘证据的资料版本已变化，请重新复盘。');
        const evidenceId = 'ev_' + randomUUID();
        stable.set(evidence.evidence_id, evidenceId);
        await client.query(
          "INSERT INTO cognition_evidence_spans(evidence_id,source_data_id,source_version,source_id,chunk_id,excerpt,location,context_note,source_locator) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [evidenceId, source.data_id, source.version, source.source_id, 'recap_' + source.data_id,
            evidence.excerpt, evidence.location, evidence.context_note || '智库复盘证据', evidence.source_locator || evidence.location],
        );
      }
      const snapshot = {
        ...candidate, cognition_id:'cog_' + randomUUID(), version:1,
        evidence_refs:candidate.evidence_refs.map(id => stable.get(id)).filter(Boolean),
        counterevidence_refs:candidate.counterevidence_refs.map(id => stable.get(id)).filter(Boolean),
        owner_id:'local_user', proposed_by:'recap_agent', schema_version:'1.0',
        missing_items:result.missing_items || [], source_data_id:primary.data_id,
        source_version:primary.version, trace_id:traceId, recap_id,
      };
      await client.query(
        "INSERT INTO cognition_candidates(cognition_id,version,run_id,snapshot,owner_id,proposal_status,publication_status) VALUES($1,1,$2,$3::jsonb,'local_user','proposed','unpublished')",
        [snapshot.cognition_id, extractionId, JSON.stringify(snapshot)],
      );
      result.queued[index] = snapshot.cognition_id;
    }
    const {rows:[updated]} = await client.query(
      "UPDATE recap_sessions SET result=$2,updated_at=now() WHERE recap_id=$1 RETURNING *,xmin::text AS row_revision",[recap_id,result]);
    await client.query('COMMIT');
    return {queued:pending.length,recap:view(updated)};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
