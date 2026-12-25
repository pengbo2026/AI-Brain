CREATE TABLE IF NOT EXISTS library_relations (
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
);

CREATE INDEX IF NOT EXISTS library_relations_subject_idx
  ON library_relations(subject_data_id, subject_version, review_status);
CREATE INDEX IF NOT EXISTS library_relations_object_idx
  ON library_relations(object_data_id, object_version, review_status);
CREATE INDEX IF NOT EXISTS library_relations_evidence_idx
  ON library_relations(evidence_data_id, evidence_version) WHERE evidence_data_id IS NOT NULL;