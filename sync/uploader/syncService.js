/**
 * Sync Uploader Service
 * Background synchronization runner for the Electron main process.
 * 
 * Flow:
 * 1. Checks internet connectivity to Cloudflare Worker API.
 * 2. Fetches pending transactions from sync_queue.
 * 3. Builds complete transaction payloads (invoices with line items, returns).
 * 4. Dispatches POST /api/sync with device_id and batch payload.
 * 5. Marks successfully synced items as SYNCED in local SQLite.
 */

const { SyncQueueManager } = require('../queue/manager');

class SyncUploaderService {
  constructor(db, options = {}) {
    this.db = db;
    this.queueManager = new SyncQueueManager(db);
    this.apiUrl = options.apiUrl || process.env.CLOUD_API_URL || '';
    this.deviceId = options.deviceId || 'POS-DEFAULT';
    this.syncIntervalMs = options.syncIntervalMs || 5000;
    this.timer = null;
    this.immediateTimer = null;
    this.isRunning = false;
    this.rerunRequested = false;
    this.isPulling = false;
    this.isPullingUsers = false;
    this.isPullingCustomers = false;
    this.lastCatalogPullAt = null;
  }

  getApiUrl() {
    try {
      const dbUrl = this.db.prepare("SELECT setting_value FROM system_settings WHERE setting_key = 'CLOUD_API_URL'").get()?.setting_value;
      if (dbUrl && dbUrl.trim()) return dbUrl.trim().replace(/\/+$/, '');
    } catch {}
    const envUrl = process.env.CLOUD_API_URL || this.apiUrl || '';
    return envUrl.trim().replace(/\/+$/, '');
  }

  /**
   * Start periodic background sync worker
   */
  start() {
    if (this.timer) return;
    this.queueManager.resetStuckSyncing();
    console.log(`[Sync] Background sync service started (Push: ${this.syncIntervalMs / 1000}s, Incremental Pull: ${(this.syncIntervalMs * 2) / 1000}s)`);
    // Run immediately, then on fast interval
    this.pullUsers();
    this.pullCustomers();
    this.pullCatalog({ forceFull: true });
    this.runSyncCycle();
    this.timer = setInterval(() => {
      this.syncCounter = (this.syncCounter || 0) + 1;
      // Incremental catalog pull every 10s; full reconciliation every 5 min
      if (this.syncCounter % 60 === 0) {
        this.pullCatalog({ forceFull: true });
      } else if (this.syncCounter % 2 === 0) {
        this.pullCatalog();
      }
      // Pull shared user accounts, customers & credit balances every 15s
      if (this.syncCounter % 3 === 0) {
        this.pullUsers();
        this.pullCustomers();
      }
      this.runSyncCycle();
    }, this.syncIntervalMs);
  }

