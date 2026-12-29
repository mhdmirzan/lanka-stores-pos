/**
 * High-value bills (total_amount > LKR 10,000):
 * - Saved normally
 * - Shown to Super Admin and Admin in history/reports
 * - Hidden from Cashier in history/reports
 * - Does NOT block printing the receipt right after a sale
 */
export const HIDDEN_BILL_MIN_EXCLUSIVE = 10000;

export function isSuperAdminRole(role?: string | null): boolean {
  const r = String(role || '')
    .toUpperCase()
    .trim()
    .replace(/[\s-]+/g, '_');
  return r === 'SUPER_ADMIN' || r === 'SUPERADMIN';
}

export function isAdminOrSuperRole(role?: string | null): boolean {
  const r = String(role || '')
    .toUpperCase()
    .trim()
    .replace(/[\s-]+/g, '_');
  return r === 'SUPER_ADMIN' || r === 'SUPERADMIN' || r === 'ADMIN';
}

export function isBillVisibleInUi(
  totalAmount?: number | null,
  viewerRole?: string | null
): boolean {
  if (isAdminOrSuperRole(viewerRole)) return true;
  return Number(totalAmount || 0) <= HIDDEN_BILL_MIN_EXCLUSIVE;
}

export function shouldHideHighValueBills(viewerRole?: string | null): boolean {
  return !isAdminOrSuperRole(viewerRole);
}
