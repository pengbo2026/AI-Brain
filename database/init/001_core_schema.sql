CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS metadata_main (
    data_id text PRIMARY KEY,
    trace_id text NOT NULL,
    type_code text NOT NULL,
    bucket text NOT NULL CHECK (bucket IN ('information', 'knowledge', 'tool', 'cognition')),
    source_system text NOT NULL CHECK (source_system IN ('codex', 'ai_brain')),
    source_object_id text,
    source_object_type text NOT NULL,
    title text NOT NULL,
    file_ref text,
    content_hash text,
    current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0),
    status text NOT NULL,
    sensitivity text NOT NULL DEFAULT 'internal',
    owner_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    ingested_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    schema_version text NOT NULL DEFAULT '1.0',
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS metadata_main_bucket_status_idx
    ON metadata_main (bucket, status);
CREATE INDEX IF NOT EXISTS metadata_main_source_received_idx
    ON metadata_main (source_system, ingested_at DESC);
CREATE INDEX IF NOT EXISTS metadata_main_trace_id_idx
    ON metadata_main (trace_id);
CREATE INDEX IF NOT EXISTS metadata_main_content_hash_idx
    ON metadata_main (content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS metadata_main_metadata_idx
    ON metadata_main USING gin (metadata);

CREATE TABLE IF NOT EXISTS metadata_version (
    data_id text NOT NULL REFERENCES metadata_main(data_id),
    version integer NOT NULL CHECK (version > 0),
    change_type text NOT NULL,
    operator_ref text NOT NULL,
    snapshot jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    trace_id text NOT NULL,
    PRIMARY KEY (data_id, version)
);

CREATE TABLE IF NOT EXISTS metadata_ref (
    ref_id text PRIMARY KEY,
    from_data_id text NOT NULL REFERENCES metadata_main(data_id),
    from_version integer NOT NULL,
    to_data_id text,
    to_version integer,
    target_ref text,
    relation_type text NOT NULL,
    source_locator text,
    created_at timestamptz NOT NULL DEFAULT now(),
    trace_id text NOT NULL,
    CHECK (to_data_id IS NOT NULL OR target_ref IS NOT NULL),
    FOREIGN KEY (from_data_id, from_version) REFERENCES metadata_version(data_id, version)
);

CREATE INDEX IF NOT EXISTS metadata_ref_from_idx
    ON metadata_ref (from_data_id, from_version);
CREATE INDEX IF NOT EXISTS metadata_ref_target_idx

    ON metadata_ref (to_data_id, to_version);

CREATE TABLE IF NOT EXISTS information_assets (
    data_id text NOT NULL REFERENCES metadata_main(data_id),
    version integer NOT NULL,
    source_id text NOT NULL,
    permission_ref text NOT NULL,
    media_type text NOT NULL,
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    extraction_status text NOT NULL,
    extracted_text text NOT NULL DEFAULT '',
    source_created_at timestamptz,
    retention_policy text,
    analysis_deleted_at timestamptz,
    media_deleted_at timestamptz,
    PRIMARY KEY (data_id, version)
);

CREATE TABLE IF NOT EXISTS knowledge_entries (
    data_id text NOT NULL REFERENCES metadata_main(data_id),
    version integer NOT NULL,
    knowledge_type text NOT NULL,
    domain text NOT NULL,
    summary text NOT NULL,
    content jsonb NOT NULL,
    scope jsonb NOT NULL DEFAULT '{}'::jsonb,
    valid_from timestamptz,
    valid_until timestamptz,
    conflict_status text NOT NULL DEFAULT 'none_known',
    limitations jsonb NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (data_id, version)
);

CREATE TABLE IF NOT EXISTS cognition_entries (
    data_id text NOT NULL REFERENCES metadata_main(data_id),
    version integer NOT NULL,
    cognition_type text NOT NULL,
    claim text NOT NULL,
    context jsonb NOT NULL DEFAULT '{}'::jsonb,
    trigger_conditions jsonb NOT NULL DEFAULT '[]'::jsonb,
    exceptions jsonb NOT NULL DEFAULT '[]'::jsonb,
    confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    counterevidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    proposal_status text NOT NULL,
    owner_id text NOT NULL,
    PRIMARY KEY (data_id, version)
);

CREATE TABLE IF NOT EXISTS tool_components (
    data_id text NOT NULL REFERENCES metadata_main(data_id),
    version integer NOT NULL,
    component_type text NOT NULL,
    publisher text NOT NULL,
    content_hash text NOT NULL,
    input_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
    output_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
    capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
    side_effect_class text NOT NULL,
    dependencies jsonb NOT NULL DEFAULT '[]'::jsonb,
    release_status text NOT NULL,
    validation_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (data_id, version)
);

CREATE TABLE IF NOT EXISTS search_chunks (
    chunk_id text PRIMARY KEY,
    data_id text NOT NULL,
    version integer NOT NULL,
    collection_code text NOT NULL CHECK (collection_code IN ('information', 'knowledge', 'tool', 'cognition')),
    chunk_number integer NOT NULL CHECK (chunk_number >= 0),
    search_text text NOT NULL,
    embedding vector(1024),
    embedding_model text,
    source_locator text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_id, version, chunk_number),
    FOREIGN KEY (data_id, version) REFERENCES metadata_version(data_id, version)
);

CREATE INDEX IF NOT EXISTS search_chunks_collection_idx
    ON search_chunks (collection_code, data_id, version);
CREATE INDEX IF NOT EXISTS search_chunks_text_idx
    ON search_chunks USING gin (to_tsvector('simple', search_text));
CREATE INDEX IF NOT EXISTS search_chunks_chinese_trigram_idx
    ON search_chunks USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS search_chunks_embedding_hnsw_idx
    ON search_chunks USING hnsw (embedding vector_cosine_ops)
    WHERE embedding IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit_events (
    event_id text PRIMARY KEY,
    event_type text NOT NULL,
    data_id text,
    trace_id text NOT NULL,
    actor_ref text NOT NULL,
    purpose text NOT NULL,
    result text NOT NULL,
    reason_code text,
    event_data jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_events_trace_id_idx
    ON audit_events (trace_id, occurred_at);
CREATE INDEX IF NOT EXISTS audit_events_data_id_idx
    ON audit_events (data_id, occurred_at DESC);
