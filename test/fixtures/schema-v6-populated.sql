PRAGMA foreign_keys = ON;

CREATE TABLE memories (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
  pinned INTEGER NOT NULL, repository_path TEXT NOT NULL, branch TEXT,
  source_session_id TEXT, source_entry_id TEXT, created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, supersedes_id TEXT
);
CREATE INDEX memories_scope_status ON memories(repository_path, branch, status);
CREATE TABLE memory_keywords (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL, PRIMARY KEY (memory_id, keyword)
);
CREATE VIRTUAL TABLE memory_fts USING fts5(
  memory_id UNINDEXED, content, keywords, tokenize='trigram'
);
CREATE TABLE injections (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, session_entry_id TEXT,
  prompt_excerpt TEXT NOT NULL, token_budget INTEGER NOT NULL,
  estimated_tokens INTEGER NOT NULL, candidate_count INTEGER NOT NULL,
  injected_count INTEGER NOT NULL, omitted_count INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE injection_items (
  injection_id TEXT NOT NULL REFERENCES injections(id) ON DELETE CASCADE,
  memory_id_snapshot TEXT NOT NULL, position INTEGER NOT NULL, score REAL NOT NULL,
  reasons_json TEXT NOT NULL, estimated_tokens INTEGER NOT NULL,
  type_snapshot TEXT NOT NULL, content_snapshot TEXT NOT NULL,
  keywords_snapshot TEXT NOT NULL, scope_snapshot TEXT NOT NULL DEFAULT 'project',
  PRIMARY KEY (injection_id, position)
);
CREATE TABLE memory_extraction_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_entry_id TEXT,
  turn_fingerprint TEXT NOT NULL UNIQUE, gate_score INTEGER NOT NULL,
  gate_reasons_json TEXT NOT NULL, status TEXT NOT NULL, model_provider TEXT,
  model_id TEXT, input_characters INTEGER NOT NULL, output_characters INTEGER NOT NULL,
  candidate_count INTEGER NOT NULL, error_message TEXT, created_at TEXT NOT NULL,
  completed_at TEXT, generation_mode TEXT NOT NULL, capture_status TEXT,
  source_response_timestamp INTEGER, source_response_fingerprint TEXT
);
CREATE TABLE memory_candidates (
  id TEXT PRIMARY KEY,
  extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
  proposed_type TEXT NOT NULL, proposed_scope TEXT NOT NULL, proposed_action TEXT NOT NULL,
  target_memory_id TEXT, content TEXT NOT NULL, normalized_fingerprint TEXT NOT NULL,
  confidence REAL NOT NULL, rationale TEXT NOT NULL, source_session_id TEXT NOT NULL,
  source_entry_id TEXT, source_excerpt TEXT NOT NULL, related_memory_id TEXT, similarity REAL,
  status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, accepted_memory_id TEXT, generation_mode TEXT NOT NULL,
  source_response_timestamp INTEGER, source_response_fingerprint TEXT
);
CREATE INDEX memory_candidates_status_created ON memory_candidates(status, created_at);
CREATE INDEX memory_candidates_fingerprint ON memory_candidates(normalized_fingerprint, status);
CREATE INDEX memory_candidates_source_response ON memory_candidates(source_session_id, source_response_fingerprint);
CREATE UNIQUE INDEX memory_candidates_pending_fingerprint
  ON memory_candidates(normalized_fingerprint) WHERE status = 'pending';
