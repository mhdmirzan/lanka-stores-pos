/**
 * Migration 009: Add group_number column to products for fast group-based POS search.
 */

function up(db) {
  const cols = db.prepare('PRAGMA table_info(products)').all();
  if (!cols.some((c) => c.name === 'group_number')) {
    db.exec("ALTER TABLE products ADD COLUMN group_number TEXT NOT NULL DEFAULT '';");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_group_number ON products(group_number);');
}

module.exports = { up };
