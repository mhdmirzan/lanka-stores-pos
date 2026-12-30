/**
 * Database migration runner.
 * Runs all migrations in order, tracking which have been applied.
 *
 * Foreign keys are disabled for the whole migration pass so schema rebuilds
 * (DROP/RENAME TABLE) are not blocked by legacy FK definitions.
 */

const migration001 = require('./001_initial_schema');
const migration002 = require('./002_add_unit_column');
const migration003 = require('./003_add_approval_requests');
const migration004 = require('./004_remove_barcode');
const migration005 = require('./005_remove_categories');
const migration006 = require('./006_add_bill_item_deletions');
const migration007 = require('./007_product_price_versions');
const migration008 = require('./008_product_search_indexes');
const migration009 = require('./009_add_group_number');
const migration010 = require('./010_add_customers_and_credit');
const migration011 = require('./011_add_customer_number');

function runMigrations(db) {
  // Must be set OUTSIDE a transaction or SQLite treats it as a no-op
  db.pragma('foreign_keys = OFF');

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    const applied = db.prepare('SELECT name FROM _migrations').all().map((r) => r.name);

    const allMigrations = [
      { name: '001_initial_schema', up: migration001.up },
      { name: '002_add_unit_column', up: migration002.up },
      { name: '003_add_approval_requests', up: migration003.up },
      { name: '004_remove_barcode', up: migration004.up },
      { name: '005_remove_categories', up: migration005.up },
      { name: '006_add_bill_item_deletions', up: migration006.up },
      { name: '007_product_price_versions', up: migration007.up },
      { name: '008_product_search_indexes', up: migration008.up },
      { name: '009_add_group_number', up: migration009.up },
      { name: '010_add_customers_and_credit', up: migration010.up },
      { name: '011_add_customer_number', up: migration011.up },
    ];

    for (const migration of allMigrations) {
      if (applied.includes(migration.name)) continue;

      console.log(`[Migration] Running: ${migration.name}`);
      const runOne = db.transaction(() => {
        migration.up(db);
        db.prepare('INSERT INTO _migrations (name) VALUES (?)').run(migration.name);
      });
      runOne();
      console.log(`[Migration] Completed: ${migration.name}`);
    }

    // Self-heal: ensure expected product columns regardless of migration history
    try {
      const pragma = db.prepare('PRAGMA table_info(products)').all();
      if (pragma.length > 0) {
        if (!pragma.some((c) => c.name === 'unit')) {
          db.exec("ALTER TABLE products ADD COLUMN unit TEXT NOT NULL DEFAULT 'PCS';");
          console.log('[Migration] Self-healed: Added missing unit column to products table');
        }
        if (!pragma.some((c) => c.name === 'group_number')) {
          db.exec("ALTER TABLE products ADD COLUMN group_number TEXT NOT NULL DEFAULT '';");
          db.exec('CREATE INDEX IF NOT EXISTS idx_products_group_number ON products(group_number);');
          console.log('[Migration] Self-healed: Added missing group_number column to products table');
        }
        if (!pragma.some((c) => c.name === 'wholesale_discount')) {
          db.exec('ALTER TABLE products ADD COLUMN wholesale_discount REAL NOT NULL DEFAULT 0;');
          console.log('[Migration] Self-healed: Added missing wholesale_discount column to products table');
        }
        if (pragma.some((c) => c.name === 'barcode')) {
          db.exec('DROP INDEX IF EXISTS idx_products_barcode');
          try {
            db.exec('ALTER TABLE products DROP COLUMN barcode');
            console.log('[Migration] Self-healed: Dropped barcode column from products table');
          } catch (e) {
            console.warn('[Migration] Self-heal barcode drop skipped:', e.message);
          }
        }
        if (
          pragma.some((c) => c.name === 'category_id') ||
          pragma.some((c) => c.name === 'sub_category_id')
        ) {
          migration005.up(db);
        }
      }
      db.exec('DROP INDEX IF EXISTS idx_sub_categories_category');
      db.exec('DROP TABLE IF EXISTS sub_categories');
      db.exec('DROP TABLE IF EXISTS categories');
    } catch (err) {
      console.error('[Migration] Self-heal check error:', err);
    }

    console.log('[Migration] All migrations are up to date');
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

module.exports = { runMigrations };
