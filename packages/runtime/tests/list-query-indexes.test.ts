import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const migration = readFileSync(new URL('../migrations/0098-list-query-indexes.sql', import.meta.url), 'utf8');
test('list indexes upgrade an existing database and preserve cursor ordering', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('../migrations/0001-legacy-baseline.sql', import.meta.url), 'utf8'));
    db.exec(migration);
    db.exec(migration); // A legacy Store can also initialize the same indexes.
    const plans = [
      ["SELECT * FROM projects ORDER BY created_at DESC LIMIT 500", []],
      ["SELECT * FROM tasks ORDER BY created_at DESC LIMIT 500", []],
      ["SELECT * FROM materials ORDER BY created_at DESC LIMIT 1000", []],
      ["SELECT * FROM workitems ORDER BY created_at DESC LIMIT 500", []],
      ["SELECT * FROM workitems WHERE project_id=? ORDER BY created_at DESC LIMIT 500", ['p']],
      ["SELECT * FROM materials_v2 ORDER BY created_at DESC,material_id DESC LIMIT 50", []],
      ["SELECT * FROM materials_v2 WHERE project_id=? ORDER BY created_at DESC,material_id DESC LIMIT 50", ['p']],
      ["SELECT * FROM materials_v2 WHERE type_id=? ORDER BY created_at DESC,material_id DESC LIMIT 50", ['image']],
    ] as const;
    for (const [sql, args] of plans) {
      const plan = JSON.stringify(db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args));
      assert.match(plan, /USING INDEX/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
    }
    // Equal timestamps must page by material_id, with no repeated or skipped rows.
    db.exec('PRAGMA foreign_keys=OFF');
    const insert = db.prepare("INSERT INTO materials_v2(material_id,type_id,sha256,size_bytes,mime_type,storage_object_id,metadata_json,retention_class,created_at) VALUES(?,?,?,0,'image/png','unused','{}','persistent',?)");
    for (const id of ['a','b','c']) insert.run(id,'image',id,'2026-01-01T00:00:00Z');
    const page = db.prepare('SELECT material_id FROM materials_v2 WHERE (created_at < ? OR (created_at = ? AND material_id < ?)) ORDER BY created_at DESC,material_id DESC LIMIT 2');
    assert.deepEqual(page.all('2027','2027','z').map(row => row.material_id), ['c','b']);
    assert.deepEqual(page.all('2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','b').map(row => row.material_id), ['a']);
  } finally { db.close(); }
});
