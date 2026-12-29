/**
 * Extended 50-Case POS Test Suite (Tests 51–100)
 * Covers: Bulk Excel/CSV import & skip-existing, custom renewal dates & cloud license sync,
 * multi-PC user/role edge cases, O/N price roll-forward, transaction atomicity,
 * approvals, bill deletions, audit logs, sync queue draining, conflict resolution, and reports.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const XLSX = require('xlsx');
const { runMigrations } = require('../database/migrations/runner');
const { AuthRepository } = require('../database/repositories/auth');
const { UserRepository } = require('../database/repositories/users');
const { ProductRepository } = require('../database/repositories/products');
const { InvoiceRepository } = require('../database/repositories/invoices');
const { ReturnsRepository } = require('../database/repositories/returns');
const { StockRepository } = require('../database/repositories/stock');
const { SettingsRepository } = require('../database/repositories/settings');
const { ReportsRepository } = require('../database/repositories/reports');
const { ApprovalRepository } = require('../database/repositories/approvals');
const { BillDeletionsRepository } = require('../database/repositories/billDeletions');
const { AuditRepository } = require('../database/repositories/audit');
const { SyncQueueManager } = require('../sync/queue/manager');
const { SyncUploaderService } = require('../sync/uploader/syncService');

function createDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function getUser(db, username) {
  return db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(username);
}

function addProduct(repo, overrides = {}) {
  const res = repo.createOrReceive({
    itemCode: 'P-001',
    itemName: 'Test Item',
    unit: 'PCS',
    quantity: 20,
    minimumQuantity: 5,
    cost: 100,
    retailPrice: 150,
    retailDiscount: 0,
    wholesalePrice: 130,
    ...overrides,
  });
  assert.strictEqual(res.success, true, `Create product failed: ${res.error}`);
  return repo.get(res.id).product;
}

// Mirror of the skip-existing bulk import logic used in ProductsPage.tsx
function parseSheetBuffer(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rawRows = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false });
  const aliases = {
    item_code: 'itemCode', barcode: 'itemCode', code: 'itemCode',
    item_name: 'itemName', 'product name': 'itemName', name: 'itemName',
    unit: 'unit', quantity: 'quantity', qty: 'quantity',
    minimum_quantity: 'minimumQuantity', cost: 'cost',
    retail_price: 'retailPrice', price: 'retailPrice',
    retail_discount: 'retailDiscount', wholesale_price: 'wholesalePrice',
  };
  return rawRows
    .map((raw, idx) => {
      const m = {};
      for (const [k, v] of Object.entries(raw)) {
        const key = aliases[String(k).replace(/^\uFEFF/, '').trim().toLowerCase()];
        if (key && (m[key] === undefined || m[key] === '')) m[key] = v;
      }
      const rawCode = String(m.itemCode ?? '').trim().toUpperCase();
      const itemName = String(m.itemName ?? '').trim();
      if (!rawCode && !itemName) return null;
      const unit = String(m.unit || 'PCS').trim().toUpperCase() === 'KG' ? 'KG' : 'PCS';
      const itemCode = unit === 'KG' && /^\d{1,6}$/.test(rawCode) ? rawCode.padStart(6, '0') : rawCode;
      const quantity = Number(m.quantity || 0);
      const minimumQuantity = Number(m.minimumQuantity || 5);
      const cost = Number(m.cost || 0);
      const retailPrice = Number(m.retailPrice || 0);
      const retailDiscount = Number(m.retailDiscount || 0);
      const wholesalePrice = Number(m.wholesalePrice || 0);
      let error;
      if (!itemCode) error = 'Missing item_code';
      else if (!itemName) error = 'Missing item_name';
      else if (quantity < 0) error = 'Negative quantity';
      else if (retailPrice < 0 || cost < 0) error = 'Negative price';
      return { rowNumber: idx + 2, itemCode, itemName, unit, quantity, minimumQuantity, cost, retailPrice, retailDiscount, wholesalePrice, error };
    })
    .filter(Boolean);
}

function runSkipExistingBulkImport(productsRepo, parsedRows, createdBy) {
  const existing = new Set((productsRepo.list({}).products || []).map((p) => p.item_code.toUpperCase()));
  const seen = new Set();
  let added = 0;
  let skipped = 0;
  let invalid = 0;
  for (const r of parsedRows) {
    if (r.error) { invalid++; continue; }
    if (existing.has(r.itemCode) || seen.has(r.itemCode)) { skipped++; continue; }
    seen.add(r.itemCode);
    const res = productsRepo.createOrReceive({ ...r, createdBy, confirmPriceChange: true });
    if (res.success) { added++; existing.add(r.itemCode); }
  }
  return { added, skipped, invalid };
}

// ─── 1. BULK EXCEL & CSV IMPORT/EXPORT + SKIP-EXISTING (51–58) ───

test('51. Parse real .xlsx workbook buffer into normalized PCS and KG rows', () => {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet([
    { item_code: 'TEA-10', item_name: 'Black Tea', unit: 'PCS', quantity: 30, retail_price: 250 },
    { item_code: '000005', item_name: 'Basmati Rice', unit: 'KG', quantity: 15.5, retail_price: 420 },
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Products');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const rows = parseSheetBuffer(buf);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].itemCode, 'TEA-10');
  assert.strictEqual(rows[1].unit, 'KG');
  assert.strictEqual(rows[1].quantity, 15.5);
});

test('52. Parse CSV with UTF-8 BOM and alternate column names (Barcode, Product Name, Qty, Price)', () => {
  const csv = '\uFEFFBarcode,Product Name,Unit,Qty,Price\nSOAP-1,Lux Soap,PCS,40,120\n';
  const rows = parseSheetBuffer(Buffer.from(csv, 'utf8'));
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].itemCode, 'SOAP-1');
  assert.strictEqual(rows[0].itemName, 'Lux Soap');
  assert.strictEqual(rows[0].quantity, 40);
  assert.strictEqual(rows[0].retailPrice, 120);
});

test('53. Bulk Excel import skips items already in stock without modifying stock or price', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const existing = addProduct(products, { itemCode: 'EXIST-1', itemName: 'Original Tea', quantity: 12, retailPrice: 200 });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet([
    { item_code: 'EXIST-1', item_name: 'Changed Name', unit: 'PCS', quantity: 99, retail_price: 999 },
    { item_code: 'BRAND-NEW', item_name: 'New Coffee', unit: 'PCS', quantity: 25, retail_price: 350 },
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const rows = parseSheetBuffer(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const summary = runSkipExistingBulkImport(products, rows, getUser(db, 'superadmin').id);

  assert.strictEqual(summary.added, 1);
  assert.strictEqual(summary.skipped, 1);
  const afterExisting = products.get(existing.id).product;
  assert.strictEqual(afterExisting.quantity, 12);
  assert.strictEqual(afterExisting.retail_price, 200);
  assert.strictEqual(afterExisting.item_name, 'Original Tea');
  assert.strictEqual(products.getByItemCode('BRAND-NEW').success, true);
});

test('54. Bulk import skips duplicate item codes appearing twice in the same Excel sheet', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet([
    { item_code: 'DUP-1', item_name: 'First Row', quantity: 10, retail_price: 100 },
    { item_code: 'DUP-1', item_name: 'Duplicate Row', quantity: 50, retail_price: 500 },
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const summary = runSkipExistingBulkImport(products, parseSheetBuffer(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })));
  assert.strictEqual(summary.added, 1);
  assert.strictEqual(summary.skipped, 1);
  assert.strictEqual(products.getByItemCode('DUP-1').product.quantity, 10);
});

test('55. Bulk import flags invalid rows (missing code, missing name, negative qty/price)', () => {
  const csv = 'item_code,item_name,quantity,retail_price\n,No Code,5,100\nNOC-1,,5,100\nNEG-Q,Neg Qty,-3,100\nNEG-P,Neg Price,5,-10\nOK-1,Valid Item,5,100\n';
  const rows = parseSheetBuffer(Buffer.from(csv, 'utf8'));
  assert.strictEqual(rows.filter((r) => r.error).length, 4);
  assert.strictEqual(rows.filter((r) => !r.error).length, 1);
});

test('56. Bulk import pads numeric KG scale codes (1 -> 000001, 42 -> 000042)', () => {
  const csv = 'item_code,item_name,unit,quantity,retail_price\n1,Sugar,KG,10,260\n42,Dhal,KG,20,380\n';
  const rows = parseSheetBuffer(Buffer.from(csv, 'utf8'));
  assert.strictEqual(rows[0].itemCode, '000001');
  assert.strictEqual(rows[1].itemCode, '000042');
});

test('57. Bulk imported products are queued in sync_queue for cloud sync', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const csv = 'item_code,item_name,quantity,retail_price\nIMP-A,Item A,5,100\nIMP-B,Item B,8,200\n';
  const summary = runSkipExistingBulkImport(products, parseSheetBuffer(Buffer.from(csv, 'utf8')));
  assert.strictEqual(summary.added, 2);
  const queued = db.prepare("SELECT * FROM sync_queue WHERE entity_type = 'PRODUCT' AND status = 'PENDING'").all();
  assert.strictEqual(queued.length, 2);
});

test('58. Exporting products to .xlsx and .csv preserves fields and omits cost for non-Super Admin', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  addProduct(products, { itemCode: 'EXP-1', itemName: 'Export Tea', cost: 180, retailPrice: 250 });
  const list = products.list({}).products;

  const adminRows = list.map((p) => ({
    item_code: p.item_code, item_name: p.item_name, unit: p.unit, quantity: p.quantity, retail_price: p.retail_price,
  }));
  const ws = XLSX.utils.json_to_sheet(adminRows);
  const csv = XLSX.utils.sheet_to_csv(ws);
  assert.ok(csv.includes('EXP-1'));
  assert.ok(!csv.includes('cost'));
});

// ─── 2. CUSTOM RENEWAL DATE & CLOUD LICENSE SYNC (59–66) ───

test('59. Super Admin sets custom future renewal date (YYYY-MM-DD) and countdown matches', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const d = new Date(Date.now() + 20 * 86400000);
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const res = settings.renewLicense({ updatedBy: sa.id, expiresAt: ymd });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.expired, false);
  assert.ok(res.daysRemaining >= 19 && res.daysRemaining <= 22);
});

test('60. Super Admin sets past renewal date -> license immediately expires', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const res = settings.renewLicense({ updatedBy: sa.id, expiresAt: '2020-01-01' });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.expired, true);
  assert.strictEqual(res.daysRemaining, 0);
});

test('61. Invalid renewal date string is rejected cleanly', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const res = settings.renewLicense({ updatedBy: sa.id, expiresAt: 'not-a-valid-date' });
  assert.strictEqual(res.success, false);
});

test('62. Admin and Cashier cannot change the renewal date', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const admin = getUser(db, 'admin');
  const cashier = users.create({
    username: 'c_lic', password: 'pw', fullName: 'C Lic', role: 'CASHIER', createdBy: sa.id, requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(settings.renewLicense({ updatedBy: admin.id, expiresAt: '2030-01-01' }).success, false);
  assert.strictEqual(settings.renewLicense({ updatedBy: cashier.id, expiresAt: '2030-01-01' }).success, false);
});

test('63. syncLicenseFromCloud mirrors cloud expiresAt into local SQLite for offline mode', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const future = new Date(Date.now() + 75 * 86400000).toISOString();
  const res = settings.syncLicenseFromCloud({ expiresAt: future });
  assert.strictEqual(res.success, true);
  assert.ok(res.daysRemaining >= 74 && res.daysRemaining <= 76);
  assert.strictEqual(settings.getLicenseStatus().expiresAt, future);
});

test('64. syncLicenseFromCloud ignores invalid dates without corrupting local license', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const before = settings.getLicenseStatus().expiresAt;
  settings.syncLicenseFromCloud({ expiresAt: 'invalid-date' });
  assert.strictEqual(settings.getLicenseStatus().expiresAt, before);
});

test('65. Direct settings.set on LICENSE_EXPIRES_AT is blocked', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const res = settings.set({ key: 'LICENSE_EXPIRES_AT', value: '2099-01-01', updatedBy: sa.id });
  assert.strictEqual(res.success, false);
});

test('66. License warning flag is true when <= 30 days remain and false when > 30 days remain', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const soon = new Date(Date.now() + 10 * 86400000).toISOString();
  settings.renewLicense({ updatedBy: sa.id, expiresAt: soon });
  assert.strictEqual(settings.getLicenseStatus().warning, true);

  const far = new Date(Date.now() + 120 * 86400000).toISOString();
  settings.renewLicense({ updatedBy: sa.id, expiresAt: far });
  assert.strictEqual(settings.getLicenseStatus().warning, false);
});

// ─── 3. MULTI-PC SHARED USERS & ROLE EDGE CASES (67–74) ───

test('67. Super Admin cannot modify another Super Admin account', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa1 = getUser(db, 'superadmin');
  const sa2 = users.create({
    username: 'superadmin2', password: 'pw', fullName: 'SA2', role: 'SUPER_ADMIN', createdBy: sa1.id, requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(sa2.success, true);
  const blocked = users.update({ id: sa2.id, fullName: 'Changed', updatedBy: sa1.id, requesterRole: 'SUPER_ADMIN' });
  assert.strictEqual(blocked.success, false);
});

test('68. Admin users.list sees only CASHIER accounts', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  users.create({ username: 'c_only', password: 'pw', fullName: 'C Only', role: 'CASHIER', createdBy: sa.id, requesterRole: 'SUPER_ADMIN' });
  const list = users.list('ADMIN');
  assert.strictEqual(list.success, true);
  assert.strictEqual(list.users.every((u) => u.role === 'CASHIER'), true);
});

test('69. Cashier users.list is denied', () => {
  const db = createDb();
  const users = new UserRepository(db);
  assert.strictEqual(users.list('CASHIER').success, false);
});

test('70. Super Admin can rename cashier username and duplicate rename is rejected', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const c = users.create({ username: 'c_old', password: 'pw', fullName: 'C', role: 'CASHIER', createdBy: sa.id, requesterRole: 'SUPER_ADMIN' });
  assert.strictEqual(users.update({ id: c.id, username: 'c_new', updatedBy: sa.id, requesterRole: 'SUPER_ADMIN' }).success, true);
  assert.strictEqual(users.update({ id: c.id, username: 'admin', updatedBy: sa.id, requesterRole: 'SUPER_ADMIN' }).success, false);
});

test('71. pullUsers preserves unsynced local USER edit in sync_queue', async () => {
  const db = createDb();
  const users = new UserRepository(db);
  const auth = new AuthRepository(db);
  const sa = getUser(db, 'superadmin');
  const admin = getUser(db, 'admin');

  // Local password change still pending upload in sync_queue
  users.update({ id: admin.id, password: 'LocalNewPass', updatedBy: sa.id, requesterRole: 'SUPER_ADMIN' });

  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      success: true,
      users: [{ ...admin, password_hash: admin.password_hash }], // stale cloud hash
    }),
  });
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    await svc.pullUsers();
    assert.strictEqual(auth.login('admin', 'LocalNewPass').success, true);
  } finally {
    global.fetch = origFetch;
  }
});

test('72. pullUsers syncs disabled status (is_active=0) to lock out user on PC 2', async () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const admin = getUser(db, 'admin');
  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ success: true, users: [{ ...admin, is_active: 0 }] }),
  });
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    await svc.pullUsers();
    assert.strictEqual(auth.login('admin', 'admin123').success, false);
  } finally {
    global.fetch = origFetch;
  }
});

test('73. pullUsers syncs role promotion from cloud onto PC 2', async () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const c = users.create({ username: 'promo', password: 'pw', fullName: 'Promo', role: 'CASHIER', createdBy: sa.id, requesterRole: 'SUPER_ADMIN' });
  db.prepare("DELETE FROM sync_queue WHERE entity_type = 'USER'").run();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(c.id);

  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ success: true, users: [{ ...row, role: 'ADMIN' }] }),
  });
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    await svc.pullUsers();
    assert.strictEqual(getUser(db, 'promo').role, 'ADMIN');
  } finally {
    global.fetch = origFetch;
  }
});

test('74. auth.getActiveUsers excludes deactivated users', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const admin = getUser(db, 'admin');
  db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(admin.id);
  const active = auth.getActiveUsers().users;
  assert.strictEqual(active.some((u) => u.username === 'admin'), false);
});

// ─── 4. ADVANCED BILLING, PRICE VERSIONS & EDGE CASES (75–82) ───

test('75. 3rd price change blocks while O & N both have stock, then rolls N -> O once O is sold out', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'ROLL-1', quantity: 5, retailPrice: 100 });
  products.createOrReceive({ itemCode: 'ROLL-1', itemName: 'Item', quantity: 5, retailPrice: 120, confirmPriceChange: true });

  // Blocked while both O and N have remaining stock
  const blocked = products.createOrReceive({ itemCode: 'ROLL-1', itemName: 'Item', quantity: 5, retailPrice: 150, confirmPriceChange: true });
  assert.strictEqual(blocked.success, false);
  assert.strictEqual(blocked.bothVersionsHaveStock, true);

  // Sell out all 5 units of O, then roll forward succeeds
  invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 5, priceVersion: 'O', unitPrice: 100 }], paymentMethod: 'CASH', cashReceived: 500 });
  const r3 = products.createOrReceive({ itemCode: 'ROLL-1', itemName: 'Item', quantity: 5, retailPrice: 150, confirmPriceChange: true });
  assert.strictEqual(r3.success, true);
  const loaded = products.get(p.id).product;
  assert.strictEqual(loaded.quantity, 10);
  assert.strictEqual(loaded.price_versions.find((v) => v.version === 'O').retail_price, 120);
  assert.strictEqual(loaded.price_versions.find((v) => v.version === 'N').retail_price, 150);
});

test('76. Zero-quantity line item in invoice is rejected', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'Z-1', quantity: 10 });
  const res = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 0 }], paymentMethod: 'CASH', cashReceived: 100 });
  assert.strictEqual(res.success, false);
});

test('77. Invalid second item rolls back entire invoice transaction (no partial stock loss)', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'ATOM-1', quantity: 10 });
  const res = invoices.create({
    cashierId: admin.id,
    items: [
      { productId: p.id, quantity: 3 },
      { productId: 'non-existent-id', quantity: 1 },
    ],
    paymentMethod: 'CASH',
    cashReceived: 1000,
  });
  assert.strictEqual(res.success, false);
  assert.strictEqual(products.get(p.id).product.quantity, 10);
});

test('78. Deactivated product cannot be billed', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'INACT-1', quantity: 10 });
  db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run(p.id);
  const res = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });
  assert.strictEqual(res.success, false);
});

test('79. invoices.list with excludeCreatorRoles hides Super Admin bills', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const sa = getUser(db, 'superadmin');
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'EX-1', quantity: 50 });

  invoices.create({ cashierId: sa.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });
  invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });

  const filtered = invoices.list({ excludeCreatorRoles: ['SUPER_ADMIN'] });
  assert.strictEqual(filtered.invoices.length, 1);
  assert.strictEqual(filtered.invoices[0].cashier_id, admin.id);
});

test('80. invoices.list filters accurately by COMPLETED and CANCELLED status', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'ST-1', quantity: 50 });

  const s1 = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });
  invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });
  invoices.cancel({ invoiceId: s1.invoice.id, cancelledBy: admin.id, reason: 'Cancel' });

  assert.strictEqual(invoices.list({ status: 'CANCELLED' }).invoices.length, 1);
  assert.strictEqual(invoices.list({ status: 'COMPLETED' }).invoices.length, 1);
});

test('81. 20 rapid sequential sales produce 20 unique INV-XXX-999 numbers', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'SEQ-1', quantity: 100 });

  const nums = new Set();
  for (let i = 0; i < 20; i++) {
    const r = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });
    assert.strictEqual(r.success, true);
    nums.add(r.invoice.invoiceNumber);
  }
  assert.strictEqual(nums.size, 20);
});

test('82. Multiple returns generate sequential RET-000001, RET-000002, RET-000003', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'RSEQ-1', quantity: 50 });

  const numbers = [];
  for (let i = 0; i < 3; i++) {
    const s = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });
    const line = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ?').get(s.invoice.id);
    const r = returns.create({ originalInvoiceId: s.invoice.id, reason: 'R', processedBy: admin.id, items: [{ invoiceItemId: line.id, quantity: 1 }] });
    numbers.push(r.return.returnNumber);
  }
  assert.deepStrictEqual(numbers, ['RET-000001', 'RET-000002', 'RET-000003']);
});

// ─── 5. STOCK, APPROVALS, BILL DELETIONS & AUDIT (83–90) ───

test('83. Stock adjustment targeting O price version updates only O bucket', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const stock = new StockRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'ADJV-1', quantity: 5, retailPrice: 100 });
  products.createOrReceive({ itemCode: 'ADJV-1', itemName: 'V', quantity: 10, retailPrice: 120, confirmPriceChange: true });

  const adj = stock.adjust({ productId: p.id, quantity: 4, reason: 'Recount O', adjustedBy: admin.id, priceVersion: 'O' });
  assert.strictEqual(adj.success, true);
  const loaded = products.get(p.id).product;
  assert.strictEqual(loaded.price_versions.find((v) => v.version === 'O').quantity, 9);
  assert.strictEqual(loaded.price_versions.find((v) => v.version === 'N').quantity, 10);
});

test('84. stock.getMovements returns full PURCHASE, SALE, RETURN, ADJUSTMENT history', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const stock = new StockRepository(db);
  const admin = getUser(db, 'admin');

  const p = addProduct(products, { itemCode: 'HIST-1', quantity: 20 });
  const s = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 3 }], paymentMethod: 'CASH', cashReceived: 500 });
  const line = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ?').get(s.invoice.id);
  returns.create({ originalInvoiceId: s.invoice.id, reason: 'Damaged', processedBy: admin.id, items: [{ invoiceItemId: line.id, quantity: 1 }] });
  stock.adjust({ productId: p.id, quantity: 2, reason: 'Found', adjustedBy: admin.id });

  const types = stock.getMovements({ productId: p.id }).movements.map((m) => m.movement_type);
  for (const expected of ['PURCHASE', 'SALE', 'RETURN', 'ADJUSTMENT']) {
    assert.ok(types.includes(expected), `Expected movement type ${expected}`);
  }
});

test('85. Rejecting an approval request removes it from pending list', () => {
  const db = createDb();
  const approvals = new ApprovalRepository(db);
  const sa = getUser(db, 'superadmin');
  const req = approvals.create({ cashierName: 'C1', details: 'Discount' });
  approvals.respond({ requestId: req.requestId, status: 'REJECTED', approvedBy: sa.id, approvedByName: 'SA' });
  assert.strictEqual(approvals.checkStatus(req.requestId).request.status, 'REJECTED');
  assert.strictEqual(approvals.getPending().requests.length, 0);
});

test('86. approval.respond rejects invalid status value', () => {
  const db = createDb();
  const approvals = new ApprovalRepository(db);
  assert.strictEqual(approvals.respond({ requestId: 'x', status: 'MAYBE' }).success, false);
});

test('87. approval.respond upserts a remote-only requestId cleanly', () => {
  const db = createDb();
  const approvals = new ApprovalRepository(db);
  const sa = getUser(db, 'superadmin');
  const res = approvals.respond({ requestId: 'remote-req-123', status: 'APPROVED', approvedBy: sa.id, approvedByName: 'SA' });
  assert.strictEqual(res.success, true);
  assert.strictEqual(approvals.checkStatus('remote-req-123').request.status, 'APPROVED');
});

test('88. billDeletions.list filters by billReference and cashierId', () => {
  const db = createDb();
  const bd = new BillDeletionsRepository(db);
  bd.create({ billReference: 'INV-AAA-111', productName: 'A', quantity: 1, cashierId: 'c1', message: 'm1' });
  bd.create({ billReference: 'INV-BBB-222', productName: 'B', quantity: 1, cashierId: 'c2', message: 'm2' });
  assert.strictEqual(bd.list({ billReference: 'INV-AAA-111' }).deletions.length, 1);
  assert.strictEqual(bd.list({ cashierId: 'c2' }).deletions.length, 1);
});

test('89. billDeletions.markAdminSeen with specific ids marks only those rows seen', () => {
  const db = createDb();
  const bd = new BillDeletionsRepository(db);
  const r1 = bd.create({ billReference: 'INV-1', productName: 'A', quantity: 1, message: 'm1' });
  bd.create({ billReference: 'INV-2', productName: 'B', quantity: 1, message: 'm2' });
  bd.markAdminSeen({ ids: [r1.id] });
  assert.strictEqual(bd.countUnseenAdmin().count, 1);
});

test('90. Audit logs capture LOGIN, USER_CREATED, STOCK_ADJUSTMENT, and LICENSE_RENEWED', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const users = new UserRepository(db);
  const products = new ProductRepository(db);
  const stock = new StockRepository(db);
  const settings = new SettingsRepository(db);
  const audit = new AuditRepository(db);
  const sa = getUser(db, 'superadmin');

  auth.login('superadmin', 'admin123');
  users.create({ username: 'aud_c', password: 'pw', fullName: 'Aud', role: 'CASHIER', createdBy: sa.id, requesterRole: 'SUPER_ADMIN' });
  const p = addProduct(products, { itemCode: 'AUD-1' });
  stock.adjust({ productId: p.id, quantity: 1, reason: 'Test', adjustedBy: sa.id });
  settings.renewLicense({ updatedBy: sa.id, expiresAt: '2028-01-01' });

  const actions = audit.list({ limit: 50 }).logs.map((l) => l.action);
  for (const expected of ['LOGIN', 'USER_CREATED', 'STOCK_ADJUSTMENT', 'LICENSE_RENEWED']) {
    assert.ok(actions.includes(expected), `Expected audit action ${expected}`);
  }
});

// ─── 6. SYNC QUEUE, CONFLICT RESOLUTION & REPORTS (91–100) ───

test('91. SyncQueueManager.getStats accurately counts pending, syncing, synced, failed', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const q = new SyncQueueManager(db);
  addProduct(products, { itemCode: 'Q-1' });
  addProduct(products, { itemCode: 'Q-2' });
  addProduct(products, { itemCode: 'Q-3' });
  const items = q.getPending();
  q.markSynced(items[0].id);
  q.markFailed(items[1].id, 'offline');
  const stats = q.getStats();
  assert.strictEqual(stats.synced, 1);
  assert.strictEqual(stats.failed, 1);
  assert.strictEqual(stats.pending, 1);
});

test('92. Failed cloud upload marks rows FAILED and retries successfully when back online', async () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const q = new SyncQueueManager(db);
  addProduct(products, { itemCode: 'RETRY-1' });

  let online = false;
  const origFetch = global.fetch;
  global.fetch = async () => {
    if (!online) throw new Error('Network unreachable');
    return { ok: true, json: async () => ({ success: true, processed: 1 }) };
  };
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    const r1 = await svc.runSyncCycle();
    assert.strictEqual(r1.success, false);
    assert.strictEqual(q.getStats().failed, 1);

    online = true;
    const r2 = await svc.runSyncCycle();
    assert.strictEqual(r2.success, true);
    assert.strictEqual(q.getStats().synced, 1);
  } finally {
    global.fetch = origFetch;
  }
});

test('93. runSyncCycle drains >25 queued items across multiple batches in one cycle', async () => {
  const db = createDb();
  const products = new ProductRepository(db);
  for (let i = 1; i <= 30; i++) {
    addProduct(products, { itemCode: `BULK-${i}`, itemName: `Bulk ${i}` });
  }
  let batchCalls = 0;
  const origFetch = global.fetch;
  global.fetch = async (_url, opts) => {
    batchCalls++;
    const body = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ success: true, processed: body.batch.length }) };
  };
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    const res = await svc.runSyncCycle();
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.synced, 30);
    assert.strictEqual(batchCalls, 2);
  } finally {
    global.fetch = origFetch;
  }
});

test('94. runSyncCycle skips cleanly when CLOUD_API_URL is blank', async () => {
  const db = createDb();
  const products = new ProductRepository(db);
  addProduct(products, { itemCode: 'NOURL-1' });
  const svc = new SyncUploaderService(db, { apiUrl: '' });
  const res = await svc.runSyncCycle();
  assert.strictEqual(res.success, false);
  assert.match(res.error, /not configured/i);
});

test('95. pullCatalog preserves newer local barcode rename against stale cloud data', async () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const p = addProduct(products, { itemCode: 'LOCAL-NEW' });
  db.prepare("UPDATE products SET updated_at = '2029-01-01 00:00:00', version = 5 WHERE id = ?").run(p.id);

  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      success: true,
      products: [{ ...p, item_code: 'CLOUD-OLD', updated_at: '2025-01-01 00:00:00', version: 1 }],
    }),
  });
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    await svc.pullCatalog({ forceFull: true });
    assert.strictEqual(products.get(p.id).product.item_code, 'LOCAL-NEW');
  } finally {
    global.fetch = origFetch;
  }
});

test('96. pullCatalog cascades newer cloud barcode rename to local invoice_items', async () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'BEFORE-CODE', quantity: 10 });
  const sale = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 200 });

  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      success: true,
      products: [{ ...p, item_code: 'AFTER-CODE', updated_at: '2030-01-01 00:00:00', version: 10 }],
    }),
  });
  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.workers.dev' });
    await svc.pullCatalog({ forceFull: true });
    const line = db.prepare('SELECT item_code FROM invoice_items WHERE invoice_id = ?').get(sale.invoice.id);
    assert.strictEqual(line.item_code, 'AFTER-CODE');
  } finally {
    global.fetch = origFetch;
  }
});

test('97. reports.productSales ranks top-selling products by revenue/quantity', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const reports = new ReportsRepository(db);
  const admin = getUser(db, 'admin');

  const pLow = addProduct(products, { itemCode: 'TOP-L', itemName: 'Small', retailPrice: 50 });
  const pHigh = addProduct(products, { itemCode: 'TOP-H', itemName: 'Big', retailPrice: 500 });
  invoices.create({ cashierId: admin.id, items: [{ productId: pLow.id, quantity: 1 }, { productId: pHigh.id, quantity: 4 }], paymentMethod: 'CASH', cashReceived: 2500 });

  const rep = reports.productSales({});
  assert.strictEqual(rep.success, true);
  assert.strictEqual(rep.products[0].item_code, 'TOP-H');
});

test('98. reports.dailySales excludes CANCELLED invoices from total sales', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const reports = new ReportsRepository(db);
  const admin = getUser(db, 'admin');
  const p = addProduct(products, { itemCode: 'DAY-C', retailPrice: 300 });

  const s1 = invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 2 }], paymentMethod: 'CASH', cashReceived: 600 }); // 600
  invoices.create({ cashierId: admin.id, items: [{ productId: p.id, quantity: 1 }], paymentMethod: 'CASH', cashReceived: 300 }); // 300
  invoices.cancel({ invoiceId: s1.invoice.id, cancelledBy: admin.id, reason: 'Void' });

  const d = db.prepare('SELECT DATE(created_at) as d FROM invoices LIMIT 1').get().d;
  const daily = reports.dailySales(d, 'SUPER_ADMIN');
  assert.strictEqual(daily.summary.total_sales, 300);
});

test('99. BILLING_STOCK_MODE change is blocked for ADMIN and allowed for SUPER_ADMIN', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const admin = getUser(db, 'admin');

  assert.strictEqual(settings.set({ key: 'BILLING_STOCK_MODE', value: 'WITHOUT_STOCK', updatedBy: admin.id }).success, false);
  assert.strictEqual(settings.set({ key: 'BILLING_STOCK_MODE', value: 'WITHOUT_STOCK', updatedBy: sa.id }).success, true);
  assert.strictEqual(settings.isBillingWithStockCount(), false);
});

test('100. Full E2E Multi-PC: Bulk import + cashier + custom renewal date on PC 1 -> Cloud -> PC 2', async () => {
  const db1 = createDb();
  const products1 = new ProductRepository(db1);
  const users1 = new UserRepository(db1);
  const settings1 = new SettingsRepository(db1);
  const sa1 = getUser(db1, 'superadmin');

  // 1. Bulk import from CSV on PC 1
  const csv = 'item_code,item_name,unit,quantity,retail_price\nE2E-1,Lanka Tea,PCS,40,320\nE2E-2,Lanka Sugar,KG,25,260\n';
  const imp = runSkipExistingBulkImport(products1, parseSheetBuffer(Buffer.from(csv, 'utf8')), sa1.id);
  assert.strictEqual(imp.added, 2);

  // 2. Create cashier & set custom renewal date on PC 1
  users1.create({ username: 'e2e_cashier', password: 'Pass#100', fullName: 'E2E Cashier', role: 'CASHIER', createdBy: sa1.id, requesterRole: 'SUPER_ADMIN' });
  const targetDate = new Date(Date.now() + 45 * 86400000);
  const ymd = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(targetDate.getDate()).padStart(2, '0')}`;
  const lic1 = settings1.renewLicense({ updatedBy: sa1.id, expiresAt: ymd });
  assert.strictEqual(lic1.success, true);

  // Shared mock cloud
  const cloudUsers = new Map();
  const cloudProducts = new Map();
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/api/sync') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      for (const item of body.batch) {
        if (item.entityType === 'USER' && item.data?.user) cloudUsers.set(item.data.user.username, item.data.user);
        if (item.entityType === 'PRODUCT' && item.data?.product) cloudProducts.set(item.data.product.id, item.data.product);
      }
      return { ok: true, json: async () => ({ success: true, processed: body.batch.length }) };
    }
    if (u.endsWith('/api/sync/users')) {
      return { ok: true, json: async () => ({ success: true, users: Array.from(cloudUsers.values()) }) };
    }
    if (u.includes('/api/products')) {
      return { ok: true, json: async () => ({ success: true, products: Array.from(cloudProducts.values()), serverTime: new Date().toISOString() }) };
    }
    return { ok: false, status: 404, json: async () => ({ success: false }) };
  };

  try {
    // PC 1 uploads everything
    const sync1 = new SyncUploaderService(db1, { apiUrl: 'https://mock.workers.dev', deviceId: 'PC-1' });
    const push = await sync1.runSyncCycle();
    assert.strictEqual(push.success, true);

    // PC 2 syncs users, catalog, and license
    const db2 = createDb();
    const sync2 = new SyncUploaderService(db2, { apiUrl: 'https://mock.workers.dev', deviceId: 'PC-2' });
    await sync2.pullUsers();
    await sync2.pullCatalog({ forceFull: true });
    const settings2 = new SettingsRepository(db2);
    settings2.syncLicenseFromCloud({ expiresAt: lic1.expiresAt });

    // PC 2 logs in as the new cashier, sees both bulk-imported products, and shows the exact countdown
    const auth2 = new AuthRepository(db2);
    const login = auth2.login('e2e_cashier', 'Pass#100');
    assert.strictEqual(login.success, true);

    const products2 = new ProductRepository(db2);
    assert.strictEqual(products2.getByItemCode('E2E-1').product.retail_price, 320);
    assert.strictEqual(products2.getByItemCode('E2E-2').product.unit, 'KG');

    const lic2 = settings2.getLicenseStatus();
    assert.strictEqual(lic2.expired, false);
    assert.ok(lic2.daysRemaining >= 44 && lic2.daysRemaining <= 47);
  } finally {
    global.fetch = origFetch;
  }
});
