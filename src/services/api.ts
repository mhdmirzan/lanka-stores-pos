import { webApiInvoke } from './webApi';
import { isBillVisibleInUi } from '../utils/invoiceVisibility';

/**
 * API service layer - wraps electronAPI.invoke calls or Web API adapter.
 * Works seamlessly in both Desktop (Electron offline SQLite) and Web (Cloudflare D1).
 */

function newEntityId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).substring(2);
}

/**
 * Write catalog / stock / settings changes to local SQLite (Electron) and Cloudflare D1
 * with the same IDs. In Electron, returns immediately after local SQLite succeeds and
 * pushes to Cloudflare in the background so the UI never freezes on network latency.
 */
async function persistToServer(channel: string, payload: any) {
  if (window.electronAPI) {
    let localResult: any = null;
    try {
      localResult = await window.electronAPI.invoke(channel, payload);
    } catch (err) {
      console.warn(`[Persist] Local ${channel} failed:`, err);
    }

    if (localResult?.success) {
      // Fire-and-forget cloud push for instant web visibility (sync_queue guarantees retry if offline)
      webApiInvoke(channel, payload).catch((err) => {
        console.warn(`[Persist] Background cloud ${channel} failed:`, err);
      });
      return { ...localResult, syncedToServer: true };
    }

    // Local failed — try cloud only if local didn't return a validation/business error
    if (localResult && (localResult.error || localResult.priceChangeDetected)) {
      return localResult;
    }
  }

  try {
    const cloudResult = await webApiInvoke(channel, payload);
    if (cloudResult?.success) {
      return { ...cloudResult, syncedToServer: true };
    }
    return {
      success: false,
      error: cloudResult?.error || 'Failed to save data to the server',
    };
  } catch (err: any) {
    console.warn(`[Persist] Cloud ${channel} failed:`, err);
    return {
      success: false,
      error: err?.message || 'Failed to save data to the server',
    };
  }
}

const api = {
  invoke: (channel: string, ...args: any[]) => {
    if (window.electronAPI) {
      return window.electronAPI.invoke(channel, ...args);
    }
    // Web browser fallback to Cloudflare Worker REST API
    return webApiInvoke(channel, args[0]);
  },

  on: (channel: string, callback: (...args: any[]) => void) => {
    if (window.electronAPI) {
      return window.electronAPI.on(channel, callback);
    }
    return () => {};
  },
};

// ─── AUTH ───
export const authService = {
  login: (username: string, password: string) =>
    api.invoke('auth:login', { username, password }),
  verify: (userId: string) =>
    api.invoke('auth:verify', { userId }),
  getActiveUsers: () =>
    api.invoke('auth:getActiveUsers'),
};

// ─── USERS ───
export const userService = {
  create: (data: any) => persistToServer('users:create', { ...data, id: data.id || newEntityId() }),
  update: (data: any) => persistToServer('users:update', data),
  list: (requesterRole?: string) => api.invoke('users:list', requesterRole),
  get: (id: string) => api.invoke('users:get', { id }),
};

// ─── PRODUCTS ───
export const productService = {
  create: (data: any) => persistToServer('products:create', { ...data, id: data.id || newEntityId() }),
  createOrReceive: (data: any) =>
    persistToServer('products:createOrReceive', {
      ...data,
      id: data.id || newEntityId(),
    }),
  update: (data: any) => persistToServer('products:update', data),
  delete: (id: string) => persistToServer('products:delete', { id }),
  list: (filters?: any) => api.invoke('products:list', filters),
  get: (id: string) => api.invoke('products:get', { id }),
  search: (query: string) => api.invoke('products:search', { query }),
  getByItemCode: (itemCode: string) => api.invoke('products:getByItemCode', { itemCode }),
};

