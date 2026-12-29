/**
 * Indexed product search helpers (FTS5 + B-tree fallback).
 */

function escapeLike(term) {
  return String(term || '')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

/** Build an FTS5 MATCH query: prefix match on each token. */
function toFtsQuery(raw) {
  const tokens = String(raw || '')
    .trim()
    .replace(/["'*^:(){}[\]~]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (tokens.length === 0) return '';
  // Prefix search so "anc" matches "Anchor"
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}

function hasProductsFts(db) {
  try {
    const row = db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'products_fts' LIMIT 1"
      )
      .get();
    return !!row;
  } catch {
    return false;
  }
}

/**
 * Search active products by item_code / item_name using FTS when available.
 * Falls back to indexed exact + prefix + contains LIKE.
 */
function searchProducts(db, {
  query,
  otherItemCode = '__OTHER__',
  isActive = 1, // null/undefined = any status
  limit = 50,
  attach,
} = {}) {
  const q = String(query || '').trim();
  if (!q) return [];

  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const filterActive = isActive === 0 || isActive === 1;
  let rows = [];

  if (hasProductsFts(db)) {
    const ftsQ = toFtsQuery(q);
    if (ftsQ) {
      try {
        const sql = `
          SELECT p.*
          FROM products_fts
          JOIN products p ON p.rowid = products_fts.rowid
          WHERE products_fts MATCH ?
            AND p.item_code != ?
            ${filterActive ? 'AND p.is_active = ?' : ''}
          ORDER BY bm25(products_fts), p.item_name COLLATE NOCASE ASC
          LIMIT ?
        `;
        rows = filterActive
          ? db.prepare(sql).all(ftsQ, otherItemCode, isActive, lim)
          : db.prepare(sql).all(ftsQ, otherItemCode, lim);
      } catch (err) {
        console.warn('[ProductSearch] FTS query failed, using B-tree fallback:', err.message);
        rows = [];
      }
    }
  }

  if (rows.length === 0) {
    // Indexed path: exact code, then prefix (uses B-tree), then contains fallback
    const activeClause = filterActive ? 'is_active = ? AND' : '';
    const exactParams = filterActive
      ? [isActive, q, otherItemCode]
      : [q, otherItemCode];
    const exact = db
      .prepare(
        `
      SELECT * FROM products
      WHERE ${activeClause} item_code = ? AND item_code != ?
      LIMIT 1
    `
      )
      .all(...exactParams);

    const prefix = `${escapeLike(q)}%`;
    const contains = `%${escapeLike(q)}%`;
    const restParams = filterActive
      ? [
          isActive,
          otherItemCode,
          q,
          prefix,
          prefix,
          contains,
          contains,
          q,
          prefix,
          prefix,
          lim,
        ]
      : [
          otherItemCode,
          q,
          prefix,
          prefix,
          contains,
          contains,
          q,
          prefix,
          prefix,
          lim,
        ];
    const rest = db
      .prepare(
        `
      SELECT * FROM products
      WHERE ${activeClause}
        item_code != ?
        AND item_code != ?
        AND (
          item_code LIKE ? ESCAPE '\\'
          OR item_name LIKE ? ESCAPE '\\'
          OR item_code LIKE ? ESCAPE '\\'
          OR item_name LIKE ? ESCAPE '\\'
        )
      ORDER BY
        CASE
          WHEN item_code = ? THEN 0
          WHEN item_code LIKE ? ESCAPE '\\' THEN 1
          WHEN item_name LIKE ? ESCAPE '\\' THEN 2
          ELSE 3
        END,
        item_name COLLATE NOCASE ASC
      LIMIT ?
    `
      )
      .all(...restParams);

    const seen = new Set(exact.map((r) => r.id));
    rows = [...exact];
    for (const r of rest) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
      if (rows.length >= lim) break;
    }
  }

  if (typeof attach === 'function') {
    return rows.map((p) => attach(p));
  }
  return rows;
}

module.exports = {
  escapeLike,
  toFtsQuery,
  hasProductsFts,
  searchProducts,
};
