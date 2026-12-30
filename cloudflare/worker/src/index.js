import bcrypt from 'bcryptjs';

/**
 * Cloudflare Worker REST API & Synchronization Gateway
 * Backed by Cloudflare D1 (SQLite at the edge).
 * 
 * Provides:
 * - Direct REST API for web browsers (Cloudflare Pages web app)
 * - POST /api/sync: Idempotent multi-terminal batch sync for Electron desktop app
 * - Role-based authorization & data validation
 */

/** All business calendar dates use Sri Lanka Standard Time. */
const SL_TIMEZONE = 'Asia/Colombo';

function slToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function slYearMonth() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value || '1970';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  return `${y}-${m}`;
}

function slNowIsoLike() {
  // Sri Lanka wall-clock as readable stamp for health/debug
  return new Intl.DateTimeFormat('en-LK', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date());
}

/** Bills over LKR 10,000 stay in D1; Super Admin and Admin see all bills, Cashier does not. */
const HIDDEN_BILL_MIN_EXCLUSIVE = 10000;
const SQL_VISIBLE_I = `i.total_amount <= ${HIDDEN_BILL_MIN_EXCLUSIVE}`;
const SQL_VISIBLE = `total_amount <= ${HIDDEN_BILL_MIN_EXCLUSIVE}`;

function isSuperAdminRole(role) {
  const r = String(role || '')
    .toUpperCase()
    .trim()
    .replace(/[\s-]+/g, '_');
  return r === 'SUPER_ADMIN' || r === 'SUPERADMIN';
}

function isAdminOrSuperRole(role) {
  const r = String(role || '')
    .toUpperCase()
    .trim()
    .replace(/[\s-]+/g, '_');
  return r === 'SUPER_ADMIN' || r === 'SUPERADMIN' || r === 'ADMIN';
}

function isBillVisibleInUi(totalAmount, viewerRole) {
  if (isAdminOrSuperRole(viewerRole)) return true;
  return Number(totalAmount || 0) <= HIDDEN_BILL_MIN_EXCLUSIVE;
}

function shouldHideHighValueBills(viewerRole) {
  return !isAdminOrSuperRole(viewerRole);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;

    // CORS preflight
    if (method === 'OPTIONS') {
      return handleCors();
    }

    try {
      // 1. Health & Status
      if (path === '/api/health' && method === 'GET') {
        return jsonResponse({ status: 'ok', time: slNowIsoLike(), timezone: SL_TIMEZONE });
      }

      // 2. PRIMARY SYNC ENDPOINT (Desktop Terminals)
      if (path === '/api/sync' && method === 'POST') {
        return handleSync(request, env);
      }
      if (path === '/api/sync/users' && method === 'GET') {
        return getSyncUsers(env);
      }
      if (path === '/api/sync/customers' && method === 'GET') {
        return getSyncCustomers(env);
      }

      // 2b. CUSTOMERS & CREDIT LEDGER API
      if (path === '/api/customers') {
        if (method === 'GET') return getCustomers(request, env);
        if (method === 'POST') return createCustomer(request, env);
      }
      if (path.match(/^\/api\/customers\/[^/]+\/ledger$/) && method === 'GET') {
        const id = decodeURIComponent(path.split('/')[3]);
        return getCustomerLedger(id, env);
      }
      if (path.match(/^\/api\/customers\/[^/]+\/payments$/) && method === 'POST') {
        const id = decodeURIComponent(path.split('/')[3]);
        return createCustomerPayment(id, request, env);
      }
      if (path.startsWith('/api/customers/') && method === 'PUT') {
        const id = decodeURIComponent(path.replace('/api/customers/', ''));
        return updateCustomer(id, request, env);
      }

      // 3. AUTH API
      if (path === '/api/auth/login' && method === 'POST') {
        return handleLogin(request, env);
      }
      if (path === '/api/auth/verify' && method === 'POST') {
        return handleVerify(request, env);
      }

      // 4. USERS API
      if (path === '/api/users') {
        if (method === 'GET') return getUsers(request, env);
        if (method === 'POST') return createUser(request, env);
      }
      if (path.startsWith('/api/users/') && method === 'GET') {
        const id = path.replace('/api/users/', '');
        return getUser(id, env);
      }
      if (path.startsWith('/api/users/') && method === 'PUT') {
        const id = path.replace('/api/users/', '');
        return updateUser(id, request, env);
      }

      // 5. PRODUCTS API
      if (path === '/api/products') {
        if (method === 'GET') return getProducts(request, env);
        if (method === 'POST') return createProduct(request, env);
      }
      if (path === '/api/products/search' && method === 'GET') {
        return searchProducts(request, env);
      }
      if (path.startsWith('/api/products/code/') && method === 'GET') {
        const code = decodeURIComponent(path.replace('/api/products/code/', ''));
        return getProductByItemCode(code, env);
      }
      if (path.startsWith('/api/products/') && method === 'GET') {
        const id = path.replace('/api/products/', '');
        return getProduct(id, env);
      }
      if (path.startsWith('/api/products/') && method === 'PUT') {
        const id = path.replace('/api/products/', '');
        return updateProduct(id, request, env);
      }
      if (path.startsWith('/api/products/') && method === 'DELETE') {
        const id = path.replace('/api/products/', '');
        return deleteProduct(id, env);
      }

      // 6. INVOICES API
      if (path === '/api/invoices') {
        if (method === 'GET') return getInvoices(request, env);
        if (method === 'POST') return createInvoice(request, env);
      }
      if (path.match(/^\/api\/invoices\/[^/]+\/cancel$/) && method === 'POST') {
        const id = path.split('/')[3];
        return cancelInvoice(id, request, env);
      }
      if (path.startsWith('/api/invoices/') && method === 'GET') {
        const id = path.replace('/api/invoices/', '');
        return getInvoice(id, env, request);
      }

      // 8. RETURNS API
      if (path === '/api/returns') {
        if (method === 'GET') return getReturns(request, env);
        if (method === 'POST') return createReturn(request, env);
      }
      if (path.startsWith('/api/returns/') && method === 'GET') {
        const id = path.replace('/api/returns/', '');
        return getReturn(id, env);
      }

      // 9. STOCK API
      if (path === '/api/stock/adjust' && method === 'POST') {
        return adjustStock(request, env);
      }
      if (path === '/api/stock/movements' && method === 'GET') {
        return getStockMovements(request, env);
      }

      // 10. SETTINGS API
      if (path === '/api/settings') {
        if (method === 'GET') return getSettings(request, env);
        if (method === 'POST') return setSetting(request, env);
      }

      // 10b. LICENSE API (Shared renewal date across Web & all Electron PCs)
      if (path === '/api/license/status' && method === 'GET') {
        return getLicenseStatus(env);
      }
      if (path === '/api/license/renew' && method === 'POST') {
        return renewLicense(request, env);
      }

      // 11. REPORTS API
      if (path === '/api/reports/daily' && method === 'GET') {
        return getDailyReport(request, env);
      }
      if (path === '/api/reports/monthly' && method === 'GET') {
        return getMonthlyReport(request, env);
      }
      if (path === '/api/reports/top-products' && method === 'GET') {
        return getTopProductsReport(request, env);
      }
      if (path === '/api/reports/cashiers' && method === 'GET') {
        return getCashierSummaryReport(request, env);
      }
      if (path === '/api/reports/stock-value' && method === 'GET') {
        return getStockValueReport(env);
      }

      // 12. APPROVALS API
      if (path === '/api/approvals') {
        if (method === 'GET') return getPendingApprovals(request, env);
        if (method === 'POST') return createApprovalRequest(request, env);
      }
      if (path === '/api/approvals/verify-admin' && method === 'POST') {
        return verifyAdminApproval(request, env);
      }
      if (path.startsWith('/api/approvals/') && method === 'GET') {
        const id = path.replace('/api/approvals/', '');
        return getApprovalRequest(id, env);
      }
      if (path.startsWith('/api/approvals/') && method === 'PUT') {
        const id = path.replace('/api/approvals/', '');
        return respondApprovalRequest(id, request, env);
      }

      // 13. BILL ITEM DELETIONS (POS notifications)
      if (path === '/api/bill-deletions') {
        if (method === 'GET') return listBillItemDeletions(request, env);
        if (method === 'POST') return createBillItemDeletion(request, env);
      }
      if (path === '/api/bill-deletions/mark-seen' && method === 'POST') {
        return markBillDeletionsAdminSeen(request, env);
      }
      if (path === '/api/bill-deletions/unseen-count' && method === 'GET') {
        return countUnseenBillDeletions(env);
      }

      return jsonResponse({ error: 'Endpoint not found' }, 404);
    } catch (err) {
      console.error('[Worker Error]', err);
      return jsonResponse({ error: err.message || 'Internal server error' }, 500);
    }
  },
};

// ─── AUTH HANDLERS ───
async function handleLogin(request, env) {
  const { username, password } = await request.json();
  if (!username || !password) {
    return jsonResponse({ success: false, error: 'Please enter both username and password.' }, 400);
  }

  const cleanUsername = String(username).trim();
  const user = await env.DB.prepare(
    'SELECT id, username, password_hash, full_name, role, is_active FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))'
  ).bind(cleanUsername).first();

  if (!user) {
    return jsonResponse({ success: false, error: 'Invalid username or password.' }, 401);
  }

  if (!user.is_active) {
    return jsonResponse({ success: false, error: 'Account is disabled. Please contact the administrator.' }, 403);
  }

  const isValid = bcrypt.compareSync(String(password), user.password_hash);
  if (!isValid) {
    return jsonResponse({ success: false, error: 'Invalid username or password.' }, 401);
  }

  const normalizedRole = (user.role || 'CASHIER').toUpperCase().trim();
  const license = await computeLicenseStatus(env);
  if (license.expired && normalizedRole !== 'SUPER_ADMIN' && normalizedRole !== 'SUPERADMIN') {
    return jsonResponse({
      success: false,
      error: 'Access period expired. Admin and Cashier login is locked until Super Admin updates the renewal date.',
      licenseExpired: true,
    }, 403);
  }

  return jsonResponse({
    success: true,
    user: {
      id: user.id,
      username: user.username,
      fullName: user.full_name,
      role: normalizedRole,
    },
    license,
  });
}

