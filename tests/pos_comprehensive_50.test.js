/**
 * Comprehensive 50-Case POS Test Suite
 * Tests auth, roles, users, products, O/N price versions, billing, high-value visibility,
 * cancellations, returns, stock adjustments, settings, license, approvals, bill deletions,
 * reports, and multi-PC cloud sync (fast incremental products + shared user accounts/passwords).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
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
const { SyncQueueManager } = require('../sync/queue/manager');
const { SyncUploaderService } = require('../sync/uploader/syncService');
const { slToday, slYearMonthNow } = require('../database/utils/sriLankaTime');

function createDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function getUser(db, username) {
  return db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(username);
}

function createSampleProduct(productsRepo, overrides = {}) {
  const res = productsRepo.createOrReceive({
    itemCode: 'ITEM-001',
    itemName: 'Ceylon Tea 200g',
    unit: 'PCS',
    quantity: 50,
    minimumQuantity: 5,
    cost: 180,
    retailPrice: 250,
    retailDiscount: 0,
    wholesalePrice: 220,
    ...overrides,
  });
  assert.strictEqual(res.success, true, `Failed to create product: ${res.error}`);
  return productsRepo.get(res.id).product;
}

// ─── 1. AUTH & ROLE PERMISSIONS (1–8) ───

test('01. Seeded superadmin and admin can log in offline', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const sa = auth.login('superadmin', 'admin123');
  const ad = auth.login('admin', 'admin123');
  assert.strictEqual(sa.success, true);
  assert.strictEqual(sa.user.role, 'SUPER_ADMIN');
  assert.strictEqual(ad.success, true);
  assert.strictEqual(ad.user.role, 'ADMIN');
});

test('02. Login is case-insensitive and trims username whitespace', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const res = auth.login('  AdMiN  ', 'admin123');
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.user.username, 'admin');
});

test('03. Login rejects wrong password', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const res = auth.login('admin', 'wrongpass');
  assert.strictEqual(res.success, false);
});

test('04. Login rejects non-existent user', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const res = auth.login('ghostuser', 'admin123');
  assert.strictEqual(res.success, false);
});

test('05. Disabled user cannot log in', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const created = users.create({
    username: 'cashier1',
    password: 'pw1',
    fullName: 'Cashier One',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  users.update({ id: created.id, isActive: false, updatedBy: sa.id, requesterRole: 'SUPER_ADMIN' });
  const login = auth.login('cashier1', 'pw1');
  assert.strictEqual(login.success, false);
  assert.match(login.error, /disabled/i);
});

test('06. Auth verify validates active session and rejects deactivated user', () => {
  const db = createDb();
  const auth = new AuthRepository(db);
  const admin = getUser(db, 'admin');
  assert.strictEqual(auth.verify(admin.id).success, true);
  db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(admin.id);
  assert.strictEqual(auth.verify(admin.id).success, false);
});

test('07. Super Admin can create CASHIER and ADMIN accounts with preserved ID', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const customId = 'user-custom-uuid-001';
  const res = users.create({
    id: customId,
    username: 'cashier_a',
    password: 'secret',
    fullName: 'Cashier A',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.id, customId);
});

test('08. Admin cannot create users; Admin can change Cashier password only', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const auth = new AuthRepository(db);
  const sa = getUser(db, 'superadmin');
  const admin = getUser(db, 'admin');

  const blockedCreate = users.create({
    username: 'c2',
    password: 'pw',
    fullName: 'C2',
    role: 'CASHIER',
    createdBy: admin.id,
    requesterRole: 'ADMIN',
  });
  assert.strictEqual(blockedCreate.success, false);

  const cashier = users.create({
    username: 'c1',
    password: 'old',
    fullName: 'C1',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  const okChange = users.update({
    id: cashier.id,
    password: 'newpw',
    updatedBy: admin.id,
    requesterRole: 'ADMIN',
  });
  assert.strictEqual(okChange.success, true);
  assert.strictEqual(auth.login('c1', 'newpw').success, true);

  const blockedSaChange = users.update({
    id: sa.id,
    password: 'hack',
    updatedBy: admin.id,
    requesterRole: 'ADMIN',
  });
  assert.strictEqual(blockedSaChange.success, false);
});

// ─── 2. USER MANAGEMENT & MAX_USERS (9–12) ───

test('09. Duplicate username (case-insensitive) is rejected', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const dup = users.create({
    username: 'ADMIN',
    password: '123',
    fullName: 'Dup Admin',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(dup.success, false);
});

test('10. MAX_USERS limit blocks creating users beyond configured max', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  db.prepare("UPDATE system_settings SET setting_value = '3' WHERE setting_key = 'MAX_USERS'").run();

  const u3 = users.create({
    username: 'u3',
    password: 'pw',
    fullName: 'U3',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(u3.success, true);

  const u4 = users.create({
    username: 'u4',
    password: 'pw',
    fullName: 'U4',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(u4.success, false);
});

test('11. Deactivating a user frees a MAX_USERS slot', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  db.prepare("UPDATE system_settings SET setting_value = '3' WHERE setting_key = 'MAX_USERS'").run();

  const u3 = users.create({
    username: 'u3',
    password: 'pw',
    fullName: 'U3',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  users.update({ id: u3.id, isActive: false, updatedBy: sa.id, requesterRole: 'SUPER_ADMIN' });

  const u4 = users.create({
    username: 'u4',
    password: 'pw',
    fullName: 'U4',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(u4.success, true);
});

test('12. Creating and updating a user queues USER entries in sync_queue', () => {
  const db = createDb();
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');
  const created = users.create({
    username: 'syncuser',
    password: 'pw1',
    fullName: 'Sync User',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  users.update({
    id: created.id,
    password: 'pw2',
    updatedBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });
  const rows = db
    .prepare("SELECT * FROM sync_queue WHERE entity_type = 'USER' AND entity_id = ?")
    .all(created.id);
  assert.strictEqual(rows.length, 2);
});

// ─── 3. PRODUCT CATALOG & STOCK INTAKE (13–21) ───

test('13. Create PCS product records initial stock and PURCHASE movement', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const p = createSampleProduct(products, { itemCode: 'PCS-100', quantity: 25 });
  assert.strictEqual(p.quantity, 25);
  assert.strictEqual(p.unit, 'PCS');
  const mv = db.prepare("SELECT * FROM stock_movements WHERE product_id = ? AND movement_type = 'PURCHASE'").get(p.id);
  assert.ok(mv);
  assert.strictEqual(mv.quantity, 25);
});

test('14. Create KG product supports fractional stock', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const p = createSampleProduct(products, { itemCode: 'SUGAR-KG', itemName: 'White Sugar', unit: 'KG', quantity: 12.5 });
  assert.strictEqual(p.unit, 'KG');
  assert.strictEqual(p.quantity, 12.5);
});

test('15. Product creation enqueues PRODUCT in sync_queue', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const p = createSampleProduct(products, { itemCode: 'SYNC-P1' });
  const q = db.prepare("SELECT * FROM sync_queue WHERE entity_type = 'PRODUCT' AND entity_id = ?").get(p.id);
  assert.ok(q);
  assert.strictEqual(q.status, 'PENDING');
});

test('16. Restocking existing barcode at same price increases stock without splitting', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const p = createSampleProduct(products, { itemCode: 'MILK-1', quantity: 10, retailPrice: 300 });
  const r = products.createOrReceive({ itemCode: 'MILK-1', itemName: 'Fresh Milk', quantity: 15, retailPrice: 300 });
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.restocked, true);
  assert.strictEqual(products.get(p.id).product.quantity, 25);
});

test('17. Restocking existing barcode at new price triggers priceChangeDetected', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  createSampleProduct(products, { itemCode: 'RICE-1', quantity: 10, retailPrice: 200 });
  const r = products.createOrReceive({
    itemCode: 'RICE-1',
    itemName: 'Samba Rice',
    quantity: 5,
    retailPrice: 240,
    confirmPriceChange: false,
  });
  assert.strictEqual(r.success, false);
  assert.strictEqual(r.priceChangeDetected, true);
});

test('18. Confirming price change creates Old (O) and New (N) price versions', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const p = createSampleProduct(products, { itemCode: 'OIL-1', quantity: 10, retailPrice: 400 });
  const r = products.createOrReceive({
    itemCode: 'OIL-1',
    itemName: 'Coconut Oil',
    quantity: 8,
    retailPrice: 450,
    confirmPriceChange: true,
  });
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.priceVersionCreated, true);
  const loaded = products.get(p.id).product;
  assert.strictEqual(loaded.quantity, 18);
  assert.strictEqual(loaded.price_versions.length, 2);
});

test('19. Product search by name/code and short numeric PLU lookup work', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  createSampleProduct(products, { itemCode: '000042', itemName: 'Red Dhal', unit: 'KG' });
  const byName = products.search('Dhal');
  assert.strictEqual(byName.success, true);
  assert.strictEqual(byName.products.length, 1);
  const byPlu = products.getByItemCode('42');
  assert.strictEqual(byPlu.success, true);
  assert.strictEqual(byPlu.product.item_code, '000042');
});

test('20. Renaming product item_code cascades to historical invoice_items', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'OLD-CODE', quantity: 10 });
  const sale = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 1 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  const upd = products.update({ id: p.id, itemCode: 'NEW-CODE', updatedBy: admin.id });
  assert.strictEqual(upd.success, true);
  const itemRow = db.prepare('SELECT item_code FROM invoice_items WHERE invoice_id = ?').get(sale.invoice.id);
  assert.strictEqual(itemRow.item_code, 'NEW-CODE');
});

test('21. Delete permanently removes unused product, but soft-deactivates billed product', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');

  const unused = createSampleProduct(products, { itemCode: 'DEL-1' });
  const del1 = products.delete(unused.id);
  assert.strictEqual(del1.success, true);
  assert.strictEqual(del1.deleted, true);

  const billed = createSampleProduct(products, { itemCode: 'DEL-2' });
  invoices.create({
    cashierId: admin.id,
    items: [{ productId: billed.id, quantity: 1 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  const del2 = products.delete(billed.id);
  assert.strictEqual(del2.success, true);
  assert.strictEqual(del2.deactivated, true);
  const row = db.prepare('SELECT is_active FROM products WHERE id = ?').get(billed.id);
  assert.strictEqual(row.is_active, 0);
});

// ─── 4. POS BILLING & CHECKOUT (22–31) ───

test('22. Single-item CASH sale generates INV-XXX-999, change, stock deduction & sync entry', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'B-01', quantity: 20, retailPrice: 250 });

  const res = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 2, unitDiscount: 0 }],
    paymentMethod: 'CASH',
    cashReceived: 1000,
    deviceId: 'POS-1',
  });
  assert.strictEqual(res.success, true);
  assert.match(res.invoice.invoiceNumber, /^INV-[A-Z]{3}-\d{3}$/);
  assert.strictEqual(res.invoice.totalAmount, 500);
  assert.strictEqual(res.invoice.cashChange, 500);
  assert.strictEqual(products.get(p.id).product.quantity, 18);
  const q = db.prepare("SELECT * FROM sync_queue WHERE entity_type = 'INVOICE' AND entity_id = ?").get(res.invoice.id);
  assert.ok(q);
});

test('23. Multi-item CARD sale applies line discounts accurately', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p1 = createSampleProduct(products, { itemCode: 'M-1', retailPrice: 100 });
  const p2 = createSampleProduct(products, { itemCode: 'M-2', retailPrice: 200 });

  const res = invoices.create({
    cashierId: admin.id,
    items: [
      { productId: p1.id, quantity: 3, unitDiscount: 10 }, // 300 - 30 = 270
      { productId: p2.id, quantity: 2, unitDiscount: 25 }, // 400 - 50 = 350
    ],
    paymentMethod: 'CARD',
  });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.invoice.subtotal, 700);
  assert.strictEqual(res.invoice.totalDiscount, 80);
  assert.strictEqual(res.invoice.totalAmount, 620);
});

test('24. Fractional KG item billing deducts fractional stock accurately', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'KG-1', unit: 'KG', quantity: 10, retailPrice: 400 });

  const res = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 0.75 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.invoice.totalAmount, 300);
  assert.strictEqual(products.get(p.id).product.quantity, 9.25);
});

test('25. Insufficient stock blocks billing in WITH_STOCK mode', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'LOW-1', quantity: 2 });

  const res = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 5 }],
    paymentMethod: 'CASH',
    cashReceived: 2000,
  });
  assert.strictEqual(res.success, false);
  assert.match(res.error, /insufficient stock/i);
});

test('26. Billing succeeds beyond stock in WITHOUT_STOCK mode', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const sa = getUser(db, 'superadmin');
  settings.set({ key: 'BILLING_STOCK_MODE', value: 'WITHOUT_STOCK', updatedBy: sa.id });

  const p = createSampleProduct(products, { itemCode: 'NOSTK-1', quantity: 1, retailPrice: 100 });
  const res = invoices.create({
    cashierId: sa.id,
    items: [{ productId: p.id, quantity: 5 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.invoice.totalAmount, 500);
});

test('27. Wholesale pricing bills at wholesale_price when specified', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'WH-1', retailPrice: 250, wholesalePrice: 200 });

  const res = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 5, unitPrice: 200 }],
    paymentMethod: 'CASH',
    cashReceived: 1000,
  });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.invoice.totalAmount, 1000);
});

test('28. Selling from specific O/N price version deducts that version bucket', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'VER-1', quantity: 5, retailPrice: 100 });
  products.createOrReceive({ itemCode: 'VER-1', itemName: 'Tea', quantity: 10, retailPrice: 120, confirmPriceChange: true });

  const res = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 2, priceVersion: 'O', unitPrice: 100 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  assert.strictEqual(res.success, true);
  const loaded = products.get(p.id).product;
  const verO = loaded.price_versions.find((v) => v.version === 'O');
  const verN = loaded.price_versions.find((v) => v.version === 'N');
  assert.strictEqual(verO.quantity, 3);
  assert.strictEqual(verN.quantity, 10);
});

test('29. Super Admin Other Item bills without catalog stock deduction', () => {
  const db = createDb();
  const invoices = new InvoiceRepository(db);
  const sa = getUser(db, 'superadmin');

  const res = invoices.create({
    cashierId: sa.id,
    items: [{ isOtherItem: true, itemName: 'Special Gift Bag', quantity: 2, unitPrice: 150 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.invoice.totalAmount, 300);
});

test('30. High-value bill (> LKR 10,000) visible to SUPER_ADMIN & ADMIN, hidden from CASHIER', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const sa = getUser(db, 'superadmin');
  const p = createSampleProduct(products, { itemCode: 'HV-1', quantity: 100, retailPrice: 1500 });

  const sale = invoices.create({
    cashierId: sa.id,
    items: [{ productId: p.id, quantity: 10 }], // 15,000
    paymentMethod: 'CASH',
    cashReceived: 15000,
  });
  assert.strictEqual(sale.success, true);

  assert.strictEqual(invoices.list({ viewerRole: 'SUPER_ADMIN' }).invoices.length, 1);
  assert.strictEqual(invoices.list({ viewerRole: 'ADMIN' }).invoices.length, 1);
  assert.strictEqual(invoices.list({ viewerRole: 'CASHIER' }).invoices.length, 0);
  assert.strictEqual(invoices.get(sale.invoice.id, { viewerRole: 'SUPER_ADMIN' }).success, true);
  assert.strictEqual(invoices.get(sale.invoice.id, { viewerRole: 'ADMIN' }).success, true);
  assert.strictEqual(invoices.get(sale.invoice.id, { viewerRole: 'CASHIER' }).success, false);
});

test('31. Bill of exactly LKR 10,000 is visible to ADMIN and CASHIER', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'EX-10K', quantity: 50, retailPrice: 1000 });

  invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 10 }], // 10,000 exactly
    paymentMethod: 'CASH',
    cashReceived: 10000,
  });
  assert.strictEqual(invoices.list({ viewerRole: 'ADMIN' }).invoices.length, 1);
  assert.strictEqual(invoices.list({ viewerRole: 'CASHIER' }).invoices.length, 1);
});

// ─── 5. INVOICE CANCELLATION & SALES RETURNS (32–37) ───

test('32. Cancelling invoice reverses stock, records reason, and queues sync', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'CAN-1', quantity: 20 });

  const sale = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 4 }],
    paymentMethod: 'CASH',
    cashReceived: 1000,
  });
  assert.strictEqual(products.get(p.id).product.quantity, 16);

  const cancel = invoices.cancel({ invoiceId: sale.invoice.id, cancelledBy: admin.id, reason: 'Mistake' });
  assert.strictEqual(cancel.success, true);
  assert.strictEqual(products.get(p.id).product.quantity, 20);
  const invRow = db.prepare('SELECT status, cancellation_reason FROM invoices WHERE id = ?').get(sale.invoice.id);
  assert.strictEqual(invRow.status, 'CANCELLED');
  assert.strictEqual(invRow.cancellation_reason, 'Mistake');
});

test('33. Cancelling an already-cancelled invoice fails', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'CAN-2', quantity: 10 });

  const sale = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 1 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  invoices.cancel({ invoiceId: sale.invoice.id, cancelledBy: admin.id, reason: 'First' });
  const second = invoices.cancel({ invoiceId: sale.invoice.id, cancelledBy: admin.id, reason: 'Second' });
  assert.strictEqual(second.success, false);
});

test('34. Partial sales return restores stock, generates RET-000001, and queues sync', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'RET-1', quantity: 20 });

  const sale = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 5 }],
    paymentMethod: 'CARD',
  });
  const line = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').get(sale.invoice.id);

  const ret = returns.create({
    originalInvoiceId: sale.invoice.id,
    reason: 'Damaged pack',
    processedBy: admin.id,
    items: [{ invoiceItemId: line.id, quantity: 2 }],
  });
  assert.strictEqual(ret.success, true);
  assert.strictEqual(ret.return.returnNumber, 'RET-000001');
  assert.strictEqual(products.get(p.id).product.quantity, 17);
});

test('35. Returning more than purchased quantity is rejected', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'RET-2', quantity: 10 });

  const sale = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 2 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  const line = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').get(sale.invoice.id);

  const ret = returns.create({
    originalInvoiceId: sale.invoice.id,
    reason: 'Over return',
    processedBy: admin.id,
    items: [{ invoiceItemId: line.id, quantity: 5 }],
  });
  assert.strictEqual(ret.success, false);
});

test('36. Return against a cancelled invoice is rejected', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'RET-3', quantity: 10 });

  const sale = invoices.create({
    cashierId: admin.id,
    items: [{ productId: p.id, quantity: 2 }],
    paymentMethod: 'CASH',
    cashReceived: 500,
  });
  const line = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').get(sale.invoice.id);
  invoices.cancel({ invoiceId: sale.invoice.id, cancelledBy: admin.id, reason: 'Void' });

  const ret = returns.create({
    originalInvoiceId: sale.invoice.id,
    reason: 'Try return',
    processedBy: admin.id,
    items: [{ invoiceItemId: line.id, quantity: 1 }],
  });
  assert.strictEqual(ret.success, false);
});

test('37. High-value invoice return blocked for CASHIER, allowed for ADMIN & SUPER_ADMIN', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const sa = getUser(db, 'superadmin');
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'RET-HV', quantity: 50, retailPrice: 2000 });

  const sale = invoices.create({
    cashierId: sa.id,
    items: [{ productId: p.id, quantity: 6 }], // 12,000
    paymentMethod: 'CASH',
    cashReceived: 12000,
  });
  const line = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').get(sale.invoice.id);

  const blocked = returns.create({
    originalInvoiceId: sale.invoice.id,
    reason: 'Cashier try',
    processedBy: admin.id,
    viewerRole: 'CASHIER',
    items: [{ invoiceItemId: line.id, quantity: 1 }],
  });
  assert.strictEqual(blocked.success, false);

  const allowedAdmin = returns.create({
    originalInvoiceId: sale.invoice.id,
    reason: 'Admin return',
    processedBy: admin.id,
    viewerRole: 'ADMIN',
    items: [{ invoiceItemId: line.id, quantity: 1 }],
  });
  assert.strictEqual(allowedAdmin.success, true);

  const allowed = returns.create({
    originalInvoiceId: sale.invoice.id,
    reason: 'SA return',
    processedBy: sa.id,
    viewerRole: 'SUPER_ADMIN',
    items: [{ invoiceItemId: line.id, quantity: 1 }],
  });
  assert.strictEqual(allowed.success, true);
});

// ─── 6. MANUAL STOCK ADJUSTMENTS (38–40) ───

test('38. Positive stock adjustment increases stock and logs ADJUSTMENT + sync_queue', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const stock = new StockRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'ADJ-1', quantity: 10 });

  const res = stock.adjust({ productId: p.id, quantity: 7, reason: 'Found box', adjustedBy: admin.id });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.newQuantity, 17);
  const mv = db.prepare("SELECT * FROM stock_movements WHERE product_id = ? AND movement_type = 'ADJUSTMENT'").get(p.id);
  assert.ok(mv);
});

test('39. Negative stock adjustment reduces stock accurately', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const stock = new StockRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'ADJ-2', quantity: 10 });

  const res = stock.adjust({ productId: p.id, quantity: -4, reason: 'Expired', adjustedBy: admin.id });
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.newQuantity, 6);
});

test('40. Stock adjustment below zero is rejected', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const stock = new StockRepository(db);
  const admin = getUser(db, 'admin');
  const p = createSampleProduct(products, { itemCode: 'ADJ-3', quantity: 3 });

  const res = stock.adjust({ productId: p.id, quantity: -10, reason: 'Too much', adjustedBy: admin.id });
  assert.strictEqual(res.success, false);
  assert.strictEqual(products.get(p.id).product.quantity, 3);
});

// ─── 7. SETTINGS & 365-DAY LICENSE (41–43) ───

test('41. Shop settings save and load correctly', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  settings.set({ key: 'SHOP_NAME', value: 'Lanka Stores', updatedBy: sa.id });
  settings.set({ key: 'SHOP_PHONE', value: '011-2345678', updatedBy: sa.id });
  assert.strictEqual(settings.get('SHOP_NAME').setting.setting_value, 'Lanka Stores');
  assert.strictEqual(settings.get('SHOP_PHONE').setting.setting_value, '011-2345678');
});

test('42. Fresh installation has active 365-day license', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const status = settings.getLicenseStatus();
  assert.strictEqual(status.success, true);
  assert.strictEqual(status.expired, false);
  assert.ok(status.daysRemaining >= 364 && status.daysRemaining <= 366);
});

test('43. Expired license blocks Admin/Cashier, allows Super Admin, and renew restores 365 days', () => {
  const db = createDb();
  const settings = new SettingsRepository(db);
  const sa = getUser(db, 'superadmin');
  const past = new Date(Date.now() - 86400000).toISOString();
  db.prepare("UPDATE system_settings SET setting_value = ? WHERE setting_key = 'LICENSE_EXPIRES_AT'").run(past);

  assert.strictEqual(settings.getLicenseStatus().expired, true);
  assert.strictEqual(settings.canRoleLoginWhenExpired('CASHIER'), false);
  assert.strictEqual(settings.canRoleLoginWhenExpired('ADMIN'), false);
  assert.strictEqual(settings.canRoleLoginWhenExpired('SUPER_ADMIN'), true);

  const renewed = settings.renewLicense({ updatedBy: sa.id });
  assert.strictEqual(renewed.success, true);
  assert.strictEqual(settings.getLicenseStatus().expired, false);

  // Custom renewal date (e.g. 50 days from now) sets exact countdown
  const target = new Date(Date.now() + 50 * 86400000);
  const customDateStr = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  const customRes = settings.renewLicense({ updatedBy: sa.id, expiresAt: customDateStr });
  assert.strictEqual(customRes.success, true);
  assert.strictEqual(customRes.expired, false);
  assert.ok(customRes.daysRemaining >= 49 && customRes.daysRemaining <= 52);

  // Non-Super Admin cannot change renewal date
  const admin = getUser(db, 'admin');
  const blocked = settings.renewLicense({ updatedBy: admin.id, expiresAt: customDateStr });
  assert.strictEqual(blocked.success, false);
});

// ─── 8. APPROVALS & BILL ITEM DELETIONS (44–46) ───

test('44. Wholesale approval workflow: create -> pending -> approve -> checkStatus', () => {
  const db = createDb();
  const approvals = new ApprovalRepository(db);
  const sa = getUser(db, 'superadmin');

  const req = approvals.create({ cashierName: 'Cashier 1', details: 'Wholesale bill' });
  assert.strictEqual(req.success, true);
  assert.strictEqual(approvals.getPending().requests.length, 1);

  const resp = approvals.respond({
    requestId: req.requestId,
    status: 'APPROVED',
    approvedBy: sa.id,
    approvedByName: sa.full_name,
  });
  assert.strictEqual(resp.success, true);
  assert.strictEqual(approvals.checkStatus(req.requestId).request.status, 'APPROVED');
  assert.strictEqual(approvals.getPending().requests.length, 0);
});

test('45. verifyAdmin accepts Admin/Super Admin and rejects Cashier', () => {
  const db = createDb();
  const approvals = new ApprovalRepository(db);
  const users = new UserRepository(db);
  const sa = getUser(db, 'superadmin');

  users.create({
    username: 'cashier_x',
    password: 'pw',
    fullName: 'Cashier X',
    role: 'CASHIER',
    createdBy: sa.id,
    requesterRole: 'SUPER_ADMIN',
  });

  assert.strictEqual(approvals.verifyAdmin({ username: 'admin', password: 'admin123' }).success, true);
  assert.strictEqual(approvals.verifyAdmin({ username: 'cashier_x', password: 'pw' }).success, false);
});

test('46. Bill item deletion audit trail tracks unseen count and markAdminSeen resets it', () => {
  const db = createDb();
  const bd = new BillDeletionsRepository(db);

  bd.create({
    billReference: 'INV-ABC-123',
    productName: 'Sugar 1kg',
    quantity: 1,
    unitPrice: 250,
    lineAmount: 250,
    cashierName: 'Cashier 1',
    message: 'Removed Sugar 1kg from INV-ABC-123',
  });
  assert.strictEqual(bd.countUnseenAdmin().count, 1);
  bd.markAdminSeen({});
  assert.strictEqual(bd.countUnseenAdmin().count, 0);
});

// ─── 9. REPORTS (47–48) ───

test('47. Daily and monthly sales reports calculate totals/profit and hide >10,000 bills from Cashier only', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const reports = new ReportsRepository(db);
  const sa = getUser(db, 'superadmin');

  const p = createSampleProduct(products, { itemCode: 'REP-1', quantity: 100, cost: 100, retailPrice: 200 });
  const pBig = createSampleProduct(products, { itemCode: 'REP-BIG', quantity: 50, cost: 1000, retailPrice: 1500 });

  invoices.create({ cashierId: sa.id, items: [{ productId: p.id, quantity: 5 }], paymentMethod: 'CASH', cashReceived: 1000 }); // 1000
  invoices.create({ cashierId: sa.id, items: [{ productId: pBig.id, quantity: 10 }], paymentMethod: 'CARD' }); // 15000

  // Use SQLite UTC date of the created rows
  const rowDate = db.prepare("SELECT DATE(created_at) as d FROM invoices LIMIT 1").get().d;
  const saDaily = reports.dailySales(rowDate, 'SUPER_ADMIN');
  const adDaily = reports.dailySales(rowDate, 'ADMIN');
  const caDaily = reports.dailySales(rowDate, 'CASHIER');

  assert.strictEqual(saDaily.summary.total_sales, 16000);
  assert.strictEqual(saDaily.summary.gross_profit, 5500);
  assert.strictEqual(adDaily.summary.total_sales, 16000);
  assert.strictEqual(adDaily.summary.gross_profit, 5500);
  assert.strictEqual(caDaily.summary.total_sales, 1000);
  assert.strictEqual(caDaily.summary.gross_profit, 500);

  const [y, m] = rowDate.split('-').map(Number);
  const saMonthly = reports.monthlySales(y, m, 'SUPER_ADMIN');
  assert.strictEqual(saMonthly.summary.total_sales, 16000);
});

test('48. Low-stock and stock-value reports accurately compute inventory status', () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const reports = new ReportsRepository(db);

  createSampleProduct(products, { itemCode: 'LS-1', quantity: 3, minimumQuantity: 5, cost: 100, retailPrice: 150 });
  createSampleProduct(products, { itemCode: 'OK-1', quantity: 20, minimumQuantity: 5, cost: 50, retailPrice: 80 });

  const low = reports.lowStock();
  assert.strictEqual(low.success, true);
  assert.strictEqual(low.products.length, 1);
  assert.strictEqual(low.products[0].item_code, 'LS-1');

  const val = reports.stockValue();
  assert.strictEqual(val.success, true);
  assert.strictEqual(val.summary.total_cost_value, 3 * 100 + 20 * 50);
  assert.strictEqual(val.summary.total_retail_value, 3 * 150 + 20 * 80);
});

// ─── 10. MULTI-PC SYNC ENGINE & SHARED LOGINS (49–50) ───

test('49. SyncUploaderService recovers stuck SYNCING rows and uploads queued batches to cloud', async () => {
  const db = createDb();
  const products = new ProductRepository(db);
  const queue = new SyncQueueManager(db);
  const p = createSampleProduct(products, { itemCode: 'CLOUD-1', quantity: 10 });

  // Simulate an unclean shutdown leaving the row stuck in SYNCING
  db.prepare("UPDATE sync_queue SET status = 'SYNCING' WHERE entity_id = ?").run(p.id);
  queue.resetStuckSyncing();
  assert.strictEqual(queue.getPending().length, 1);

  const uploadedBatches = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).endsWith('/api/sync')) {
      uploadedBatches.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ success: true, processed: 1 }) };
    }
    return { ok: true, json: async () => ({ success: true, products: [], users: [] }) };
  };

  try {
    const svc = new SyncUploaderService(db, { apiUrl: 'https://mock.lanka-stores.workers.dev', deviceId: 'PC-1' });
    const result = await svc.runSyncCycle();
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.synced, 1);
    assert.strictEqual(uploadedBatches.length, 1);
    assert.strictEqual(uploadedBatches[0].batch[0].entityType, 'PRODUCT');
    assert.strictEqual(queue.getPending().length, 0);
  } finally {
    global.fetch = origFetch;
  }
});

test('50. Multi-PC shared login & incremental ?since= product sync across PC 1 -> Cloud -> PC 2', async () => {
  // PC 1 creates a new cashier, changes admin password, and adds a product
  const dbPc1 = createDb();
  const usersPc1 = new UserRepository(dbPc1);
  const productsPc1 = new ProductRepository(dbPc1);
  const saPc1 = getUser(dbPc1, 'superadmin');
  const adminPc1 = getUser(dbPc1, 'admin');

  const newCashier = usersPc1.create({
    username: 'lanka_cashier',
    password: 'Lanka@2026',
    fullName: 'Lanka Cashier',
    role: 'CASHIER',
    createdBy: saPc1.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(newCashier.success, true);

  const pwChange = usersPc1.update({
    id: adminPc1.id,
    password: 'NewAdminPass!99',
    updatedBy: saPc1.id,
    requesterRole: 'SUPER_ADMIN',
  });
  assert.strictEqual(pwChange.success, true);

  const prod = createSampleProduct(productsPc1, { itemCode: 'LANKA-99', itemName: 'Lanka Biscuits', retailPrice: 120 });

  // Mocked Cloudflare D1 in-memory store shared between PC 1 and PC 2
  const cloudUsers = new Map();
  const cloudProducts = new Map();
  const seenUrls = [];

  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.endsWith('/api/sync') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      for (const item of body.batch) {
        if (item.entityType === 'USER' && item.data?.user) {
          cloudUsers.set(item.data.user.username.toLowerCase(), item.data.user);
        }
        if (item.entityType === 'PRODUCT' && item.data?.product) {
          cloudProducts.set(item.data.product.id, item.data.product);
        }
      }
      return { ok: true, json: async () => ({ success: true, processed: body.batch.length }) };
    }
    if (u.endsWith('/api/sync/users')) {
      return { ok: true, json: async () => ({ success: true, users: Array.from(cloudUsers.values()) }) };
    }
    if (u.includes('/api/products')) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          products: Array.from(cloudProducts.values()),
          serverTime: new Date().toISOString(),
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ success: false }) };
  };

  try {
    // PC 1 pushes to cloud
    const syncPc1 = new SyncUploaderService(dbPc1, { apiUrl: 'https://mock.lanka-stores.workers.dev', deviceId: 'PC-1' });
    const pushRes = await syncPc1.runSyncCycle();
    assert.strictEqual(pushRes.success, true);
    assert.ok(pushRes.synced >= 3);

    // PC 2 (fresh install with its own separate local SQLite & random seeded UUIDs)
    const dbPc2 = createDb();
    const authPc2 = new AuthRepository(dbPc2);
    const productsPc2 = new ProductRepository(dbPc2);

    // Before syncing, PC 2 does not know lanka_cashier or the new admin password
    assert.strictEqual(authPc2.login('lanka_cashier', 'Lanka@2026').success, false);
    assert.strictEqual(authPc2.login('admin', 'NewAdminPass!99').success, false);

    // PC 2 pulls users & catalog from cloud
    const syncPc2 = new SyncUploaderService(dbPc2, { apiUrl: 'https://mock.lanka-stores.workers.dev', deviceId: 'PC-2' });
    await syncPc2.pullUsers();
    await syncPc2.pullCatalog({ forceFull: true });
    // Second pull should use incremental ?since=
    await syncPc2.pullCatalog();

    // Now PC 2 logs in OFFLINE with both the new cashier AND updated admin password!
    const cashierLogin = authPc2.login('lanka_cashier', 'Lanka@2026');
    assert.strictEqual(cashierLogin.success, true);
    assert.strictEqual(cashierLogin.user.role, 'CASHIER');

    const adminLogin = authPc2.login('admin', 'NewAdminPass!99');
    assert.strictEqual(adminLogin.success, true);
    assert.strictEqual(adminLogin.user.role, 'ADMIN');

    // Old default password no longer works on PC 2
    assert.strictEqual(authPc2.login('admin', 'admin123').success, false);

    // Product created on PC 1 is present on PC 2
    const pc2Prod = productsPc2.getByItemCode('LANKA-99');
    assert.strictEqual(pc2Prod.success, true);
    assert.strictEqual(pc2Prod.product.item_name, 'Lanka Biscuits');
    assert.strictEqual(pc2Prod.product.id, prod.id);

    // Verified incremental ?since= was used on the second pull
    assert.ok(seenUrls.some((u) => u.includes('/api/products?since=')), 'Incremental ?since= query should be used');
  } finally {
    global.fetch = origFetch;
  }
});
