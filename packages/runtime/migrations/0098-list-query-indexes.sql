-- Match bounded list queries without changing their ordering or cursor semantics.
CREATE INDEX IF NOT EXISTS idx_projects_created ON projects(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_materials_created ON materials(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workitems_created ON workitems(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workitems_project_created ON workitems(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_materials_v2_created ON materials_v2(created_at DESC, material_id DESC);
CREATE INDEX IF NOT EXISTS idx_materials_v2_project_created ON materials_v2(project_id, created_at DESC, material_id DESC);
CREATE INDEX IF NOT EXISTS idx_materials_v2_type_created ON materials_v2(type_id, created_at DESC, material_id DESC);
