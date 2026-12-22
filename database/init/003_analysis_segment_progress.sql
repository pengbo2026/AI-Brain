ALTER TABLE agent_analysis_runs
    ADD COLUMN IF NOT EXISTS input_start integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS input_end integer NOT NULL DEFAULT 0;

UPDATE agent_analysis_runs r
   SET input_start = 0,
       input_end = length(i.extracted_text)
  FROM information_assets i
 WHERE i.data_id = r.data_id
   AND i.version = r.source_version
   AND r.status = 'completed'
   AND r.input_truncated = false
   AND r.input_end = 0;

CREATE INDEX IF NOT EXISTS agent_analysis_runs_progress_idx
    ON agent_analysis_runs (data_id, source_version, status, input_end);
