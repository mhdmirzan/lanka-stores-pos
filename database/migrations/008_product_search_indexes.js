/**
 * Migration 008: Indexed product search
 * - B-tree indexes on item_name / (is_active, item_code|item_name)
 * - FTS5 full-text index for efficient code + name search
 */

function up(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_products_item_name
      ON products(item_name);
    CREATE INDEX IF NOT EXISTS idx_products_active_code
      ON products(is_active, item_code);
    CREATE INDEX IF NOT EXISTS idx_products_active_name
      ON products(is_active, item_name);
  `);

  // FTS5 external-content index (uses products.rowid)
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
      item_code,
      item_name,
      content='products',
      content_rowid='rowid',
      tokenize='unicode61'
    );
  `);

  // Keep FTS in sync with catalog changes
  db.exec(`DROP TRIGGER IF EXISTS products_fts_ai;`);
  db.exec(`DROP TRIGGER IF EXISTS products_fts_ad;`);
  db.exec(`DROP TRIGGER IF EXISTS products_fts_au;`);

  db.exec(`
    CREATE TRIGGER products_fts_ai AFTER INSERT ON products BEGIN
      INSERT INTO products_fts(rowid, item_code, item_name)
      VALUES (new.rowid, new.item_code, new.item_name);
    END;
  `);

  db.exec(`
    CREATE TRIGGER products_fts_ad AFTER DELETE ON products BEGIN
      INSERT INTO products_fts(products_fts, rowid, item_code, item_name)
      VALUES ('delete', old.rowid, old.item_code, old.item_name);
    END;
  `);

  db.exec(`
    CREATE TRIGGER products_fts_au AFTER UPDATE OF item_code, item_name ON products BEGIN
      INSERT INTO products_fts(products_fts, rowid, item_code, item_name)
      VALUES ('delete', old.rowid, old.item_code, old.item_name);
      INSERT INTO products_fts(rowid, item_code, item_name)
      VALUES (new.rowid, new.item_code, new.item_name);
    END;
  `);

  // Rebuild FTS from current catalog (idempotent for re-runs)
  try {
    db.exec(`INSERT INTO products_fts(products_fts) VALUES('delete-all');`);
  } catch {
    // older SQLite may not support delete-all — clear via rebuild
  }
  try {
    db.exec(`INSERT INTO products_fts(products_fts) VALUES('rebuild');`);
  } catch (e) {
    // Fallback: manual populate
    db.exec(`DELETE FROM products_fts;`);
    db.exec(`
      INSERT INTO products_fts(rowid, item_code, item_name)
      SELECT rowid, item_code, item_name FROM products;
    `);
    console.warn('[Migration 008] FTS rebuild fallback used:', e.message);
  }
}

module.exports = { up };
