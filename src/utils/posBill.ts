import type { CartItem } from '../types';

/**
 * Random bill number: INV-ABC-125
 * INV (fixed) + 3 letters + 3 digits = 9 characters of identity.
 */
export function generateBillNumber(): string {
  const letters = Array.from({ length: 3 }, () =>
    String.fromCharCode(65 + Math.floor(Math.random() * 26))
  ).join('');
  const digits = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
  return `INV-${letters}-${digits}`;
}

/** Draft bill number for in-progress carts (same format as finalized invoices). */
export function nextBillReference(): string {
  return generateBillNumber();
}

export function formatDeletedItemLabel(item: CartItem): string {
  const name = item.product.item_name.trim();
  const unit = (item.product.unit || 'PCS').toUpperCase();
  if (unit === 'KG') {
    const kg = Number(item.quantity);
    const kgStr =
      kg % 1 === 0 ? `${kg}kg` : `${kg.toFixed(3).replace(/\.?0+$/, '')}kg`;
    if (/\d\s*kg/i.test(name)) return name;
    return `${name} ${kgStr}`;
  }
  const pcs = Math.floor(item.quantity);
  if (pcs !== 1) return `${name} (${pcs} pcs)`;
  return name;
}

export function buildDeletionMessage(itemLabel: string, billReference: string): string {
  return `${itemLabel} has been deleted from the bill no: ${billReference}`;
}