async function handleVerify(request, env) {
  const { userId } = await request.json();
  if (!userId) return jsonResponse({ success: false, error: 'User ID is required' }, 400);

  const user = await env.DB.prepare(
    'SELECT id, username, full_name, role, is_active FROM users WHERE id = ? AND is_active = 1'
  ).bind(userId).first();

  if (!user) {
    return jsonResponse({ success: false, error: 'Session expired or user disabled.' }, 401);
  }

  return jsonResponse({
    success: true,
    user: {
      id: user.id,
      username: user.username,
      fullName: user.full_name,
      role: user.role,
    },
  });
}

// ─── USERS HANDLERS ───
function normalizeUserRole(role) {
  return String(role || '').toUpperCase().trim();
}

function canChangeUserPassword(requesterRole, requesterId, targetUser) {
  const role = normalizeUserRole(requesterRole);
  const targetRole = normalizeUserRole(targetUser.role);
  if (role === 'SUPER_ADMIN') {
    if (targetRole === 'SUPER_ADMIN') {
      return Boolean(requesterId) && String(requesterId) === String(targetUser.id);
    }
    return targetRole === 'ADMIN' || targetRole === 'CASHIER';
  }
  if (role === 'ADMIN') {
    return targetRole === 'CASHIER';
  }
  return false;
}

async function getUsers(request, env) {
  const url = new URL(request.url);
  const activeOnly = url.searchParams.get('activeOnly') === 'true';
  const requesterRole = normalizeUserRole(url.searchParams.get('requesterRole'));

  let query = 'SELECT id, username, full_name, role, is_active, created_at FROM users';
  const conditions = [];
  if (activeOnly) {
    conditions.push('is_active = 1');
  }
  if (requesterRole === 'ADMIN') {
    conditions.push("UPPER(TRIM(role)) = 'CASHIER'");
  } else if (requesterRole && requesterRole !== 'SUPER_ADMIN') {
    return jsonResponse({ success: false, error: 'Access denied.' }, 403);
  }
  if (conditions.length > 0) {
    query += ' WHERE ' + conditions.join(' AND ');
  }
  query += ' ORDER BY full_name ASC';

  const result = await env.DB.prepare(query).all();
  return jsonResponse({
    success: true,
    users: (result.results || []).map((u) => ({
      ...u,
      role: normalizeUserRole(u.role || 'CASHIER'),
    })),
  });
}

async function getUser(id, env) {
  const user = await env.DB.prepare('SELECT id, username, full_name, role, is_active, created_at FROM users WHERE id = ?').bind(id).first();
  if (!user) return jsonResponse({ success: false, error: 'User not found' }, 404);
  return jsonResponse({ success: true, user });
}

async function createUser(request, env) {
  const body = await request.json();
  const { username, password, fullName, role, createdBy, requesterRole } = body;
  if (normalizeUserRole(requesterRole) !== 'SUPER_ADMIN') {
    return jsonResponse({ success: false, error: 'Access denied: Only Super Admin can create users.' }, 403);
  }
  if (!username || !password || !fullName || !role) {
    return jsonResponse({ success: false, error: 'All fields are required.' }, 400);
  }

  // Check MAX_USERS rule
  const countRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users WHERE is_active = 1').first();
  const maxSetting = await env.DB.prepare("SELECT setting_value FROM system_settings WHERE setting_key = 'MAX_USERS'").first();
  const maxUsers = maxSetting ? parseInt(maxSetting.setting_value, 10) : 5;

  if (countRow.count >= maxUsers) {
    return jsonResponse({ success: false, error: `Maximum user limit (${maxUsers}) reached.` }, 400);
  }

  // Check unique username
  const existing = await env.DB.prepare('SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))').bind(username).first();
  if (existing) {
    return jsonResponse({ success: false, error: 'Username already exists.' }, 400);
  }

  const id = (body.id && String(body.id).trim()) || crypto.randomUUID();
  const passwordHash = bcrypt.hashSync(password, 10);

  await env.DB.prepare(`
    INSERT INTO users (id, username, password_hash, full_name, role, is_active, created_by, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, ?, 1, ?, datetime('now'), datetime('now'), 1)
  `).bind(id, username.trim(), passwordHash, fullName.trim(), role, createdBy || null).run();

  return jsonResponse({ success: true, id });
}

async function updateUser(id, request, env) {
  const body = await request.json();
  const { fullName, role, isActive, password, username, updatedBy, requesterRole } = body;
  const reqRole = normalizeUserRole(requesterRole);

  let target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!target && username && String(username).trim()) {
    target = await env.DB.prepare('SELECT * FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))')
      .bind(String(username).trim())
      .first();
  }
  if (!target) {
    return jsonResponse({ success: false, error: 'User not found' }, 404);
  }
  const targetId = target.id;

  if (reqRole === 'ADMIN') {
    if (!canChangeUserPassword(reqRole, updatedBy, target)) {
      return jsonResponse({ success: false, error: 'Access denied: Admin can only change cashier passwords.' }, 403);
    }
    if (!password || !String(password).trim()) {
      return jsonResponse({ success: false, error: 'New password is required.' }, 400);
    }
    const passwordHash = bcrypt.hashSync(String(password), 10);
    await env.DB.prepare(`
      UPDATE users SET password_hash = ?, updated_at = datetime('now'), version = version + 1 WHERE id = ?
    `).bind(passwordHash, targetId).run();
    return jsonResponse({ success: true });
  }

  if (reqRole && reqRole !== 'SUPER_ADMIN') {
    return jsonResponse({ success: false, error: 'Access denied.' }, 403);
  }

  if (password && String(password).trim()) {
    if (!canChangeUserPassword(reqRole || 'SUPER_ADMIN', updatedBy, target)) {
      return jsonResponse({ success: false, error: 'Access denied: cannot change this user password.' }, 403);
    }
  }

  const targetRole = normalizeUserRole(target.role);
  if (targetRole === 'SUPER_ADMIN' && updatedBy && String(updatedBy) !== String(target.id)) {
    return jsonResponse({ success: false, error: 'Access denied: Cannot modify another Super Admin.' }, 403);
  }

  if (password && String(password).trim()) {
    const passwordHash = bcrypt.hashSync(password, 10);
    await env.DB.prepare(`
      UPDATE users SET
        full_name = COALESCE(?, full_name),
        role = COALESCE(?, role),
        is_active = COALESCE(?, is_active),
        username = COALESCE(?, username),
        password_hash = ?,
        updated_at = datetime('now'),
        version = version + 1
      WHERE id = ?
    `).bind(
      fullName || null,
      role || null,
      isActive !== undefined ? (isActive ? 1 : 0) : null,
      username || null,
      passwordHash,
      targetId
    ).run();
  } else {
    await env.DB.prepare(`
      UPDATE users SET
        full_name = COALESCE(?, full_name),
        role = COALESCE(?, role),
        is_active = COALESCE(?, is_active),
        username = COALESCE(?, username),
        updated_at = datetime('now'),
        version = version + 1
      WHERE id = ?
    `).bind(
      fullName || null,
      role || null,
      isActive !== undefined ? (isActive ? 1 : 0) : null,
      username || null,
      targetId
    ).run();
  }

  return jsonResponse({ success: true });
}

// ─── PRODUCTS HANDLERS ───
async function getProducts(request, env) {
  const url = new URL(request.url);
  const isActive = url.searchParams.get('isActive');
  const search = url.searchParams.get('search');
  const lowStock = url.searchParams.get('lowStock') === 'true';
  const since = url.searchParams.get('since');

  let query = 'SELECT p.* FROM products p';
  const conditions = [];
  const params = [];

  if (isActive !== null && isActive !== undefined) {
    conditions.push('p.is_active = ?');
    params.push(isActive === 'true' || isActive === '1' ? 1 : 0);
  }
  if (search && search.trim()) {
    conditions.push('(p.item_code LIKE ? OR p.item_name LIKE ?)');
    const term = `%${search.trim()}%`;
    params.push(term, term);
  }
  if (lowStock) {
    conditions.push('p.quantity <= p.minimum_quantity');
  }
  if (since && since.trim()) {
    conditions.push('datetime(p.updated_at) >= datetime(?)');
    params.push(since.trim());
  }

  if (conditions.length > 0) {
    query += ' WHERE ' + conditions.join(' AND ');
  }
  query += ' ORDER BY p.item_name ASC';

  const result = params.length > 0
    ? await env.DB.prepare(query).bind(...params).all()
    : await env.DB.prepare(query).all();

  return jsonResponse({ success: true, products: result.results, serverTime: new Date().toISOString() });
}

async function getProduct(id, env) {
  const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();

  if (!product) return jsonResponse({ success: false, error: 'Product not found' }, 404);
  return jsonResponse({ success: true, product });
}

async function searchProducts(request, env) {
  const url = new URL(request.url);
  const q = url.searchParams.get('q') || '';
  if (!q.trim()) return jsonResponse({ success: true, products: [] });

  const term = `%${q.trim()}%`;
  const result = await env.DB.prepare(`
    SELECT * FROM products
    WHERE is_active = 1 AND (
      item_code LIKE ? OR
      item_name LIKE ?
    )
    ORDER BY item_name ASC
    LIMIT 50
  `).bind(term, term).all();

  return jsonResponse({ success: true, products: result.results });
}

async function getProductByItemCode(code, env) {
  const raw = String(code || '').trim();
  if (!raw) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  // Exact match first
  let product = await env.DB.prepare(`
    SELECT * FROM products
    WHERE item_code = ? AND is_active = 1
  `).bind(raw).first();
  if (product) return jsonResponse({ success: true, product });

  product = await env.DB.prepare(`
    SELECT * FROM products
    WHERE UPPER(item_code) = UPPER(?) AND is_active = 1
  `).bind(raw).first();
  if (product) return jsonResponse({ success: true, product });

  // Short numeric PLU variants ONLY (≤6 digits) — never rewrite long PCS/EAN codes
  if (/^\d{1,6}$/.test(raw)) {
    const padded = raw.padStart(6, '0');
    const unpadded = String(parseInt(raw, 10));
    for (const variant of new Set([padded, unpadded])) {
      if (!variant || variant === raw) continue;
      product = await env.DB.prepare(`
        SELECT * FROM products
        WHERE item_code = ? AND is_active = 1
      `).bind(variant).first();
      if (product) return jsonResponse({ success: true, product });
    }
  }

  return jsonResponse({ success: false, error: 'Product not found' }, 404);
}

async function ensureProductGroupColumn(env) {
  try {
    await env.DB.prepare("ALTER TABLE products ADD COLUMN group_number TEXT NOT NULL DEFAULT ''").run();
  } catch {
    // Column already exists
  }
}

