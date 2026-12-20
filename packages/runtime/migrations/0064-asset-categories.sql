ALTER TABLE material_asset_selections ADD COLUMN category TEXT NOT NULL DEFAULT 'general'
  CHECK(category IN ('general','person','singer','animal','object','scene'));
UPDATE material_asset_selections SET category='singer'
  WHERE material_id IN (SELECT candidate_material_id FROM singer_image_confirmations);
