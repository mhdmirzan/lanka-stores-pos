/**
 * Customers Repository - Regular customer accounts, credit billing ledger, and credit repayments.
 * Balances are computed directly from COMPLETED invoices + customer_payments so multi-PC offline sync never drifts.
 */

const { v4: uuidv4 } = require('uuid');

class CustomerRepository {
  constructor(db) {
    this.db = db;
  }

  _enqueue(entityType, entityId, operation, payload = {}) {
    try {
      this.db.prepare(
        `INSERT INTO sync_queue (id, entity_type, entity_id, operation, payload, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', datetime('now'))`
      ).run(uuidv4(), entityType, entityId, operation, JSON.stringify(payload));
    } catch (err) {
      console.warn(`[Customers] sync_queue insert warning (${entityType}):`, err?.message || err);
    }
  }

  /**
   * List all customers with aggregated cash, credit billed, credit repaid, and remaining credit due.
   */
  list({ includeInactive = false, search = '' } = {}) {
    try {
      const conditions = [];
      const params = [];

      if (!includeInactive) {
        conditions.push('c.is_active = 1');
      }
      if (search && String(search).trim()) {
        const cleanSearch = String(search).trim().toLowerCase();
        const like = `%${cleanSearch}%`;
        conditions.push('(CAST(c.customer_number AS TEXT) = ? OR LOWER(c.name) LIKE ? OR LOWER(c.phone) LIKE ?)');
        params.push(cleanSearch, like, like);
      }

      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

      const rows = this.db.prepare(`
        SELECT
          c.*,
          COALESCE(inv.bill_count, 0) AS bill_count,
          COALESCE(inv.total_bill_amount, 0) AS total_bill_amount,
          COALESCE(inv.total_bill_cash, 0) AS total_bill_cash,
          COALESCE(inv.total_credit_billed, 0) AS total_credit_billed,
          COALESCE(pay.total_repaid, 0) AS total_repaid
        FROM customers c
        LEFT JOIN (
          SELECT
            customer_id,
            COUNT(*) AS bill_count,
            SUM(total_amount) AS total_bill_amount,
            SUM(COALESCE(cash_amount, CASE WHEN payment_method = 'CREDIT' THEN 0 ELSE total_amount END)) AS total_bill_cash,
            SUM(COALESCE(credit_amount, CASE WHEN payment_method = 'CREDIT' THEN total_amount ELSE 0 END)) AS total_credit_billed
          FROM invoices
          WHERE customer_id IS NOT NULL AND status = 'COMPLETED'
          GROUP BY customer_id
        ) inv ON inv.customer_id = c.id
        LEFT JOIN (
          SELECT customer_id, SUM(amount) AS total_repaid
          FROM customer_payments
          GROUP BY customer_id
        ) pay ON pay.customer_id = c.id
        ${where}
        ORDER BY COALESCE(c.customer_number, 999999) ASC, LOWER(c.name) ASC
      `).all(...params);

      const customers = rows.map((r) => {
        const totalBillCash = Math.round(Number(r.total_bill_cash) || 0);
        const totalCreditBilled = Math.round(Number(r.total_credit_billed) || 0);
        const totalRepaid = Math.round(Number(r.total_repaid) || 0);
        const totalCash = totalBillCash + totalRepaid;
        const creditDue = Math.max(0, totalCreditBilled - totalRepaid);
        return {
          ...r,
          bill_count: Number(r.bill_count) || 0,
          total_bill_amount: Math.round(Number(r.total_bill_amount) || 0),
          total_bill_cash: totalBillCash,
          total_cash: totalCash,
          total_credit_billed: totalCreditBilled,
          total_repaid: totalRepaid,
          credit_due: creditDue,
        };
      });

      return { success: true, customers };
    } catch (error) {
      console.error('[Customers] list error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get single customer with full bill ledger & credit repayment history.
   */
  getLedger(customerId) {
    try {
      const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
      if (!customer) {
        return { success: false, error: 'Customer not found.' };
      }

      const bills = this.db.prepare(`
        SELECT
          i.id,
          i.invoice_number,
          i.subtotal,
          i.total_discount,
          i.total_amount,
          i.payment_method,
          i.cash_received,
          i.cash_change,
          COALESCE(i.cash_amount, CASE WHEN i.payment_method = 'CREDIT' THEN 0 ELSE i.total_amount END) AS cash_amount,
          COALESCE(i.credit_amount, CASE WHEN i.payment_method = 'CREDIT' THEN i.total_amount ELSE 0 END) AS credit_amount,
          i.status,
          i.created_at,
          u.full_name AS cashier_name,
          u.username AS cashier_username
        FROM invoices i
        LEFT JOIN users u ON i.cashier_id = u.id
        WHERE i.customer_id = ?
        ORDER BY i.created_at DESC
      `).all(customerId);

      const payments = this.db.prepare(`
        SELECT
          p.id,
          p.customer_id,
          p.amount,
          p.notes,
          p.received_by,
          p.device_id,
          p.created_at,
          u.full_name AS received_by_name,
          u.username AS received_by_username
        FROM customer_payments p
        LEFT JOIN users u ON p.received_by = u.id
        WHERE p.customer_id = ?
        ORDER BY p.created_at DESC
      `).all(customerId);

      const completedBills = bills.filter((b) => b.status === 'COMPLETED');
      const totalBillCash = completedBills.reduce((s, b) => s + Math.round(Number(b.cash_amount) || 0), 0);
      const totalCreditBilled = completedBills.reduce((s, b) => s + Math.round(Number(b.credit_amount) || 0), 0);
      const totalRepaid = payments.reduce((s, p) => s + Math.round(Number(p.amount) || 0), 0);
      const totalCash = totalBillCash + totalRepaid;
      const creditDue = Math.max(0, totalCreditBilled - totalRepaid);

      return {
        success: true,
        customer: {
          ...customer,
          total_bill_cash: totalBillCash,
          total_cash: totalCash,
          total_credit_billed: totalCreditBilled,
          total_repaid: totalRepaid,
          credit_due: creditDue,
        },
        bills: bills.map((b) => ({
          ...b,
          total_amount: Math.round(Number(b.total_amount) || 0),
          cash_amount: Math.round(Number(b.cash_amount) || 0),
          credit_amount: Math.round(Number(b.credit_amount) || 0),
        })),
        payments: payments.map((p) => ({
          ...p,
          amount: Math.round(Number(p.amount) || 0),
        })),
      };
    } catch (error) {
      console.error('[Customers] getLedger error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Create a new regular customer.
   */
  create({ id: providedId, name, phone = '', address = '', notes = '' }) {
    try {
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        return { success: false, error: 'Customer name is required.' };
      }
      const cleanPhone = String(phone || '').trim();
      const cleanAddress = String(address || '').trim();
      const cleanNotes = String(notes || '').trim();

      // Prevent exact duplicate active customer name + phone
      const existing = this.db.prepare(
        'SELECT id FROM customers WHERE LOWER(TRIM(name)) = LOWER(?) AND TRIM(phone) = ? AND is_active = 1'
      ).get(cleanName, cleanPhone);
      if (existing) {
        return { success: false, error: `Customer "${cleanName}" already exists.` };
      }

      const id = (providedId && String(providedId).trim()) || uuidv4();
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(customer_number), 0) AS maxNum FROM customers')
        .get();
      const nextCustomerNumber = Number(maxRow?.maxNum || 0) + 1;

      this.db.prepare(`
        INSERT INTO customers (id, customer_number, name, phone, address, notes, is_active, created_at, updated_at, version)
        VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'), 1)
      `).run(id, nextCustomerNumber, cleanName, cleanPhone, cleanAddress, cleanNotes);

      this._enqueue('CUSTOMER', id, 'CREATE', { customerId: id });

      const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
      return { success: true, id, customer };
    } catch (error) {
      console.error('[Customers] create error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Update a customer's details or active status.
   */
  update({ id, name, phone, address, notes, isActive }) {
    try {
      const existing = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
      if (!existing) {
        return { success: false, error: 'Customer not found.' };
      }

      const cleanName = name !== undefined ? String(name).trim() : existing.name;
      if (!cleanName) {
        return { success: false, error: 'Customer name cannot be empty.' };
      }
      const cleanPhone = phone !== undefined ? String(phone).trim() : existing.phone;
      const cleanAddress = address !== undefined ? String(address).trim() : existing.address;
      const cleanNotes = notes !== undefined ? String(notes).trim() : existing.notes;
      const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active;

      this.db.prepare(`
        UPDATE customers
        SET name = ?, phone = ?, address = ?, notes = ?, is_active = ?,
            updated_at = datetime('now'), version = COALESCE(version, 1) + 1
        WHERE id = ?
      `).run(cleanName, cleanPhone, cleanAddress, cleanNotes, nextActive, id);

      this._enqueue('CUSTOMER', id, 'UPDATE', { customerId: id });

      const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
      return { success: true, customer };
    } catch (error) {
      console.error('[Customers] update error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Record a credit repayment from a customer (reduces their Credit Due).
   */
  recordPayment({ id: providedId, customerId, amount, notes = '', receivedBy = null, deviceId = null }) {
    try {
      if (!customerId) {
        return { success: false, error: 'Customer is required.' };
      }
      const customer = this.db.prepare('SELECT id, name FROM customers WHERE id = ?').get(customerId);
      if (!customer) {
        return { success: false, error: 'Customer not found.' };
      }

      const roundedAmount = Math.round(Number(amount) || 0);
      if (roundedAmount <= 0) {
        return { success: false, error: 'Payment amount must be greater than 0.' };
      }

      const id = (providedId && String(providedId).trim()) || uuidv4();
      const cleanNotes = String(notes || '').trim();

      this.db.prepare(`
        INSERT INTO customer_payments (id, customer_id, amount, notes, received_by, device_id, sync_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'PENDING', datetime('now'))
      `).run(id, customerId, roundedAmount, cleanNotes, receivedBy || null, deviceId || null);

      this._enqueue('CUSTOMER_PAYMENT', id, 'CREATE', { paymentId: id, customerId });

      const payment = this.db.prepare('SELECT * FROM customer_payments WHERE id = ?').get(id);
      return { success: true, id, payment };
    } catch (error) {
      console.error('[Customers] recordPayment error:', error);
      return { success: false, error: error.message };
    }
  }
}

module.exports = { CustomerRepository };
