/**
 * Price version helpers (O = Old, N = New) for a single barcode/item_code product.
 */

const { v4: uuidv4 } = require('uuid');

function pricesEqual(a, b) {
  return Math.round(Number(a || 0) * 100) === Math.round(Number(b || 0) * 100);
}

function listVersions(db, productId) {
  return db.prepare(`
    SELECT * FROM product_price_versions
    WHERE product_id = ? AND is_active = 1
    ORDER BY CASE version WHEN 'O' THEN 0 WHEN 'N' THEN 1 ELSE 2 END
  `).all(productId);
}

function getVersion(db, productId, version) {
  return db.prepare(`
    SELECT * FROM product_price_versions
    WHERE product_id = ? AND version = ? AND is_active = 1
  `).get(productId, version);
}

function syncProductTotals(db, productId) {
  const versions = listVersions(db, productId);
  if (versions.length === 0) return;

  const totalQty = versions.reduce((s, v) => s + Number(v.quantity || 0), 0);
  const preferred =
    versions.find((v) => v.version === 'N' && Number(v.quantity) > 0) ||
    versions.find((v) => v.version === 'O' && Number(v.quantity) > 0) ||
    versions.find((v) => v.version === 'N') ||
    versions[0];

  db.prepare(`
    UPDATE products SET
      quantity = ?,
      retail_price = ?,
      cost = ?,
      retail_discount = ?,
      wholesale_price = ?,
      updated_at = datetime('now'),
      version = version + 1
    WHERE id = ?
  `).run(
    totalQty,
    preferred.retail_price,
    preferred.cost,
    preferred.retail_discount,
    preferred.wholesale_price,
    productId
  );
}

function upsertVersion(db, {
  productId,
  itemCode,
  version,
  retailPrice,
  cost = 0,
  retailDiscount = 0,
  wholesalePrice = 0,
  quantity = 0,
}) {
  const existing = getVersion(db, productId, version);
  if (existing) {
    db.prepare(`
      UPDATE product_price_versions SET
        retail_price = ?,
        cost = ?,
        retail_discount = ?,
        wholesale_price = ?,
        quantity = ?,
        item_code = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(
      retailPrice,
      cost || 0,
      retailDiscount || 0,
      wholesalePrice || 0,
      quantity,
      itemCode,
      existing.id
    );
    return existing.id;
  }

  const id = uuidv4();
  db.prepare(`
    INSERT INTO product_price_versions (
      id, product_id, item_code, version,
      retail_price, cost, retail_discount, wholesale_price,
      quantity, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
  `).run(
    id,
    productId,
    itemCode,
    version,
    retailPrice,
    cost || 0,
    retailDiscount || 0,
    wholesalePrice || 0,
    quantity
  );
  return id;
}

function addQuantityToVersion(db, productId, version, deltaQty) {
  const row = getVersion(db, productId, version);
  if (!row) return false;
  const next = Number(row.quantity) + Number(deltaQty);
  if (next < 0) {
    throw new Error(`Insufficient ${version} stock. Available: ${row.quantity}`);
  }
  db.prepare(`
    UPDATE product_price_versions
    SET quantity = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(next, row.id);
  return true;
}

/**
 * Versions with quantity > 0 that cashiers can sell from.
 */
function sellableVersions(db, productId) {
  return listVersions(db, productId).filter((v) => Number(v.quantity) > 0);
}

/**
 * Attach priceVersions + flags onto a product row for API responses.
 */
function attachToProduct(db, product) {
  if (!product) return product;
  const versions = listVersions(db, product.id).map((v) => ({
    id: v.id,
    product_id: v.product_id,
    item_code: v.item_code,
    version: v.version,
    retail_price: v.retail_price,
    cost: v.cost,
    retail_discount: v.retail_discount,
    wholesale_price: v.wholesale_price,
    quantity: v.quantity,
    is_active: v.is_active,
    created_at: v.created_at,
    updated_at: v.updated_at,
  }));
  const sellable = versions.filter((v) => Number(v.quantity) > 0);
  return {
    ...product,
    price_versions: versions,
    has_multiple_prices: sellable.length > 1,
    sellable_versions: sellable,
  };
}

/**
 * Split existing single-price product into O (current) + N (incoming).
 */
function splitIntoOldAndNew(db, product, incoming) {
  const itemCode = product.item_code;
  upsertVersion(db, {
    productId: product.id,
    itemCode,
    version: 'O',
    retailPrice: product.retail_price,
    cost: product.cost,
    retailDiscount: product.retail_discount,
    wholesalePrice: product.wholesale_price,
    quantity: Number(product.quantity) || 0,
  });
  upsertVersion(db, {
    productId: product.id,
    itemCode,
    version: 'N',
    retailPrice: incoming.retailPrice,
    cost: incoming.cost ?? 0,
    retailDiscount: incoming.retailDiscount ?? 0,
    wholesalePrice: incoming.wholesalePrice ?? 0,
    quantity: Number(incoming.quantity) || 0,
  });
  syncProductTotals(db, product.id);
}

/**
 * When O is empty and a third price arrives: demote N → O, create new N.
 */
function rollForwardNewPrice(db, product, incoming) {
  const o = getVersion(db, product.id, 'O');
  const n = getVersion(db, product.id, 'N');
  if (o && Number(o.quantity) > 0 && n && Number(n.quantity) > 0) {
    return {
      success: false,
      error: 'Both Old (O) and New (N) stock still have quantity. Sell through one version before adding a third price.',
      bothVersionsHaveStock: true,
    };
  }

  if (o && Number(o.quantity) <= 0) {
    db.prepare('DELETE FROM product_price_versions WHERE id = ?').run(o.id);
  }

  if (n) {
    // Temporarily park N as O
    db.prepare(`
      UPDATE product_price_versions
      SET version = 'O', updated_at = datetime('now')
      WHERE id = ?
    `).run(n.id);
  }

  upsertVersion(db, {
    productId: product.id,
    itemCode: product.item_code,
    version: 'N',
    retailPrice: incoming.retailPrice,
    cost: incoming.cost ?? 0,
    retailDiscount: incoming.retailDiscount ?? 0,
    wholesalePrice: incoming.wholesalePrice ?? 0,
    quantity: Number(incoming.quantity) || 0,
  });
  syncProductTotals(db, product.id);
  return { success: true, rolled: true };
}

module.exports = {
  pricesEqual,
  listVersions,
  getVersion,
  syncProductTotals,
  upsertVersion,
  addQuantityToVersion,
  sellableVersions,
  attachToProduct,
  splitIntoOldAndNew,
  rollForwardNewPrice,
};