async function createProduct(request, env) {
  await ensureProductGroupColumn(env);
  const data = await request.json();
  const id = data.id || crypto.randomUUID();
  const unit = String(data.unit || 'PCS').toUpperCase() === 'KG' ? 'KG' : 'PCS';
  const groupNumber = String(data.groupNumber ?? data.group_number ?? '').trim();
  const qty = Number(data.quantity) || 0;
  const createdBy = data.createdBy || 'WEB';
  const existing = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(id).first();

  await env.DB.prepare(`
    INSERT INTO products (
      id, item_code, item_name, group_number,
      unit, quantity, minimum_quantity, cost, retail_price, retail_discount, wholesale_price,
      is_active, created_at, updated_at, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'), 1)
    ON CONFLICT(id) DO UPDATE SET
      item_code = excluded.item_code,
      item_name = excluded.item_name,
      group_number = excluded.group_number,
      unit = excluded.unit,
      quantity = excluded.quantity,
      minimum_quantity = excluded.minimum_quantity,
      cost = excluded.cost,
      retail_price = excluded.retail_price,
      retail_discount = excluded.retail_discount,
      wholesale_price = excluded.wholesale_price,
      updated_at = datetime('now'),
      version = products.version + 1
  `).bind(
    id, data.itemCode, data.itemName, groupNumber, unit, qty, data.minimumQuantity || 0, data.cost || 0,
    data.retailPrice || 0, data.retailDiscount || 0, data.wholesalePrice || 0
  ).run();

  if (qty > 0 && !existing) {
    await env.DB.prepare(`
      INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
      VALUES (?, ?, 'PURCHASE', ?, 'PRODUCT_CREATION', ?, 'Initial stock', ?, datetime('now'))
    `).bind(crypto.randomUUID(), id, qty, id, createdBy).run();
  }

  return jsonResponse({ success: true, id });
}

async function updateProduct(id, request, env) {
  await ensureProductGroupColumn(env);
  const data = await request.json();
  const unit = data.unit ? (String(data.unit).toUpperCase() === 'KG' ? 'KG' : 'PCS') : null;
  const rawGroup = data.groupNumber !== undefined ? data.groupNumber : data.group_number;
  const nextGroup = rawGroup !== undefined && rawGroup !== null ? String(rawGroup).trim() : null;

  const existing = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  if (!existing) {
    return jsonResponse({ success: false, error: 'Product not found.' }, 404);
  }

  const rawCode = data.itemCode ?? data.item_code;
  const normalizedCode =
    rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== ''
      ? String(rawCode).trim().toUpperCase()
      : null;
  const codeChanging =
    !!normalizedCode && normalizedCode !== String(existing.item_code || '');

  if (codeChanging) {
    if (normalizedCode === '__OTHER__' || normalizedCode === 'OTHER') {
      return jsonResponse({ success: false, error: 'Item code is reserved.' }, 400);
    }
    const clash = await env.DB.prepare(
      'SELECT id FROM products WHERE item_code = ? AND id != ?'
    )
      .bind(normalizedCode, id)
      .first();
    if (clash) {
      return jsonResponse({ success: false, error: 'Item code already exists.' }, 409);
    }
  }

  await env.DB.prepare(`
    UPDATE products SET
      item_code = COALESCE(?, item_code),
      item_name = COALESCE(?, item_name),
      group_number = COALESCE(?, group_number),
      unit = COALESCE(?, unit),
      minimum_quantity = COALESCE(?, minimum_quantity),
      cost = COALESCE(?, cost),
      retail_price = COALESCE(?, retail_price),
      retail_discount = COALESCE(?, retail_discount),
      wholesale_price = COALESCE(?, wholesale_price),
      is_active = COALESCE(?, is_active),
      version = version + 1,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(
    normalizedCode,
    data.itemName || null,
    nextGroup,
    unit,
    data.minimumQuantity !== undefined ? data.minimumQuantity : null,
    data.cost !== undefined ? data.cost : null,
    data.retailPrice !== undefined ? data.retailPrice : null,
    data.retailDiscount !== undefined ? data.retailDiscount : null,
    data.wholesalePrice !== undefined ? data.wholesalePrice : null,
    data.isActive !== undefined ? (data.isActive ? 1 : 0) : null,
    id
  ).run();

  // Cascade barcode change onto historical bill/invoice lines (by product_id only)
  if (codeChanging) {
    await env.DB.prepare('UPDATE invoice_items SET item_code = ? WHERE product_id = ?')
      .bind(normalizedCode, id)
      .run();
    await env.DB.prepare('UPDATE sales_return_items SET item_code = ? WHERE product_id = ?')
      .bind(normalizedCode, id)
      .run();
    try {
      await env.DB.prepare(
        "UPDATE product_price_versions SET item_code = ?, updated_at = datetime('now') WHERE product_id = ?"
      )
        .bind(normalizedCode, id)
        .run();
    } catch {
      // table may not exist on older D1 schemas
    }
    try {
      await env.DB.prepare('UPDATE bill_item_deletions SET item_code = ? WHERE product_id = ?')
        .bind(normalizedCode, id)
        .run();
      if (existing.item_code) {
        await env.DB.prepare(
          `UPDATE bill_item_deletions SET item_code = ?
           WHERE item_code = ? AND (product_id IS NULL OR product_id = ?)`
        )
          .bind(normalizedCode, existing.item_code, id)
          .run();
      }
    } catch {
      // table may not exist on older D1 schemas
    }
  }

  return jsonResponse({ success: true, itemCodeChanged: codeChanging });
}

async function deleteProduct(id, env) {
  // Check if referenced in invoices
  const invMatch = await env.DB.prepare('SELECT id FROM invoice_items WHERE product_id = ? LIMIT 1').bind(id).first();
  const retMatch = await env.DB.prepare('SELECT id FROM sales_return_items WHERE product_id = ? LIMIT 1').bind(id).first();

  if (invMatch || retMatch) {
    await env.DB.prepare("UPDATE products SET is_active = 0, updated_at = datetime('now') WHERE id = ?").bind(id).run();
    return jsonResponse({ success: true, message: 'Product archived (preserved for sales history).' });
  }

  await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
  return jsonResponse({ success: true });
}

// ─── INVOICES HANDLERS ───
async function getInvoices(request, env) {
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const date = url.searchParams.get('date');
  const dateFrom = url.searchParams.get('dateFrom');
  const dateTo = url.searchParams.get('dateTo');
  const excludeCreatorRoles = (url.searchParams.get('excludeCreatorRoles') || '')
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .filter(Boolean);
  const viewerRole = url.searchParams.get('viewerRole') || '';
  const includeAllBills =
    url.searchParams.get('includeAllBills') === '1' ||
    url.searchParams.get('includeAllBills') === 'true' ||
    isAdminOrSuperRole(viewerRole);
  const limitRaw = parseInt(url.searchParams.get('limit') || '5000', 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 10000) : 5000;

  let query = `
    SELECT i.*, u.full_name as cashier_name, u.username as cashier_username, u.role as cashier_role
    FROM invoices i
    LEFT JOIN users u ON i.cashier_id = u.id
  `;
  const conditions = [];
  const params = [];
  // Super Admin / includeAllBills: show all amounts. Others: hide high-value.
  if (!includeAllBills && shouldHideHighValueBills(viewerRole)) {
    conditions.push(SQL_VISIBLE_I);
  }

  if (status && status !== 'undefined' && status !== 'null') {
    conditions.push('i.status = ?');
    params.push(status);
  }
  if (date && date !== 'undefined' && date !== 'null') {
    conditions.push("date(i.created_at) = date(?)");
    params.push(date);
  }
  if (dateFrom && dateFrom !== 'undefined' && dateFrom !== 'null') {
    conditions.push('i.created_at >= ?');
    params.push(dateFrom);
  }
  if (dateTo && dateTo !== 'undefined' && dateTo !== 'null') {
    conditions.push('i.created_at <= ?');
    params.push(dateTo.length <= 10 ? `${dateTo}T23:59:59.999Z` : dateTo);
  }
  if (excludeCreatorRoles.length > 0 && !includeAllBills) {
    conditions.push(
      `UPPER(TRIM(COALESCE(u.role, ''))) NOT IN (${excludeCreatorRoles.map(() => '?').join(', ')})`
    );
    params.push(...excludeCreatorRoles);
  }

  if (conditions.length > 0) {
    query += ' WHERE ' + conditions.join(' AND ');
  }
  query += ' ORDER BY i.created_at DESC LIMIT ?';
  params.push(limit);

  const result = await env.DB.prepare(query).bind(...params).all();

  return jsonResponse({ success: true, invoices: result.results || [] });
}

async function getInvoice(id, env, request) {
  const viewerRole = request ? new URL(request.url).searchParams.get('viewerRole') : null;
  const invoice = await env.DB.prepare(`
    SELECT i.*, u.full_name as cashier_name, u.username as cashier_username, u.role as cashier_role
    FROM invoices i
    LEFT JOIN users u ON i.cashier_id = u.id
    WHERE i.id = ?
  `).bind(id).first();

  if (!invoice || !isBillVisibleInUi(invoice.total_amount, viewerRole)) {
    return jsonResponse({ success: false, error: 'Invoice not found' }, 404);
  }

  const items = await env.DB.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').bind(id).all();
  return jsonResponse({ success: true, invoice: { ...invoice, items: items.results } });
}

async function createInvoice(request, env) {
  const { cashierId, items, paymentMethod, cashReceived, deviceId } = await request.json();

  if (!items || items.length === 0) {
    return jsonResponse({ success: false, error: 'Invoice must contain at least one item.' }, 400);
  }

  const billingModeRow = await env.DB.prepare(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'BILLING_STOCK_MODE'"
  ).first();
  const enforceStock = String(billingModeRow?.setting_value || 'WITH_STOCK').toUpperCase() !== 'WITHOUT_STOCK';

  // Always-unique random bill number: INV-ABC-125 (INV + 3 letters + 3 digits)
  const prefixSetting = await env.DB.prepare("SELECT setting_value FROM system_settings WHERE setting_key = 'INVOICE_PREFIX'").first();
  const pre = String(prefixSetting?.setting_value || 'INV').trim() || 'INV';
  const invoiceId = crypto.randomUUID();
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let invoiceNumber = null;
  for (let attempt = 0; attempt < 80; attempt++) {
    let alpha = '';
    for (let i = 0; i < 3; i++) alpha += letters[Math.floor(Math.random() * 26)];
    let nums = '';
    for (let i = 0; i < 3; i++) nums += String(Math.floor(Math.random() * 10));
    const candidate = `${pre}-${alpha}-${nums}`;
    const clash = await env.DB.prepare('SELECT 1 AS x FROM invoices WHERE invoice_number = ?')
      .bind(candidate)
      .first();
    if (!clash) {
      invoiceNumber = candidate;
      break;
    }
  }
  if (!invoiceNumber) {
    const alpha =
      letters[Math.floor(Math.random() * 26)] +
      letters[Math.floor(Math.random() * 26)] +
      letters[Math.floor(Math.random() * 26)];
    const nums = String(Date.now() % 1000).padStart(3, '0');
    invoiceNumber = `${pre}-${alpha}-${nums}`;
  }

  let subtotal = 0;
  let totalDiscount = 0;
  const statements = [];
  const processedItems = [];

  const OTHER_CODE = '__OTHER__';
  let otherProduct = await env.DB.prepare('SELECT * FROM products WHERE item_code = ?').bind(OTHER_CODE).first();
  if (!otherProduct) {
    const otherId = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO products (
        id, item_code, item_name, unit, quantity, minimum_quantity,
        cost, retail_price, retail_discount, wholesale_price, is_active, created_at, updated_at
      ) VALUES (?, ?, 'Other Item', 'PCS', 0, 0, 0, 0, 0, 0, 1, datetime('now'), datetime('now'))
    `).bind(otherId, OTHER_CODE).run();
    otherProduct = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(otherId).first();
  }

  for (const it of items) {
    const isOther = !!it.isOtherItem;
    let product = null;
    let itemCode = '';
    let itemName = '';

    if (isOther) {
      itemName = String(it.itemName || '').trim();
      if (!itemName) {
        return jsonResponse({ success: false, error: 'Other item name is required.' }, 400);
      }
      if (Number(it.quantity) <= 0) {
        return jsonResponse({ success: false, error: `Invalid quantity for ${itemName}.` }, 400);
      }
      product = otherProduct;
      itemCode = 'OTHER';
    } else {
      product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(it.productId).first();
      if (!product) return jsonResponse({ success: false, error: `Product not found: ${it.productId}` }, 400);

      if (enforceStock && Number(product.quantity) < Number(it.quantity)) {
        return jsonResponse({
          success: false,
          error: `Insufficient stock for ${product.item_name}. Available: ${product.quantity}`,
        }, 400);
      }
      itemCode = product.item_code;
      itemName = product.item_name;
    }

    const unitPrice = Number(it.unitPrice !== undefined ? it.unitPrice : product.retail_price);
    const unitDiscount = Number(it.unitDiscount !== undefined ? it.unitDiscount : (product.retail_discount || 0));
    const discount = Math.round(unitDiscount * it.quantity * 100) / 100;
    const amount = Math.round(((unitPrice * it.quantity) - discount) * 100) / 100;

    subtotal = Math.round((subtotal + (unitPrice * it.quantity)) * 100) / 100;
    totalDiscount = Math.round((totalDiscount + discount) * 100) / 100;

    const itemId = crypto.randomUUID();
    statements.push(
      env.DB.prepare(`
        INSERT INTO invoice_items (
          id, invoice_id, product_id, item_code, item_name, unit_price, quantity, unit_discount, discount, amount, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(itemId, invoiceId, product.id, itemCode, itemName, unitPrice, it.quantity, unitDiscount, discount, amount)
    );

    if (isOther) {
      statements.push(
        env.DB.prepare(`
          INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
          VALUES (?, ?, 'SALE', 0, 'INVOICE', ?, ?, ?, datetime('now'))
        `).bind(crypto.randomUUID(), product.id, invoiceId, `Sale (other item): ${itemName}`, cashierId || 'WEB')
      );
    } else if (enforceStock) {
      statements.push(
        env.DB.prepare("UPDATE products SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?").bind(it.quantity, product.id)
      );
      statements.push(
        env.DB.prepare(`
          INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
          VALUES (?, ?, 'SALE', ?, 'INVOICE', ?, 'Sale completed', ?, datetime('now'))
        `).bind(crypto.randomUUID(), product.id, -it.quantity, invoiceId, cashierId || 'WEB')
      );
    } else {
      statements.push(
        env.DB.prepare(`
          INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
          VALUES (?, ?, 'SALE', 0, 'INVOICE', ?, 'Sale (billing without stock count)', ?, datetime('now'))
        `).bind(crypto.randomUUID(), product.id, invoiceId, cashierId || 'WEB')
      );
    }

    processedItems.push({
      id: itemId,
      productId: product.id,
      itemCode,
      itemName,
      unitPrice,
      quantity: it.quantity,
      unitDiscount,
      discount,
      amount,
    });
  }

  const totalAmount = Math.max(0, Math.round((subtotal - totalDiscount) * 100) / 100);
  const numCash = parseFloat(cashReceived) || null;
  const cashChange = (paymentMethod === 'CASH' && numCash && numCash >= totalAmount) ? Math.round((numCash - totalAmount) * 100) / 100 : 0;

  statements.unshift(
    env.DB.prepare(`
      INSERT INTO invoices (
        id, invoice_number, cashier_id, subtotal, total_discount, total_amount, payment_method, cash_received, cash_change, status, device_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, datetime('now'), datetime('now'))
    `).bind(invoiceId, invoiceNumber, cashierId || 'WEB', subtotal, totalDiscount, totalAmount, paymentMethod, numCash, cashChange, deviceId || 'WEB')
  );

  await env.DB.batch(statements);

  return jsonResponse({
    success: true,
    invoice: {
      id: invoiceId,
      invoiceNumber,
      cashierId,
      subtotal,
      totalDiscount,
      totalAmount,
      paymentMethod,
      cashReceived: numCash,
      cashChange,
      items: processedItems,
    },
  });
}

async function cancelInvoice(id, request, env) {
  const { reason, cancelledBy } = await request.json();

  const invoice = await env.DB.prepare('SELECT * FROM invoices WHERE id = ?').bind(id).first();
  if (!invoice) return jsonResponse({ success: false, error: 'Invoice not found' }, 404);
  if (invoice.status === 'CANCELLED') return jsonResponse({ success: false, error: 'Invoice is already cancelled' }, 400);

  const items = await env.DB.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').bind(id).all();
  const statements = [];

  statements.push(
    env.DB.prepare(`
      UPDATE invoices SET status = 'CANCELLED', cancelled_by = ?, cancellation_reason = ?, cancelled_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).bind(cancelledBy || null, reason || null, id)
  );

  for (const it of items.results) {
    statements.push(
      env.DB.prepare("UPDATE products SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?").bind(it.quantity, it.product_id)
    );
    statements.push(
      env.DB.prepare(`
        INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
        VALUES (?, ?, 'RETURN', ?, 'INVOICE_CANCEL', ?, 'Invoice Cancelled Restock', ?, datetime('now'))
      `).bind(crypto.randomUUID(), it.product_id, it.quantity, id, cancelledBy || 'WEB')
    );
  }

  await env.DB.batch(statements);
  return jsonResponse({ success: true });
}

