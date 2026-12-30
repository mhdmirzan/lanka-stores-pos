/**
 * IPC Handlers - Central registration of all IPC handlers.
 * Each handler communicates between the Electron main process and the renderer.
 */

const { getDatabase } = require('../../database/connection');
const { AuthRepository } = require('../../database/repositories/auth');
const { UserRepository } = require('../../database/repositories/users');
const { ProductRepository } = require('../../database/repositories/products');
const { InvoiceRepository } = require('../../database/repositories/invoices');
const { ReturnsRepository } = require('../../database/repositories/returns');
const { StockRepository } = require('../../database/repositories/stock');
const { SettingsRepository } = require('../../database/repositories/settings');
const { AuditRepository } = require('../../database/repositories/audit');
const { ReportsRepository } = require('../../database/repositories/reports');
const { ApprovalRepository } = require('../../database/repositories/approvals');
const { BillDeletionsRepository } = require('../../database/repositories/billDeletions');
const { CustomerRepository } = require('../../database/repositories/customers');
const { v4: uuidv4 } = require('uuid');
const { app } = require('electron');
const path = require('path');
const fs = require('fs');

function registerIpcHandlers(ipcMain, syncService = null) {
  const db = getDatabase();
  const auth = new AuthRepository(db);
  const users = new UserRepository(db);
  const products = new ProductRepository(db);
  const invoices = new InvoiceRepository(db);
  const returns = new ReturnsRepository(db);
  const stock = new StockRepository(db);
  const settings = new SettingsRepository(db);
  const audit = new AuditRepository(db);
  const reports = new ReportsRepository(db);
  const approvals = new ApprovalRepository(db);
  const billDeletions = new BillDeletionsRepository(db);
  const customers = new CustomerRepository(db);

  // ─── AUTH ───
  ipcMain.handle('auth:login', async (_event, { username, password }) => {
    try {
      let result = auth.login(username, password);
      // If local login fails on a new/out-of-date PC, pull latest users from Cloudflare once and retry
      if (!result.success && syncService) {
        try {
          await syncService.pullUsers();
          result = auth.login(username, password);
        } catch {}
      }
      if (!result.success) return result;
      const license = settings.getLicenseStatus();
      if (license.expired && !settings.canRoleLoginWhenExpired(result.user?.role)) {
        return {
          success: false,
          error:
            'Access period expired (365 days). Admin and Cashier login is locked until Super Admin renews access.',
          licenseExpired: true,
        };
      }
      return { ...result, license };
    } catch (error) {
      console.error('[IPC] auth:login error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('auth:verify', async (_event, { userId }) => {
    try {
      const result = auth.verify(userId);
      if (!result.success) return result;
      const license = settings.getLicenseStatus();
      if (license.expired && !settings.canRoleLoginWhenExpired(result.user?.role)) {
        return {
          success: false,
          error:
            'Access period expired. Session ended — contact Super Admin to renew for another 365 days.',
          licenseExpired: true,
        };
      }
      return { ...result, license };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('auth:getActiveUsers', async () => {
    try {
      return auth.getActiveUsers();
    } catch (error) {
      console.error('[IPC] auth:getActiveUsers error:', error);
      return { success: false, error: error.message };
    }
  });

  // ─── USERS ───
  ipcMain.handle('users:create', async (_event, data) => {
    try {
      const result = users.create(data);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] users:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('users:update', async (_event, data) => {
    try {
      const result = users.update(data);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('users:list', async (_event, requesterRole) => {
    try {
      return users.list(requesterRole);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('users:get', async (_event, { id }) => {
    try {
      return users.get(id);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── PRODUCTS ───
  ipcMain.handle('products:create', async (_event, data) => {
    try {
      const result = products.createOrReceive(data);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] products:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:createOrReceive', async (_event, data) => {
    try {
      const result = products.createOrReceive(data);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] products:createOrReceive error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:update', async (_event, data) => {
    try {
      const result = products.update(data);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:delete', async (_event, { id }) => {
    try {
      const result = products.delete(id);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:list', async (_event, filters) => {
    try {
      return products.list(filters);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:get', async (_event, { id }) => {
    try {
      return products.get(id);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:search', async (_event, { query }) => {
    try {
      return products.search(query);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('products:getByItemCode', async (_event, { itemCode }) => {
    try {
      return products.getByItemCode(itemCode);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── INVOICES ───
  ipcMain.handle('invoices:create', async (_event, data) => {
    try {
      const result = invoices.create(data);
      if (result.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] invoices:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('invoices:cancel', async (_event, data) => {
    try {
      const result = invoices.cancel(data);
      if (result.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('invoices:list', async (_event, filters) => {
    try {
      return invoices.list(filters);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('invoices:get', async (_event, { id, viewerRole } = {}) => {
    try {
      return invoices.get(id, { viewerRole });
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── SALES RETURNS ───
  ipcMain.handle('returns:create', async (_event, data) => {
    try {
      const result = returns.create(data);
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] returns:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('returns:list', async (_event, filters) => {
    try {
      return returns.list(filters);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('returns:get', async (_event, { id }) => {
    try {
      return returns.get(id);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── STOCK ───
  ipcMain.handle('stock:adjust', async (_event, data) => {
    try {
      const result = stock.adjust(data);
      if (result.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('stock:movements', async (_event, filters) => {
    try {
      return stock.getMovements(filters);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── SETTINGS ───
  ipcMain.handle('settings:get', async (_event, { key } = {}) => {
    try {
      if (key) {
        return settings.get(key);
      }
      return settings.getAll();
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('settings:set', async (_event, data) => {
    try {
      return settings.set(data);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── LICENSE (365-day access from install) ───
  ipcMain.handle('license:status', async () => {
    try {
      return settings.getLicenseStatus();
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('license:renew', async (_event, { updatedBy, expiresAt } = {}) => {
    try {
      return settings.renewLicense({ updatedBy, expiresAt });
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('license:syncFromCloud', async (_event, { expiresAt, installedAt } = {}) => {
    try {
      return settings.syncLicenseFromCloud({ expiresAt, installedAt });
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── SYSTEM ───
  ipcMain.handle('system:getDeviceId', async () => {
    try {
      const deviceIdPath = path.join(app.getPath('userData'), 'device-id.txt');
      let deviceId;
      if (fs.existsSync(deviceIdPath)) {
        deviceId = fs.readFileSync(deviceIdPath, 'utf-8').trim();
      } else {
        deviceId = `POS-${uuidv4().substring(0, 8).toUpperCase()}`;
        fs.writeFileSync(deviceIdPath, deviceId);
      }
      return { success: true, deviceId };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('system:getDbStatus', async () => {
    try {
      const db = getDatabase();
      const tableCount = db.prepare(
        "SELECT COUNT(*) as count FROM sqlite_master WHERE type='table' AND name NOT LIKE '_migrations'"
      ).get();
      return { success: true, connected: true, tables: tableCount.count };
    } catch (error) {
      return { success: false, connected: false, error: error.message };
    }
  });

  // ─── AUDIT ───
  ipcMain.handle('audit:list', async (_event, filters) => {
    try {
      return audit.list(filters);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── REPORTS ───
  ipcMain.handle('reports:dailySales', async (_event, { date, viewerRole } = {}) => {
    try {
      return reports.dailySales(date, viewerRole);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('reports:monthlySales', async (_event, { year, month, viewerRole } = {}) => {
    try {
      return reports.monthlySales(year, month, viewerRole);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('reports:productSales', async (_event, filters) => {
    try {
      return reports.productSales(filters);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('reports:lowStock', async () => {
    try {
      return reports.lowStock();
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('reports:stockValue', async () => {
    try {
      return reports.stockValue();
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // ─── SYNC ───
  ipcMain.handle('sync:status', async () => {
    try {
      const pending = db.prepare(
        "SELECT COUNT(*) as count FROM sync_queue WHERE status IN ('PENDING', 'FAILED')"
      ).get();
      return { 
        success: true, 
        pendingCount: pending ? pending.count : 0,
        apiUrl: syncService ? syncService.getApiUrl() : (process.env.CLOUD_API_URL || '')
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('sync:trigger', async () => {
    if (syncService) {
      try {
        const result = await syncService.runSyncCycle();
        await Promise.all([
          syncService.pullUsers(),
          syncService.pullCatalog({ forceFull: true }),
        ]);
        return result;
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
    return { success: false, error: 'Sync background service not initialized' };
  });

  // ─── APPROVALS (Wholesale Mode & Overrides) ───
  ipcMain.handle('approval:create', async (_event, payload) => {
    try {
      return approvals.create(payload);
    } catch (error) {
      console.error('[IPC] approval:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('approval:getPending', async () => {
    try {
      return approvals.getPending();
    } catch (error) {
      console.error('[IPC] approval:getPending error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('approval:check', async (_event, { requestId }) => {
    try {
      return approvals.checkStatus(requestId);
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('approval:respond', async (_event, payload) => {
    try {
      return approvals.respond(payload);
    } catch (error) {
      console.error('[IPC] approval:respond error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('approval:verifyAdmin', async (_event, credentials) => {
    try {
      return approvals.verifyAdmin(credentials);
    } catch (error) {
      console.error('[IPC] approval:verifyAdmin error:', error);
      return { success: false, error: error.message };
    }
  });

  // ─── BILL ITEM DELETIONS (POS notifications) ───
  ipcMain.handle('billDeletion:create', async (_event, payload) => {
    try {
      return billDeletions.create(payload);
    } catch (error) {
      console.error('[IPC] billDeletion:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('billDeletion:list', async (_event, filters) => {
    try {
      return billDeletions.list(filters || {});
    } catch (error) {
      console.error('[IPC] billDeletion:list error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('billDeletion:markAdminSeen', async (_event, payload) => {
    try {
      return billDeletions.markAdminSeen(payload || {});
    } catch (error) {
      console.error('[IPC] billDeletion:markAdminSeen error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('billDeletion:countUnseenAdmin', async () => {
    try {
      return billDeletions.countUnseenAdmin();
    } catch (error) {
      console.error('[IPC] billDeletion:countUnseenAdmin error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('printer:list', async (event) => {
    try {
      const printers = await event.sender.getPrintersAsync();
      return { success: true, printers: printers || [] };
    } catch (error) {
      return { success: false, error: error.message, printers: [] };
    }
  });

  ipcMain.handle('printer:printReceipt', async (event, payload = {}) => {
    console.log(
      '[IPC] printer:printReceipt received, htmlLen=',
      String(payload?.html || '').length
    );
    try {
      // Always load latest printer.js (Electron main does not hot-reload)
      delete require.cache[require.resolve('./printer')];
      const { printReceipt } = require('./printer');
      const result = await printReceipt(event.sender, {
        html: payload?.html,
        allowDialog: payload?.allowDialog !== false,
      });
      console.log('[IPC] printer:printReceipt result=', result?.success, result?.method || result?.error);
      return result;
    } catch (error) {
      console.error('[IPC] printer:printReceipt error:', error);
      return { success: false, error: error.message || String(error) };
    }
  });

  // ─── CUSTOMERS & CREDIT LEDGER ───
  ipcMain.handle('customers:list', async (_event, filters) => {
    try {
      return customers.list(filters || {});
    } catch (error) {
      console.error('[IPC] customers:list error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('customers:getLedger', async (_event, { id }) => {
    try {
      return customers.getLedger(id);
    } catch (error) {
      console.error('[IPC] customers:getLedger error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('customers:create', async (_event, data) => {
    try {
      const result = customers.create(data || {});
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] customers:create error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('customers:update', async (_event, data) => {
    try {
      const result = customers.update(data || {});
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] customers:update error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('customers:recordPayment', async (_event, data) => {
    try {
      const result = customers.recordPayment(data || {});
      if (result?.success && syncService) {
        syncService.scheduleImmediateSync();
      }
      return result;
    } catch (error) {
      console.error('[IPC] customers:recordPayment error:', error);
      return { success: false, error: error.message };
    }
  });

  console.log('[IPC] All handlers registered');
}

module.exports = { registerIpcHandlers };
