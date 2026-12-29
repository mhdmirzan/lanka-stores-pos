/**
 * Settings Repository - System settings CRUD.
 */

const { v4: uuidv4 } = require('uuid');

/** Default = current POS behavior (stock validation + deduction). */
const BILLING_STOCK_MODE_KEY = 'BILLING_STOCK_MODE';
const BILLING_STOCK_MODE_WITH = 'WITH_STOCK';
const BILLING_STOCK_MODE_WITHOUT = 'WITHOUT_STOCK';

/** Access window from first install; Super Admin renews for another 365 days. */
const LICENSE_INSTALLED_AT_KEY = 'LICENSE_INSTALLED_AT';
const LICENSE_EXPIRES_AT_KEY = 'LICENSE_EXPIRES_AT';
const LICENSE_PERIOD_DAYS = 365;
const LICENSE_WARNING_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

class SettingsRepository {
  constructor(db) {
    this.db = db;
    this._ensureBillingStockModeDefault();
    this._ensureLicenseDefaults();
  }

  _ensureBillingStockModeDefault() {
    try {
      const existing = this.db.prepare(
        'SELECT id FROM system_settings WHERE setting_key = ?'
      ).get(BILLING_STOCK_MODE_KEY);
      if (!existing) {
        this.db.prepare(
          'INSERT INTO system_settings (id, setting_key, setting_value) VALUES (?, ?, ?)'
        ).run(uuidv4(), BILLING_STOCK_MODE_KEY, BILLING_STOCK_MODE_WITH);
      }
    } catch {
      // table may not exist yet during early init
    }
  }

  _rawSet(key, value) {
    const existing = this.db.prepare(
      'SELECT id FROM system_settings WHERE setting_key = ?'
    ).get(key);
    if (existing) {
      this.db.prepare(
        "UPDATE system_settings SET setting_value = ?, updated_at = datetime('now') WHERE setting_key = ?"
      ).run(String(value), key);
    } else {
      this.db.prepare(
        'INSERT INTO system_settings (id, setting_key, setting_value) VALUES (?, ?, ?)'
      ).run(uuidv4(), key, String(value));
    }
  }

  _rawGet(key) {
    const row = this.db.prepare(
      'SELECT setting_value FROM system_settings WHERE setting_key = ?'
    ).get(key);
    return row?.setting_value != null ? String(row.setting_value) : null;
  }

  _ensureLicenseDefaults() {
    try {
      let installedAt = this._rawGet(LICENSE_INSTALLED_AT_KEY);
      if (!installedAt) {
        installedAt = new Date().toISOString();
        this._rawSet(LICENSE_INSTALLED_AT_KEY, installedAt);
      }
      let expiresAt = this._rawGet(LICENSE_EXPIRES_AT_KEY);
      if (!expiresAt) {
        const start = new Date(installedAt);
        if (Number.isNaN(start.getTime())) {
          start.setTime(Date.now());
        }
        const exp = new Date(start.getTime() + LICENSE_PERIOD_DAYS * MS_PER_DAY);
        expiresAt = exp.toISOString();
        this._rawSet(LICENSE_EXPIRES_AT_KEY, expiresAt);
      }
    } catch {
      // table may not exist yet during early init
    }
  }

  /**
   * Days remaining / expiry status for the 365-day access window.
   */
  getLicenseStatus() {
    this._ensureLicenseDefaults();
    const installedAt = this._rawGet(LICENSE_INSTALLED_AT_KEY);
    const expiresAt = this._rawGet(LICENSE_EXPIRES_AT_KEY);
    const expMs = new Date(expiresAt || 0).getTime();
    const now = Date.now();
    if (!expiresAt || Number.isNaN(expMs)) {
      return {
        success: true,
        installedAt,
        expiresAt,
        daysRemaining: 0,
        expired: true,
        warning: false,
        periodDays: LICENSE_PERIOD_DAYS,
      };
    }
    const daysRemaining = Math.max(0, Math.ceil((expMs - now) / MS_PER_DAY));
    const expired = now >= expMs;
    return {
      success: true,
      installedAt,
      expiresAt,
      daysRemaining: expired ? 0 : daysRemaining,
      expired,
      warning: !expired && daysRemaining <= LICENSE_WARNING_DAYS,
      periodDays: LICENSE_PERIOD_DAYS,
      warningDays: LICENSE_WARNING_DAYS,
    };
  }

  /**
   * Super Admin only: set a custom next renewal date (YYYY-MM-DD or ISO string),
   * or default to +365 days from now when expiresAt is omitted.
   */
  renewLicense({ updatedBy, expiresAt } = {}) {
    const actor = updatedBy
      ? this.db.prepare('SELECT role FROM users WHERE id = ?').get(updatedBy)
      : null;
    const role = (actor?.role || '').toUpperCase().trim().replace(/[\s-]+/g, '_');
    if (!['SUPER_ADMIN', 'SUPERADMIN'].includes(role)) {
      return { success: false, error: 'Only Super Admin can change the renewal date.' };
    }

    this._ensureLicenseDefaults();

    let nextIso;
    if (expiresAt && String(expiresAt).trim()) {
      const raw = String(expiresAt).trim();
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? new Date(`${raw}T23:59:59.999+05:30`)
        : new Date(raw);
      if (Number.isNaN(parsed.getTime())) {
        return { success: false, error: 'Invalid renewal date.' };
      }
      nextIso = parsed.toISOString();
    } else {
      nextIso = new Date(Date.now() + LICENSE_PERIOD_DAYS * MS_PER_DAY).toISOString();
    }

    this._rawSet(LICENSE_EXPIRES_AT_KEY, nextIso);

    try {
      this.db.prepare(
        "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
      ).run(
        uuidv4(),
        updatedBy,
        'LICENSE_RENEWED',
        'SYSTEM_SETTING',
        LICENSE_EXPIRES_AT_KEY,
        JSON.stringify({ expiresAt: nextIso, customDate: Boolean(expiresAt) })
      );
    } catch {
      // ignore audit failures
    }

    return { success: true, ...this.getLicenseStatus() };
  }

