-- Remote D1 Migration 010: Regular Customers, Credit Billing & Credit Repayments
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

CREATE TABLE IF NOT EXISTS customer_payments (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  amount REAL NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  received_by TEXT,
  device_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Preserve child invoice_items safely while rebuilding invoices to allow CREDIT
CREATE TABLE IF NOT EXISTS invoice_items_bak (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  item_code TEXT NOT NULL,
  item_name TEXT NOT NULL,
  unit_price REAL NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 1,
  unit_discount REAL NOT NULL DEFAULT 0,
  discount REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO invoice_items_bak (
  id, invoice_id, product_id, item_code, item_name,
  unit_price, quantity, unit_discount, discount, amount, created_at
)
SELECT
  id, invoice_id, product_id, item_code, item_name,
  unit_price, quantity, unit_discount, discount, amount, created_at
FROM invoice_items;

DROP TABLE invoice_items;

CREATE TABLE IF NOT EXISTS invoices_new (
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
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO invoices_new (
  id, invoice_number, cashier_id, customer_id, customer_name,
  subtotal, total_discount, total_amount, payment_method,
  cash_received, cash_change, cash_amount, credit_amount,
  status, cancelled_by, cancelled_at, cancellation_reason,
  device_id, created_at, updated_at
)
SELECT
  id, invoice_number, cashier_id, NULL, NULL,
  subtotal, total_discount, total_amount, payment_method,
  cash_received, cash_change, total_amount, 0,
  status, cancelled_by, cancelled_at, cancellation_reason,
  device_id, created_at, updated_at
FROM invoices;

DROP TABLE invoices;
ALTER TABLE invoices_new RENAME TO invoices;

CREATE TABLE IF NOT EXISTS invoice_items (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  item_code TEXT NOT NULL,
  item_name TEXT NOT NULL,
  unit_price REAL NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 1,
  unit_discount REAL NOT NULL DEFAULT 0,
  discount REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);

INSERT INTO invoice_items (
  id, invoice_id, product_id, item_code, item_name,
  unit_price, quantity, unit_discount, discount, amount, created_at
)
SELECT
  id, invoice_id, product_id, item_code, item_name,
  unit_price, quantity, unit_discount, discount, amount, created_at
FROM invoice_items_bak;

DROP TABLE invoice_items_bak;

CREATE INDEX IF NOT EXISTS idx_d1_invoices_invoice_number ON invoices(invoice_number);
CREATE INDEX IF NOT EXISTS idx_d1_invoices_created_at ON invoices(created_at);
CREATE INDEX IF NOT EXISTS idx_d1_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_d1_invoice_items_invoice ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS idx_d1_customers_name ON customers(name);
CREATE INDEX IF NOT EXISTS idx_d1_customers_phone ON customers(phone);
CREATE INDEX IF NOT EXISTS idx_d1_customer_payments_customer ON customer_payments(customer_id);
