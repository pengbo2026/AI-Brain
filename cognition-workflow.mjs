import { createHash, randomUUID } from "node:crypto";
import { pool, splitText } from "./database.mjs";
import { embedTexts, embeddingModel, vectorParameter } from "./embedding.mjs";
import { verify, promptVersion } from "./cognition_agent/contract.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const cognitionAgentBaseUrl = (process.env.COGNITION_AGENT_BASE_URL || "http://127.0.0.1:4178").replace(/\/$/, "");
const fail = (message) => Object.assign(new Error(message), { status: 409 });
const invalid = (message) => Object.assign(new Error(message), { status: 400 });
const available =
  "p.status='pending_cognition' AND NOT EXISTS (SELECT 1 FROM cognition_extraction_runs r WHERE r.proposal_id=p.proposal_id AND r.status IN ('running','completed','needs_evidence','failed'))";
const local =
  "m.status='ready' AND m.metadata->>'acl_ref'='local_user_only' AND i.permission_ref IN ('user_selected_file','approved_workspace_collection','automatic_codex_session_collection') AND i.extraction_status='ready'";
const sourceJoin =
  "JOIN metadata_main m ON m.data_id=p.source_data_id JOIN information_assets i ON i.data_id=m.data_id AND i.version=p.source_version";
const versionGate = local + " AND m.current_version=p.source_version";
export let extractionBusy = false;
let lastBatch = null;