  /**
   * Pull regular customers, credit repayments, and customer-linked invoices from Cloudflare D1
   * so all PCs share identical customer names and credit balances offline & online.
   */
  async pullCustomers() {
    if (this.isPullingCustomers) return;
    this.isPullingCustomers = true;
    try {
      const targetUrl = this.getApiUrl();
      if (!targetUrl) return;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(`${targetUrl}/api/sync/customers`, { signal: controller.signal });
      clearTimeout(timeout);

      if (!res.ok) return;
      const json = await res.json();
      if (!json.success) return;

      const customerList = Array.isArray(json.customers) ? json.customers : [];
      const paymentList = Array.isArray(json.payments) ? json.payments : [];
      const creditInvoices = Array.isArray(json.invoices) ? json.invoices : [];

      const findCustomer = this.db.prepare('SELECT id, updated_at, version FROM customers WHERE id = ?');
      const hasPendingCustomer = this.db.prepare(
        "SELECT 1 FROM sync_queue WHERE entity_type = 'CUSTOMER' AND entity_id = ? AND status IN ('PENDING', 'SYNCING', 'FAILED') LIMIT 1"
      );
      const upsertCustomer = this.db.prepare(`
        INSERT INTO customers (id, customer_number, name, phone, address, notes, is_active, created_at, updated_at, version)
        VALUES (@id, @customer_number, @name, @phone, @address, @notes, @is_active, @created_at, @updated_at, @version)
        ON CONFLICT(id) DO UPDATE SET
          customer_number = COALESCE(excluded.customer_number, customers.customer_number),
          name = excluded.name,
          phone = excluded.phone,
          address = excluded.address,
          notes = excluded.notes,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at,
          version = CASE WHEN excluded.version > customers.version THEN excluded.version ELSE customers.version END
      `);
      const upsertPayment = this.db.prepare(`
        INSERT OR IGNORE INTO customer_payments (
          id, customer_id, amount, notes, received_by, device_id, sync_status, created_at
        ) VALUES (
          @id, @customer_id, @amount, @notes, @received_by, @device_id, 'SYNCED', @created_at
        )
      `);
      const findUser = this.db.prepare('SELECT id FROM users WHERE id = ?');
      const fallbackUser = this.db.prepare('SELECT id FROM users ORDER BY created_at ASC LIMIT 1').get();
      const upsertCustomerInvoice = this.db.prepare(`
        INSERT INTO invoices (
          id, invoice_number, cashier_id, customer_id, customer_name,
          subtotal, total_discount, total_amount, payment_method,
          cash_received, cash_change, cash_amount, credit_amount,
          status, device_id, sync_status, created_at, updated_at
        ) VALUES (
          @id, @invoice_number, @cashier_id, @customer_id, @customer_name,
          @subtotal, @total_discount, @total_amount, @payment_method,
          @cash_received, @cash_change, @cash_amount, @credit_amount,
          @status, @device_id, 'SYNCED', @created_at, @updated_at
        )
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          customer_name = excluded.customer_name,
          cash_amount = excluded.cash_amount,
          credit_amount = excluded.credit_amount,
          status = excluded.status,
          updated_at = excluded.updated_at
      `);

      const runTx = this.db.transaction(() => {
        for (const c of customerList) {
          if (!c?.id || !c?.name) continue;
          const existing = findCustomer.get(c.id);
          if (existing && hasPendingCustomer.get(existing.id)) continue;
          upsertCustomer.run({
            id: String(c.id),
            customer_number: c.customer_number != null ? Number(c.customer_number) : null,
            name: String(c.name).trim(),
            phone: String(c.phone || '').trim(),
            address: String(c.address || '').trim(),
            notes: String(c.notes || '').trim(),
            is_active: c.is_active != null ? (c.is_active ? 1 : 0) : 1,
            created_at: c.created_at || new Date().toISOString(),
            updated_at: c.updated_at || new Date().toISOString(),
            version: Number(c.version || 1),
          });
        }

        for (const inv of creditInvoices) {
          if (!inv?.id || !inv?.invoice_number || !inv?.customer_id) continue;
          const validCashier =
            (inv.cashier_id && findUser.get(inv.cashier_id)?.id) || fallbackUser?.id;
          if (!validCashier) continue;
          try {
            upsertCustomerInvoice.run({
              id: String(inv.id),
              invoice_number: String(inv.invoice_number),
              cashier_id: validCashier,
              customer_id: String(inv.customer_id),
              customer_name: inv.customer_name || null,
              subtotal: Number(inv.subtotal || 0),
              total_discount: Number(inv.total_discount || 0),
              total_amount: Number(inv.total_amount || 0),
              payment_method: ['CASH', 'CARD', 'CREDIT'].includes(String(inv.payment_method || '').toUpperCase())
                ? String(inv.payment_method).toUpperCase()
                : 'CASH',
              cash_received: inv.cash_received != null ? Number(inv.cash_received) : null,
              cash_change: inv.cash_change != null ? Number(inv.cash_change) : null,
              cash_amount: Number(inv.cash_amount ?? (inv.payment_method === 'CREDIT' ? 0 : inv.total_amount || 0)),
              credit_amount: Number(inv.credit_amount ?? (inv.payment_method === 'CREDIT' ? inv.total_amount || 0 : 0)),
              status: inv.status === 'CANCELLED' ? 'CANCELLED' : 'COMPLETED',
              device_id: inv.device_id || null,
              created_at: inv.created_at || new Date().toISOString(),
              updated_at: inv.updated_at || new Date().toISOString(),
            });
          } catch {}
        }

        for (const p of paymentList) {
          if (!p?.id || !p?.customer_id) continue;
          if (!findCustomer.get(p.customer_id)) continue;
          const validReceiver = p.received_by && findUser.get(p.received_by) ? p.received_by : null;
          upsertPayment.run({
            id: String(p.id),
            customer_id: String(p.customer_id),
            amount: Math.round(Number(p.amount || 0)),
            notes: String(p.notes || '').trim(),
            received_by: validReceiver,
            device_id: p.device_id || null,
            created_at: p.created_at || new Date().toISOString(),
          });
        }
      });

      runTx();
    } catch (err) {
      const msg = err?.message || String(err);
      if (!/abort|network|fetch|ENOTFOUND|ECONN|unreachable|Failed to fetch/i.test(msg)) {
        console.warn('[Sync] Customers pull warning:', msg);
      }
    } finally {
      this.isPullingCustomers = false;
    }
  }

