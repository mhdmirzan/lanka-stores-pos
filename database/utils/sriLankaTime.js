/**
 * Sri Lanka Standard Time helpers for Electron / SQLite layer.
 * All business "today" / display dates use Asia/Colombo.
 */
const SL_TIMEZONE = 'Asia/Colombo';

function slDateString(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function slToday() {
  return slDateString(new Date());
}

function slYearMonthNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SL_TIMEZONE,
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(new Date());
  return {
    year: Number(parts.find((p) => p.type === 'year')?.value || new Date().getFullYear()),
    month: Number(parts.find((p) => p.type === 'month')?.value || 1),
  };
}

module.exports = { SL_TIMEZONE, slDateString, slToday, slYearMonthNow };
