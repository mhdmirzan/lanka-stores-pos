/**
 * Migration 010: Regular Customers, Credit Billing & Credit Repayments.
 * - Creates `customers` table
 * - Creates `customer_payments` table (credit settlements)
 * - Rebuilds `invoices` table to allow `payment_method IN ('CASH', 'CARD', 'CREDIT')`
 *   and adds `customer_id`, `customer_name`, `cash_amount`, `credit_amount` columns.
 */

function up(db) {
  // 1. Customers table
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);
    CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
    CREATE INDEX IF NOT EXISTS idx_customers_active ON customers(is_active);
  `);

  // 2. Customer credit repayment ledger
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_payments (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      amount REAL NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      received_by TEXT,
      device_id TEXT,
      sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(sync_status IN ('PENDING', 'SYNCING', 'SYNCED', 'FAILED')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );
    CREATE INDEX IF NOT EXISTS idx_customer_payments_customer ON customer_payments(customer_id);
    CREATE INDEX IF NOT EXISTS idx_customer_payments_created ON customer_payments(created_at);
  `);

  // 3. Rebuild `invoices` to allow CREDIT in payment_method CHECK constraint
  //    and add customer_id, customer_name, cash_amount, credit_amount.
  const invoiceCols = db.prepare('PRAGMA table_info(invoices)').all().map((c) => c.name);
  const tableSqlRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'invoices'")
    .get();
  const tableSql = String(tableSqlRow?.sql || '');
  const needsRebuild =
    !tableSql.includes("'CREDIT'") ||
    !invoiceCols.includes('customer_id') ||
    !invoiceCols.includes('cash_amount') ||
    !invoiceCols.includes('credit_amount');

  if (needsRebuild) {
    db.exec(`
      CREATE TABLE invoices_new (
        id TEXT PRIMARY KEY,
        invoice_number TEXT NOT NULL UNIQUE,
        cashier_id TEXT NOT NULL,
        customer_id TEXT,
        customer_name TEXT,
        subtotal REAL NOT NULL DEFAULT 0,
        total_discount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        payment_method TEXT NOT NULL CHECK(payment_method IN ('CASH', 'CARD', 'CREDIT')),
        cash_received REAL,
        cash_change REAL,
        cash_amount REAL NOT NULL DEFAULT 0,
        credit_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK(status IN ('COMPLETED', 'CANCELLED')),
        cancelled_by TEXT,
        cancelled_at TEXT,
        cancellation_reason TEXT,
        device_id TEXT,
        sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(sync_status IN ('PENDING', 'SYNCING', 'SYNCED', 'FAILED')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (cashier_id) REFERENCES users(id),
        FOREIGN KEY (cancelled_by) REFERENCES users(id),
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      )
    `);

    const hasCustomerId = invoiceCols.includes('customer_id');
    const hasCustomerName = invoiceCols.includes('customer_name');
    const hasCashAmount = invoiceCols.includes('cash_amount');
    const hasCreditAmount = invoiceCols.includes('credit_amount');

    db.exec(`
      INSERT INTO invoices_new (
        id, invoice_number, cashier_id, customer_id, customer_name,
        subtotal, total_discount, total_amount, payment_method,
        cash_received, cash_change, cash_amount, credit_amount,
        status, cancelled_by, cancelled_at, cancellation_reason,
        device_id, sync_status, created_at, updated_at
      )
      SELECT
        id,
        invoice_number,
        cashier_id,
        ${hasCustomerId ? 'customer_id' : 'NULL'},
        ${hasCustomerName ? 'customer_name' : 'NULL'},
        subtotal,
        total_discount,
        total_amount,
        payment_method,
        cash_received,
        cash_change,
        ${hasCashAmount ? 'COALESCE(cash_amount, total_amount)' : 'total_amount'},
        ${hasCreditAmount ? 'COALESCE(credit_amount, 0)' : '0'},
        status,
        cancelled_by,
        cancelled_at,
        cancellation_reason,
        device_id,
        sync_status,
        created_at,
        updated_at
      FROM invoices
    `);

    db.exec('DROP TABLE invoices');
    db.exec('ALTER TABLE invoices_new RENAME TO invoices');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_invoices_invoice_number ON invoices(invoice_number);
      CREATE INDEX IF NOT EXISTS idx_invoices_cashier ON invoices(cashier_id);
      CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
      CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON invoices(created_at);
      CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
      CREATE INDEX IF NOT EXISTS idx_invoices_sync_status ON invoices(sync_status);
    `);
  }
}

module.exports = { up };