// ─── INVOICES ───
export const invoiceService = {
  create: (data: any) => api.invoke('invoices:create', data),
  cancel: (data: any) => api.invoke('invoices:cancel', data),

  /** Merge local SQLite + cloud D1 in parallel so every cashier/admin bill is visible across terminals. */
  list: async (filters?: any) => {
    const [localRes, cloudRes] = await Promise.all([
      window.electronAPI
        ? window.electronAPI.invoke('invoices:list', filters || {}).catch((err: any) => {
            console.warn('[Invoices] Local list error:', err);
            return null;
          })
        : Promise.resolve(null),
      webApiInvoke('invoices:list', filters || {}).catch((err: any) => {
        console.warn('[Invoices] Cloud list error:', err);
        return null;
      }),
    ]);

    const localInvoices: any[] = localRes?.success && Array.isArray(localRes.invoices) ? localRes.invoices : [];
    const cloudInvoices: any[] = cloudRes?.success && Array.isArray(cloudRes.invoices) ? cloudRes.invoices : [];

    // Prefer local row when both exist (more up-to-date cancel/sync fields)
    const merged = new Map<string, any>();
    for (const inv of cloudInvoices) {
      if (inv?.id) merged.set(inv.id, inv);
    }
    for (const inv of localInvoices) {
      if (inv?.id) merged.set(inv.id, inv);
    }

    const exclude = Array.isArray(filters?.excludeCreatorRoles)
      ? filters.excludeCreatorRoles.map((r: string) => String(r).toUpperCase().trim())
      : [];

    const viewerRole = filters?.viewerRole;
    let invoices = Array.from(merged.values()).filter((inv) =>
      isBillVisibleInUi(inv?.total_amount, viewerRole)
    );
    if (exclude.length > 0) {
      invoices = invoices.filter((inv) => {
        const role = String(inv.cashier_role || '').toUpperCase().trim();
        // Keep unknown/missing roles (legacy rows); only drop known Super Admin creators
        if (!role) return true;
        return !exclude.includes(role);
      });
    }

    invoices.sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    return { success: true, invoices };
  },

  get: async (id: string, opts?: { viewerRole?: string | null }) => {
    const viewerRole = opts?.viewerRole;
    if (window.electronAPI) {
      try {
        const local = await window.electronAPI.invoke('invoices:get', { id, viewerRole });
        if (local?.success && local.invoice) {
          if (!isBillVisibleInUi(local.invoice.total_amount, viewerRole)) {
            return { success: false, error: 'Invoice not found.' };
          }
          return local;
        }
      } catch (err) {
        console.warn('[Invoices] Local get error:', err);
      }
    }
    const cloud = await webApiInvoke('invoices:get', { id, viewerRole });
    if (
      cloud?.success &&
      cloud.invoice &&
      !isBillVisibleInUi(cloud.invoice.total_amount, viewerRole)
    ) {
      return { success: false, error: 'Invoice not found.' };
    }
    return cloud;
  },
};

// ─── RETURNS ───
export const returnService = {
  create: (data: any) => api.invoke('returns:create', data),
  list: (filters?: any) => api.invoke('returns:list', filters),
  get: (id: string) => api.invoke('returns:get', { id }),
};

// ─── STOCK ───
export const stockService = {
  adjust: async (data: any) => {
    if (window.electronAPI) {
      const local = await window.electronAPI.invoke('stock:adjust', data);
      if (local?.success) {
        webApiInvoke('stock:adjust', {
          ...data,
          newQuantity: local.newQuantity,
        }).catch((err) => {
          console.warn('[Persist] Cloud stock adjust failed:', err);
        });
        return local;
      }
      return local;
    }
    return webApiInvoke('stock:adjust', data);
  },
  movements: (filters?: any) => api.invoke('stock:movements', filters),
};

// ─── SETTINGS ───
export const settingsService = {
  get: (key?: string) => api.invoke('settings:get', { key }),
  set: (data: any) => persistToServer('settings:set', data),
};

