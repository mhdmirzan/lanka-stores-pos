/**
 * Products Repository - CRUD operations for products.
 * Handles product search by item code and text.
 * Price versions: O (Old) / N (New) for same barcode/item_code.
 */

const { v4: uuidv4 } = require('uuid');
const pv = require('./priceVersions');
const { searchProducts } = require('../utils/productSearch');

/** Hidden catalog placeholder for Super Admin ad-hoc bill lines (no stock). */
const OTHER_ITEM_CODE = '__OTHER__';

class ProductRepository {
  constructor(db) {
    this.db = db;
  }

  getOtherItemCode() {
    return OTHER_ITEM_CODE;
  }

  isOtherItemProduct(productOrCode) {
    if (!productOrCode) return false;
    if (typeof productOrCode === 'string') {
      return productOrCode === OTHER_ITEM_CODE;
    }
    return String(productOrCode.item_code || '') === OTHER_ITEM_CODE;
  }

  /**
   * Ensure the system "Other Item" product exists for ad-hoc POS lines.
   * Hidden from search/list; never tracks sellable stock.
   */
  ensureOtherItemProduct() {
    let row = this.db.prepare(
      'SELECT * FROM products WHERE item_code = ?'
    ).get(OTHER_ITEM_CODE);

    if (!row) {
      const id = uuidv4();
      this.db.prepare(
        `INSERT INTO products (
          id, item_code, item_name, unit, quantity, minimum_quantity,
          cost, retail_price, retail_discount, wholesale_price, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, 'PCS', 0, 0, 0, 0, 0, 0, 1, datetime('now'), datetime('now'))`
      ).run(id, OTHER_ITEM_CODE, 'Other Item');
      row = this.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    } else if (Number(row.is_active) === 0) {
      this.db.prepare(
        "UPDATE products SET is_active = 1, updated_at = datetime('now') WHERE id = ?"
      ).run(row.id);
      row = this.db.prepare('SELECT * FROM products WHERE id = ?').get(row.id);
    }

    return { success: true, product: pv.attachToProduct(this.db, row) };
  }

  _resolveUserId(createdBy) {
    let validUserId = createdBy;
    if (validUserId) {
      const userExists = this.db.prepare('SELECT id FROM users WHERE id = ?').get(validUserId);
      if (!userExists) {
        const userByName = this.db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(validUserId);
        validUserId = userByName ? userByName.id : null;
      }
    }
    if (!validUserId) {
      const fallbackUser = this.db.prepare('SELECT id FROM users ORDER BY created_at ASC LIMIT 1').get();
      validUserId = fallbackUser ? fallbackUser.id : null;
    }
    return validUserId;
  }

  _enqueueProductSync(productId, operation = 'UPDATE', extra = {}) {
    try {
      this.db.prepare(
        `INSERT INTO sync_queue (id, entity_type, entity_id, operation, payload, status, created_at)
         VALUES (?, 'PRODUCT', ?, ?, ?, 'PENDING', datetime('now'))`
      ).run(uuidv4(), productId, operation, JSON.stringify({ productId, ...extra }));
    } catch (err) {
      console.warn('[Products] sync_queue insert warning:', err?.message || err);
    }
  }

  _recordPurchaseMovement(productId, quantity, createdBy, reason) {
    if (!quantity || quantity <= 0) return;
    const validUserId = this._resolveUserId(createdBy);
    if (!validUserId) return;
    this.db.prepare(
      `INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
       VALUES (?, ?, 'PURCHASE', ?, 'PRODUCT_CREATION', ?, ?, ?, datetime('now'))`
    ).run(uuidv4(), productId, quantity, productId, reason || 'Stock receive', validUserId);
  }

  /**
   * Create a brand-new product (barcode must not exist).
   * Prefer createOrReceive() for stock intake — it handles O/N price versions.
   */
  create(data) {
    return this.createOrReceive({ ...data, confirmPriceChange: true });
  }

