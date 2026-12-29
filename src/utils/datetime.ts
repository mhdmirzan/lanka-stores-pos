/** All user-facing dates/times use Sri Lanka Standard Time. */
export const SL_TIMEZONE = 'Asia/Colombo';

function asDate(value?: string | number | Date | null): Date | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const raw = String(value).trim();
  // SQLite datetime('now') is UTC without a zone — treat as UTC so Asia/Colombo is correct
  if (
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(raw) &&
    !/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)
  ) {
    const d = new Date(raw.replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Calendar date in Sri Lanka: YYYY-MM-DD */
export function slDateString(value?: string | number | Date | null): string {
  const d = asDate(value) ?? new Date();
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** Today's date in Sri Lanka: YYYY-MM-DD */
export function slToday(): string {
  return slDateString(new Date());
}

/** Date + time in Sri Lanka (e.g. for tables / dialogs). */
export function slDateTime(value?: string | number | Date | null): string {
  const d = asDate(value);
  if (!d) return String(value ?? '');
  return new Intl.DateTimeFormat('en-LK', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(d);
}

/** Date only in Sri Lanka. */
export function slDate(value?: string | number | Date | null): string {
  const d = asDate(value);
  if (!d) return String(value ?? '');
  return new Intl.DateTimeFormat('en-LK', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** Time only in Sri Lanka. */
export function slTime(
  value?: string | number | Date | null,
  opts?: { withSeconds?: boolean }
): string {
  const d = asDate(value);
  if (!d) return String(value ?? '');
  return new Intl.DateTimeFormat('en-LK', {
    timeZone: SL_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: opts?.withSeconds ? '2-digit' : undefined,
    hour12: true,
  }).format(d);
}

/**
 * Receipt line: 2026-10-14 9:38 pm (always Asia/Colombo).
 */
export function slReceiptDateTime(value?: string | number | Date | null): string {
  const d = asDate(value);
  if (!d) return String(value ?? '');

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(d);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value || '';

  const yyyy = get('year');
  const mm = get('month');
  const dd = get('day');
  const hour = get('hour');
  const minute = get('minute');
  const dayPeriod = get('dayPeriod').toLowerCase();

  return `${yyyy}-${mm}-${dd} ${hour}:${minute} ${dayPeriod}`;
}

/** Current Sri Lanka calendar year / month (1–12). */
export function slYearMonthNow(): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(new Date());
  const year = Number(parts.find((p) => p.type === 'year')?.value || new Date().getFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || 1);
  return { year, month };
}
