-- Preserve every current library workflow revision before moving canvas workflow data.
INSERT OR IGNORE INTO workflow_document_revisions
  (project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at)
SELECT project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at
FROM workflow_documents;

-- The canvas workspace uses one reserved WorkflowDocument per project.
INSERT OR IGNORE INTO workflow_documents
  (project_id,workflow_id,name,revision,doc_json,io_schema_json,updated_at)
SELECT project_id,'__canvas_workspace__','画布工作流',1,
  json_extract(canvas_json,'$.workflow'),'{"inputs":[],"outputs":[]}',updated_at
FROM canvas_documents
WHERE CASE WHEN json_valid(canvas_json) THEN json_type(canvas_json,'$.workflow') ELSE NULL END = 'object';

INSERT OR IGNORE INTO workflow_document_revisions
  (project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at)
SELECT project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at
FROM workflow_documents;

-- The view document retains positions and collapsed state only. Its revision
-- changes once so an already-open browser must reload after this migration.
UPDATE canvas_documents
SET revision = revision + 1,
    canvas_json = json_remove(canvas_json,'$.workflow'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE CASE WHEN json_valid(canvas_json) THEN json_type(canvas_json,'$.workflow') ELSE NULL END IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM workflow_documents AS w
    WHERE w.project_id = canvas_documents.project_id AND w.workflow_id = '__canvas_workspace__'
  );