  /**
   * Create product OR receive stock against existing barcode.
   * - New barcode → create product
   * - Same barcode + same retail price → increase stock
   * - Same barcode + different retail price → O/N split (needs confirmPriceChange)
   */
  createOrReceive({
    id: providedId,
    itemCode,
    itemName,
    groupNumber,
    group_number,
    unit,
    quantity,
    minimumQuantity,
    cost,
    retailPrice,
    retailDiscount,
    wholesalePrice,
    createdBy,
    confirmPriceChange = false,
  }) {
    const code = String(itemCode || '').trim().toUpperCase();
    if (!code) {
      return { success: false, error: 'Item code is required.' };
    }

    const existing = this.db.prepare('SELECT * FROM products WHERE item_code = ?').get(code);
    const qty = Number(quantity) || 0;
    const price = Number(retailPrice) || 0;
    const costVal = Number(cost) || 0;
    const disc = Number(retailDiscount) || 0;
    const wholesale = Number(wholesalePrice) || 0;
    const finalUnit = (unit && String(unit).trim().toUpperCase() === 'KG') ? 'KG' : 'PCS';
    const rawGroup = groupNumber !== undefined ? groupNumber : group_number;
    const normalizedGroup = rawGroup !== undefined && rawGroup !== null ? String(rawGroup).trim() : '';

    if (!existing) {
      const id = providedId || uuidv4();
      const tx = this.db.transaction(() => {
        this.db.prepare(
          `INSERT INTO products (id, item_code, item_name, group_number, unit, quantity, minimum_quantity, cost, retail_price, retail_discount, wholesale_price, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`
        ).run(
          id, code, (itemName || '').trim(), normalizedGroup, finalUnit, qty,
          minimumQuantity || 0, costVal, price, disc, wholesale
        );

        // Single price version N (only one sellable — POS will not ask O/N)
        pv.upsertVersion(this.db, {
          productId: id,
          itemCode: code,
          version: 'N',
          retailPrice: price,
          cost: costVal,
          retailDiscount: disc,
          wholesalePrice: wholesale,
          quantity: qty,
        });

        this._recordPurchaseMovement(id, qty, createdBy, 'Initial stock');
        this._enqueueProductSync(id, 'CREATE');
      });
      tx();
      return { success: true, id, created: true };
    }

    // ── Existing barcode ──
    const versions = pv.listVersions(this.db, existing.id);
    const incoming = {
      retailPrice: price,
      cost: costVal,
      retailDiscount: disc,
      wholesalePrice: wholesale,
      quantity: qty,
    };

    // Match an existing version by selling price
    const matched = versions.find((v) => pv.pricesEqual(v.retail_price, price));
    if (matched) {
      const tx = this.db.transaction(() => {
        pv.addQuantityToVersion(this.db, existing.id, matched.version, qty);
        if (itemName && itemName.trim()) {
          this.db.prepare(
            "UPDATE products SET item_name = ?, updated_at = datetime('now') WHERE id = ?"
          ).run(itemName.trim(), existing.id);
        }
        pv.syncProductTotals(this.db, existing.id);
        this._recordPurchaseMovement(existing.id, qty, createdBy, `Stock added to ${matched.version}`);
        this._enqueueProductSync(existing.id, 'UPDATE');
      });
      tx();
      return {
        success: true,
        id: existing.id,
        restocked: true,
        priceVersion: matched.version,
        message: `Stock added to ${matched.version === 'O' ? 'Old' : 'New'} price version (Rs. ${price.toFixed(2)}).`,
      };
    }

    // No version rows yet — compare against product.retail_price
    if (versions.length === 0) {
      if (pv.pricesEqual(existing.retail_price, price)) {
        const tx = this.db.transaction(() => {
          const newQty = Number(existing.quantity) + qty;
          this.db.prepare(
            "UPDATE products SET quantity = ?, updated_at = datetime('now') WHERE id = ?"
          ).run(newQty, existing.id);
          pv.upsertVersion(this.db, {
            productId: existing.id,
            itemCode: existing.item_code,
            version: 'N',
            retailPrice: existing.retail_price,
            cost: existing.cost,
            retailDiscount: existing.retail_discount,
            wholesalePrice: existing.wholesale_price,
            quantity: newQty,
          });
          this._recordPurchaseMovement(existing.id, qty, createdBy, 'Stock added (same price)');
          this._enqueueProductSync(existing.id, 'UPDATE');
        });
        tx();
        return {
          success: true,
          id: existing.id,
          restocked: true,
          message: 'Stock increased at the same selling price.',
        };
      }

      // Price change detected — need confirmation to create O/N
      if (!confirmPriceChange) {
        return {
          success: false,
          priceChangeDetected: true,
          error: 'Price Change Detected',
          existingProduct: {
            id: existing.id,
            itemCode: existing.item_code,
            itemName: existing.item_name,
            existingPrice: existing.retail_price,
            existingQuantity: existing.quantity,
          },
          newPrice: price,
          newQuantity: qty,
          message: `Barcode ${existing.item_code}: existing Rs. ${Number(existing.retail_price).toFixed(2)} → new Rs. ${price.toFixed(2)}. Confirm to keep Old (O) and create New (N).`,
        };
      }

      const tx = this.db.transaction(() => {
        pv.splitIntoOldAndNew(this.db, existing, incoming);
        if (itemName && itemName.trim()) {
          this.db.prepare(
            "UPDATE products SET item_name = ?, updated_at = datetime('now') WHERE id = ?"
          ).run(itemName.trim(), existing.id);
        }
        this._recordPurchaseMovement(existing.id, qty, createdBy, 'New price version (N) stock');
        this._enqueueProductSync(existing.id, 'UPDATE');
      });
      tx();
      return {
        success: true,
        id: existing.id,
        priceVersionCreated: true,
        message: `Price versions created: O @ Rs. ${Number(existing.retail_price).toFixed(2)}, N @ Rs. ${price.toFixed(2)}.`,
      };
    }

    // Versions exist but price matches neither O nor N
    const o = versions.find((v) => v.version === 'O');
    const n = versions.find((v) => v.version === 'N');

    if (!confirmPriceChange) {
      return {
        success: false,
        priceChangeDetected: true,
        error: 'Price Change Detected',
        existingProduct: {
          id: existing.id,
          itemCode: existing.item_code,
          itemName: existing.item_name,
          existingPrice: n ? n.retail_price : existing.retail_price,
          existingQuantity: existing.quantity,
          versions: versions.map((v) => ({
            version: v.version,
            retailPrice: v.retail_price,
            quantity: v.quantity,
          })),
        },
        newPrice: price,
        newQuantity: qty,
        message: `Barcode ${existing.item_code}: new price Rs. ${price.toFixed(2)} differs from O/N. Confirm to roll New price version.`,
      };
    }

    const roll = pv.rollForwardNewPrice(this.db, existing, incoming);
    if (!roll.success) return roll;

    this._recordPurchaseMovement(existing.id, qty, createdBy, 'Rolled new price version (N)');
    if (itemName && itemName.trim()) {
      this.db.prepare(
        "UPDATE products SET item_name = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(itemName.trim(), existing.id);
      pv.syncProductTotals(this.db, existing.id);
    }
    this._enqueueProductSync(existing.id, 'UPDATE');

    return {
      success: true,
      id: existing.id,
      priceVersionCreated: true,
      message: `New price version N @ Rs. ${price.toFixed(2)} created; previous New moved to Old.`,
    };
  }

  /**
   * When item_code/barcode changes, rewrite denormalized copies on historical
   * sales rows so bills/invoices show the new code. Matched by product_id only —
   * never creates/deletes products or invoice lines.
   */
  _tableExists(name) {
    return !!this.db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
  }

  _cascadeItemCodeChange(productId, oldCode, newCode) {
    if (!productId || !newCode || oldCode === newCode) return;

    this.db
      .prepare('UPDATE invoice_items SET item_code = ? WHERE product_id = ?')
      .run(newCode, productId);
    this.db
      .prepare('UPDATE sales_return_items SET item_code = ? WHERE product_id = ?')
      .run(newCode, productId);

    if (this._tableExists('product_price_versions')) {
      this.db
        .prepare(
          "UPDATE product_price_versions SET item_code = ?, updated_at = datetime('now') WHERE product_id = ?"
        )
        .run(newCode, productId);
    }

    if (this._tableExists('bill_item_deletions')) {
      this.db
        .prepare('UPDATE bill_item_deletions SET item_code = ? WHERE product_id = ?')
        .run(newCode, productId);
      if (oldCode) {
        this.db
          .prepare(
            `UPDATE bill_item_deletions SET item_code = ?
             WHERE item_code = ? AND (product_id IS NULL OR product_id = ?)`
          )
          .run(newCode, oldCode, productId);
      }
    }
  }

  /**
   * Update a product.
   * When price versions exist, retail/cost updates apply to N (or the only version).
   * Does not silently overwrite O when both exist — updates N only for selling price fields.
   */
  update({ id, itemCode, itemName, groupNumber, group_number, unit, minimumQuantity, cost, retailPrice, retailDiscount, wholesalePrice, isActive, updatedBy }) {
    const product = this.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!product) {
      return { success: false, error: 'Product not found.' };
    }

    const normalizedCode =
      itemCode !== undefined && itemCode !== null && String(itemCode).trim() !== ''
        ? String(itemCode).trim().toUpperCase()
        : null;

    if (normalizedCode && normalizedCode !== product.item_code) {
      if (normalizedCode === OTHER_ITEM_CODE || normalizedCode === 'OTHER') {
        return { success: false, error: 'Item code is reserved.' };
      }
      const existing = this.db
        .prepare('SELECT id FROM products WHERE item_code = ? AND id != ?')
        .get(normalizedCode, id);
      if (existing) {
        return { success: false, error: 'Item code already exists.' };
      }
    }

    const priceChanged = (retailPrice !== undefined && retailPrice !== product.retail_price) ||
      (wholesalePrice !== undefined && wholesalePrice !== product.wholesale_price) ||
      (cost !== undefined && cost !== product.cost);

    const finalUnit = (unit !== undefined && unit !== null)
      ? (String(unit).trim().toUpperCase() === 'KG' ? 'KG' : 'PCS')
      : (product.unit || 'PCS');

    const versions = pv.listVersions(this.db, id);
    const sellable = versions.filter((v) => Number(v.quantity) > 0);

    // If both O and N have stock, block master retail overwrite (would destroy O price)
    if (
      sellable.length > 1 &&
      retailPrice !== undefined &&
      !pv.pricesEqual(retailPrice, product.retail_price)
    ) {
      return {
        success: false,
        error: 'This item has Old and New prices in stock. Receive stock with the new price to update N, or sell out one version first.',
        hasMultiplePrices: true,
      };
    }

    const codeChanging =
      !!normalizedCode && normalizedCode !== String(product.item_code || '');

    const rawGroup = groupNumber !== undefined ? groupNumber : group_number;
    const nextGroup = rawGroup !== undefined && rawGroup !== null ? String(rawGroup).trim() : null;

    try {
      const runUpdate = this.db.transaction(() => {
        this.db.prepare(
          `UPDATE products SET
            item_code = COALESCE(?, item_code),
            item_name = COALESCE(?, item_name),
            group_number = COALESCE(?, group_number),
            unit = ?,
            minimum_quantity = COALESCE(?, minimum_quantity),
            cost = COALESCE(?, cost),
            retail_price = COALESCE(?, retail_price),
            retail_discount = COALESCE(?, retail_discount),
            wholesale_price = COALESCE(?, wholesale_price),
            is_active = COALESCE(?, is_active),
            updated_at = datetime('now'),
            version = version + 1
          WHERE id = ?`
        ).run(
          normalizedCode, itemName || null, nextGroup, finalUnit,
          minimumQuantity !== undefined ? minimumQuantity : null,
          cost !== undefined ? cost : null, retailPrice !== undefined ? retailPrice : null,
          retailDiscount !== undefined ? retailDiscount : null,
          wholesalePrice !== undefined ? wholesalePrice : null,
          isActive !== undefined ? (isActive ? 1 : 0) : null, id
        );

        // Keep the active version row in sync when editing prices
        if (versions.length > 0 && (retailPrice !== undefined || cost !== undefined || retailDiscount !== undefined || wholesalePrice !== undefined)) {
          const target =
            versions.find((v) => v.version === 'N') ||
            versions[0];
          this.db.prepare(`
            UPDATE product_price_versions SET
              retail_price = COALESCE(?, retail_price),
              cost = COALESCE(?, cost),
              retail_discount = COALESCE(?, retail_discount),
              wholesale_price = COALESCE(?, wholesale_price),
              item_code = COALESCE(?, item_code),
              updated_at = datetime('now')
            WHERE id = ?
          `).run(
            retailPrice !== undefined ? retailPrice : null,
            cost !== undefined ? cost : null,
            retailDiscount !== undefined ? retailDiscount : null,
            wholesalePrice !== undefined ? wholesalePrice : null,
            normalizedCode,
            target.id
          );
        }

        if (codeChanging) {
          this._cascadeItemCodeChange(id, product.item_code, normalizedCode);
        }
        // Always push updated product to cloud so other terminals & web see it immediately
        this._enqueueProductSync(
          id,
          'UPDATE',
          codeChanging
            ? { oldItemCode: product.item_code, newItemCode: normalizedCode }
            : {}
        );

        if (priceChanged && updatedBy) {
          this.db.prepare(
            "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
          ).run(uuidv4(), updatedBy, 'PRICE_CHANGE', 'PRODUCT', id, JSON.stringify({
            itemName: product.item_name,
            oldRetail: product.retail_price,
            newRetail: retailPrice,
            oldWholesale: product.wholesale_price,
            newWholesale: wholesalePrice,
            oldCost: product.cost,
            newCost: cost,
          }));
        }

        if (codeChanging && updatedBy) {
          this.db.prepare(
            "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
          ).run(uuidv4(), updatedBy, 'ITEM_CODE_CHANGE', 'PRODUCT', id, JSON.stringify({
            itemName: product.item_name,
            oldItemCode: product.item_code,
            newItemCode: normalizedCode,
          }));
        }
      });

      runUpdate();
      return { success: true, itemCodeChanged: codeChanging };
    } catch (error) {
      console.error('[Product] update failed:', error);
      return { success: false, error: error.message || String(error) };
    }
  }

