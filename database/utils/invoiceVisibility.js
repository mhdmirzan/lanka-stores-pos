/**
 * High-value bills (total_amount > LKR 10,000):
 * - Always saved in the database
 * - Visible to Super Admin and Admin in lists / reports / history
 * - Hidden from Cashier in lists / reports / history
 * - Printing after a completed sale is NOT blocked by this rule (POS always shows receipt)
 */
const HIDDEN_BILL_MIN_EXCLUSIVE = 10000;

/** SQL: hide high-value rows (use when viewer is neither Super Admin nor Admin) */
const SQL_HIDE_HIGH_VALUE_I = `i.total_amount <= ${HIDDEN_BILL_MIN_EXCLUSIVE}`;
const SQL_HIDE_HIGH_VALUE = `total_amount <= ${HIDDEN_BILL_MIN_EXCLUSIVE}`;

// Back-compat aliases
const SQL_VISIBLE_I = SQL_HIDE_HIGH_VALUE_I;
const SQL_VISIBLE = SQL_HIDE_HIGH_VALUE;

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

module.exports = {
  HIDDEN_BILL_MIN_EXCLUSIVE,
  SQL_HIDE_HIGH_VALUE_I,
  SQL_HIDE_HIGH_VALUE,
  SQL_VISIBLE_I,
  SQL_VISIBLE,
  isSuperAdminRole,
  isAdminOrSuperRole,
  isBillVisibleInUi,
  shouldHideHighValueBills,
};
