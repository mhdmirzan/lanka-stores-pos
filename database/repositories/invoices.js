/**
 * Invoices Repository - Handles invoice creation and cancellation.
 * Invoice creation is a single SQLite transaction covering:
 * 1. Validate products and stock
 * 2. Create invoice
 * 3. Create invoice items (historical snapshot)
 * 4. Decrease stock
 * 5. Create stock movements
 * 6. Add to sync queue
 */

const { v4: uuidv4 } = require('uuid');
const pv = require('./priceVersions');
const { SettingsRepository } = require('./settings');
const { ProductRepository } = require('./products');
const {
  SQL_VISIBLE_I,
  isBillVisibleInUi,
  shouldHideHighValueBills,
} = require('../utils/invoiceVisibility');

class InvoiceRepository {
  constructor(db) {
    this.db = db;
    this.settings = new SettingsRepository(db);
    this.products = new ProductRepository(db);
  }

  /**
   * Always-unique random bill number.
   * Format: INV-ABC-125 (INV + 3 letters + 3 digits).
   */
  _generateInvoiceNumber() {
    const prefix = this.db.prepare(
      "SELECT setting_value FROM system_settings WHERE setting_key = 'INVOICE_PREFIX'"
    ).get();
    const pre = String(prefix?.setting_value || 'INV').trim() || 'INV';
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const existsStmt = this.db.prepare('SELECT 1 FROM invoices WHERE invoice_number = ?');

    for (let attempt = 0; attempt < 80; attempt++) {
      let alpha = '';
      for (let i = 0; i < 3; i++) {
        alpha += letters[Math.floor(Math.random() * 26)];
      }
      let nums = '';
      for (let i = 0; i < 3; i++) {
        nums += String(Math.floor(Math.random() * 10));
      }
      const candidate = `${pre}-${alpha}-${nums}`;
      if (!existsStmt.get(candidate)) return candidate;
    }

    // Extremely unlikely fallback — still matches INV-XXX-NNN shape with extra uniqueness
    const fallbackAlpha =
      letters[Math.floor(Math.random() * 26)] +
      letters[Math.floor(Math.random() * 26)] +
      letters[Math.floor(Math.random() * 26)];
    const fallbackNums = String(Date.now() % 1000).padStart(3, '0');
    return `${pre}-${fallbackAlpha}-${fallbackNums}`;
  }