// ─── RETURNS HANDLERS ───
async function getReturns(request, env) {
  const result = await env.DB.prepare(`
    SELECT r.*, u.full_name as processed_by_name, i.invoice_number
    FROM sales_returns r
    LEFT JOIN users u ON r.processed_by = u.id
    LEFT JOIN invoices i ON r.original_invoice_id = i.id
    ORDER BY r.created_at DESC LIMIT 100
  `).all();
  return jsonResponse({ success: true, returns: result.results });
}

async function getReturn(id, env) {
  const ret = await env.DB.prepare('SELECT * FROM sales_returns WHERE id = ?').bind(id).first();
  if (!ret) return jsonResponse({ success: false, error: 'Return not found' }, 404);
  const items = await env.DB.prepare('SELECT * FROM sales_return_items WHERE return_id = ?').bind(id).all();
  return jsonResponse({ success: true, return: { ...ret, items: items.results } });
}

async function createReturn(request, env) {
  const { originalInvoiceId, reason, processedBy, items } = await request.json();
  if (!items || items.length === 0) return jsonResponse({ success: false, error: 'At least one return item required.' }, 400);

  const prefixSetting = await env.DB.prepare("SELECT setting_value FROM system_settings WHERE setting_key = 'INVOICE_PREFIX'").first();
  const pre = prefixSetting ? prefixSetting.setting_value : 'INV';
  const lastRet = await env.DB.prepare('SELECT return_number FROM sales_returns ORDER BY created_at DESC LIMIT 1').first();
  let nextNum = 1;
  if (lastRet && lastRet.return_number) {
    const match = lastRet.return_number.match(/(\d+)$/);
    if (match) nextNum = parseInt(match[1], 10) + 1;
  }
  const returnNumber = `RET-${String(nextNum).padStart(6, '0')}`;
  const returnId = crypto.randomUUID();

  const statements = [];
  statements.push(
    env.DB.prepare(`
      INSERT INTO sales_returns (id, return_number, original_invoice_id, reason, processed_by, device_id, created_at)
      VALUES (?, ?, ?, ?, ?, 'WEB', datetime('now'))
    `).bind(returnId, returnNumber, originalInvoiceId, reason || 'Return', processedBy || 'WEB')
  );

  for (const it of items) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO sales_return_items (id, return_id, invoice_item_id, product_id, item_code, item_name, sales_price, quantity, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(crypto.randomUUID(), returnId, it.invoiceItemId, it.productId, it.itemCode, it.itemName, it.salesPrice || 0, it.quantity, it.reason || '')
    );
    statements.push(
      env.DB.prepare("UPDATE products SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?").bind(it.quantity, it.productId)
    );
    statements.push(
      env.DB.prepare(`
        INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
        VALUES (?, ?, 'RETURN', ?, 'RETURN', ?, ?, ?, datetime('now'))
      `).bind(crypto.randomUUID(), it.productId, it.quantity, returnId, reason || 'Sales Return', processedBy || 'WEB')
    );
  }

  await env.DB.batch(statements);
  return jsonResponse({ success: true, returnNumber, id: returnId });
}

