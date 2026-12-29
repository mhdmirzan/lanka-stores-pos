/** True if value looks like a user UUID (never show on bills/invoices). */
export function isUuidLike(value: unknown): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(value || '').trim()
  );
}

/**
 * Human cashier name for bills / invoices.
 * Never returns a UUID or other internal code.
 */
export function cashierDisplayName(source: {
  cashier_name?: string | null;
  cashierName?: string | null;
  cashier_username?: string | null;
  cashierUsername?: string | null;
  fullName?: string | null;
  full_name?: string | null;
  username?: string | null;
} | null | undefined): string {
  if (!source) return '';
  const candidates = [
    source.cashier_name,
    source.cashierName,
    source.fullName,
    source.full_name,
    source.cashier_username,
    source.cashierUsername,
    source.username,
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s && !isUuidLike(s)) return s;
  }
  return '';
}
