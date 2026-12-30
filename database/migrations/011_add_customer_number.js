/**
 * Migration 011: Add sequential `customer_number` (1, 2, 3...) to `customers`
 * so cashiers and admins can quickly search customers by number.
 */

function up(db) {
  const cols = db.prepare('PRAGMA table_info(customers)').all().map((c) => c.name);
  if (cols.length === 0) return;

  if (!cols.includes('customer_number')) {
    db.exec('ALTER TABLE customers ADD COLUMN customer_number INTEGER;');
  }

  // Backfill sequential numbers (1, 2, 3...) for any existing customers missing one
  const existingMaxRow = db
    .prepare('SELECT COALESCE(MAX(customer_number), 0) AS maxNum FROM customers')
    .get();
  let nextNum = Number(existingMaxRow?.maxNum || 0);

  const missing = db
    .prepare('SELECT id FROM customers WHERE customer_number IS NULL ORDER BY created_at ASC, rowid ASC')
    .all();
  const assignStmt = db.prepare('UPDATE customers SET customer_number = ? WHERE id = ?');
  for (const row of missing) {
    nextNum += 1;
    assignStmt.run(nextNum, row.id);
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_customers_number ON customers(customer_number);');
}

module.exports = { up };