// ─── LICENSE (Shared renewal date across Electron PCs & Web via Cloudflare D1) ───
export const licenseService = {
  status: async () => {
    if (window.electronAPI) {
      const [localRes, cloudRes] = await Promise.all([
        window.electronAPI.invoke('license:status').catch(() => null),
        webApiInvoke('license:status').catch(() => null),
      ]);
      if (cloudRes?.success && cloudRes.expiresAt) {
        // Mirror cloud renewal date into local SQLite so offline mode stays in sync
        window.electronAPI
          .invoke('license:syncFromCloud', {
            expiresAt: cloudRes.expiresAt,
            installedAt: cloudRes.installedAt,
          })
          .catch(() => {});
        return cloudRes;
      }
      if (localRes?.success) return localRes;
      return cloudRes || localRes || { success: false, error: 'Failed to load license status' };
    }
    return webApiInvoke('license:status');
  },
  renew: async (updatedBy: string, expiresAt?: string, updatedByUsername?: string) => {
    const payload = { updatedBy, expiresAt, updatedByUsername };
    if (window.electronAPI) {
      const [localRes, cloudRes] = await Promise.all([
        window.electronAPI.invoke('license:renew', payload).catch(() => null),
        webApiInvoke('license:renew', payload).catch(() => null),
      ]);
      if (cloudRes?.success) {
        window.electronAPI
          .invoke('license:syncFromCloud', {
            expiresAt: cloudRes.expiresAt,
            installedAt: cloudRes.installedAt,
          })
          .catch(() => {});
        return cloudRes;
      }
      if (localRes?.success) return localRes;
      return {
        success: false,
        error: cloudRes?.error || localRes?.error || 'Failed to update renewal date',
      };
    }
    return webApiInvoke('license:renew', payload);
  },
};

// ─── SYSTEM ───
export const systemService = {
  getDeviceId: () => api.invoke('system:getDeviceId'),
  getDbStatus: () => api.invoke('system:getDbStatus'),
};

// ─── SYNC ───
export const syncService = {
  status: () => api.invoke('sync:status'),
  trigger: () => api.invoke('sync:trigger'),
};

// ─── AUDIT ───
export const auditService = {
  list: (filters?: any) => api.invoke('audit:list', filters),
};

// ─── REPORTS ───
export const reportService = {
  dailySales: (date: string, viewerRole?: string | null) =>
    api.invoke('reports:dailySales', { date, viewerRole }),
  monthlySales: (year: number, month: number, viewerRole?: string | null) =>
    api.invoke('reports:monthlySales', { year, month, viewerRole }),
  productSales: (filters?: any) => api.invoke('reports:productSales', filters),
  lowStock: () => api.invoke('reports:lowStock'),
  stockValue: () => api.invoke('reports:stockValue'),
};