  /**
   * Mirror authoritative cloud license dates into local SQLite for offline consistency.
   */
  syncLicenseFromCloud({ expiresAt, installedAt } = {}) {
    this._ensureLicenseDefaults();
    if (installedAt && !Number.isNaN(new Date(installedAt).getTime())) {
      this._rawSet(LICENSE_INSTALLED_AT_KEY, new Date(installedAt).toISOString());
    }
    if (expiresAt && !Number.isNaN(new Date(expiresAt).getTime())) {
      this._rawSet(LICENSE_EXPIRES_AT_KEY, new Date(expiresAt).toISOString());
    }
    return { success: true, ...this.getLicenseStatus() };
  }

  /** True if role may still sign in when license is expired (Super Admin only). */
  canRoleLoginWhenExpired(role) {
    const r = String(role || '').toUpperCase().trim().replace(/[\s-]+/g, '_');
    return r === 'SUPER_ADMIN' || r === 'SUPERADMIN';
  }

  /**
   * Get a single setting by key.
   */
  get(key) {
    this._ensureBillingStockModeDefault();
    this._ensureLicenseDefaults();
    const setting = this.db.prepare(
      'SELECT * FROM system_settings WHERE setting_key = ?'
    ).get(key);
    if (!setting) {
      return { success: false, error: 'Setting not found.' };
    }
    return { success: true, setting };
  }

  /**
   * Get all settings.
   */
  getAll() {
    this._ensureBillingStockModeDefault();
    this._ensureLicenseDefaults();
    const settings = this.db.prepare('SELECT * FROM system_settings ORDER BY setting_key').all();
    return { success: true, settings };
  }

  /** True when cashiers must validate and deduct PCS/KG stock (default). */
  isBillingWithStockCount() {
    this._ensureBillingStockModeDefault();
    const row = this.db.prepare(
      'SELECT setting_value FROM system_settings WHERE setting_key = ?'
    ).get(BILLING_STOCK_MODE_KEY);
    const value = String(row?.setting_value || BILLING_STOCK_MODE_WITH).toUpperCase().trim();
    return value !== BILLING_STOCK_MODE_WITHOUT;
  }

  /**
   * Set a system setting. Creates if not exists, updates if exists.
   * Store branding keys can only be changed by Admin / Super Admin.
   * BILLING_STOCK_MODE is Super Admin only.
   */
  set({ key, value, updatedBy }) {
    if (key === LICENSE_INSTALLED_AT_KEY || key === LICENSE_EXPIRES_AT_KEY) {
      return {
        success: false,
        error: 'Use Super Admin Renew 365 days to extend access. License dates cannot be edited here.',
      };
    }

    const adminOnlyKeys = [
      'SHOP_NAME',
      'SHOP_ADDRESS',
      'SHOP_PHONE',
      'RECEIPT_FOOTER',
      'INVOICE_PREFIX',
      'RETURN_PREFIX',
      'MAX_USERS',
    ];

    if (key === BILLING_STOCK_MODE_KEY) {
      const actor = updatedBy
        ? this.db.prepare('SELECT role FROM users WHERE id = ?').get(updatedBy)
        : null;
      const role = (actor?.role || '').toUpperCase().trim();
      if (!['SUPER_ADMIN', 'SUPERADMIN'].includes(role)) {
        return { success: false, error: 'Only Super Admin can change billing stock mode.' };
      }
      const normalized = String(value || '').toUpperCase().trim();
      if (normalized !== BILLING_STOCK_MODE_WITH && normalized !== BILLING_STOCK_MODE_WITHOUT) {
        return { success: false, error: 'Invalid billing stock mode.' };
      }
      value = normalized;
    } else if (adminOnlyKeys.includes(key)) {
      const actor = updatedBy
        ? this.db.prepare('SELECT role FROM users WHERE id = ?').get(updatedBy)
        : null;
      const role = (actor?.role || '').toUpperCase().trim();
      if (!['ADMIN', 'SUPER_ADMIN', 'SUPERADMIN'].includes(role)) {
        return { success: false, error: 'Only Admin can change store settings.' };
      }
    }

    const existing = this.db.prepare(
      'SELECT * FROM system_settings WHERE setting_key = ?'
    ).get(key);

    if (existing) {
      this.db.prepare(
        "UPDATE system_settings SET setting_value = ?, updated_at = datetime('now'), updated_by = ? WHERE setting_key = ?"
      ).run(value, updatedBy, key);
    } else {
      this.db.prepare(
        "INSERT INTO system_settings (id, setting_key, setting_value, updated_at, updated_by) VALUES (?, ?, ?, datetime('now'), ?)"
      ).run(uuidv4(), key, value, updatedBy);
    }

    // Audit log
    this.db.prepare(
      "INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
    ).run(uuidv4(), updatedBy, 'SETTING_CHANGED', 'SYSTEM_SETTING', key, JSON.stringify({
      key,
      oldValue: existing ? existing.setting_value : null,
      newValue: value,
    }));

    return { success: true };
  }
}

module.exports = {
  SettingsRepository,
  BILLING_STOCK_MODE_KEY,
  BILLING_STOCK_MODE_WITH,
  BILLING_STOCK_MODE_WITHOUT,
  LICENSE_INSTALLED_AT_KEY,
  LICENSE_EXPIRES_AT_KEY,
  LICENSE_PERIOD_DAYS,
  LICENSE_WARNING_DAYS,
};
