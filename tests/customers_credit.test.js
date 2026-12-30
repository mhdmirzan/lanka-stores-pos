const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { runMigrations } = require('../database/migrations/runner');
const { CustomerRepository } = require('../database/repositories/customers');
const { ProductRepository } = require('../database/repositories/products');
const { InvoiceRepository } = require('../database/repositories/invoices');

test('Customers, Cash/Credit Billing, Partial Payments, Repayments & Whole-Number Rounding', () => {
  const db = new Database(':memory:');
  runMigrations(db);
  // Idempotency check
  runMigrations(db);

  const customers = new CustomerRepository(db);
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const admin = db.prepare("SELECT id FROM users WHERE username = 'superadmin'").get();
  assert.ok(admin?.id, 'Super admin should exist');

  // 1. Create product
  const prod = products.create({
    itemCode: 'RICE-1',
    itemName: 'Red Nadu Rice',
    groupNumber: '1',
    unit: 'KG',
    quantity: 100,
    minimumQuantity: 5,
    cost: 180,
    retailPrice: 230,
  });
  assert.equal(prod.success, true);

  // 2. Create regular customer + prevent duplicate
  const c1 = customers.create({ name: 'Kamal Perera', phone: '0771234567', address: 'Kandy' });
  assert.equal(c1.success, true);
  assert.ok(c1.id);

  const dup = customers.create({ name: 'Kamal Perera', phone: '0771234567' });
  assert.equal(dup.success, false);

  // 3. Credit bill without customer must fail
  const badCredit = invoices.create({
    cashierId: admin.id,
    items: [{ productId: prod.id, quantity: 2, unitPrice: 230, unitDiscount: 0 }],
    paymentMethod: 'CREDIT',
    cashReceived: 0,
  });
  assert.equal(badCredit.success, false);

  // 4. Full credit bill (Rs. 1,000 -> cash 0, credit 1000)
  const inv1 = invoices.create({
    cashierId: admin.id,
    customerId: c1.id,
    items: [{ productId: prod.id, quantity: 5, unitPrice: 200, unitDiscount: 0 }],
    paymentMethod: 'CREDIT',
    cashReceived: 0,
  });
  assert.equal(inv1.success, true);
  assert.equal(inv1.invoice.cashAmount, 0);
  assert.equal(inv1.invoice.creditAmount, 1000);

  // 5. Partial cash + credit bill (Rs. 1,500, cash 500 -> cash 500, credit 1000)
  const inv2 = invoices.create({
    cashierId: admin.id,
    customerId: c1.id,
    items: [{ productId: prod.id, quantity: 10, unitPrice: 150, unitDiscount: 0 }],
    paymentMethod: 'CREDIT',
    cashReceived: 500,
  });
  assert.equal(inv2.success, true);
  assert.equal(inv2.invoice.cashAmount, 500);
  assert.equal(inv2.invoice.creditAmount, 1000);

  // 6. Regular cash bill linked to customer (Rs. 800, cash 1000 -> cash 800, credit 0, change 200)
  const inv3 = invoices.create({
    cashierId: admin.id,
    customerId: c1.id,
    items: [{ productId: prod.id, quantity: 4, unitPrice: 200, unitDiscount: 0 }],
    paymentMethod: 'CASH',
    cashReceived: 1000,
  });
  assert.equal(inv3.success, true);
  assert.equal(inv3.invoice.cashAmount, 800);
  assert.equal(inv3.invoice.creditAmount, 0);
  assert.equal(inv3.invoice.cashChange, 200);

  // 7. Customer ledger before repayment
  let ledger = customers.getLedger(c1.id);
  assert.equal(ledger.success, true);
  assert.equal(ledger.customer.total_cash, 1300);
  assert.equal(ledger.customer.total_credit_billed, 2000);
  assert.equal(ledger.customer.credit_due, 2000);
  assert.equal(ledger.bills.length, 3);

  // 8. Record credit repayment of Rs. 600 -> totalCash = 1900, creditDue = 1400
  const pay1 = customers.recordPayment({
    customerId: c1.id,
    amount: 600,
    notes: 'Part settlement',
    receivedBy: admin.id,
  });
  assert.equal(pay1.success, true);

  ledger = customers.getLedger(c1.id);
  assert.equal(ledger.customer.total_cash, 1900);
  assert.equal(ledger.customer.total_repaid, 600);
  assert.equal(ledger.customer.credit_due, 1400);
  assert.equal(ledger.payments.length, 1);

  // 9. List view matches ledger credit_due
  const listRes = customers.list({ search: 'kamal' });
  assert.equal(listRes.success, true);
  assert.equal(listRes.customers.length, 1);
  assert.equal(listRes.customers[0].credit_due, 1400);

  // 10. Cancelling a Rs. 1,000 credit invoice drops credit_due to 400
  const cancelRes = invoices.cancel({
    invoiceId: inv1.invoice.id,
    cancelledBy: admin.id,
    reason: 'Mistake',
  });
  assert.equal(cancelRes.success, true);
  ledger = customers.getLedger(c1.id);
  assert.equal(ledger.customer.credit_due, 400);

  // 11. Whole-number rounding: 0.333 kg * 230 = 76.59 -> 77; 0.332 kg * 230 = 76.36 -> 76
  const rUp = invoices.create({
    cashierId: admin.id,
    items: [{ productId: prod.id, quantity: 0.333, unitPrice: 230, unitDiscount: 0 }],
    paymentMethod: 'CASH',
    cashReceived: 100,
  });
  assert.equal(rUp.success, true);
  assert.equal(rUp.invoice.totalAmount, 77);
  assert.equal(rUp.invoice.cashChange, 23);

  const rDown = invoices.create({
    cashierId: admin.id,
    items: [{ productId: prod.id, quantity: 0.332, unitPrice: 230, unitDiscount: 0 }],
    paymentMethod: 'CASH',
    cashReceived: 100,
  });
  assert.equal(rDown.success, true);
  assert.equal(rDown.invoice.totalAmount, 76);
  assert.equal(rDown.invoice.cashChange, 24);

  // 12. Sync queue has CUSTOMER, INVOICE, CUSTOMER_PAYMENT ready for multi-PC Cloudflare sync
  const qTypes = db.prepare('SELECT DISTINCT entity_type FROM sync_queue').all().map((r) => r.entity_type);
  assert.ok(qTypes.includes('CUSTOMER'));
  assert.ok(qTypes.includes('INVOICE'));
  assert.ok(qTypes.includes('CUSTOMER_PAYMENT'));
});
