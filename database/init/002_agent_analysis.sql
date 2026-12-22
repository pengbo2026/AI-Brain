CREATE TABLE IF NOT EXISTS agent_analysis_runs (
    run_id text PRIMARY KEY,
    data_id text NOT NULL REFERENCES metadata_main(data_id),
    source_version integer NOT NULL CHECK (source_version > 0),
    trace_id text NOT NULL,
    model_name text NOT NULL,
    analysis_version text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    input_hash text NOT NULL,
    input_truncated boolean NOT NULL DEFAULT false,
    result jsonb,
    error_code text,
    error_message text,
    started_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS agent_analysis_runs_data_version_idx
    ON agent_analysis_runs (data_id, source_version, started_at DESC);

CREATE TABLE IF NOT EXISTS analysis_proposals (
    proposal_id text PRIMARY KEY,
    run_id text NOT NULL REFERENCES agent_analysis_runs(run_id),
    source_data_id text NOT NULL REFERENCES metadata_main(data_id),
    source_version integer NOT NULL CHECK (source_version > 0),
    label text NOT NULL CHECK (label IN ('knowledge', 'tool', 'cognition_signal', 'no_action', 'uncertain')),
    confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    title text,
    summary text,
    candidate jsonb,
    rationale text NOT NULL,
    evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
    target_data_id text,
    status text NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'accepted', 'rejected', 'pending_cognition', 'no_action')),
    reviewed_by text,
    review_note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    reviewed_at timestamptz,
    deleted_at timestamptz,
    signal_deleted_at timestamptz,
    trace_id text NOT NULL,
    UNIQUE (run_id, proposal_id)
);

CREATE INDEX IF NOT EXISTS analysis_proposals_review_idx
    ON analysis_proposals (status, created_at DESC);
CREATE INDEX IF NOT EXISTS analysis_proposals_source_idx
    ON analysis_proposals (source_data_id, source_version);

