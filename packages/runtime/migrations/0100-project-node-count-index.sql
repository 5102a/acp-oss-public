-- Preserve malformed/nonstandard old snapshots: only valid JSON stores its node count.
CREATE INDEX IF NOT EXISTS idx_graph_revision_node_count ON graph_revisions(project_id,revision,json_valid(graph_json),
  CASE WHEN json_valid(graph_json) THEN json_array_length(graph_json,'$.nodes') END);
