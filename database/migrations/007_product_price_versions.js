/**
 * Migration 007: Product price versions (O = Old, N = New)
 * Same item_code/barcode can hold two sellable price/stock versions.
 * Invoice items store which version was sold (historical price already on the line).
 */

function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_price_versions (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      item_code TEXT NOT NULL,
      version TEXT NOT NULL CHECK(version IN ('O', 'N')),
      retail_price REAL NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      retail_discount REAL NOT NULL DEFAULT 0,
      wholesale_price REAL NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(product_id, version),
      FOREIGN KEY (product_id) REFERENCES products(id)
    );

    CREATE INDEX IF NOT EXISTS idx_price_versions_product
      ON product_price_versions(product_id);
    CREATE INDEX IF NOT EXISTS idx_price_versions_item_code
      ON product_price_versions(item_code);
  `);

  // Historical sales keep unit_price; this records which O/N bucket was deducted
  try {
    const cols = db.prepare('PRAGMA table_info(invoice_items)').all();
    if (!cols.some((c) => c.name === 'price_version')) {
      db.exec(`ALTER TABLE invoice_items ADD COLUMN price_version TEXT`);
    }
  } catch (e) {
    console.warn('[Migration 007] invoice_items.price_version:', e.message);
  }
}

module.exports = { up };