// ─── APPROVALS (Hybrid Local SQLite + Cloudflare D1 Dual Sync) ───
export const approvalService = {
  create: async (data: { requestType?: string; cashierId?: string; cashierName?: string; deviceId?: string; details?: string }) => {
    // Generate identical unique ID for both local SQLite and Cloudflare D1
    const requestId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : (Date.now().toString(36) + Math.random().toString(36).substring(2));
    const payload = { ...data, id: requestId };

    let localResult: any = null;
    let cloudResult: any = null;

    if (window.electronAPI) {
      try {
        localResult = await window.electronAPI.invoke('approval:create', payload);
      } catch (err) {
        console.warn('[Approval] Local create error:', err);
      }
    }

    try {
      cloudResult = await webApiInvoke('approval:create', payload);
    } catch (err) {
      console.warn('[Approval] Cloud create error:', err);
    }

    if (localResult && localResult.success) return { success: true, requestId: localResult.requestId || requestId };
    if (cloudResult && cloudResult.success) return { success: true, requestId: cloudResult.requestId || requestId };
    return { success: false, error: cloudResult?.error || localResult?.error || 'Failed to create approval request' };
  },

  getPending: async () => {
    const [localRes, cloudRes] = await Promise.all([
      window.electronAPI
        ? window.electronAPI.invoke('approval:getPending').catch((err: any) => {
            console.warn('[Approval] Local getPending error:', err);
            return null;
          })
        : Promise.resolve(null),
      webApiInvoke('approval:getPending').catch((err: any) => {
        console.warn('[Approval] Cloud getPending error:', err);
        return null;
      }),
    ]);

    const localReqs: any[] = localRes?.success && Array.isArray(localRes.requests) ? localRes.requests : [];
    const cloudReqs: any[] = cloudRes?.success && Array.isArray(cloudRes.requests) ? cloudRes.requests : [];

    // Merge pending requests across local SQLite and cloud D1
    const mergedMap = new Map<string, any>();
    for (const r of localReqs) mergedMap.set(r.id, r);
    for (const r of cloudReqs) mergedMap.set(r.id, r);

    return {
      success: true,
      requests: Array.from(mergedMap.values()).filter((r) => r.status === 'PENDING'),
    };
  },

  check: async (requestId: string) => {
    let localReq: any = null;
    let cloudReq: any = null;

    if (window.electronAPI) {
      try {
        const res = await window.electronAPI.invoke('approval:check', { requestId });
        if (res && res.success && res.request) {
          localReq = res.request;
          if (localReq.status === 'APPROVED' || localReq.status === 'REJECTED') {
            return { success: true, request: localReq };
          }
        }
      } catch (err) {
        console.warn('[Approval] Local check error:', err);
      }
    }

    try {
      const res = await webApiInvoke('approval:check', { requestId });
      if (res && res.success && res.request) {
        cloudReq = res.request;
        if (cloudReq.status === 'APPROVED' || cloudReq.status === 'REJECTED') {
          // If approved on cloud, sync status down to local SQLite
          if (window.electronAPI) {
            window.electronAPI.invoke('approval:respond', {
              requestId,
              status: cloudReq.status,
              approvedBy: cloudReq.approved_by,
              approvedByName: cloudReq.approved_by_name,
            }).catch(() => {});
          }
          return { success: true, request: cloudReq };
        }
      }
    } catch (err) {
      console.warn('[Approval] Cloud check error:', err);
    }

    if (localReq) return { success: true, request: localReq };
    if (cloudReq) return { success: true, request: cloudReq };
    return { success: false, error: 'Request not found' };
  },

  respond: async (data: { requestId: string; status: 'APPROVED' | 'REJECTED'; approvedBy?: string; approvedByName?: string }) => {
    let localOk = false;
    let cloudOk = false;

    if (window.electronAPI) {
      try {
        const res = await window.electronAPI.invoke('approval:respond', data);
        if (res && res.success) localOk = true;
      } catch (err) {
        console.warn('[Approval] Local respond error:', err);
      }
    }

    try {
      const res = await webApiInvoke('approval:respond', data);
      if (res && res.success) cloudOk = true;
    } catch (err) {
      console.warn('[Approval] Cloud respond error:', err);
    }

    return { success: localOk || cloudOk };
  },

  verifyAdmin: async (credentials: { username: string; password: string }) => {
    if (window.electronAPI) {
      return window.electronAPI.invoke('approval:verifyAdmin', credentials);
    }
    return webApiInvoke('approval:verifyAdmin', credentials);
  },
};