// ─── STOCK HANDLERS ───
async function adjustStock(request, env) {
  const { productId, newQuantity, quantity, reason, adjustedBy } = await request.json();
  const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first();
  if (!product) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  const targetQty = (newQuantity !== undefined && newQuantity !== null && newQuantity !== '')
    ? Number(newQuantity)
    : product.quantity + Number(quantity || 0);

  if (Number.isNaN(targetQty) || targetQty < 0) {
    return jsonResponse({ success: false, error: 'Stock cannot be negative.' }, 400);
  }

  const diff = targetQty - product.quantity;
  const statements = [
    env.DB.prepare("UPDATE products SET quantity = ?, updated_at = datetime('now') WHERE id = ?").bind(targetQty, productId),
    env.DB.prepare(`
      INSERT INTO stock_movements (id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at)
      VALUES (?, ?, 'ADJUSTMENT', ?, 'MANUAL', ?, ?, ?, datetime('now'))
    `).bind(crypto.randomUUID(), productId, diff, productId, reason || 'Manual adjustment', adjustedBy || 'WEB'),
  ];

  await env.DB.batch(statements);
  return jsonResponse({ success: true, newQuantity: targetQty });
}

async function getStockMovements(request, env) {
  const url = new URL(request.url);
  const productId = url.searchParams.get('productId');
  let query = `
    SELECT sm.*, p.item_name, p.item_code
    FROM stock_movements sm
    LEFT JOIN products p ON sm.product_id = p.id
  `;
  const params = [];
  if (productId) {
    query += ' WHERE sm.product_id = ?';
    params.push(productId);
  }
  query += ' ORDER BY sm.created_at DESC LIMIT 100';

  const result = params.length > 0
    ? await env.DB.prepare(query).bind(...params).all()
    : await env.DB.prepare(query).all();

  return jsonResponse({ success: true, movements: result.results });
}

// ─── SETTINGS HANDLERS ───
async function getSettings(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key');

  if (key) {
    const setting = await env.DB.prepare('SELECT setting_value FROM system_settings WHERE setting_key = ?').bind(key).first();
    return jsonResponse({ success: true, value: setting ? setting.setting_value : null });
  }

  const all = await env.DB.prepare('SELECT setting_key, setting_value FROM system_settings').all();
  const settings = {};
  for (const s of all.results) {
    settings[s.setting_key] = s.setting_value;
  }
  return jsonResponse({ success: true, settings });
}