  /**
   * Pull user accounts (with bcrypt password hashes) from central cloud D1
   * so all PCs connected to the same Cloudflare Worker share identical logins
   * and work seamlessly offline.
   */
  async pullUsers() {
    if (this.isPullingUsers) return;
    this.isPullingUsers = true;
    try {
      const targetUrl = this.getApiUrl();
      if (!targetUrl) return;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(`${targetUrl}/api/sync/users`, { signal: controller.signal });
      clearTimeout(timeout);

      if (!res.ok) return;
      const json = await res.json();
      const userList = Array.isArray(json.users) ? json.users : [];
      if (!json.success) return;

      const findById = this.db.prepare('SELECT id, username, role, updated_at, version FROM users WHERE id = ?');
      const findByName = this.db.prepare(
        'SELECT id, username, role, updated_at, version FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) LIMIT 1'
      );
      const updateById = this.db.prepare(`
        UPDATE users SET
          username = @username,
          password_hash = @password_hash,
          full_name = @full_name,
          role = @role,
          is_active = @is_active,
          updated_at = @updated_at,
          version = @version
        WHERE id = @id
      `);
      const insertUser = this.db.prepare(`
        INSERT INTO users (
          id, username, password_hash, full_name, role, is_active, created_by, created_at, updated_at, version
        ) VALUES (
          @id, @username, @password_hash, @full_name, @role, @is_active, @created_by, @created_at, @updated_at, @version
        )
      `);

      // Check if local DB has any pending USER syncs we shouldn't overwrite with stale cloud data
      const hasPendingUser = this.db.prepare(
        "SELECT 1 FROM sync_queue WHERE entity_type = 'USER' AND entity_id = ? AND status IN ('PENDING', 'SYNCING', 'FAILED') LIMIT 1"
      );

      let syncedCount = 0;
      const cloudUsernames = new Set();
      const runTx = this.db.transaction(() => {
        for (const u of userList) {
          if (!u?.id || !u?.username || !u?.password_hash) continue;
          const cleanRole = String(u.role || 'CASHIER').toUpperCase().trim();
          const cleanUsername = String(u.username).trim().toLowerCase();
          cloudUsernames.add(cleanUsername);
          const row = {
            id: String(u.id),
            username: cleanUsername,
            password_hash: String(u.password_hash),
            full_name: String(u.full_name || cleanUsername),
            role: cleanRole,
            is_active: u.is_active != null ? (u.is_active ? 1 : 0) : 1,
            created_by: u.created_by || null,
            created_at: u.created_at || new Date().toISOString(),
            updated_at: u.updated_at || new Date().toISOString(),
            version: Number(u.version || 1),
          };

          const localById = findById.get(row.id);
          const localByName = !localById ? findByName.get(row.username) : null;
          const existing = localById || localByName;

          if (existing) {
            // Only preserve local user if this PC has an unsynced local USER edit queued;
            // otherwise cloud D1 is authoritative
            if (hasPendingUser.get(existing.id)) continue;
            updateById.run({ ...row, id: existing.id });
            syncedCount += 1;
          } else {
            // Avoid FK failure when created_by references another PC's local UUID
            const validCreator = row.created_by && findById.get(row.created_by) ? row.created_by : null;
            insertUser.run({ ...row, created_by: validCreator });
            syncedCount += 1;
          }
        }
      });

      runTx();

      // Ensure all local accounts (SUPER_ADMIN, ADMIN, CASHIER — including default seeded accounts)
      // are pushed to Cloudflare D1 if missing there
      const localAllUsers = this.db
        .prepare("SELECT id, username FROM users WHERE UPPER(TRIM(role)) IN ('SUPER_ADMIN', 'ADMIN', 'CASHIER')")
        .all();
      let queuedMissing = 0;
      for (const lu of localAllUsers) {
        const uname = String(lu.username || '').trim().toLowerCase();
        if (!uname || cloudUsernames.has(uname)) continue;
        if (hasPendingUser.get(lu.id)) continue;
        try {
          const { v4: uuidv4 } = require('uuid');
          this.db.prepare(
            `INSERT INTO sync_queue (id, entity_type, entity_id, operation, payload, status, created_at)
             VALUES (?, 'USER', ?, 'CREATE', ?, 'PENDING', datetime('now'))`
          ).run(uuidv4(), lu.id, JSON.stringify({ userId: lu.id }));
          queuedMissing += 1;
        } catch {}
      }
      if (queuedMissing > 0) {
        this.scheduleImmediateSync();
      }
      if (syncedCount > 0) {
        console.log(`[Sync] Users pull complete: ${syncedCount} account(s) synced`);
      }
    } catch (err) {
      const msg = err?.message || String(err);
      if (!/abort|network|fetch|ENOTFOUND|ECONN|unreachable|Failed to fetch/i.test(msg)) {
        console.warn('[Sync] Users pull warning:', msg);
      }
    } finally {
      this.isPullingUsers = false;
    }
  }