CREATE TABLE memory_candidate_occurrences (
  id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL REFERENCES memory_candidates(id) ON DELETE CASCADE,
  extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
  source_session_id TEXT NOT NULL, source_entry_id TEXT, source_excerpt TEXT NOT NULL,
  source_response_timestamp INTEGER, source_response_fingerprint TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX memory_candidate_occurrences_candidate
  ON memory_candidate_occurrences(candidate_id, created_at DESC);
CREATE TABLE memory_candidate_reviews (
  id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL,
  extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL, reason TEXT, accepted_memory_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE memory_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);

INSERT INTO memories VALUES
  ('mem-active', 'workflow', 'Run pnpm test before every release', 'active', 1, '/workspace/example', NULL,
   'legacy-session', 'legacy-entry-1', 'user', '2026-07-28T00:00:00.000Z', '2026-07-28T00:00:00.000Z', NULL),
  ('mem-disabled', 'failure', 'Synthetic disabled legacy note', 'disabled', 0, '/workspace/example', NULL,
   'legacy-session', 'legacy-entry-2', 'user', '2026-07-28T00:00:00.000Z', '2026-07-28T00:00:00.000Z', NULL);
INSERT INTO memory_keywords VALUES ('mem-active', 'pnpm'), ('mem-active', 'release'), ('mem-disabled', 'disabled');
INSERT INTO memory_fts VALUES
  ('mem-active', 'Run pnpm test before every release', 'pnpm release'),
  ('mem-disabled', 'Synthetic disabled legacy note', 'disabled');
INSERT INTO memory_extraction_runs VALUES
  ('run-accepted', 'legacy-session', 'legacy-entry-1', 'legacy-fingerprint-accepted', 3, '["legacy"]', 'completed',
   'synthetic-provider', 'synthetic-model', 80, 20, 1, NULL, '2026-07-28T00:00:00.000Z',
   '2026-07-28T00:01:00.000Z', 'manual', NULL, NULL, NULL),
  ('run-pending', 'legacy-session', 'legacy-entry-2', 'legacy-fingerprint-pending', 3, '["legacy"]', 'completed',
   'synthetic-provider', 'synthetic-model', 80, 20, 1, NULL, '2026-07-28T00:02:00.000Z',
   '2026-07-28T00:03:00.000Z', 'manual', NULL, NULL, NULL);
INSERT INTO memory_candidates VALUES
  ('cand-accepted', 'run-accepted', 'workflow', 'project', 'create', NULL, 'Run pnpm test before every release',
   'legacy-candidate-accepted', 0.95, 'synthetic accepted evidence', 'legacy-session', 'legacy-entry-1',
   'synthetic excerpt', NULL, NULL, 'accepted', '2026-07-28T00:00:00.000Z', '2026-07-28T00:01:00.000Z',
   '2026-08-04T00:00:00.000Z', 'mem-active', 'manual', NULL, NULL),
  ('cand-pending', 'run-pending', 'project_state', 'project', 'create', NULL, 'Synthetic pending candidate only',
   'legacy-candidate-pending', 0.75, 'synthetic pending evidence', 'legacy-session', 'legacy-entry-2',
   'synthetic excerpt', NULL, NULL, 'pending', '2026-07-28T00:02:00.000Z', '2026-07-28T00:03:00.000Z',
   '2026-08-04T00:00:00.000Z', NULL, 'manual', NULL, NULL);
INSERT INTO memory_candidate_occurrences VALUES
  ('occ-accepted', 'cand-accepted', 'run-accepted', 'legacy-session', 'legacy-entry-1', 'synthetic excerpt', NULL, NULL,
   '2026-07-28T00:00:00.000Z', '2026-08-04T00:00:00.000Z'),
  ('occ-pending', 'cand-pending', 'run-pending', 'legacy-session', 'legacy-entry-2', 'synthetic excerpt', NULL, NULL,
   '2026-07-28T00:02:00.000Z', '2026-08-04T00:00:00.000Z');
INSERT INTO memory_candidate_reviews VALUES
  ('review-accepted', 'cand-accepted', 'run-accepted', 'accepted', 'synthetic review', 'mem-active', '2026-07-28T00:01:00.000Z');
INSERT INTO memory_settings VALUES
  ('auto_extract', 'true', '2026-07-28T00:00:00.000Z'),
  ('candidate_ttl_days', '7', '2026-07-28T00:00:00.000Z'),
  ('gate_threshold', '3', '2026-07-28T00:00:00.000Z'),
  ('memory_token_budget', '4000', '2026-07-28T00:00:00.000Z');

PRAGMA user_version = 6;
