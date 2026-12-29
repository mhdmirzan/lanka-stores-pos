import * as XLSX from 'xlsx';
import type { Product } from '../types';
import { normalizeScaleCode } from './scaleBarcode';

export interface ParsedProductRow {
  rowNumber: number;
  itemCode: string;
  itemName: string;
  groupNumber: string;
  unit: 'PCS' | 'KG';
  quantity: number;
  minimumQuantity: number;
  cost: number;
  retailPrice: number;
  retailDiscount: number;
  wholesalePrice: number;
  error?: string;
}

const HEADER_ALIASES: Record<string, keyof Omit<ParsedProductRow, 'rowNumber' | 'error'>> = {
  item_code: 'itemCode',
  itemcode: 'itemCode',
  'item code': 'itemCode',
  code: 'itemCode',
  barcode: 'itemCode',
  sku: 'itemCode',
  plu: 'itemCode',

  item_name: 'itemName',
  itemname: 'itemName',
  'item name': 'itemName',
  name: 'itemName',
  product: 'itemName',
  product_name: 'itemName',
  'product name': 'itemName',
  title: 'itemName',
  description: 'itemName',

  group: 'groupNumber',
  'group #': 'groupNumber',
  'group no': 'groupNumber',
  group_no: 'groupNumber',
  group_number: 'groupNumber',
  'group number': 'groupNumber',
  groupnumber: 'groupNumber',

  unit: 'unit',
  uom: 'unit',

  quantity: 'quantity',
  qty: 'quantity',
  stock: 'quantity',
  opening_stock: 'quantity',
  'opening stock': 'quantity',
  count: 'quantity',

  minimum_quantity: 'minimumQuantity',
  'minimum quantity': 'minimumQuantity',
  min_qty: 'minimumQuantity',
  'min qty': 'minimumQuantity',
  min_stock: 'minimumQuantity',
  'min stock': 'minimumQuantity',
  reorder_level: 'minimumQuantity',

  cost: 'cost',
  cost_price: 'cost',
  'cost price': 'cost',
  buying_price: 'cost',
  'buying price': 'cost',
  purchase_price: 'cost',

  retail_price: 'retailPrice',
  'retail price': 'retailPrice',
  price: 'retailPrice',
  selling_price: 'retailPrice',
  'selling price': 'retailPrice',
  mrp: 'retailPrice',

  retail_discount: 'retailDiscount',
  'retail discount': 'retailDiscount',
  discount: 'retailDiscount',
  disc: 'retailDiscount',

  wholesale_price: 'wholesalePrice',
  'wholesale price': 'wholesalePrice',
  wholesale: 'wholesalePrice',
};