  /**
   * Create an invoice. This is ONE SQLite transaction.
   * The most critical operation in the system.
   */
  create({ cashierId, items, paymentMethod, cashReceived, deviceId, customerId = null, customerName = null }) {
    const createTransaction = this.db.transaction(() => {
      const enforceStock = this.settings.isBillingWithStockCount();
      const normalizedMethod = String(paymentMethod || 'CASH').toUpperCase().trim();
      if (!['CASH', 'CARD', 'CREDIT'].includes(normalizedMethod)) {
        throw new Error(`Invalid payment method: ${paymentMethod}`);
      }

      // Resolve optional customer (mandatory for CREDIT bills)
      let resolvedCustomerId = customerId ? String(customerId).trim() : null;
      let resolvedCustomerName = customerName ? String(customerName).trim() : null;
      if (resolvedCustomerId) {
        const cust = this.db.prepare('SELECT id, name FROM customers WHERE id = ?').get(resolvedCustomerId);
        if (!cust) {
          throw new Error('Selected customer not found.');
        }
        resolvedCustomerId = cust.id;
        resolvedCustomerName = cust.name;
      }
      if (normalizedMethod === 'CREDIT' && !resolvedCustomerId) {
        throw new Error('Please select a customer for credit billing.');
      }

      // 1. Validate products (and stock only when Billing With Stock Count is on)
      const validatedItems = [];
      for (const item of items) {
        // Super Admin ad-hoc line — not in catalog; no stock
        if (item.isOtherItem) {
          const name = String(item.itemName || '').trim();
          if (!name) {
            throw new Error('Other item name is required.');
          }
          if (item.quantity <= 0) {
            throw new Error(`Invalid quantity for ${name}.`);
          }
          const unitPrice = Number(item.unitPrice);
          if (!Number.isFinite(unitPrice) || unitPrice < 0) {
            throw new Error(`Invalid price for ${name}.`);
          }
          const unitDiscount = Math.max(0, Number(item.unitDiscount) || 0);
          const discount = Math.round(unitDiscount * item.quantity * 100) / 100;
          const amount = Math.round((unitPrice * item.quantity - discount) * 100) / 100;
          const ensured = this.products.ensureOtherItemProduct();
          if (!ensured.success || !ensured.product) {
            throw new Error('Could not create Other Item placeholder.');
          }
          const placeholder = ensured.product;
          validatedItems.push({
            ...item,
            isOtherItem: true,
            product: {
              ...placeholder,
              item_code: 'OTHER',
              item_name: name,
              unit: String(item.unit || 'PCS').toUpperCase() === 'KG' ? 'KG' : 'PCS',
            },
            priceVersion: null,
            unitPrice,
            unitDiscount,
            discount,
            amount,
          });
          continue;
        }

        const product = this.db.prepare(
          'SELECT * FROM products WHERE id = ? AND is_active = 1'
        ).get(item.productId);

        if (!product) {
          throw new Error(`Product not found: ${item.productId}`);
        }

        if (item.quantity <= 0) {
          throw new Error(`Invalid quantity for ${product.item_name}.`);
        }

        const priceVersion = item.priceVersion === 'O' || item.priceVersion === 'N'
          ? item.priceVersion
          : null;
        const versions = pv.listVersions(this.db, product.id);
        let versionRow = null;

        if (priceVersion && versions.length > 0) {
          versionRow = pv.getVersion(this.db, product.id, priceVersion);
          if (!versionRow) {
            throw new Error(`Price version ${priceVersion} not found for ${product.item_name}.`);
          }
          if (enforceStock && Number(versionRow.quantity) < item.quantity) {
            throw new Error(
              `Insufficient ${priceVersion} stock for ${product.item_name}. Available: ${versionRow.quantity}`
            );
          }
        } else if (versions.length > 0) {
          const sellable = enforceStock
            ? pv.sellableVersions(this.db, product.id)
            : versions;
          if (sellable.length === 1) {
            versionRow = sellable[0];
            if (enforceStock && Number(versionRow.quantity) < item.quantity) {
              throw new Error(`Insufficient stock for ${product.item_name}. Available: ${versionRow.quantity}`);
            }
          } else if (sellable.length > 1) {
            throw new Error(`Select O or N price version for ${product.item_name}.`);
          } else if (enforceStock && product.quantity < item.quantity) {
            throw new Error(`Insufficient stock for ${product.item_name}. Available: ${product.quantity}`);
          }
        } else if (enforceStock && product.quantity < item.quantity) {
          throw new Error(`Insufficient stock for ${product.item_name}. Available: ${product.quantity}`);
        }

        const unitPrice = Math.round(
          (item.unitPrice !== undefined && item.unitPrice !== null)
            ? Number(item.unitPrice)
            : (versionRow ? versionRow.retail_price : product.retail_price)
        );
        const unitDiscount = Math.round(
          (item.unitDiscount !== undefined && item.unitDiscount !== null)
            ? Number(item.unitDiscount)
            : (versionRow ? (versionRow.retail_discount || 0) : (product.retail_discount || 0))
        );
        const lineGross = Math.round(unitPrice * item.quantity);
        const amount = Math.round((unitPrice - unitDiscount) * item.quantity);
        const discount = Math.max(0, lineGross - amount);

        validatedItems.push({
          ...item,
          isOtherItem: false,
          product,
          priceVersion: versionRow ? versionRow.version : priceVersion,
          unitPrice,
          unitDiscount,
          discount,
          amount,
        });
      }

      // 2. Calculate totals (all whole numbers)
      const subtotal = validatedItems.reduce((sum, item) => sum + Math.round(item.unitPrice * item.quantity), 0);
      const totalDiscount = validatedItems.reduce((sum, item) => sum + Math.round(item.discount), 0);
      const totalAmount = Math.max(0, subtotal - totalDiscount);

      // 3. Calculate cash & credit split + change
      let cashChange = null;
      let cashAmount = totalAmount;
      let creditAmount = 0;
      const roundedCashReceived = Math.max(0, Math.round(Number(cashReceived) || 0));

      if (normalizedMethod === 'CASH') {
        if (!roundedCashReceived || roundedCashReceived < totalAmount) {
          throw new Error('Insufficient cash received.');
        }
        cashAmount = totalAmount;
        creditAmount = 0;
        cashChange = roundedCashReceived - totalAmount;
      } else if (normalizedMethod === 'CREDIT') {
        // Partial cash allowed on credit bills: paid portion = cash_amount, remainder = credit_amount
        cashAmount = Math.min(roundedCashReceived, totalAmount);
        creditAmount = Math.max(0, totalAmount - cashAmount);
        cashChange = Math.max(0, roundedCashReceived - totalAmount);
      } else {
        cashAmount = totalAmount;
        creditAmount = 0;
      }

      // 4. Create invoice
      const invoiceId = uuidv4();
      const invoiceNumber = this._generateInvoiceNumber();

      this.db.prepare(
        `INSERT INTO invoices (
           id, invoice_number, cashier_id, customer_id, customer_name,
           subtotal, total_discount, total_amount, payment_method,
           cash_received, cash_change, cash_amount, credit_amount,
           status, device_id, sync_status, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, 'PENDING', datetime('now'), datetime('now'))`
      ).run(
        invoiceId,
        invoiceNumber,
        cashierId,
        resolvedCustomerId,
        resolvedCustomerName,
        subtotal,
        totalDiscount,
        totalAmount,
        normalizedMethod,
        normalizedMethod === 'CASH' || normalizedMethod === 'CREDIT' ? roundedCashReceived : null,
        cashChange,
        cashAmount,
        creditAmount,
        deviceId || null
      );

      // 5. Create invoice items (historical snapshot — unit_price is the sold price)
      const insertItem = this.db.prepare(
        `INSERT INTO invoice_items (id, invoice_id, product_id, item_code, item_name, unit_price, quantity, unit_discount, discount, amount, created_at, price_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)`
      );

      for (const item of validatedItems) {
        insertItem.run(
          uuidv4(), invoiceId, item.product.id,
          item.product.item_code, item.product.item_name,
          item.unitPrice, item.quantity, item.unitDiscount,
          item.discount, item.amount,
          item.priceVersion || null
        );
      }

      // 6. Decrease stock only when Billing With Stock Count is enabled
      if (enforceStock) {
        const updateStock = this.db.prepare(
          "UPDATE products SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?"
        );
        const insertMovement = this.db.prepare(
          `INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
           VALUES (?, ?, 'SALE', ?, 'INVOICE', ?, ?, ?, datetime('now'))`
        );

        for (const item of validatedItems) {
          // Other-item lines never touch stock
          if (item.isOtherItem) {
            insertMovement.run(
              uuidv4(),
              item.product.id,
              0,
              invoiceId,
              `Sale (other item): ${item.product.item_name}`,
              cashierId
            );
            continue;
          }
          if (item.priceVersion) {
            pv.addQuantityToVersion(this.db, item.product.id, item.priceVersion, -item.quantity);
            pv.syncProductTotals(this.db, item.product.id);
          } else {
            updateStock.run(item.quantity, item.product.id);
          }
          const reason = item.priceVersion
            ? `Sale (${item.priceVersion})`
            : 'Sale';
          insertMovement.run(uuidv4(), item.product.id, -item.quantity, invoiceId, reason, cashierId);
        }
      } else {
        // Audit-only marker so cancel knows stock was not deducted
        const insertMovement = this.db.prepare(
          `INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
           VALUES (?, ?, 'SALE', 0, 'INVOICE', ?, ?, ?, datetime('now'))`
        );
        for (const item of validatedItems) {
          insertMovement.run(
            uuidv4(),
            item.product.id,
            invoiceId,
            item.isOtherItem
              ? `Sale (other item, no stock): ${item.product.item_name}`
              : 'Sale (billing without stock count)',
            cashierId
          );
        }
      }

      // 7. Add to sync queue
      this.db.prepare(
        `INSERT INTO sync_queue (id, entity_type, entity_id, operation, payload, status, created_at)
         VALUES (?, 'INVOICE', ?, 'CREATE', ?, 'PENDING', datetime('now'))`
      ).run(uuidv4(), invoiceId, JSON.stringify({ invoiceId, invoiceNumber }));

      return {
        success: true,
        invoice: {
          id: invoiceId,
          invoiceNumber,
          customerId: resolvedCustomerId,
          customerName: resolvedCustomerName,
          subtotal,
          totalDiscount,
          totalAmount,
          paymentMethod: normalizedMethod,
          cashReceived: normalizedMethod === 'CASH' || normalizedMethod === 'CREDIT' ? roundedCashReceived : null,
          cashChange,
          cashAmount,
          creditAmount,
          items: validatedItems.map(item => ({
            productId: item.product.id,
            itemCode: item.product.item_code,
            itemName: item.product.item_name,
            unitPrice: item.unitPrice,
            quantity: item.quantity,
            unitDiscount: item.unitDiscount,
            discount: item.discount,
            amount: item.amount,
          })),
        },
      };
    });

    try {
      return createTransaction();
    } catch (error) {
      console.error('[Invoice] Transaction failed:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Cancel an invoice. Reverses stock.
   */
  cancel({ invoiceId, cancelledBy, reason }) {
    const cancelTransaction = this.db.transaction(() => {
      const invoice = this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
      if (!invoice) {
        throw new Error('Invoice not found.');
      }
      if (invoice.status === 'CANCELLED') {
        throw new Error('Invoice is already cancelled.');
      }

      // Mark invoice as cancelled
      this.db.prepare(
        `UPDATE invoices SET status = 'CANCELLED', cancelled_by = ?, cancelled_at = datetime('now'), cancellation_reason = ?, updated_at = datetime('now') WHERE id = ?`
      ).run(cancelledBy, reason, invoiceId);

      // Reverse stock only if this invoice actually deducted stock
      const saleMoves = this.db.prepare(
        `SELECT quantity FROM stock_movements
         WHERE reference_type = 'INVOICE' AND reference_id = ? AND movement_type = 'SALE'`
      ).all(invoiceId);
      const stockWasDeducted = saleMoves.some((m) => Math.abs(Number(m.quantity || 0)) > 0);

      const invoiceItems = this.db.prepare(
        'SELECT * FROM invoice_items WHERE invoice_id = ?'
      ).all(invoiceId);

      const updateStock = this.db.prepare(
        "UPDATE products SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?"
      );
      const insertMovement = this.db.prepare(
        `INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
         VALUES (?, ?, 'RETURN', ?, 'INVOICE_CANCELLATION', ?, ?, ?, datetime('now'))`
      );

      for (const item of invoiceItems) {
        const isOtherLine =
          item.item_code === 'OTHER' ||
          item.item_code === this.products.getOtherItemCode();
        const restoreStock = stockWasDeducted && !isOtherLine;

        if (restoreStock) {
          if (item.price_version === 'O' || item.price_version === 'N') {
            const ver = pv.getVersion(this.db, item.product_id, item.price_version);
            if (ver) {
              pv.addQuantityToVersion(this.db, item.product_id, item.price_version, item.quantity);
              pv.syncProductTotals(this.db, item.product_id);
            } else {
              updateStock.run(item.quantity, item.product_id);
            }
          } else {
            updateStock.run(item.quantity, item.product_id);
          }
        }
        insertMovement.run(
          uuidv4(), item.product_id, restoreStock ? item.quantity : 0,
          invoiceId,
          isOtherLine
            ? `Invoice cancellation (other item): ${reason}`
            : restoreStock
              ? `Invoice cancellation: ${reason}`
              : `Invoice cancellation (no stock restore): ${reason}`,
          cancelledBy
        );
      }

      // Audit log
      this.db.prepare(
        "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
      ).run(uuidv4(), cancelledBy, 'INVOICE_CANCELLED', 'INVOICE', invoiceId, JSON.stringify({
        invoiceNumber: invoice.invoice_number,
        reason,
        totalAmount: invoice.total_amount,
      }));

      // Add to sync queue
      this.db.prepare(
        `INSERT INTO sync_queue (id, entity_type, entity_id, operation, payload, status, created_at)
         VALUES (?, 'INVOICE', ?, 'CANCEL', ?, 'PENDING', datetime('now'))`
      ).run(uuidv4(), invoiceId, JSON.stringify({ invoiceId, reason }));

      return { success: true };
    });

    try {
      return cancelTransaction();
    } catch (error) {
      console.error('[Invoice] Cancellation failed:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * List invoices with optional filters.
   */
  list(filters = {}) {
    let query = `
      SELECT i.*, u.full_name as cashier_name, u.username as cashier_username, u.role as cashier_role
      FROM invoices i
      LEFT JOIN users u ON i.cashier_id = u.id
    `;
    const params = [];
    // Hide bills over LKR 10,000 from Admin/Cashier lists; Super Admin sees all
    const conditions = [];
    if (shouldHideHighValueBills(filters.viewerRole)) {
      conditions.push(SQL_VISIBLE_I);
    }

    if (filters.status) {
      conditions.push('i.status = ?');
      params.push(filters.status);
    }
    if (filters.cashierId) {
      conditions.push('i.cashier_id = ?');
      params.push(filters.cashierId);
    }
    if (filters.dateFrom) {
      conditions.push('i.created_at >= ?');
      params.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      conditions.push('i.created_at <= ?');
      params.push(filters.dateTo);
    }
    if (filters.search) {
      conditions.push('i.invoice_number LIKE ?');
      params.push(`%${filters.search}%`);
    }

    // Role visibility: Admin/Cashier see staff bills only (not Super Admin bills)
    const excludeRoles = Array.isArray(filters.excludeCreatorRoles)
      ? filters.excludeCreatorRoles.map((r) => String(r).toUpperCase().trim()).filter(Boolean)
      : [];
    if (excludeRoles.length > 0) {
      conditions.push(
        `UPPER(TRIM(COALESCE(u.role, ''))) NOT IN (${excludeRoles.map(() => '?').join(', ')})`
      );
      params.push(...excludeRoles);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY i.created_at DESC';

    if (filters.limit) {
      query += ' LIMIT ?';
      params.push(filters.limit);
    }

    const invoices = this.db.prepare(query).all(...params);
    return { success: true, invoices };
  }

  /**
   * Get a single invoice with its items.
   * @param {string} id
   * @param {{ viewerRole?: string }} [opts]
   */
  get(id, opts = {}) {
    const invoice = this.db.prepare(`
      SELECT i.*, u.full_name as cashier_name, u.username as cashier_username, u.role as cashier_role
      FROM invoices i
      LEFT JOIN users u ON i.cashier_id = u.id
      WHERE i.id = ?
    `).get(id);

    if (!invoice) {
      return { success: false, error: 'Invoice not found.' };
    }

    // Hidden from Admin/Cashier when total > LKR 10,000; Super Admin can open any bill
    if (!isBillVisibleInUi(invoice.total_amount, opts.viewerRole)) {
      return { success: false, error: 'Invoice not found.' };
    }

    const items = this.db.prepare(`
      SELECT ii.*, COALESCE(p.unit, 'PCS') as unit
      FROM invoice_items ii
      LEFT JOIN products p ON ii.product_id = p.id
      WHERE ii.invoice_id = ?
    `).all(id);

    return { success: true, invoice: { ...invoice, items } };
  }
}

module.exports = { InvoiceRepository };
