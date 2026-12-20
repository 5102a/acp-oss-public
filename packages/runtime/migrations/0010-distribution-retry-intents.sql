ALTER TABLE distribution_run_intents ADD COLUMN retry_of TEXT;
CREATE INDEX idx_distribution_run_intents_retry ON distribution_run_intents(retry_of);