function normalizeHeader(raw: string): string {
  return String(raw || '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function toNumber(val: unknown, fallback = 0): number {
  if (val === null || val === undefined || val === '') return fallback;
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val).replace(/,/g, '').replace(/^rs\.?\s*/i, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parse an uploaded .xlsx, .xls, or .csv file into normalized product rows
 * with per-row validation errors.
 */
export async function parseProductFile(file: File): Promise<ParsedProductRow[]> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error('The uploaded file has no sheets.');
  }

  const sheet = workbook.Sheets[firstSheetName];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: '',
    raw: false,
  });

  if (!rawRows.length) {
    throw new Error('The uploaded file is empty.');
  }

  const parsed: ParsedProductRow[] = [];

  rawRows.forEach((raw, idx) => {
    const rowNumber = idx + 2; // Row 1 is header
    const mapped: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(raw)) {
      const target = HEADER_ALIASES[normalizeHeader(key)];
      if (target && (mapped[target] === undefined || mapped[target] === '')) {
        mapped[target] = value;
      }
    }

    const rawCode = String(mapped.itemCode ?? '').trim();
    const itemName = String(mapped.itemName ?? '').trim();
    const groupNumber = String(mapped.groupNumber ?? '').trim();

    // Skip completely blank trailing rows
    if (!rawCode && !itemName) return;

    const unitRaw = String(mapped.unit ?? 'PCS').trim().toUpperCase();
    const unit: 'PCS' | 'KG' = unitRaw === 'KG' || unitRaw === 'KGS' || unitRaw === 'KILOGRAM' ? 'KG' : 'PCS';

    let itemCode = rawCode.toUpperCase();
    if (unit === 'KG' && /^\d{1,6}$/.test(itemCode)) {
      itemCode = normalizeScaleCode(itemCode) || itemCode;
    }

    const quantity = toNumber(mapped.quantity, 0);
    const minimumQuantity = toNumber(mapped.minimumQuantity, 5);
    const cost = toNumber(mapped.cost, 0);
    const retailPrice = toNumber(mapped.retailPrice, 0);
    const retailDiscount = toNumber(mapped.retailDiscount, 0);
    const wholesalePrice = toNumber(mapped.wholesalePrice, 0);

    let error: string | undefined;
    if (!itemCode) {
      error = 'Missing item_code';
    } else if (!itemName) {
      error = 'Missing item_name';
    } else if (quantity < 0) {
      error = 'Quantity cannot be negative';
    } else if (retailPrice < 0 || cost < 0 || retailDiscount < 0 || wholesalePrice < 0) {
      error = 'Prices/discounts cannot be negative';
    }

    parsed.push({
      rowNumber,
      itemCode,
      itemName,
      groupNumber,
      unit,
      quantity,
      minimumQuantity,
      cost,
      retailPrice,
      retailDiscount,
      wholesalePrice,
      error,
    });
  });

  return parsed;
}

function buildExportRows(products: Product[], includeCost: boolean) {
  return products.map((p) => {
    const row: Record<string, string | number> = {
      group_number: p.group_number || '',
      item_code: p.item_code,
      item_name: p.item_name,
      unit: (p.unit || 'PCS').toUpperCase() === 'KG' ? 'KG' : 'PCS',
      quantity: Number(p.quantity || 0),
      minimum_quantity: Number(p.minimum_quantity || 0),
    };
    if (includeCost) {
      row.cost = Number(p.cost || 0);
    }
    row.price = Number(p.retail_price || 0);
    return row;
  });
}

function todayStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function exportProductsToExcel(products: Product[], includeCost = true): void {
  const rows = buildExportRows(products, includeCost);
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 16 },
    { wch: 32 },
    { wch: 8 },
    { wch: 12 },
    { wch: 16 },
    ...(includeCost ? [{ wch: 12 }] : []),
    { wch: 14 },
    { wch: 14 },
    { wch: 16 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Products');
  XLSX.writeFile(wb, `products-export-${todayStamp()}.xlsx`);
}

export function exportProductsToCsv(products: Product[], includeCost = true): void {
  const rows = buildExportRows(products, includeCost);
  const ws = XLSX.utils.json_to_sheet(rows);
  const csv = '\uFEFF' + XLSX.utils.sheet_to_csv(ws);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `products-export-${todayStamp()}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadImportTemplate(format: 'xlsx' | 'csv' = 'xlsx'): void {
  const sample = [
    {
      group_number: '1',
      item_code: 'ITEM-001',
      item_name: 'Ceylon Tea 200g',
      unit: 'PCS',
      quantity: 50,
      minimum_quantity: 5,
      cost: 180,
      price: 250,
    },
    {
      group_number: '2',
      item_code: '000001',
      item_name: 'White Sugar',
      unit: 'KG',
      quantity: 25,
      minimum_quantity: 5,
      cost: 210,
      price: 260,
    },
  ];
  const ws = XLSX.utils.json_to_sheet(sample);
  if (format === 'csv') {
    const csv = '\uFEFF' + XLSX.utils.sheet_to_csv(ws);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'products-import-template.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    return;
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Template');
  XLSX.writeFile(wb, 'products-import-template.xlsx');
}
