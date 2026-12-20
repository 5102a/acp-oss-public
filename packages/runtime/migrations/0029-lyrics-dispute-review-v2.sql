-- Independent policy-owned once ledger; legacy arbitration tables are untouched.
CREATE TABLE lyrics_dispute_windows_v2 (
 policy_id TEXT PRIMARY KEY, policy_sha256 TEXT NOT NULL, window_review_id TEXT NOT NULL UNIQUE,
 status TEXT NOT NULL, receipt_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE lyrics_dispute_reviews_v2 (
 review_id TEXT PRIMARY KEY, policy_id TEXT NOT NULL UNIQUE, policy_sha256 TEXT NOT NULL,
 input_sha256 TEXT NOT NULL, receipt_json TEXT NOT NULL, created_at TEXT NOT NULL
);
