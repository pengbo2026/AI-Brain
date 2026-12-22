BEGIN;

ALTER TABLE search_chunks
    ALTER COLUMN embedding TYPE vector(1024)
    USING embedding::vector(1024);

CREATE INDEX IF NOT EXISTS search_chunks_embedding_hnsw_idx
    ON search_chunks USING hnsw (embedding vector_cosine_ops)
    WHERE embedding IS NOT NULL;

COMMIT;