async function setSetting(request, env) {
  const { key, value, updatedBy } = await request.json();

  const adminOnlyKeys = [
    'SHOP_NAME',
    'SHOP_ADDRESS',
    'SHOP_PHONE',
    'RECEIPT_FOOTER',
    'INVOICE_PREFIX',
    'RETURN_PREFIX',
    'MAX_USERS',
  ];

  if (adminOnlyKeys.includes(key)) {
    const actor = updatedBy
      ? await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(updatedBy).first()
      : null;
    const role = String(actor?.role || '').toUpperCase().trim();
    if (!['ADMIN', 'SUPER_ADMIN', 'SUPERADMIN'].includes(role)) {
      return jsonResponse({ success: false, error: 'Only Admin can change store settings.' }, 403);
    }
  }

  const id = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO system_settings (id, setting_key, setting_value, updated_at, updated_by)
    VALUES (?, ?, ?, datetime('now'), ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = datetime('now'), updated_by = excluded.updated_by
  `).bind(id, key, String(value), updatedBy || 'WEB').run();
  return jsonResponse({ success: true });
}

// ─── REPORTS HANDLERS ───
async function getDailyReport(request, env) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || slToday();

  const stats = await env.DB.prepare(`
    SELECT
      COUNT(*) as totalInvoices,
      COALESCE(SUM(total_amount), 0) as grossSales,
      COALESCE(SUM(total_discount), 0) as totalDiscount,
      COALESCE(SUM(CASE WHEN payment_method = 'CASH' THEN total_amount ELSE 0 END), 0) as cashSales,
      COALESCE(SUM(CASE WHEN payment_method = 'CARD' THEN total_amount ELSE 0 END), 0) as cardSales
    FROM invoices
    WHERE date(created_at) = date(?) AND status = 'COMPLETED' AND ${SQL_VISIBLE}
  `).bind(date).first();

  return jsonResponse({ success: true, report: stats });
}

async function getMonthlyReport(request, env) {
  const url = new URL(request.url);
  const ym = url.searchParams.get('yearMonth') || slYearMonth();

  const stats = await env.DB.prepare(`
    SELECT
      COUNT(*) as totalInvoices,
      COALESCE(SUM(total_amount), 0) as grossSales,
      COALESCE(SUM(total_discount), 0) as totalDiscount,
      COALESCE(SUM(CASE WHEN payment_method = 'CASH' THEN total_amount ELSE 0 END), 0) as cashSales,
      COALESCE(SUM(CASE WHEN payment_method = 'CARD' THEN total_amount ELSE 0 END), 0) as cardSales
    FROM invoices
    WHERE strftime('%Y-%m', created_at) = ? AND status = 'COMPLETED' AND ${SQL_VISIBLE}
  `).bind(ym).first();

  return jsonResponse({ success: true, report: stats });
}

async function getTopProductsReport(request, env) {
  const result = await env.DB.prepare(`
    SELECT
      ii.product_id,
      ii.item_code,
      ii.item_name,
      SUM(ii.quantity) as totalQuantity,
      SUM(ii.amount) as totalRevenue
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    WHERE i.status = 'COMPLETED' AND ${SQL_VISIBLE_I}
    GROUP BY ii.product_id
    ORDER BY totalRevenue DESC
    LIMIT 10
  `).all();

  return jsonResponse({ success: true, topProducts: result.results });
}

async function getCashierSummaryReport(request, env) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || slToday();

  const result = await env.DB.prepare(`
    SELECT
      u.id as cashier_id,
      u.full_name as cashier_name,
      COUNT(i.id) as invoice_count,
      COALESCE(SUM(i.total_amount), 0) as total_sales
    FROM users u
    LEFT JOIN invoices i ON u.id = i.cashier_id AND date(i.created_at) = date(?) AND i.status = 'COMPLETED' AND ${SQL_VISIBLE_I}
    GROUP BY u.id
    ORDER BY total_sales DESC
  `).bind(date).all();

  return jsonResponse({ success: true, summary: result.results });
}

async function getStockValueReport(env) {
  const result = await env.DB.prepare(`
    SELECT
      COUNT(*) as totalItems,
      COALESCE(SUM(quantity * retail_price), 0) as totalRetailValue,
      COALESCE(SUM(quantity * cost), 0) as totalCostValue
    FROM products
    WHERE is_active = 1
  `).first();

  return jsonResponse({ success: true, ...result });
}

// ─── BATCH SYNC HANDLER (Desktop Offline Terminals) ───
async function handleSync(request, env) {
  try {
  const body = await request.json();
  const { deviceId, batch } = body;

  if (!deviceId || !Array.isArray(batch)) {
    return jsonResponse({ success: false, error: 'Invalid sync payload' }, 400);
  }

  // Update device active status
  await env.DB.prepare(`
    INSERT INTO devices (id, device_id, device_name, last_sync_at, is_active, created_at)
    VALUES (?, ?, ?, datetime('now'), 1, datetime('now'))
    ON CONFLICT(device_id) DO UPDATE SET last_sync_at = datetime('now')
  `).bind(crypto.randomUUID(), deviceId, deviceId).run();

  let processedCount = 0;
  const statements = [];

  for (const item of batch) {
    const { entityType, entityId, operation, data } = item;

    // A. SYNC INVOICE
    if (entityType === 'INVOICE') {
      const { invoice, items } = data;
      if (!invoice || !invoice.id) continue;

      // Local bill numbers restart after wipe; cloud may still hold the same
      // invoice_number under a different id. Clear that conflict first so the
      // new invoice row exists before line-items (FK) are inserted.
      if (invoice.invoice_number) {
        statements.push(
          env.DB.prepare(`
            DELETE FROM invoice_items
            WHERE invoice_id IN (
              SELECT id FROM invoices WHERE invoice_number = ? AND id != ?
            )
          `).bind(invoice.invoice_number, invoice.id)
        );
        statements.push(
          env.DB.prepare(
            'DELETE FROM invoices WHERE invoice_number = ? AND id != ?'
          ).bind(invoice.invoice_number, invoice.id)
        );
      }

      const invMethod = ['CASH', 'CARD', 'CREDIT'].includes(String(invoice.payment_method || '').toUpperCase())
        ? String(invoice.payment_method).toUpperCase()
        : 'CASH';
      const invCashAmount =
        invoice.cash_amount != null
          ? Number(invoice.cash_amount)
          : invMethod === 'CREDIT'
            ? 0
            : Number(invoice.total_amount || 0);
      const invCreditAmount =
        invoice.credit_amount != null
          ? Number(invoice.credit_amount)
          : invMethod === 'CREDIT'
            ? Number(invoice.total_amount || 0)
            : 0;

      statements.push(
        env.DB.prepare(`
          INSERT INTO invoices (
            id, invoice_number, cashier_id, customer_id, customer_name,
            subtotal, total_discount, total_amount, payment_method,
            cash_received, cash_change, cash_amount, credit_amount,
            status, device_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            invoice_number = excluded.invoice_number,
            cashier_id = excluded.cashier_id,
            customer_id = excluded.customer_id,
            customer_name = excluded.customer_name,
            subtotal = excluded.subtotal,
            total_discount = excluded.total_discount,
            total_amount = excluded.total_amount,
            payment_method = excluded.payment_method,
            cash_received = excluded.cash_received,
            cash_change = excluded.cash_change,
            cash_amount = excluded.cash_amount,
            credit_amount = excluded.credit_amount,
            status = excluded.status,
            device_id = excluded.device_id,
            updated_at = excluded.updated_at
        `).bind(
          invoice.id, invoice.invoice_number, invoice.cashier_id,
          invoice.customer_id || null, invoice.customer_name || null,
          invoice.subtotal, invoice.total_discount, invoice.total_amount, invMethod,
          invoice.cash_received ?? null, invoice.cash_change ?? null,
          invCashAmount, invCreditAmount,
          invoice.status || 'COMPLETED',
          deviceId, invoice.created_at || new Date().toISOString(),
          invoice.updated_at || new Date().toISOString()
        )
      );

      if (Array.isArray(items)) {
        for (const it of items) {
          if (!it?.id) continue;
          statements.push(
            env.DB.prepare(`
              INSERT INTO invoice_items (
                id, invoice_id, product_id, item_code, item_name, unit_price, quantity,
                unit_discount, discount, amount, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                invoice_id = excluded.invoice_id,
                product_id = excluded.product_id,
                item_code = excluded.item_code,
                item_name = excluded.item_name,
                unit_price = excluded.unit_price,
                quantity = excluded.quantity,
                unit_discount = excluded.unit_discount,
                discount = excluded.discount,
                amount = excluded.amount
            `).bind(
              it.id, invoice.id, it.product_id, it.item_code, it.item_name,
              it.unit_price, it.quantity, it.unit_discount ?? 0, it.discount ?? 0,
              it.amount, it.created_at || new Date().toISOString()
            )
          );

          // Only adjust stock when product exists in cloud catalog
          if (it.product_id && it.quantity != null) {
            statements.push(
              env.DB.prepare(
                "UPDATE products SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?"
              ).bind(it.quantity, it.product_id)
            );
          }
        }
      }
      processedCount++;
    }

    // B. SYNC SALES RETURN
    if (entityType === 'SALES_RETURN') {
      const { return: ret, items } = data;
      if (!ret) continue;

      statements.push(
        env.DB.prepare(`
          INSERT OR IGNORE INTO sales_returns (
            id, return_number, original_invoice_id, reason, processed_by, device_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).bind(
          ret.id, ret.return_number, ret.original_invoice_id,
          ret.reason, ret.processed_by, deviceId, ret.created_at
        )
      );

      if (Array.isArray(items)) {
        for (const it of items) {
          statements.push(
            env.DB.prepare(`
              INSERT OR IGNORE INTO sales_return_items (
                id, return_id, invoice_item_id, product_id, item_code, item_name,
                sales_price, quantity, reason, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              it.id, ret.id, it.invoice_item_id, it.product_id, it.item_code, it.item_name,
              it.sales_price, it.quantity, it.reason, it.created_at
            )
          );

          statements.push(
            env.DB.prepare(
              "UPDATE products SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?"
            ).bind(it.quantity, it.product_id)
          );
        }
      }
      processedCount++;
    }

    // C. SYNC STOCK MOVEMENT
    if (entityType === 'STOCK_MOVEMENT') {
      const movement = data;
      if (movement) {
        statements.push(
          env.DB.prepare(`
            INSERT OR IGNORE INTO stock_movements (
              id, product_id, movement_type, quantity, reference_type, reference_id, reason, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            movement.id, movement.product_id, movement.movement_type, movement.quantity,
            movement.reference_type, movement.reference_id, movement.reason, movement.created_by, movement.created_at
          )
        );
        if (movement.product_id) {
          if (movement.absoluteQuantity != null) {
            statements.push(
              env.DB.prepare(
                "UPDATE products SET quantity = ?, updated_at = datetime('now') WHERE id = ?"
              ).bind(Number(movement.absoluteQuantity), movement.product_id)
            );
          } else if (movement.quantity != null) {
            statements.push(
              env.DB.prepare(
                "UPDATE products SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?"
              ).bind(movement.quantity, movement.product_id)
            );
          }
        }
      }
      processedCount++;
    }

    // D. SYNC PRODUCT CATALOG
    if (entityType === 'PRODUCT' && data) {
      await ensureProductGroupColumn(env);
      const p = data.product || data;
      if (p && p.id) {
        const prior = await env.DB.prepare('SELECT item_code FROM products WHERE id = ?')
          .bind(p.id)
          .first();
        const newCode = String(p.item_code || '').trim();
        const oldCode = prior ? String(prior.item_code || '').trim() : '';
        const codeChanged = !!prior && !!newCode && newCode !== oldCode;

        statements.push(
          env.DB.prepare(`
            INSERT INTO products (
              id, item_code, item_name, group_number, unit,
              quantity, minimum_quantity, cost, retail_price, retail_discount, wholesale_price,
              is_active, created_at, updated_at, version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              item_code = excluded.item_code,
              item_name = excluded.item_name,
              group_number = excluded.group_number,
              unit = excluded.unit,
              quantity = excluded.quantity,
              minimum_quantity = excluded.minimum_quantity,
              cost = excluded.cost,
              retail_price = excluded.retail_price,
              retail_discount = excluded.retail_discount,
              wholesale_price = excluded.wholesale_price,
              is_active = excluded.is_active,
              updated_at = excluded.updated_at,
              version = excluded.version
          `).bind(
            p.id, p.item_code, p.item_name, String(p.group_number ?? '').trim(), p.unit || 'PCS', p.quantity || 0, p.minimum_quantity || 0, p.cost || 0,
            p.retail_price || 0, p.retail_discount || 0, p.wholesale_price || 0,
            p.is_active != null ? p.is_active : 1,
            p.created_at || new Date().toISOString(),
            p.updated_at || new Date().toISOString(),
            p.version || 1
          )
        );

        // Keep historical bill/invoice line codes in sync with catalog barcode change
        if (codeChanged) {
          statements.push(
            env.DB.prepare('UPDATE invoice_items SET item_code = ? WHERE product_id = ?').bind(
              newCode,
              p.id
            )
          );
          statements.push(
            env.DB.prepare('UPDATE sales_return_items SET item_code = ? WHERE product_id = ?').bind(
              newCode,
              p.id
            )
          );
        }
      }
      processedCount++;
    }
    // E. SYNC USER ACCOUNT (shares SUPER_ADMIN, ADMIN & CASHIER accounts & bcrypt password hashes across all PCs)
    if (entityType === 'USER' && data) {
      const u = data.user || data;
      if (u && u.id && u.username && u.password_hash) {
        const cleanUsername = String(u.username).trim().toLowerCase();
        const existingById = await env.DB.prepare('SELECT id FROM users WHERE id = ?')
          .bind(u.id)
          .first();
        const existingByName = !existingById
          ? await env.DB.prepare('SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))')
              .bind(cleanUsername)
              .first()
          : null;

        if (existingByName && existingByName.id !== u.id) {
          statements.push(
            env.DB.prepare(`
              UPDATE users SET
                password_hash = ?,
                full_name = ?,
                role = ?,
                is_active = ?,
                updated_at = ?,
                version = CASE WHEN ? > version THEN ? ELSE version + 1 END
              WHERE id = ?
            `).bind(
              u.password_hash,
              u.full_name || cleanUsername,
              normalizeUserRole(u.role || 'CASHIER'),
              u.is_active != null ? (u.is_active ? 1 : 0) : 1,
              u.updated_at || new Date().toISOString(),
              Number(u.version || 1),
              Number(u.version || 1),
              existingByName.id
            )
          );
        } else {
          statements.push(
            env.DB.prepare(`
              INSERT INTO users (
                id, username, password_hash, full_name, role, is_active, created_by, created_at, updated_at, version
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                username = excluded.username,
                password_hash = excluded.password_hash,
                full_name = excluded.full_name,
                role = excluded.role,
                is_active = excluded.is_active,
                updated_at = excluded.updated_at,
                version = CASE WHEN excluded.version > users.version THEN excluded.version ELSE users.version + 1 END
            `).bind(
              u.id,
              cleanUsername,
              u.password_hash,
              u.full_name || cleanUsername,
              normalizeUserRole(u.role || 'CASHIER'),
              u.is_active != null ? (u.is_active ? 1 : 0) : 1,
              u.created_by || null,
              u.created_at || new Date().toISOString(),
              u.updated_at || new Date().toISOString(),
              Number(u.version || 1)
            )
          );
        }
      }
      processedCount++;
    }

    // F. SYNC REGULAR CUSTOMER
    if (entityType === 'CUSTOMER' && data) {
      const c = data.customer || data;
      if (c && c.id && c.name) {
        statements.push(
          env.DB.prepare(`
            INSERT INTO customers (
              id, customer_number, name, phone, address, notes, is_active, created_at, updated_at, version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              customer_number = COALESCE(excluded.customer_number, customers.customer_number),
              name = excluded.name,
              phone = excluded.phone,
              address = excluded.address,
              notes = excluded.notes,
              is_active = excluded.is_active,
              updated_at = excluded.updated_at,
              version = CASE WHEN excluded.version > customers.version THEN excluded.version ELSE customers.version + 1 END
          `).bind(
            String(c.id),
            c.customer_number != null ? Number(c.customer_number) : null,
            String(c.name).trim(),
            String(c.phone || '').trim(),
            String(c.address || '').trim(),
            String(c.notes || '').trim(),
            c.is_active != null ? (c.is_active ? 1 : 0) : 1,
            c.created_at || new Date().toISOString(),
            c.updated_at || new Date().toISOString(),
            Number(c.version || 1)
          )
        );
      }
      processedCount++;
    }

    // G. SYNC CUSTOMER CREDIT REPAYMENT
    if (entityType === 'CUSTOMER_PAYMENT' && data) {
      const p = data.payment || data;
      if (p && p.id && p.customer_id && Number(p.amount) > 0) {
        statements.push(
          env.DB.prepare(`
            INSERT OR IGNORE INTO customer_payments (
              id, customer_id, amount, notes, received_by, device_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(
            String(p.id),
            String(p.customer_id),
            Math.round(Number(p.amount)),
            String(p.notes || '').trim(),
            p.received_by || null,
            p.device_id || deviceId || null,
            p.created_at || new Date().toISOString()
          )
        );
      }
      processedCount++;
    }
  }

  if (statements.length > 0) {
    await env.DB.batch(statements);
  }

  return jsonResponse({
    success: true,
    processed: processedCount,
    syncedAt: new Date().toISOString(),
  });
  } catch (err) {
    console.error('[Sync] handleSync failed:', err);
    return jsonResponse({
      success: false,
      error: err?.message || 'Sync failed',
    }, 500);
  }
}

async function getSyncUsers(env) {
  try {
    const result = await env.DB.prepare(`
      SELECT id, username, password_hash, full_name, role, is_active, created_by, created_at, updated_at, version
      FROM users
      ORDER BY created_at ASC
    `).all();
    return jsonResponse({
      success: true,
      users: (result.results || []).map((u) => ({
        ...u,
        role: normalizeUserRole(u.role || 'CASHIER'),
      })),
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[Sync] getSyncUsers failed:', err);
    return jsonResponse({ success: false, error: err?.message || 'Failed to load sync users' }, 500);
  }
}

// ─── CUSTOMERS & CREDIT LEDGER HANDLERS ───
async function getSyncCustomers(env) {
  try {
    const [custRes, payRes, invRes] = await Promise.all([
      env.DB.prepare('SELECT * FROM customers ORDER BY created_at ASC').all(),
      env.DB.prepare('SELECT * FROM customer_payments ORDER BY created_at ASC').all(),
      env.DB.prepare('SELECT * FROM invoices WHERE customer_id IS NOT NULL ORDER BY created_at ASC').all(),
    ]);
    return jsonResponse({
      success: true,
      customers: custRes.results || [],
      payments: payRes.results || [],
      invoices: invRes.results || [],
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[Sync] getSyncCustomers failed:', err);
    return jsonResponse({ success: false, error: err?.message || 'Failed to load customers sync' }, 500);
  }
}

async function getCustomers(request, env) {
  try {
    const url = new URL(request.url);
    const includeInactive = url.searchParams.get('includeInactive') === '1';
    const search = (url.searchParams.get('search') || '').trim().toLowerCase();

    const conditions = [];
    const params = [];
    if (!includeInactive) conditions.push('c.is_active = 1');
    if (search) {
      const like = `%${search}%`;
      conditions.push('(CAST(c.customer_number AS TEXT) = ? OR LOWER(c.name) LIKE ? OR LOWER(c.phone) LIKE ?)');
      params.push(search, like, like);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await env.DB.prepare(`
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
    `).bind(...params).all();

    const customers = (result.results || []).map((r) => {
      const totalBillCash = Math.round(Number(r.total_bill_cash) || 0);
      const totalCreditBilled = Math.round(Number(r.total_credit_billed) || 0);
      const totalRepaid = Math.round(Number(r.total_repaid) || 0);
      return {
        ...r,
        bill_count: Number(r.bill_count) || 0,
        total_bill_amount: Math.round(Number(r.total_bill_amount) || 0),
        total_bill_cash: totalBillCash,
        total_cash: totalBillCash + totalRepaid,
        total_credit_billed: totalCreditBilled,
        total_repaid: totalRepaid,
        credit_due: Math.max(0, totalCreditBilled - totalRepaid),
      };
    });

    return jsonResponse({ success: true, customers });
  } catch (err) {
    return jsonResponse({ success: false, error: err?.message || 'Failed to load customers' }, 500);
  }
}

async function getCustomerLedger(id, env) {
  try {
    const customer = await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first();
    if (!customer) return jsonResponse({ success: false, error: 'Customer not found' }, 404);

    const [billsRes, payRes] = await Promise.all([
      env.DB.prepare(`
        SELECT i.*, u.full_name AS cashier_name, u.username AS cashier_username
        FROM invoices i
        LEFT JOIN users u ON i.cashier_id = u.id
        WHERE i.customer_id = ?
        ORDER BY i.created_at DESC
      `).bind(id).all(),
      env.DB.prepare(`
        SELECT p.*, u.full_name AS received_by_name, u.username AS received_by_username
        FROM customer_payments p
        LEFT JOIN users u ON p.received_by = u.id
        WHERE p.customer_id = ?
        ORDER BY p.created_at DESC
      `).bind(id).all(),
    ]);

    const bills = (billsRes.results || []).map((b) => ({
      ...b,
      total_amount: Math.round(Number(b.total_amount) || 0),
      cash_amount: Math.round(Number(b.cash_amount ?? (b.payment_method === 'CREDIT' ? 0 : b.total_amount)) || 0),
      credit_amount: Math.round(Number(b.credit_amount ?? (b.payment_method === 'CREDIT' ? b.total_amount : 0)) || 0),
    }));
    const payments = (payRes.results || []).map((p) => ({
      ...p,
      amount: Math.round(Number(p.amount) || 0),
    }));

    const completedBills = bills.filter((b) => b.status === 'COMPLETED');
    const totalBillCash = completedBills.reduce((s, b) => s + b.cash_amount, 0);
    const totalCreditBilled = completedBills.reduce((s, b) => s + b.credit_amount, 0);
    const totalRepaid = payments.reduce((s, p) => s + p.amount, 0);

    return jsonResponse({
      success: true,
      customer: {
        ...customer,
        total_bill_cash: totalBillCash,
        total_cash: totalBillCash + totalRepaid,
        total_credit_billed: totalCreditBilled,
        total_repaid: totalRepaid,
        credit_due: Math.max(0, totalCreditBilled - totalRepaid),
      },
      bills,
      payments,
    });
  } catch (err) {
    return jsonResponse({ success: false, error: err?.message || 'Failed to load customer ledger' }, 500);
  }
}

async function createCustomer(request, env) {
  try {
    const body = await request.json();
    const cleanName = String(body.name || '').trim();
    if (!cleanName) return jsonResponse({ success: false, error: 'Customer name is required' }, 400);
    const id = body.id ? String(body.id).trim() : crypto.randomUUID();
    const cleanPhone = String(body.phone || '').trim();
    const cleanAddress = String(body.address || '').trim();
    const cleanNotes = String(body.notes || '').trim();

    const maxRow = await env.DB.prepare('SELECT COALESCE(MAX(customer_number), 0) AS maxNum FROM customers').first();
    const customerNumber =
      body.customerNumber != null
        ? Number(body.customerNumber)
        : Number(maxRow?.maxNum || 0) + 1;

    await env.DB.prepare(`
      INSERT INTO customers (id, customer_number, name, phone, address, notes, is_active, created_at, updated_at, version)
      VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'), 1)
      ON CONFLICT(id) DO UPDATE SET
        customer_number = COALESCE(excluded.customer_number, customers.customer_number),
        name = excluded.name,
        phone = excluded.phone,
        address = excluded.address,
        notes = excluded.notes,
        updated_at = datetime('now'),
        version = version + 1
    `).bind(id, customerNumber, cleanName, cleanPhone, cleanAddress, cleanNotes).run();

    const customer = await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first();
    return jsonResponse({ success: true, id, customer });
  } catch (err) {
    return jsonResponse({ success: false, error: err?.message || 'Failed to create customer' }, 500);
  }
}

async function updateCustomer(id, request, env) {
  try {
    const body = await request.json();
    const existing = await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first();
    if (!existing) return jsonResponse({ success: false, error: 'Customer not found' }, 404);

    const cleanName = body.name !== undefined ? String(body.name).trim() : existing.name;
    const cleanPhone = body.phone !== undefined ? String(body.phone).trim() : existing.phone;
    const cleanAddress = body.address !== undefined ? String(body.address).trim() : existing.address;
    const cleanNotes = body.notes !== undefined ? String(body.notes).trim() : existing.notes;
    const nextActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : existing.is_active;

    await env.DB.prepare(`
      UPDATE customers
      SET name = ?, phone = ?, address = ?, notes = ?, is_active = ?,
          updated_at = datetime('now'), version = COALESCE(version, 1) + 1
      WHERE id = ?
    `).bind(cleanName, cleanPhone, cleanAddress, cleanNotes, nextActive, id).run();

    const customer = await env.DB.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first();
    return jsonResponse({ success: true, customer });
  } catch (err) {
    return jsonResponse({ success: false, error: err?.message || 'Failed to update customer' }, 500);
  }
}

async function createCustomerPayment(customerId, request, env) {
  try {
    const body = await request.json();
    const amount = Math.round(Number(body.amount) || 0);
    if (amount <= 0) return jsonResponse({ success: false, error: 'Payment amount must be greater than 0' }, 400);
    const id = body.id ? String(body.id).trim() : crypto.randomUUID();
    const notes = String(body.notes || '').trim();

    await env.DB.prepare(`
      INSERT OR IGNORE INTO customer_payments (id, customer_id, amount, notes, received_by, device_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).bind(id, customerId, amount, notes, body.receivedBy || null, body.deviceId || null).run();

    const payment = await env.DB.prepare('SELECT * FROM customer_payments WHERE id = ?').bind(id).first();
    return jsonResponse({ success: true, id, payment });
  } catch (err) {
    return jsonResponse({ success: false, error: err?.message || 'Failed to record payment' }, 500);
  }
}

// ─── LICENSE HANDLERS (Shared Renewal Date across Web & Electron PCs) ───
const LICENSE_INSTALLED_AT_KEY = 'LICENSE_INSTALLED_AT';
const LICENSE_EXPIRES_AT_KEY = 'LICENSE_EXPIRES_AT';
const LICENSE_PERIOD_DAYS = 365;
const LICENSE_WARNING_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

async function upsertSystemSettingD1(env, key, value, updatedBy = null) {
  const existing = await env.DB.prepare(
    'SELECT id FROM system_settings WHERE setting_key = ?'
  ).bind(key).first();
  if (existing) {
    await env.DB.prepare(
      "UPDATE system_settings SET setting_value = ?, updated_at = datetime('now'), updated_by = COALESCE(?, updated_by) WHERE setting_key = ?"
    ).bind(String(value), updatedBy, key).run();
  } else {
    await env.DB.prepare(
      "INSERT INTO system_settings (id, setting_key, setting_value, updated_at, updated_by) VALUES (?, ?, ?, datetime('now'), ?)"
    ).bind(crypto.randomUUID(), key, String(value), updatedBy).run();
  }
}

async function computeLicenseStatus(env) {
  const rows = await env.DB.prepare(
    "SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ('LICENSE_INSTALLED_AT', 'LICENSE_EXPIRES_AT')"
  ).all();
  const map = {};
  for (const r of rows.results || []) {
    map[r.setting_key] = r.setting_value;
  }

  let installedAt = map[LICENSE_INSTALLED_AT_KEY];
  if (!installedAt) {
    installedAt = new Date().toISOString();
    await upsertSystemSettingD1(env, LICENSE_INSTALLED_AT_KEY, installedAt);
  }

  let expiresAt = map[LICENSE_EXPIRES_AT_KEY];
  if (!expiresAt) {
    const start = new Date(installedAt);
    const baseMs = Number.isNaN(start.getTime()) ? Date.now() : start.getTime();
    expiresAt = new Date(baseMs + LICENSE_PERIOD_DAYS * MS_PER_DAY).toISOString();
    await upsertSystemSettingD1(env, LICENSE_EXPIRES_AT_KEY, expiresAt);
  }

  const expMs = new Date(expiresAt).getTime();
  const now = Date.now();
  if (Number.isNaN(expMs)) {
    return {
      success: true,
      installedAt,
      expiresAt,
      daysRemaining: 0,
      expired: true,
      warning: false,
      periodDays: LICENSE_PERIOD_DAYS,
      warningDays: LICENSE_WARNING_DAYS,
    };
  }

  const expired = now >= expMs;
  const daysRemaining = expired ? 0 : Math.max(0, Math.ceil((expMs - now) / MS_PER_DAY));
  return {
    success: true,
    installedAt,
    expiresAt,
    daysRemaining,
    expired,
    warning: !expired && daysRemaining <= LICENSE_WARNING_DAYS,
    periodDays: LICENSE_PERIOD_DAYS,
    warningDays: LICENSE_WARNING_DAYS,
  };
}

async function getLicenseStatus(env) {
  try {
    const status = await computeLicenseStatus(env);
    return jsonResponse(status);
  } catch (err) {
    console.error('[License] getLicenseStatus failed:', err);
    return jsonResponse({ success: false, error: err?.message || 'Failed to load license status' }, 500);
  }
}

async function renewLicense(request, env) {
  try {
    const body = await request.json().catch(() => ({}));
    const { updatedBy, updatedByUsername, expiresAt } = body;

    let actor = updatedBy
      ? await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(updatedBy).first()
      : null;
    if (!actor && updatedByUsername) {
      actor = await env.DB.prepare('SELECT id, role FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))')
        .bind(String(updatedByUsername).trim())
        .first();
    }
    const role = normalizeUserRole(actor?.role);
    if (role !== 'SUPER_ADMIN' && role !== 'SUPERADMIN') {
      return jsonResponse({ success: false, error: 'Only Super Admin can change the renewal date.' }, 403);
    }

    await computeLicenseStatus(env);

    let nextIso;
    if (expiresAt && String(expiresAt).trim()) {
      const raw = String(expiresAt).trim();
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? new Date(`${raw}T23:59:59.999+05:30`)
        : new Date(raw);
      if (Number.isNaN(parsed.getTime())) {
        return jsonResponse({ success: false, error: 'Invalid renewal date.' }, 400);
      }
      nextIso = parsed.toISOString();
    } else {
      nextIso = new Date(Date.now() + LICENSE_PERIOD_DAYS * MS_PER_DAY).toISOString();
    }

    await upsertSystemSettingD1(env, LICENSE_EXPIRES_AT_KEY, nextIso, actor.id);
    const status = await computeLicenseStatus(env);
    return jsonResponse(status);
  } catch (err) {
    console.error('[License] renewLicense failed:', err);
    return jsonResponse({ success: false, error: err?.message || 'Failed to update renewal date' }, 500);
  }
}

// ─── APPROVALS HANDLERS (Wholesale Mode & Overrides) ───
async function ensureApprovalTable(env) {
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        request_type TEXT NOT NULL DEFAULT 'WHOLESALE_MODE',
        cashier_id TEXT,
        cashier_name TEXT,
        device_id TEXT,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING',
        approved_by TEXT,
        approved_by_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `).run();
  } catch {}
}

async function createApprovalRequest(request, env) {
  try {
    await ensureApprovalTable(env);
    const body = await request.json().catch(() => ({}));
    const id = body.id || crypto.randomUUID();
    const { requestType = 'WHOLESALE_MODE', cashierId, cashierName, deviceId, details = '' } = body;

    await env.DB.prepare(`
      INSERT OR REPLACE INTO approval_requests (
        id, request_type, cashier_id, cashier_name, device_id, details, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', datetime('now'), datetime('now'))
    `).bind(id, requestType, cashierId || null, cashierName || 'Cashier', deviceId || 'WEB', details).run();

    return jsonResponse({ success: true, requestId: id });
  } catch (err) {
    console.error('[createApprovalRequest error]', err);
    return jsonResponse({ success: false, error: err.message, stack: err.stack }, 500);
  }
}

async function getPendingApprovals(request, env) {
  await ensureApprovalTable(env);
  const result = await env.DB.prepare(`
    SELECT * FROM approval_requests
    WHERE status = 'PENDING'
    ORDER BY created_at DESC
    LIMIT 20
  `).all();

  return jsonResponse({ success: true, requests: result.results || [] });
}

async function getApprovalRequest(id, env) {
  await ensureApprovalTable(env);
  const req = await env.DB.prepare('SELECT * FROM approval_requests WHERE id = ?').bind(id).first();
  if (!req) return jsonResponse({ success: false, error: 'Request not found' }, 404);
  return jsonResponse({ success: true, request: req });
}

async function respondApprovalRequest(id, request, env) {
  await ensureApprovalTable(env);
  const body = await request.json();
  const { status, approvedBy, approvedByName, requestType = 'WHOLESALE_BILL', cashierId = null, cashierName = 'Cashier', details = '' } = body;

  if (!['APPROVED', 'REJECTED'].includes(status)) {
    return jsonResponse({ success: false, error: 'Invalid status' }, 400);
  }

  const result = await env.DB.prepare(`
    UPDATE approval_requests
    SET status = ?, approved_by = ?, approved_by_name = ?, updated_at = datetime('now')
    WHERE id = ?
  `).bind(status, approvedBy || null, approvedByName || null, id).run();

  if (result.meta?.changes === 0) {
    await env.DB.prepare(`
      INSERT OR REPLACE INTO approval_requests (
        id, request_type, cashier_id, cashier_name, device_id, details, status, approved_by, approved_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'REMOTE', ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).bind(id, requestType, cashierId, cashierName, details, status, approvedBy || null, approvedByName || null).run();
  }

  return jsonResponse({ success: true, status });
}

async function verifyAdminApproval(request, env) {
  const { username, password } = await request.json();
  if (!username || !password) {
    return jsonResponse({ success: false, error: 'Username and password required' }, 400);
  }

  const user = await env.DB.prepare(`
    SELECT * FROM users WHERE LOWER(username) = LOWER(?) AND is_active = 1
  `).bind(username.trim()).first();

  if (!user) {
    return jsonResponse({ success: false, error: 'User not found or inactive' }, 401);
  }

  const role = (user.role || '').toUpperCase();
  if (role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
    return jsonResponse({ success: false, error: 'Only Admin or Super Admin can approve wholesale mode' }, 403);
  }

  const isValid = bcrypt.compareSync(password, user.password_hash);
  if (!isValid) {
    return jsonResponse({ success: false, error: 'Invalid password' }, 401);
  }

  return jsonResponse({
    success: true,
    approver: {
      id: user.id,
      username: user.username,
      fullName: user.full_name,
      role: user.role,
    }
  });
}

// ─── BILL ITEM DELETIONS ───
async function ensureBillDeletionsTable(env) {
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS bill_item_deletions (
        id TEXT PRIMARY KEY,
        bill_reference TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT NOT NULL,
        item_code TEXT,
        quantity REAL NOT NULL,
        unit TEXT,
        unit_price REAL NOT NULL DEFAULT 0,
        line_amount REAL NOT NULL DEFAULT 0,
        cashier_id TEXT,
        cashier_name TEXT,
        device_id TEXT,
        message TEXT NOT NULL,
        seen_by_admin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `).run();
  } catch {}
}

async function createBillItemDeletion(request, env) {
  try {
    await ensureBillDeletionsTable(env);
    const body = await request.json().catch(() => ({}));
    const id = body.id || crypto.randomUUID();
    const {
      billReference,
      productId,
      productName,
      itemCode,
      quantity,
      unit,
      unitPrice,
      lineAmount,
      cashierId,
      cashierName,
      deviceId,
      message,
    } = body;

    if (!billReference || !productName || !message) {
      return jsonResponse({ success: false, error: 'Missing required fields' }, 400);
    }

    await env.DB.prepare(`
      INSERT INTO bill_item_deletions (
        id, bill_reference, product_id, product_name, item_code,
        quantity, unit, unit_price, line_amount,
        cashier_id, cashier_name, device_id, message,
        seen_by_admin, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))
    `).bind(
      id,
      billReference,
      productId || null,
      productName,
      itemCode || null,
      quantity ?? 0,
      unit || 'PCS',
      unitPrice ?? 0,
      lineAmount ?? 0,
      cashierId || null,
      cashierName || 'Cashier',
      deviceId || 'WEB',
      message
    ).run();

    return jsonResponse({ success: true, id });
  } catch (err) {
    console.error('[createBillItemDeletion error]', err);
    return jsonResponse({ success: false, error: err.message }, 500);
  }
}

async function listBillItemDeletions(request, env) {
  await ensureBillDeletionsTable(env);
  const url = new URL(request.url);
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10), 500);
  const billReference = url.searchParams.get('billReference');
  const cashierId = url.searchParams.get('cashierId');
  const unseenOnly = url.searchParams.get('unseenByAdminOnly') === '1';

  const conditions = [];
  const binds = [];
  if (billReference) {
    conditions.push('bill_reference = ?');
    binds.push(billReference);
  }
  if (cashierId) {
    conditions.push('cashier_id = ?');
    binds.push(cashierId);
  }
  if (unseenOnly) {
    conditions.push('seen_by_admin = 0');
  }

  let query = 'SELECT * FROM bill_item_deletions';
  if (conditions.length > 0) {
    query += ' WHERE ' + conditions.join(' AND ');
  }
  query += ' ORDER BY created_at DESC LIMIT ?';
  binds.push(limit);

  const result = await env.DB.prepare(query).bind(...binds).all();
  return jsonResponse({ success: true, deletions: result.results || [] });
}

async function markBillDeletionsAdminSeen(request, env) {
  await ensureBillDeletionsTable(env);
  const body = await request.json().catch(() => ({}));
  const ids = Array.isArray(body.ids) ? body.ids : [];

  if (ids.length === 0) {
    await env.DB.prepare(`
      UPDATE bill_item_deletions SET seen_by_admin = 1 WHERE seen_by_admin = 0
    `).run();
    return jsonResponse({ success: true });
  }

  for (const id of ids) {
    await env.DB.prepare(`
      UPDATE bill_item_deletions SET seen_by_admin = 1 WHERE id = ?
    `).bind(id).run();
  }
  return jsonResponse({ success: true });
}

async function countUnseenBillDeletions(env) {
  await ensureBillDeletionsTable(env);
  const row = await env.DB.prepare(`
    SELECT COUNT(*) as count FROM bill_item_deletions WHERE seen_by_admin = 0
  `).first();
  return jsonResponse({ success: true, count: row?.count || 0 });
}

// ─── HELPER FUNCTIONS ───
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-ID',
    },
  });
}

function handleCors() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-ID',
    },
  });
}