async function expireExtractionRuns(db) {
  await db.query(
    "UPDATE cognition_extraction_runs SET status='failed',error_code='运行中断，可重试',completed_at=now() WHERE status='running' AND started_at<now()-interval '5 minutes'",
  );
}
async function transaction(fn) {
  if (!pool) throw fail("数据库尚未连接");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
async function currentSource(db, proposalId) {
  const { rows } = await db.query(
    `SELECT p.*, m.title AS source_title,m.source_object_type,m.sensitivity,i.source_id,i.extracted_text,
    a.input_start,a.input_end,a.input_truncated FROM analysis_proposals p ${sourceJoin}
    JOIN agent_analysis_runs a ON a.run_id=p.run_id
    WHERE p.proposal_id=$1 AND p.status='pending_cognition' AND ${versionGate} FOR SHARE OF p,m,i`,
    [proposalId],
  );
  if (!rows.length) throw fail("资料版本、分类或授权已变更，请重新核对来源");
  return rows[0];
}
function prepareSource(p) {
  const chunks = new Map();
  for (const e of p.evidence) {
    const range = /^character_range:(\d+)-(\d+)$/.exec(e.source_locator);
    if (
      !range ||
      e.source_data_id !== p.source_data_id ||
      e.source_version !== p.source_version ||
      !e.quote?.trim()
    )
      throw fail("线索原文或版本待补证");
    const start = Number(range[1]),
      end = Number(range[2]);
    const text = p.extracted_text.slice(start, end);
    if (
      end <= start ||
      end > p.extracted_text.length ||
      text.length > 3000 ||
      !text.includes(e.quote)
    )
      throw fail("分类引文无法在指定版本定位");
    chunks.set(e.chunk_id, {
      chunk_id: e.chunk_id,
      source_locator: e.source_locator,
      text,
    });
  }
  if (!chunks.size || chunks.size > 4) throw fail("线索需要补充可核验的原文");
  return {
    proposal_id: p.proposal_id,
    run_id: p.run_id,
    source_data_id: p.source_data_id,
    source_version: p.source_version,
    title: p.source_title,
    source_object_type: p.source_object_type,
    label: p.label,
    confidence: Number(p.confidence),
    rationale: p.rationale,
    trace_id: p.trace_id,
    input_start: p.input_start,
    input_end: p.input_end,
    input_truncated: p.input_truncated,
    evidence: p.evidence,
    chunks: [...chunks.values()],
  };
}
async function related(db, p) {
  return (
    await db.query(
      `SELECT DISTINCT ON (c.cognition_id) c.cognition_id,c.version,c.proposal_status,
    c.snapshot->>'claim' AS claim,c.snapshot->>'subject_id' AS subject_id,c.snapshot->'context' AS context
    FROM cognition_candidates c JOIN cognition_extraction_runs r USING(run_id) JOIN analysis_proposals p USING(proposal_id)
    ${sourceJoin} WHERE ${versionGate} AND c.deleted_at IS NULL AND c.proposal_status<>'superseded' AND NOT (c.snapshot ? 'transit')
    AND (p.source_data_id=$1 OR similarity(c.snapshot->>'claim',$2)>0.08)
    ORDER BY c.cognition_id,c.version DESC LIMIT 40`,
      [p.source_data_id, p.evidence.map((e) => e.quote).join(" ")],
    )
  ).rows;
}
async function finishRun(runId, result, input) {
  return transaction(async (db) => {
    const p = await currentSource(db, input.proposal_id);
    const active = await db.query(
      "SELECT run_id FROM cognition_extraction_runs WHERE run_id=$1 AND status='running' FOR UPDATE",
      [runId],
    );
    if (!active.rowCount) throw fail("这次运行已结束，请刷新");
    const stable = new Map();
    for (const e of result.evidence) {
      const id =
        "ev_" +
        hash(
          JSON.stringify([
            p.source_data_id,
            p.source_version,
            e.location,
            e.excerpt,
          ]),
        );
      stable.set(e.evidence_id, id);
      await db.query(
        `INSERT INTO cognition_evidence_spans(evidence_id,source_data_id,source_version,source_id,chunk_id,excerpt,location,context_note,source_locator)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [
          id,
          p.source_data_id,
          p.source_version,
          p.source_id,
          e.chunk_id,
          e.excerpt,
          e.location,
          e.context_note,
          e.source_locator,
        ],
      );
    }
    const ids = [];
    for (const candidate of result.candidates) {
      const refs = candidate.evidence_refs.map((id) => stable.get(id));
      const identical = await db.query(
        "SELECT cognition_id FROM cognition_candidates WHERE deleted_at IS NULL AND snapshot->>'claim'=$1 AND snapshot->'evidence_refs'=$2::jsonb LIMIT 1",
        [candidate.claim, JSON.stringify(refs)],
      );
      if (identical.rowCount) {
        ids.push(identical.rows[0].cognition_id);
        continue;
      }
      const id = "cog_" + randomUUID();
      const snapshot = {
        ...candidate,
        cognition_id: id,
        version: 1,
        evidence_refs: refs,
        counterevidence_refs: candidate.counterevidence_refs.map((id) =>
          stable.get(id),
        ),
        owner_id: "local_user",
        proposed_by: "cognition_agent",
        schema_version: "1.0",
        missing_items: result.missing_items,
        source_data_id: p.source_data_id,
        source_version: p.source_version,
        trace_id: p.trace_id,
      };
      await db.query(
        "INSERT INTO cognition_candidates VALUES($1,1,$2,$3,'local_user','proposed','unpublished',now(),now())",
        [id, runId, snapshot],
      );
      ids.push(id);
    }
    const status =
      !ids.length && result.missing_items.length
        ? "needs_evidence"
        : "completed";
    const summary = {
      reason: result.reason,
      missing_items: result.missing_items,
      cognition_ids: ids,
    };
    await db.query(
      "UPDATE cognition_extraction_runs SET status=$2,result=$3,model_name=$4,completed_at=now() WHERE run_id=$1",
      [runId, status, summary, result.model_name || null],
    );
    return { ...summary, status };
  });
}
export async function extractNext(retryId) {
  const job = await transaction(async (db) => {
    await expireExtractionRuns(db);
    const condition = retryId
      ? "p.status='pending_cognition' AND p.proposal_id=$1 AND NOT EXISTS (SELECT 1 FROM cognition_extraction_runs WHERE proposal_id=p.proposal_id AND status IN ('running','completed'))"
      : available;
    const { rows } = await db.query(
      `SELECT p.proposal_id,p.trace_id FROM analysis_proposals p WHERE p.signal_deleted_at IS NULL AND ${condition}
       AND EXISTS (SELECT 1 FROM metadata_main src WHERE src.data_id=p.source_data_id AND src.current_version=p.source_version AND src.status='ready') ORDER BY p.created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
      retryId ? [retryId] : [],
    );
    if (!rows.length) return null;
    const runId = "ce_" + randomUUID();
    await db.query(
      "INSERT INTO cognition_extraction_runs(run_id,proposal_id,trace_id,status,prompt_version) VALUES($1,$2,$3,'running',$4)",
      [runId, rows[0].proposal_id, rows[0].trace_id, promptVersion],
    );
    return { proposalId: rows[0].proposal_id, runId };
  });
  if (!job) return { status: "empty", reason: "暂无可领取线索" };
  try {
    const input = await transaction(async (db) => {
      const p = await currentSource(db, job.proposalId);
      return { ...prepareSource(p), related_cognitions: await related(db, p) };
    });
    const content = JSON.stringify(input);
    if (
      /sk-(?:ant-|proj-|live_)?[a-zA-Z0-9_-]{25,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(
        content,
      )
    )
      throw fail("资料含凭据，请先脱敏并重新分类");
    await pool.query(
      "UPDATE cognition_extraction_runs SET input_hash=$2 WHERE run_id=$1",
      [job.runId, hash(content)],
    );
    const response = await fetch(`${cognitionAgentBaseUrl}/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: content,
      signal: AbortSignal.timeout(175000),
    });
    const payload = await response.json();
    if (!response.ok) throw Error(payload.error || "提炼服务调用失败");
    for (const key of [
      "proposal_id",
      "source_data_id",
      "source_version",
      "trace_id",
    ])
      if (payload[key] !== input[key]) throw Error("模型返回的任务标识不匹配");
    return await finishRun(job.runId, verify(payload, input), input);
  } catch (e) {
    await pool.query(
      "UPDATE cognition_extraction_runs SET status=$2,error_code=$3,completed_at=now() WHERE run_id=$1 AND status='running'",
      [
        job.runId,
        e.status === 409 ? "needs_evidence" : "failed",
        e.message.slice(0, 300),
      ],
    );
    throw e;
  }
}
async function listSignals({ mode, ids } = {}) {
  const parameters = [];
  let statusFilter = "";
  if (mode !== undefined) {
    statusFilter = "AND recent.status IS NULL";
  } else if (ids) {
    parameters.push(ids);
    statusFilter = "AND p.proposal_id=ANY($1::text[]) AND (recent.status IS NULL OR recent.status IN ('failed','needs_evidence'))";
  }
  let limit = "";
  if (Number.isInteger(mode)) {
    parameters.push(mode);
    limit = `LIMIT $${parameters.length}`;
  }
  const { rows } = await pool.query(
    `SELECT p.proposal_id, p.xmin::text || ':' || coalesce(recent.revision,'') AS row_revision,
            p.source_data_id, p.source_version, p.label, p.title,
            p.summary, p.confidence, p.rationale, p.created_at, p.evidence,
            m.title AS source_title, m.ingested_at AS source_ingested_at,
            m.source_object_type, a.input_truncated,
            coalesce(recent.status,'pending') AS status,
            recent.error_code, recent.result, recent.started_at, recent.completed_at
       FROM analysis_proposals p ${sourceJoin}
       JOIN agent_analysis_runs a ON a.run_id=p.run_id
       LEFT JOIN LATERAL (
         SELECT r.status,r.error_code,r.result,r.started_at,r.completed_at,r.xmin::text AS revision
         FROM cognition_extraction_runs r WHERE r.proposal_id=p.proposal_id
         ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1
       ) recent ON true
       WHERE p.signal_deleted_at IS NULL AND p.status='pending_cognition' AND ${versionGate} ${statusFilter}
       ORDER BY p.created_at, p.proposal_id ${limit}`,
    parameters,
  );
  return rows;
}

async function listCandidates({ compact = false, id } = {}) {
  const columns = compact
    ? "c.cognition_id,c.version,c.proposal_status,c.publication_status,c.created_at,c.updated_at, c.snapshot->>'name' AS name"
    : `c.*,
       (SELECT jsonb_agg(to_jsonb(e) || jsonb_build_object('source_title',src.title,'source_text',a.extracted_text))
        FROM cognition_evidence_spans e
        JOIN information_assets a ON a.data_id=e.source_data_id AND a.version=e.source_version
        JOIN metadata_main src ON src.data_id=e.source_data_id
        WHERE e.evidence_id IN (SELECT jsonb_array_elements_text(c.snapshot->'evidence_refs')
        UNION SELECT jsonb_array_elements_text(c.snapshot->'counterevidence_refs'))) AS evidence, review.reason AS review_note`;
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (c.cognition_id) ${columns}, c.xmin::text AS row_revision, m.title AS source_title, review.decision AS review_decision
       FROM cognition_candidates c JOIN cognition_extraction_runs r USING(run_id) JOIN analysis_proposals p USING(proposal_id)
       ${sourceJoin}
       LEFT JOIN LATERAL (
         SELECT decision,reason FROM cognition_reviews v
         WHERE v.cognition_id=c.cognition_id AND v.version=c.version ORDER BY reviewed_at DESC, review_id DESC LIMIT 1
       ) review ON true
       WHERE ${versionGate} AND c.deleted_at IS NULL AND c.proposal_status<>'superseded' AND NOT (c.snapshot ? 'transit')
       ${id ? "AND c.cognition_id=$1" : ""}
       ORDER BY c.cognition_id,c.version DESC`,
    id ? [id] : [],
  );
  for (const candidate of rows) {
    for (const evidence of candidate.evidence || []) {
      const range = /^character_range:(\d+)-(\d+)$/.exec(evidence.location);
      if (range) {
        evidence.paragraph = evidence.source_text.slice(
          Math.max(0, Number(range[1]) - 150),
          Number(range[2]) + 150,
        );
      }
      delete evidence.source_text;
    }
  }
  return rows.sort((a, b) => b.updated_at - a.updated_at);
}

export async function cognitionCandidate(id) {
  if (!id) throw invalid("请选择认知候选");
  const [candidate] = await listCandidates({ id });
  if (!candidate) throw Object.assign(new Error("候选已不可用，请刷新审核列表"), { status: 404 });
  return candidate;
}

export async function listCognitionCandidatesInTransit(query = "") {
  const { rows } = await pool.query(
    `SELECT c.cognition_id AS data_id, c.xmin::text AS row_revision, c.version AS asset_version, c.created_at AS ingested_at,
            c.snapshot->>'name' AS title, c.snapshot->>'claim' AS preview,
            (c.snapshot->'transit'->>'moved_at')::timestamptz AS moved_at
       FROM cognition_candidates c JOIN cognition_extraction_runs r USING(run_id)
       JOIN analysis_proposals p USING(proposal_id) ${sourceJoin}
      WHERE ${versionGate} AND c.owner_id='local_user' AND c.deleted_at IS NULL AND c.proposal_status<>'superseded'
        AND c.snapshot ? 'transit'
        AND (c.snapshot->>'name' ILIKE $1 OR c.snapshot->>'claim' ILIKE $1)
      ORDER BY moved_at DESC, c.cognition_id`,
    [`%${query}%`],
  );
  return rows.map((row) => ({
    ...row,
    bucket: "transit",
    original_bucket: "cognition",
    transit_kind: "cognition_candidate",
    record_status: "transit",
  }));
}

export async function dashboard({ compact = false } = {}) {
  if (!pool) throw fail("数据库尚未连接");
  await expireExtractionRuns(pool);
  const [signals, candidates] = await Promise.all([listSignals(), listCandidates({ compact })]);
  const pendingItems = signals.filter((signal) => signal.status === "pending");
  const activity = { running: extractionBusy, batch: lastBatch };
  if (compact) return { signals, candidates, ...activity };
  const runs = signals.filter((signal) => signal.started_at).sort((a, b) => b.started_at - a.started_at);
  return { pending: pendingItems.length, pending_items: pendingItems, candidates, runs: runs.slice(0, 100), ...activity };
}

export async function runCognitionExtraction(body) {
  if (!pool) throw fail("数据库尚未连接");
  if (extractionBusy) throw fail("已有认知提炼任务正在运行");
  const { automatic_mode: mode, proposal_ids: ids, retry_id: retryId } = body;
  if (mode !== undefined && (!["all", 5, 10, 20, 30, 40, 50].includes(mode) || ids !== undefined || retryId !== undefined)) {
    throw invalid("请选择有效的自动提炼数量");
  }
  if (ids !== undefined && (!Array.isArray(ids) || ids.length < 1
    || ids.some((id) => typeof id !== "string" || !id.trim()) || retryId !== undefined)) {
    throw invalid("请至少勾选一条有效的可提炼线索");
  }
  if (retryId !== undefined && (typeof retryId !== "string" || !retryId.trim())) {
    throw invalid("请选择有效的认知线索");
  }
  extractionBusy = true;
  if (mode === undefined && ids === undefined) {
    try {
      return { status: 200, result: await extractNext(retryId) };
    } finally {
      extractionBusy = false;
    }
  }

  try {
    await expireExtractionRuns(pool);
    const signals = await listSignals({ mode, ids });
    if (ids && signals.length !== new Set(ids).size) {
      throw fail("部分线索已不可提炼，请刷新队列后重新选择");
    }
    if (!signals.length) throw fail("暂无待提炼线索");
    const batch = {
      total: signals.length,
      processed: 0,
      completed: 0,
      failed: 0,
      needs_evidence: 0,
      skipped: 0,
      current_item: null,
      error: null,
      finished_at: null,
    };
    lastBatch = batch;
    processCognitionBatch(signals, batch).catch((error) => {
      batch.error = error.message || "提炼任务中断";
    }).finally(() => {
      batch.current_item = null;
      batch.finished_at = new Date().toISOString();
      extractionBusy = false;
    });
    return { status: 202, result: batch };
  } catch (error) {
    extractionBusy = false;
    throw error;
  }
}

async function processCognitionBatch(signals, batch) {
  for (const signal of signals) {
    batch.current_item = { proposal_id: signal.proposal_id, title: signal.title || signal.source_title };
    try {
      const result = await extractNext(signal.proposal_id);
      if (result.status === "empty") batch.skipped += 1;
      else batch[result.status] += 1;
    } catch (error) {
      if (error.status === 409) batch.needs_evidence += 1;
      else batch.failed += 1;
    }
    batch.processed += 1;
  }
}
async function lockedCandidate(db, id, v, { allowTransit = false } = {}) {
  const { rows } = await db.query(
    `SELECT c.*,r.proposal_id FROM cognition_candidates c JOIN cognition_extraction_runs r USING(run_id)
    WHERE c.cognition_id=$1 ORDER BY c.version DESC LIMIT 1 FOR UPDATE OF c`,
    [id],
  );
  const candidate = rows[0];
  if (
    !candidate ||
    candidate.deleted_at ||
    candidate.version !== v ||
    candidate.owner_id !== "local_user"
  )
    throw fail("候选版本已变更，请刷新后重审");
  if (candidate.snapshot.transit && !allowTransit) throw fail("候选已转入中转区，请先恢复审核");
  const source = await currentSource(db, candidate.proposal_id);
  return { candidate, source };
}

async function setCandidateTransit(db, candidate, source, move, note = "") {
  const snapshot = { ...candidate.snapshot };
  if (move) snapshot.transit = { moved_at: new Date().toISOString() };
  else delete snapshot.transit;
  await db.query(
    "UPDATE cognition_candidates SET snapshot=$3,updated_at=now() WHERE cognition_id=$1 AND version=$2",
    [candidate.cognition_id, candidate.version, snapshot],
  );
  await db.query(
    `INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data)
     VALUES($1,$2,$3,$4,'local_user',$5,'success',$6)`,
    [
      "audit_" + randomUUID(),
      move ? "cognition_candidate_moved_to_transit" : "cognition_candidate_restored_from_transit",
      source.source_data_id,
      source.trace_id,
      move ? "hold_cognition_candidate" : "resume_cognition_review",
      { cognition_id: candidate.cognition_id, version: candidate.version, reason: note },
    ],
  );
}

export async function restoreCognitionCandidate(id, version) {
  if (typeof id !== "string" || !Number.isInteger(version)) throw invalid("请选择要恢复审核的认知候选");
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);
    const { candidate, source } = await lockedCandidate(db, id, version, { allowTransit: true });
    if (candidate.snapshot.transit) await setCandidateTransit(db, candidate, source, false);
    return { status: "restored" };
  });
}

export async function reviewCognition(id, body) {
  const v = body.version,
    decision = body.decision,
    note = String(body.reason || "")
      .trim()
      .slice(0, 4000);
  if (
    !["confirmed", "returned", "disputed", "revised", "publish", "transit"].includes(
      decision,
    ) ||
    !Number.isInteger(v)
  )
    throw fail("审核操作或版本无效");
  const result = await transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);
    const { candidate: c, source } = await lockedCandidate(db, id, v, { allowTransit: decision === "transit" });
    if (decision === "transit") {
      if (c.proposal_status === "confirmed") throw fail("候选已确认，请刷新审核列表");
      if (!c.snapshot.transit) await setCandidateTransit(db, c, source, true, note);
      return "transit";
    }
    if (c.proposal_status === "confirmed") {
      if (!["publish", "confirmed"].includes(decision))
        throw fail("已确认版本不可直接修改");
      return c.publication_status === "published" ? "published" : "awaiting";
    }
    if (decision === "publish") throw fail("请先确认候选");
    if (decision !== "confirmed" && !note) throw fail("请填写审核意见");
    const s = { ...c.snapshot };
    const refs = [...s.evidence_refs, ...s.counterevidence_refs];
    if (decision === "revised") {
      const edited = body.edited || {};
      for (const field of [
        "claim",
        "subject_id",
        "decision_effect",
        "operationalization",
      ]) {
        if (typeof edited[field] === "string")
          s[field] = edited[field].trim().slice(0, 4000);
      }
      if (typeof edited.scope === "string")
        s.context = { ...s.context, scope: edited.scope.trim().slice(0, 4000) };
      if (
        !s.claim ||
        !s.context.scope ||
        !s.subject_id ||
        !s.decision_effect ||
        !s.operationalization
      )
        throw fail("请补齐判断主体、判断、范围和行动说明");
      s.version = v + 1;
      s.supersedes_version = v;
      if (body.resolve_missing === true) s.missing_items = [];
      await db.query(
        "INSERT INTO cognition_candidates(cognition_id,version,run_id,snapshot,owner_id,proposal_status) VALUES($1,$2,$3,$4,'local_user','proposed')",
        [id, v + 1, c.run_id, s],
      );
      await db.query(
        "UPDATE cognition_candidates SET proposal_status='superseded',updated_at=now() WHERE cognition_id=$1 AND version=$2",
        [id, v],
      );
    } else {
      if (decision === "confirmed") {
        if (
          c.proposal_status === "disputed" ||
          !s.subject_id ||
          s.missing_items?.length
        )
          throw fail("请先修订并核实主体、争议或待补事项");
        s.confirmed_by = "local_user";
        s.confirmed_at = new Date().toISOString();
      }
      const status = decision === "returned" ? "proposed" : decision;
      await db.query(
        "UPDATE cognition_candidates SET proposal_status=$3,snapshot=$4,publication_status=$5,updated_at=now() WHERE cognition_id=$1 AND version=$2",
        [
          id,
          v,
          status,
          s,
          decision === "confirmed" ? "awaiting" : "unpublished",
        ],
      );
    }
    await db.query(
      `INSERT INTO cognition_reviews VALUES($1,$2,$3,'local_user',$4,$5,$6,now())`,
      [
        "review_" + randomUUID(),
        id,
        v,
        decision,
        note || "负责人核对原文并确认此版本",
        JSON.stringify(refs),
      ],
    );
    return decision === "confirmed" ? "awaiting" : decision;
  });
  if (result !== "awaiting") return { status: result };
  try {
    return await publish(id, v);
  } catch (error) {
    await pool.query(
      "UPDATE cognition_candidates SET publication_status='retry',updated_at=now() WHERE cognition_id=$1 AND version=$2 AND publication_status<>'published' AND deleted_at IS NULL",
      [id, v],
    );
    throw fail("确认已保存，发布待重试。" + error.message);
  }
}
async function publish(id, v) {
  const { candidate } = await transaction((db) => lockedCandidate(db, id, v));
  const s = candidate.snapshot;
  const chunks = splitText(
    [
      s.name,
      s.claim,
      s.context.scope,
      ...s.trigger_conditions,
      s.decision_effect,
      s.operationalization,
      ...s.exceptions,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const vectors = await embedTexts(chunks.map((c) => c.content));
  return transaction(async (db) => {
    const { candidate: c, source } = await lockedCandidate(db, id, v);
    if (c.publication_status === "published") return { status: "published" };
    if (c.proposal_status !== "confirmed") throw fail("仅可发布已确认版本");
    const now = new Date().toISOString();
    const snapshot = {
      ...s,
      proposal_status: "confirmed",
      created_at: c.created_at,
      updated_at: now,
    };
    const meta = {
      source: {
        source_system: "ai_brain",
        source_object_type: "ai_cognition",
        source_data_id: source.source_data_id,
        source_version: source.source_version,
      },
      acl_ref: "local_user_only",
      cognition: snapshot,
    };
    await db.query(
      `INSERT INTO metadata_main(data_id,trace_id,type_code,bucket,source_system,source_object_id,source_object_type,title,current_version,status,sensitivity,owner_id,metadata)
      VALUES($1,$2,'AI-COGNITION','cognition','ai_brain',$3,'ai_cognition',$4,$5,'confirmed',$6,'local_user',$7)
      ON CONFLICT(data_id) DO UPDATE SET current_version=excluded.current_version,title=excluded.title,metadata=excluded.metadata,updated_at=now()`,
      [
        id,
        source.trace_id,
        source.proposal_id,
        s.name,
        v,
        source.sensitivity,
        meta,
      ],
    );
    await db.query(
      "INSERT INTO metadata_version(data_id,version,change_type,operator_ref,snapshot,trace_id) VALUES($1,$2,'cognition_confirmed','local_user',$3,$4)",
      [id, v, snapshot, source.trace_id],
    );
    await db.query(
      `INSERT INTO cognition_entries VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'confirmed','local_user')`,
      [
        id,
        v,
        s.type,
        s.claim,
        s.context,
        JSON.stringify(s.trigger_conditions),
        JSON.stringify(s.exceptions),
        s.confidence,
        JSON.stringify(s.evidence_refs),
        JSON.stringify(s.counterevidence_refs),
      ],
    );
    const spans = await db.query(
      `SELECT e.*,a.extracted_text FROM cognition_evidence_spans e
        JOIN metadata_main m ON m.data_id=e.source_data_id AND m.current_version=e.source_version
        JOIN information_assets a ON a.data_id=e.source_data_id AND a.version=e.source_version
        WHERE e.evidence_id=ANY($1::text[]) AND m.status='ready'
          AND m.metadata->>'acl_ref'='local_user_only' AND a.extraction_status='ready'
          AND a.permission_ref IN ('user_selected_file','approved_workspace_collection','automatic_codex_session_collection')
        ORDER BY m.data_id FOR SHARE OF m,a`,
      [[...s.evidence_refs, ...s.counterevidence_refs]],
    );
    if (spans.rowCount !== new Set([...s.evidence_refs,...s.counterevidence_refs]).size) throw fail("证据来源已变更");
    for (const e of spans.rows) {
      const match = /^character_range:(\d+)-(\d+)$/.exec(e.location);
      if (
        !match ||
        e.extracted_text.slice(+match[1], +match[2]) !== e.excerpt
      )
        throw fail("证据已变更");
      await db.query(
        "INSERT INTO metadata_ref(ref_id,from_data_id,from_version,to_data_id,to_version,source_locator,relation_type,trace_id) VALUES($1,$2,$3,$4,$5,$6,'derived_from',$7)",
        [
          "ref_" + randomUUID(),
          id,
          v,
          e.source_data_id,
          e.source_version,
          e.location,
          source.trace_id,
        ],
      );
    }
    for (const [index, chunk] of chunks.entries()) {
      await db.query(
        "INSERT INTO search_chunks(chunk_id,data_id,version,collection_code,chunk_number,search_text,embedding,embedding_model,source_locator) VALUES($1,$2,$3,'cognition',$4,$5,$6::vector,$7,$8)",
        [
          id + "_" + v + "_" + index,
          id,
          v,
          index,
          chunk.content,
          vectorParameter(vectors[index]),
          embeddingModel,
          "character_range:" + chunk.start + "-" + chunk.end,
        ],
      );
    }
    await db.query(
      "INSERT INTO audit_events(event_id,event_type,data_id,trace_id,actor_ref,purpose,result,event_data) VALUES($1,'cognition_published',$2,$3,'local_user','publish_confirmed_version','success',$4)",
      [
        "audit_" + randomUUID(),
        id,
        source.trace_id,
        {
          version: v,
          proposal_id: source.proposal_id,
          source_data_id: source.source_data_id,
        },
      ],
    );
    await db.query(
      "UPDATE cognition_candidates SET publication_status='published',updated_at=now() WHERE cognition_id=$1 AND version=$2",
      [id, v],
    );
    return { status: "published" };
  });
}
