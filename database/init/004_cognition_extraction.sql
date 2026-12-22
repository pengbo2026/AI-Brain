CREATE TABLE IF NOT EXISTS cognition_extraction_runs (
  run_id text PRIMARY KEY,
  proposal_id text NOT NULL REFERENCES analysis_proposals(proposal_id),
  trace_id text NOT NULL,
  input_hash text, model_name text, prompt_version text, schema_version text NOT NULL DEFAULT '1.0',
  status text NOT NULL CHECK(status IN ('running','completed','needs_evidence','failed')),
  result jsonb, error_code text, started_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS cognition_run_proposal_idx ON cognition_extraction_runs(proposal_id, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS cognition_one_active ON cognition_extraction_runs(proposal_id) WHERE status='running';
CREATE TABLE IF NOT EXISTS cognition_candidates (
  cognition_id text NOT NULL, version integer NOT NULL CHECK(version>0),
  run_id text NOT NULL REFERENCES cognition_extraction_runs(run_id),
  snapshot jsonb NOT NULL, owner_id text NOT NULL, proposal_status text NOT NULL,
  publication_status text NOT NULL DEFAULT 'unpublished',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY(cognition_id,version)
);
CREATE TABLE IF NOT EXISTS cognition_evidence_spans (
  evidence_id text PRIMARY KEY, source_data_id text NOT NULL, source_version integer NOT NULL,
  source_id text NOT NULL, chunk_id text NOT NULL, excerpt text NOT NULL, location text NOT NULL,
  context_note text NOT NULL, source_locator text NOT NULL,
  FOREIGN KEY(source_data_id,source_version) REFERENCES information_assets(data_id,version)
);
CREATE TABLE IF NOT EXISTS cognition_reviews (
  review_id text PRIMARY KEY, cognition_id text NOT NULL, version integer NOT NULL,
  reviewer_id text NOT NULL, decision text NOT NULL, reason text NOT NULL,
  evidence_refs jsonb NOT NULL, reviewed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(cognition_id,version) REFERENCES cognition_candidates(cognition_id,version)
);