  list(filters = {}) {
    const searchTerm = filters.search && String(filters.search).trim();

    // Indexed search path (FTS / B-tree) when a query is present
    if (searchTerm) {
      const activeFilter =
        filters.isActive === undefined ? null : filters.isActive ? 1 : 0;
      let products = searchProducts(this.db, {
        query: searchTerm,
        otherItemCode: OTHER_ITEM_CODE,
        isActive: activeFilter,
        limit: filters.limit || 200,
        attach: (p) => pv.attachToProduct(this.db, p),
      });

      if (filters.lowStock || filters.lowStockOnly) {
        products = products.filter((p) => p.quantity <= p.minimum_quantity);
      }

      products.sort((a, b) =>
        String(a.item_name || '').localeCompare(String(b.item_name || ''), undefined, {
          sensitivity: 'base',
        })
      );
      return { success: true, products };
    }

    let query = 'SELECT p.* FROM products p';
    const params = [];
    const conditions = [];

    if (filters.isActive !== undefined) {
      conditions.push('p.is_active = ?');
      params.push(filters.isActive ? 1 : 0);
    }
    if (filters.lowStock || filters.lowStockOnly) {
      conditions.push('p.quantity <= p.minimum_quantity');
    }
    // Never surface the system Other-item placeholder in catalog lists
    conditions.push('p.item_code != ?');
    params.push(OTHER_ITEM_CODE);

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY p.item_name COLLATE NOCASE ASC';

    const products = this.db.prepare(query).all(...params).map((p) => pv.attachToProduct(this.db, p));
    return { success: true, products };
  }