  /**
   * Trigger a near-instant upload after a local write (debounced 150ms)
   */
  scheduleImmediateSync() {
    if (this.isRunning) {
      this.rerunRequested = true;
      return;
    }
    if (this.immediateTimer) return;
    this.immediateTimer = setTimeout(() => {
      this.immediateTimer = null;
      this.runSyncCycle().catch((err) => {
        console.warn('[Sync] Immediate sync trigger error:', err?.message || err);
      });
    }, 150);
  }

  /**
   * Pull products from central cloud database to keep catalog synced.
   * Uses incremental ?since= after the first full pull so multi-computer updates
   * arrive within seconds with minimal bandwidth.
   */
  async pullCatalog({ forceFull = false } = {}) {
    if (this.isPulling) return;
    this.isPulling = true;
    try {
      const targetUrl = this.getApiUrl();
      if (!targetUrl) {
        console.log('[Sync] Cloud catalog pull skipped (CLOUD_API_URL not configured)');
        return;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);

      let fetchUrl = `${targetUrl}/api/products`;
      if (!forceFull && this.lastCatalogPullAt) {
        // 5-second overlap prevents missing rows due to slight timestamp differences
        const sinceDate = new Date(this.lastCatalogPullAt.getTime() - 5000);
        const sinceSql = sinceDate.toISOString().replace('T', ' ').slice(0, 19);
        fetchUrl += `?since=${encodeURIComponent(sinceSql)}`;
      }

      const prodRes = await fetch(fetchUrl, { signal: controller.signal });
      clearTimeout(timeout);

      if (!prodRes.ok) {
        console.log(`[Sync] Cloud catalog pull skipped (HTTP ${prodRes.status})`);
        return;
      }

      const prodJson = await prodRes.json();
      const serverNow = prodJson.serverTime ? new Date(prodJson.serverTime) : new Date();
      if (!Number.isNaN(serverNow.getTime())) {
        this.lastCatalogPullAt = serverNow;
      }

      const prodList = prodJson.products || prodJson.data || [];
      if (!prodJson.success || !Array.isArray(prodList) || prodList.length === 0) {
        return;
      }

      // Never overwrite a newer local edit (e.g. barcode rename) with stale cloud data.
      // item_code only follows cloud when cloud row is same-or-newer by updated_at/version.
      const upsertById = this.db.prepare(`
        INSERT INTO products (
          id, item_code, item_name, group_number, unit,
          quantity, minimum_quantity, cost, retail_price, retail_discount,
          wholesale_price, wholesale_discount, is_active, created_at, updated_at, version
        ) VALUES (
          @id, @item_code, @item_name, @group_number, @unit,
          @quantity, @minimum_quantity, @cost, @retail_price, @retail_discount,
          @wholesale_price, @wholesale_discount, @is_active, @created_at, @updated_at, @version
        )
        ON CONFLICT(id) DO UPDATE SET
          item_code = CASE
            WHEN datetime(excluded.updated_at) > datetime(products.updated_at)
              OR (
                datetime(excluded.updated_at) = datetime(products.updated_at)
                AND CAST(excluded.version AS INTEGER) > CAST(products.version AS INTEGER)
              )
            THEN excluded.item_code
            ELSE products.item_code
          END,
          item_name = CASE
            WHEN datetime(excluded.updated_at) > datetime(products.updated_at)
              OR (
                datetime(excluded.updated_at) = datetime(products.updated_at)
                AND CAST(excluded.version AS INTEGER) >= CAST(products.version AS INTEGER)
              )
            THEN excluded.item_name
            ELSE products.item_name
          END,
          group_number = CASE
            WHEN excluded.group_number != '' AND datetime(excluded.updated_at) >= datetime(products.updated_at)
            THEN excluded.group_number ELSE products.group_number END,
          unit = excluded.unit,
          quantity = excluded.quantity,
          minimum_quantity = excluded.minimum_quantity,
          cost = CASE
            WHEN datetime(excluded.updated_at) >= datetime(products.updated_at)
            THEN excluded.cost ELSE products.cost END,
          retail_price = CASE
            WHEN datetime(excluded.updated_at) >= datetime(products.updated_at)
            THEN excluded.retail_price ELSE products.retail_price END,
          retail_discount = CASE
            WHEN datetime(excluded.updated_at) >= datetime(products.updated_at)
            THEN excluded.retail_discount ELSE products.retail_discount END,
          wholesale_price = CASE
            WHEN datetime(excluded.updated_at) >= datetime(products.updated_at)
            THEN excluded.wholesale_price ELSE products.wholesale_price END,
          wholesale_discount = excluded.wholesale_discount,
          is_active = excluded.is_active,
          updated_at = CASE
            WHEN datetime(excluded.updated_at) >= datetime(products.updated_at)
            THEN excluded.updated_at ELSE products.updated_at END,
          version = CASE
            WHEN CAST(excluded.version AS INTEGER) > CAST(products.version AS INTEGER)
            THEN excluded.version ELSE products.version END
      `);

      const findById = this.db.prepare('SELECT id, item_code, updated_at, version FROM products WHERE id = ?');
      const findByCode = this.db.prepare(
        'SELECT id, updated_at, version FROM products WHERE item_code = ? LIMIT 1'
      );
      const updateByCode = this.db.prepare(`
        UPDATE products SET
          item_name = @item_name,
          group_number = CASE WHEN @group_number != '' THEN @group_number ELSE group_number END,
          unit = @unit,
          quantity = @quantity,
          minimum_quantity = @minimum_quantity,
          cost = @cost,
          retail_price = @retail_price,
          retail_discount = @retail_discount,
          wholesale_price = @wholesale_price,
          wholesale_discount = @wholesale_discount,
          is_active = @is_active,
          updated_at = @updated_at,
          version = @version
        WHERE item_code = @item_code
          AND (
            datetime(@updated_at) >= datetime(updated_at)
            OR CAST(@version AS INTEGER) > CAST(version AS INTEGER)
          )
      `);

      const cascadeCode = this.db.prepare(
        'UPDATE invoice_items SET item_code = ? WHERE product_id = ?'
      );
      const cascadeReturnCode = this.db.prepare(
        'UPDATE sales_return_items SET item_code = ? WHERE product_id = ?'
      );

      let upserted = 0;
      let skipped = 0;
      let protectedLocal = 0;

      const runPull = this.db.transaction(() => {
        for (const p of prodList) {
          if (!p?.id || !p?.item_code) {
            skipped += 1;
            continue;
          }

          const row = {
            id: String(p.id),
            item_code: String(p.item_code).trim(),
            item_name: p.item_name || String(p.item_code),
            group_number: p.group_number != null ? String(p.group_number).trim() : '',
            unit: p.unit || 'PCS',
            quantity: p.quantity != null ? Number(p.quantity) : 0,
            minimum_quantity: p.minimum_quantity != null ? Number(p.minimum_quantity) : 0,
            cost: p.cost != null ? Number(p.cost) : 0,
            retail_price: p.retail_price != null ? Number(p.retail_price) : 0,
            retail_discount: p.retail_discount != null ? Number(p.retail_discount) : 0,
            wholesale_price: p.wholesale_price != null ? Number(p.wholesale_price) : 0,
            wholesale_discount: p.wholesale_discount != null ? Number(p.wholesale_discount) : 0,
            is_active: p.is_active != null ? (p.is_active ? 1 : 0) : 1,
            created_at: p.created_at || new Date().toISOString(),
            updated_at: p.updated_at || new Date().toISOString(),
            version: p.version || 1,
          };

          try {
            const localById = findById.get(row.id);
            const localNewer =
              localById &&
              (Date.parse(String(localById.updated_at)) > Date.parse(String(row.updated_at)) ||
                (String(localById.updated_at) === String(row.updated_at) &&
                  Number(localById.version || 0) > Number(row.version || 0)));

            if (localNewer && localById.item_code && localById.item_code !== row.item_code) {
              // Keep local barcode rename; still refresh stock/qty from cloud below via upsert CASE
              protectedLocal += 1;
            }

            const existingCode = findByCode.get(row.item_code);
            // Same item_code under a different cloud id — update in place, do not replace id
            if (existingCode && existingCode.id !== row.id) {
              updateByCode.run(row);
            } else {
              const beforeCode = localById ? String(localById.item_code || '') : '';
              upsertById.run(row);
              const after = findById.get(row.id);
              const afterCode = after ? String(after.item_code || '') : '';
              // If cloud won and barcode changed, rewrite historical bill lines
              if (beforeCode && afterCode && beforeCode !== afterCode) {
                cascadeCode.run(afterCode, row.id);
                cascadeReturnCode.run(afterCode, row.id);
              }
            }
            upserted += 1;
          } catch (rowErr) {
            skipped += 1;
            console.warn(
              `[Sync] Catalog row skipped (${row.item_code}):`,
              rowErr.message
            );
          }
        }
      });

      runPull();
      console.log(
        `[Sync] Catalog pull complete: ${upserted} upserted` +
          (protectedLocal ? `, ${protectedLocal} local barcode(s) preserved` : '') +
          (skipped ? `, ${skipped} skipped` : '') +
          ` (cloud total ${prodList.length})`
      );
    } catch (err) {
      const msg = err?.message || String(err);
      if (/abort|network|fetch|ENOTFOUND|ECONN|unreachable|Failed to fetch/i.test(msg)) {
        console.log('[Sync] Cloud catalog pull skipped (offline or server unreachable):', msg);
      } else {
        console.error('[Sync] Cloud catalog pull failed:', msg);
      }
    } finally {
      this.isPulling = false;
    }
  }