// ─── BILL ITEM DELETIONS (Local SQLite + Cloudflare D1) ───
export const billDeletionService = {
  create: async (data: {
    billReference: string;
    productId?: string;
    productName: string;
    itemCode?: string;
    quantity: number;
    unit?: string;
    unitPrice?: number;
    lineAmount?: number;
    cashierId?: string;
    cashierName?: string;
    deviceId?: string;
    message: string;
  }) => {
    const id =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Date.now().toString(36) + Math.random().toString(36).substring(2);
    const payload = { ...data, id };

    if (window.electronAPI) {
      try {
        const localResult = await window.electronAPI.invoke('billDeletion:create', payload);
        if (localResult?.success) {
          webApiInvoke('billDeletion:create', payload).catch((err) => {
            console.warn('[BillDeletion] Cloud create error:', err);
          });
          return { success: true, id: localResult.id || id };
        }
      } catch (err) {
        console.warn('[BillDeletion] Local create error:', err);
      }
    }

    try {
      const cloudResult = await webApiInvoke('billDeletion:create', payload);
      if (cloudResult?.success) {
        return { success: true, id: cloudResult.id || id };
      }
      return {
        success: false,
        error: cloudResult?.error || 'Failed to record bill item deletion',
      };
    } catch (err: any) {
      console.warn('[BillDeletion] Cloud create error:', err);
      return {
        success: false,
        error: err?.message || 'Failed to record bill item deletion',
      };
    }
  },

  list: async (filters?: {
    limit?: number;
    billReference?: string;
    cashierId?: string;
    unseenByAdminOnly?: boolean;
  }) => {
    const [localRes, cloudRes] = await Promise.all([
      window.electronAPI
        ? window.electronAPI.invoke('billDeletion:list', filters || {}).catch((err: any) => {
            console.warn('[BillDeletion] Local list error:', err);
            return null;
          })
        : Promise.resolve(null),
      webApiInvoke('billDeletion:list', filters || {}).catch((err: any) => {
        console.warn('[BillDeletion] Cloud list error:', err);
        return null;
      }),
    ]);

    const localRows: any[] = localRes?.success && Array.isArray(localRes.deletions) ? localRes.deletions : [];
    const cloudRows: any[] = cloudRes?.success && Array.isArray(cloudRes.deletions) ? cloudRes.deletions : [];

    const merged = new Map<string, any>();
    for (const r of localRows) merged.set(r.id, r);
    for (const r of cloudRows) merged.set(r.id, r);

    const deletions = Array.from(merged.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    const limit = filters?.limit ?? 100;
    return { success: true, deletions: deletions.slice(0, limit) };
  },

  markAdminSeen: async (ids?: string[]) => {
    const payload = { ids: ids || [] };
    if (window.electronAPI) {
      const localRes = await window.electronAPI.invoke('billDeletion:markAdminSeen', payload).catch(() => null);
      webApiInvoke('billDeletion:markAdminSeen', payload).catch(() => {});
      if (localRes?.success) return { success: true };
    }
    const cloudRes = await webApiInvoke('billDeletion:markAdminSeen', payload).catch(() => null);
    return { success: !!cloudRes?.success };
  },

  countUnseenAdmin: async () => {
    const [localRes, cloudRes] = await Promise.all([
      window.electronAPI
        ? window.electronAPI.invoke('billDeletion:countUnseenAdmin').catch(() => null)
        : Promise.resolve(null),
      webApiInvoke('billDeletion:countUnseenAdmin').catch(() => null),
    ]);

    const localCount = localRes?.success ? localRes.count || 0 : 0;
    const cloudCount = cloudRes?.success ? cloudRes.count || 0 : 0;

    return { success: true, count: Math.max(localCount, cloudCount) };
  },
};

// ─── CUSTOMERS & CREDIT LEDGER ───
export const customerService = {
  list: async (filters?: { includeInactive?: boolean; search?: string }) => {
    if (window.electronAPI) {
      return window.electronAPI.invoke('customers:list', filters || {});
    }
    return webApiInvoke('customers:list', filters || {});
  },
  getLedger: async (id: string) => {
    if (window.electronAPI) {
      return window.electronAPI.invoke('customers:getLedger', { id });
    }
    return webApiInvoke('customers:getLedger', { id });
  },
  create: (data: { id?: string; name: string; phone?: string; address?: string; notes?: string }) =>
    persistToServer('customers:create', { ...data, id: data.id || newEntityId() }),
  update: (data: { id: string; name?: string; phone?: string; address?: string; notes?: string; isActive?: number }) =>
    persistToServer('customers:update', data),
  recordPayment: (data: {
    id?: string;
    customerId: string;
    amount: number;
    notes?: string;
    receivedBy?: string;
    deviceId?: string;
  }) => persistToServer('customers:recordPayment', { ...data, id: data.id || newEntityId() }),
};
