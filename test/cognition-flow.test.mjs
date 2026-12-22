import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

// Opt-in: uses the configured model on synthetic material and a disposable schema.
test(
  "synthetic cognition: classify, extract, revise, recover failed publication and retrieve",
  {
    skip: process.env.COGNITION_INTEGRATION !== "1",
  },
  async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const schema = "test_cognition_" + randomUUID().replaceAll("-", "");
    await admin.connect();
    await admin.query("CREATE SCHEMA " + schema);
    const configured = new URL(process.env.DATABASE_URL);
    configured.searchParams.set(
      "options",
      "-c search_path=" + schema + ",public",
    );
    process.env.DATABASE_URL = configured.href;
    const { pool, closeDatabase, searchDatabaseSemantically } = await import(
      "../database.mjs"
    );
    const { dashboard, extractNext, reviewCognition } = await import(
      "../cognition-workflow.mjs"
    );
    try {
      for (const file of [
        "001_core_schema.sql",
        "002_agent_analysis.sql",
        "003_analysis_segment_progress.sql",
        "004_cognition_extraction.sql",
      ]) {
        await pool.query(
          await readFile(
            new URL("../database/init/" + file, import.meta.url),
            "utf8",
          ),
        );
      }
      const text =
        "运营负责人王明：客户甲曝光下降时，我总是先核对发布排期，再考虑修改内容。这条排查顺序仅适用于客户甲。";
      async function seed(id, content, label) {
        await pool.query(
          "INSERT INTO metadata_main(data_id,trace_id,type_code,bucket,source_system,source_object_type,title,status,metadata) VALUES($1,'synthetic','test','information','codex','codex_task_output','合成验收','ready',$2)",
          [id, { acl_ref: "local_user_only" }],
        );
        await pool.query(
          "INSERT INTO metadata_version(data_id,version,change_type,operator_ref,snapshot,trace_id) VALUES($1,1,'test','fixture','{}','synthetic')",
          [id],
        );
        await pool.query(
          "INSERT INTO information_assets(data_id,version,source_id,permission_ref,media_type,byte_size,extraction_status,extracted_text) VALUES($1,1,$1,'user_selected_file','text/plain',100,'ready',$2)",
          [id, content],
        );
        await pool.query(
          "INSERT INTO agent_analysis_runs(run_id,data_id,source_version,trace_id,model_name,analysis_version,status,input_hash,input_end) VALUES($1,$1,1,'test-trace','fixture','1','completed','test',$2)",
          [id, content.length],
        );
        await pool.query(
          "INSERT INTO analysis_proposals(proposal_id,run_id,source_data_id,source_version,label,confidence,rationale,evidence,status,trace_id) VALUES($1,$1,$1,1,$2,0.9,'合成转交',$3,'pending_cognition','test-trace')",
          [
            id,
            label,
            JSON.stringify([
              {
                source_data_id: id,
                source_version: 1,
                source_locator: "character_range:0-" + content.length,
                chunk_id: "s1",
                quote: content,
              },
            ]),
          ],
        );
      }
      await seed("test_rule", text, "knowledge");
      assert.equal((await dashboard()).pending, 1);
      const result = await extractNext();
      assert.equal(result.status, "completed");
      const [id] = result.cognition_ids;
      assert.ok(id);
      assert.equal((await extractNext()).status, "empty");
      const [c] = (await dashboard()).candidates;
      assert.ok(c.evidence.every((e) => text.includes(e.excerpt)));
      assert.equal(
        (await pool.query("SELECT count(*)::int AS n FROM cognition_entries"))
          .rows[0].n,
        0,
      );
      await reviewCognition(id, {
        version: 1,
        decision: "returned",
        reason: "明确判断主体",
      });
      await reviewCognition(id, {
        version: 1,
        decision: "revised",
        edited: { subject_id: "王明", scope: "仅限客户甲" },
        resolve_missing: true,
        reason: "已核对原文限定",
      });
      await assert.rejects(
        reviewCognition(id, { version: 1, decision: "confirmed" }),
        /版本已变更/,
      );
      await pool.query(
        "ALTER TABLE audit_events ADD CONSTRAINT test_publish_failure CHECK(event_type<>'cognition_published')",
      );
      await assert.rejects(
        reviewCognition(id, { version: 2, decision: "confirmed" }),
        /确认已保存/,
      );
      assert.equal(
        (await pool.query("SELECT count(*)::int AS n FROM cognition_entries"))
          .rows[0].n,
        0,
      );
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_publish_failure",
      );
      assert.equal(
        (await reviewCognition(id, { version: 2, decision: "publish" })).status,
        "published",
      );
      assert.equal(
        (await reviewCognition(id, { version: 2, decision: "confirmed" }))
          .status,
        "published",
      );
      const search = () =>
        searchDatabaseSemantically({
          query: "客户甲曝光下降先做什么",
          bucket: "cognition",
        });
      assert.ok((await search()).some((row) => row.data_id === id));
      await pool.query(
        "UPDATE information_assets SET permission_ref='revoked' WHERE data_id='test_rule'",
      );
      assert.equal((await search()).length, 0);
      await seed(
        "test_fact",
        "周报数据：本周曝光量 3200 次，较上周下降 18%。",
        "cognition_signal",
      );
      const fact = await extractNext();
      assert.deepEqual(fact.cognition_ids, []);
    } finally {
      await closeDatabase();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