  get(id) {
    const product = this.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!product) {
      return { success: false, error: 'Product not found.' };
    }
    return { success: true, product: pv.attachToProduct(this.db, product) };
  }

  search(query) {
    if (!query || String(query).trim() === '') {
      return { success: true, products: [] };
    }
    const products = searchProducts(this.db, {
      query,
      otherItemCode: OTHER_ITEM_CODE,
      isActive: 1,
      limit: 50,
      attach: (p) => pv.attachToProduct(this.db, p),
    });
    return { success: true, products };
  }

  getByItemCode(itemCode) {
    const code = String(itemCode || '').trim();
    if (!code) {
      return { success: false, error: 'Product not found.' };
    }
    // Block scanning the system placeholder
    if (code === OTHER_ITEM_CODE || code.toUpperCase() === 'OTHER') {
      return { success: false, error: 'Product not found.' };
    }

    const findActive = (variant) =>
      this.db.prepare(`
        SELECT * FROM products
        WHERE item_code = ? AND is_active = 1 AND item_code != ?
      `).get(variant, OTHER_ITEM_CODE);

    // 1) Exact match (as scanned)
    let product = findActive(code);
    if (product) {
      return { success: true, product: pv.attachToProduct(this.db, product) };
    }

    // 2) Case-insensitive exact match
    product = this.db.prepare(`
      SELECT * FROM products
      WHERE UPPER(item_code) = UPPER(?) AND is_active = 1 AND item_code != ?
    `).get(code, OTHER_ITEM_CODE);
    if (product) {
      return { success: true, product: pv.attachToProduct(this.db, product) };
    }

    // 3) Short numeric PLU variants ONLY (≤6 digits).
    // Never strip/pad long PCS/EAN barcodes — that maps to the wrong item.
    if (/^\d{1,6}$/.test(code)) {
      const padded = code.padStart(6, '0');
      const unpadded = String(parseInt(code, 10));
      for (const variant of new Set([padded, unpadded])) {
        if (!variant || variant === code) continue;
        product = findActive(variant);
        if (product) {
          return { success: true, product: pv.attachToProduct(this.db, product) };
        }
      }
    }

    return { success: false, error: 'Product not found.' };
  }

  delete(id) {
    const product = this.db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!product) {
      return { success: false, error: 'Product not found.' };
    }

    const hasInvoices = this.db.prepare('SELECT COUNT(*) as count FROM invoice_items WHERE product_id = ?').get(id).count > 0;
    const hasReturns = this.db.prepare('SELECT COUNT(*) as count FROM sales_return_items WHERE product_id = ?').get(id).count > 0;

    if (hasInvoices || hasReturns) {
      this.db.prepare("UPDATE products SET is_active = 0, updated_at = datetime('now') WHERE id = ?").run(id);
      this._enqueueProductSync(id, 'UPDATE', { deactivated: true });
      return {
        success: true,
        message: `Product "${product.item_name}" has past invoice/sales records. It has been deactivated and archived from active stock.`,
        deactivated: true
      };
    }

    const deleteTx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM product_price_versions WHERE product_id = ?').run(id);
      this.db.prepare('DELETE FROM stock_movements WHERE product_id = ?').run(id);
      this.db.prepare('DELETE FROM products WHERE id = ?').run(id);
    });
    deleteTx();

    return {
      success: true,
      message: `Product "${product.item_name}" has been permanently deleted.`,
      deleted: true
    };
  }
}

module.exports = { ProductRepository };