  /**
   * Stop background sync
   */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('[Sync] Background sync service stopped');
    }
    if (this.immediateTimer) {
      clearTimeout(this.immediateTimer);
      this.immediateTimer = null;
    }
  }

  /**
   * Run a sync cycle (drains queued batches immediately)
   */
  async runSyncCycle() {
    if (this.isRunning) {
      this.rerunRequested = true;
      return { success: true, queued: true };
    }
    this.isRunning = true;
    this.rerunRequested = false;

    let totalSynced = 0;
    let lastError = null;

    try {
      const targetUrl = this.getApiUrl();
      if (!targetUrl) {
        return { success: false, count: 0, error: 'CLOUD_API_URL not configured' };
      }

      // Drain up to 10 batches (250 items) in one cycle so bursts upload immediately
      for (let round = 0; round < 10; round++) {
        const pendingItems = this.queueManager.getPending(25);
        if (!pendingItems || pendingItems.length === 0) {
          break;
        }

        // Build batch payload
        const batch = [];
        const itemIds = [];

        for (const item of pendingItems) {
          itemIds.push(item.id);
          const payloadData = this._buildEntityPayload(item.entity_type, item.entity_id, item.operation);
          if (payloadData) {
            batch.push({
              queueId: item.id,
              entityType: item.entity_type,
              entityId: item.entity_id,
              operation: item.operation,
              data: payloadData,
            });
          } else {
            // Entity no longer exists locally (e.g., deleted product) — clear from queue
            this.queueManager.markSynced(item.id);
          }
        }

        if (batch.length === 0) {
          continue;
        }

        // Mark items as SYNCING in SQLite
        this.queueManager.markSyncing(batch.map((b) => b.queueId));

        // Attempt HTTP POST to Cloudflare Worker
        let uploadSuccess = false;
        let errorReason = null;

        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 15000);

          const response = await fetch(`${targetUrl}/api/sync`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Device-ID': this.deviceId,
            },
            body: JSON.stringify({
              deviceId: this.deviceId,
              timestamp: new Date().toISOString(),
              batch,
            }),
            signal: controller.signal,
          });

          clearTimeout(timeout);

          if (response.ok) {
            const resJson = await response.json();
            if (resJson.success) {
              uploadSuccess = true;
            } else {
              errorReason = resJson.error || 'Server rejected batch';
            }
          } else {
            let detail = '';
            try {
              const errBody = await response.text();
              try {
                const parsed = JSON.parse(errBody);
                detail = parsed.error || errBody.slice(0, 240);
              } catch {
                detail = errBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
              }
            } catch {}
            errorReason = detail
              ? `HTTP ${response.status}: ${detail}`
              : `HTTP ${response.status}: ${response.statusText}`;
          }
        } catch (networkErr) {
          errorReason = networkErr.message || 'Network unreachable';
        }

        // Update queue statuses in SQLite
        if (uploadSuccess) {
          for (const item of batch) {
            this.queueManager.markSynced(item.queueId);
            if (item.entityType === 'INVOICE') {
              this.db.prepare("UPDATE invoices SET sync_status = 'SYNCED' WHERE id = ?").run(item.entityId);
            }
            if (item.entityType === 'CUSTOMER_PAYMENT') {
              this.db.prepare("UPDATE customer_payments SET sync_status = 'SYNCED' WHERE id = ?").run(item.entityId);
            }
          }
          totalSynced += batch.length;
          console.log(`[Sync] Synchronized ${batch.length} item(s) to cloud`);
        } else {
          lastError = errorReason;
          for (const item of batch) {
            this.queueManager.markFailed(item.queueId, errorReason);
          }
          console.log(`[Sync] Batch remained queued (offline/error: ${errorReason})`);
          break;
        }
      }

      return { success: !lastError, synced: totalSynced, count: totalSynced, error: lastError };
    } catch (err) {
      console.error('[Sync] Critical error in sync cycle:', err);
      return { success: false, error: err.message };
    } finally {
      this.isRunning = false;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.scheduleImmediateSync();
      }
    }
  }

  /**
   * Helper: extract full entity data from local database
   */
  _buildEntityPayload(entityType, entityId, operation) {
    try {
      if (entityType === 'INVOICE') {
        const invoice = this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(entityId);
        if (!invoice) return null;
        const items = this.db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(entityId);
        return { invoice, items };
      }

      if (entityType === 'SALES_RETURN') {
        const ret = this.db.prepare('SELECT * FROM sales_returns WHERE id = ?').get(entityId);
        if (!ret) return null;
        const items = this.db.prepare('SELECT * FROM sales_return_items WHERE return_id = ?').all(entityId);
        return { return: ret, items };
      }

      if (entityType === 'STOCK_MOVEMENT') {
        const movement = this.db.prepare('SELECT * FROM stock_movements WHERE reference_id = ? OR id = ?').get(entityId, entityId);
        if (!movement) return null;
        const product = this.db.prepare('SELECT quantity FROM products WHERE id = ?').get(movement.product_id);
        return { ...movement, absoluteQuantity: product ? product.quantity : null };
      }

      if (entityType === 'PRODUCT') {
        const product = this.db.prepare('SELECT * FROM products WHERE id = ?').get(entityId);
        return product ? { product } : null;
      }

      if (entityType === 'USER') {
        const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(entityId);
        return user ? { user } : null;
      }

      if (entityType === 'CUSTOMER') {
        const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(entityId);
        return customer ? { customer } : null;
      }

      if (entityType === 'CUSTOMER_PAYMENT') {
        const payment = this.db.prepare('SELECT * FROM customer_payments WHERE id = ?').get(entityId);
        return payment ? { payment } : null;
      }

      return null;
    } catch (e) {
      console.error('[Sync] Error building entity payload:', e);
      return null;
    }
  }
}

module.exports = { SyncUploaderService };
