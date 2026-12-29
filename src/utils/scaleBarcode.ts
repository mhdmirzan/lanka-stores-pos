/**
 * Scale / weighing barcode format:
 *   [AAAAAA][WWWWWW]  → 12 digits preferred
 *   AAAAAA = 6-digit scale item code (PLU), e.g. 000004
 *   WWWWWW = weight as xxx.xxx kg with NO decimal point
 *            e.g. 000080 → 0.080 kg, 001250 → 1.250 kg
 *
 * Example: 000004000080  → item 000004 × 0.080 kg
 *          (amount = per-kg price × 0.080)
 *
 * Scanners sometimes drop a leading zero in the weight (11 digits):
 *   00000400080 → treated as 000004 + 000080 → 0.080 kg
 *
 * Only applied when the PLU matches an active product with unit = KG.
 */

export const SCALE_PLU_LENGTH = 6;
export const SCALE_WEIGHT_DIGITS = 6;
export const SCALE_BARCODE_LENGTH = SCALE_PLU_LENGTH + SCALE_WEIGHT_DIGITS;

export interface ParsedScaleBarcode {
  scaleCode: string;
  weightKg: number;
  weightRaw: number;
}

export function sanitizeBarcodeDigits(input: string): string {
  return (input || '').replace(/\D/g, '');
}

/**
 * Normalize scanner digits into a 12-digit scale barcode:
 *   first 6 = PLU, last 6 = weight (xxx.xxx kg × 1000).
 */
export function extractScaleBarcodeDigits(input: string): string | null {
  const digits = sanitizeBarcodeDigits(input);
  if (!digits) return null;

  // Exact 12-digit scale label
  if (digits.length === 12) return digits;

  // 7–11 digits: PLU (6) + shorter weight → pad weight to 6
  // e.g. 00000400080 → 000004 + 00080 → 000004000080 (0.080 kg)
  if (digits.length >= 7 && digits.length < 12) {
    const plu = digits.slice(0, SCALE_PLU_LENGTH);
    const weightPart = digits.slice(SCALE_PLU_LENGTH).padStart(SCALE_WEIGHT_DIGITS, '0');
    return plu + weightPart;
  }

  // Some scanners append a check digit (13) or a leading prefix (14+)
  if (digits.length === 13) return digits.slice(0, 12);
  if (digits.length === 14) return digits.slice(1, 13);
  if (digits.length > 12 && digits.length <= 16) return digits.slice(-12);

  return null;
}

export function isScaleBarcodeCandidate(input: string): boolean {
  const digits = extractScaleBarcodeDigits(input);
  return !!digits && /^\d{12}$/.test(digits);
}

export function parseScaleBarcode(input: string): ParsedScaleBarcode | null {
  const raw = extractScaleBarcodeDigits(input);
  if (!raw || !/^\d{12}$/.test(raw)) return null;

  const scaleCode = raw.slice(0, SCALE_PLU_LENGTH);
  const weightRaw = parseInt(raw.slice(SCALE_PLU_LENGTH), 10);
  if (!Number.isFinite(weightRaw) || weightRaw <= 0) return null;

  // Last 6 digits = kilograms with 3 decimal places (xxx.xxx)
  // 000080 → 0.080 kg, 001250 → 1.250 kg
  const weightKg = Math.round(weightRaw) / 1000;
  return { scaleCode, weightKg, weightRaw };
}

/** Line amount for a scale scan: per-kg price × weight (2 decimal money). */
export function scaleLineAmount(pricePerKg: number, weightKg: number): number {
  return Math.round(Number(pricePerKg || 0) * Number(weightKg || 0) * 100) / 100;
}

/** Pad a numeric scale PLU to 6 digits (e.g. "2" → "000002"). */
export function normalizeScaleCode(code: string): string | null {
  const trimmed = (code || '').trim();
  if (!/^\d{1,6}$/.test(trimmed)) return null;
  return trimmed.padStart(SCALE_PLU_LENGTH, '0');
}

export function isValidScaleCode(code: string): boolean {
  return /^\d{6}$/.test((code || '').trim());
}

/** Next free 6-digit scale code from existing product item codes. */
export function suggestNextScaleCode(existingItemCodes: string[]): string {
  let max = 0;
  for (const code of existingItemCodes) {
    const normalized = normalizeScaleCode(String(code || ''));
    if (!normalized) continue;
    const num = parseInt(normalized, 10);
    if (num > max) max = num;
  }
  const next = Math.min(max + 1, 999999);
  return String(next || 1).padStart(SCALE_PLU_LENGTH, '0');
}

export function formatWeightKg(weightKg: number): string {
  return `${Number(weightKg).toFixed(3)} kg`;
}

/** Compare stored item_code to 6-digit scale PLU (handles 1 vs 000001). */
export function productMatchesScalePlu(itemCode: string, scalePlu: string): boolean {
  const plu = scalePlu.padStart(SCALE_PLU_LENGTH, '0');
  const stored = String(itemCode || '').trim().toUpperCase();
  if (!stored) return false;
  if (stored === plu || stored === scalePlu) return true;

  const storedNorm = normalizeScaleCode(stored);
  if (storedNorm && storedNorm === plu) return true;

  if (/^\d+$/.test(stored)) {
    const storedNum = parseInt(stored, 10);
    const pluNum = parseInt(plu, 10);
    if (Number.isFinite(storedNum) && Number.isFinite(pluNum) && storedNum === pluNum) {
      return true;
    }
  }
  return false;
}

/** Item-code lookup variants for numeric scale PLUs. */
export function scalePluLookupVariants(scalePlu: string): string[] {
  const plu = scalePlu.padStart(SCALE_PLU_LENGTH, '0');
  const variants = new Set<string>([plu, scalePlu]);
  if (/^\d+$/.test(plu)) {
    variants.add(String(parseInt(plu, 10)));
  }
  return [...variants];
}
