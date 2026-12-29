import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../hooks/useAuth';
import {
  productService,
  stockService,
  settingsService,
} from '../services/api';
import type { Product, StockMovement } from '../types';
import { slDateTime } from '../utils/datetime';

type PendingPriceChange = {
  itemCode: string;
  itemName: string;
  unit: string;
  quantity: number;
  minimumQuantity: number;
  cost: number;
  retailPrice: number;
  retailDiscount: number;
  wholesalePrice: number;
  existingPrice: number;
  existingQuantity: number;
  message: string;
};
import {
  Button,
  Input,
  Select,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  Dialog,
  ConfirmDialog,
  PageHeader,
  Toast,
  EmptyState,
} from '../components/common';
import { effectiveWholesalePrice } from '../utils/pricing';
import {
  normalizeScaleCode,
  suggestNextScaleCode,
} from '../utils/scaleBarcode';
import {
  parseProductFile,
  exportProductsToExcel,
  exportProductsToCsv,
  downloadImportTemplate,
  type ParsedProductRow,
} from '../utils/productImportExport';

type ItemCodeStatus = 'idle' | 'checking' | 'available' | 'exists';

export default function ProductsPage() {
  const { user } = useAuth();
  const userRole = (user?.role || '').toUpperCase();
  const isSuperAdmin = userRole === 'SUPER_ADMIN';
  const canManageProducts = isSuperAdmin || userRole === 'ADMIN';

  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(false);
  const [withStockMode, setWithStockMode] = useState(true);
  const [itemCodeStatus, setItemCodeStatus] = useState<ItemCodeStatus>('idle');
  const itemCodeCheckSeq = useRef(0);
  const itemCodeInputRef = useRef<HTMLInputElement>(null);
  const lastWarnedCodeRef = useRef<string>('');
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const [focusedProductId, setFocusedProductId] = useState<string | null>(null);
  const [lastAdded, setLastAdded] = useState<{
    itemCode: string;
    itemName: string;
    unit: string;
  } | null>(null);
  const [pendingPriceChange, setPendingPriceChange] = useState<PendingPriceChange | null>(null);
  const [confirmingPriceChange, setConfirmingPriceChange] = useState(false);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  /** Debounced query sent to indexed product search */
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'ACTIVE' | 'ALL' | 'INACTIVE'>('ACTIVE');
  const [unitFilter, setUnitFilter] = useState<'ALL' | 'PCS' | 'KG'>('ALL');
  const PAGE_SIZE = 50;
  const [currentPage, setCurrentPage] = useState(1);

  // Modals
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [adjustingProduct, setAdjustingProduct] = useState<Product | null>(null);
  const [historyProduct, setHistoryProduct] = useState<Product | null>(null);
  const [deletingProduct, setDeletingProduct] = useState<Product | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [productMovements, setProductMovements] = useState<StockMovement[]>([]);

  // Bulk Import (Excel / CSV) state
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [importRows, setImportRows] = useState<
    Array<ParsedProductRow & { alreadyExists?: boolean; duplicateInFile?: boolean }>
  >([]);
  const [importFileName, setImportFileName] = useState('');
  const [importDefaultGroup, setImportDefaultGroup] = useState('');
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<{ done: number; total: number } | null>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);

  // Feedback
  const [toast, setToast] = useState<{
    message: string;
    type: 'success' | 'error' | 'warning' | 'info';
  } | null>(null);

  const playFeedbackSound = (type: 'success' | 'warning' | 'error') => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();

      const tone = (
        freq: number,
        start: number,
        duration: number,
        wave: OscillatorType,
        volume = 0.14
      ) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = wave;
        osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
        gain.gain.setValueAtTime(volume, ctx.currentTime + start);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + duration);
        osc.start(ctx.currentTime + start);
        osc.stop(ctx.currentTime + start + duration);
      };

      if (type === 'success') {
        // Clear rising chime — item saved
        tone(523.25, 0, 0.12, 'triangle', 0.16);
        tone(659.25, 0.1, 0.14, 'triangle', 0.16);
        tone(783.99, 0.2, 0.18, 'triangle', 0.14);
      } else if (type === 'warning') {
        // Distinct double warning beep — already exists
        tone(440, 0, 0.14, 'square', 0.12);
        tone(330, 0.18, 0.2, 'square', 0.12);
      } else {
        tone(180, 0, 0.22, 'sawtooth', 0.12);
      }
    } catch {
      // Audio blocked / unsupported
    }
  };

  const showToast = (message: string, type: 'success' | 'error' | 'warning' | 'info' = 'info') => {
    setToast({ message, type });
  };

  const focusItemCode = (select = true) => {
    window.setTimeout(() => {
      const el = itemCodeInputRef.current;
      if (!el) return;
      el.focus();
      if (select) el.select();
    }, 60);
  };

  // Form State
  const [formData, setFormData] = useState({
    itemCode: '',
    itemName: '',
    groupNumber: '',
    unit: 'PCS' as 'PCS' | 'KG',
    quantity: 0,
    minimumQuantity: 5,
    cost: 0,
    retailPrice: 0,
    retailDiscount: 0,
    wholesalePrice: 0,
    isActive: 1,
  });

  const [adjustForm, setAdjustForm] = useState({
    quantityChange: 0,
    reason: '',
  });

  const loadData = async (options?: { silent?: boolean }) => {
    const silent = !!options?.silent;
    if (!silent) setLoading(true);
    try {
      const [pRes, modeRes] = await Promise.all([
        productService.list({
          search: debouncedSearch || undefined,
          lowStockOnly: lowStockOnly || undefined,
          isActive: statusFilter === 'ALL' ? undefined : (statusFilter === 'ACTIVE'),
        }),
        settingsService.get('BILLING_STOCK_MODE').catch(() => null),
      ]);
      if (modeRes?.success && modeRes?.setting?.setting_value) {
        setWithStockMode(String(modeRes.setting.setting_value).toUpperCase().trim() !== 'WITHOUT_STOCK');
      }
      if (pRes.success && pRes.products) {
        setProducts(pRes.products);
      }
    } catch (err: any) {
      showToast('Error loading stock: ' + err.message, 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  /** Keep the edited/adjusted row in view after a silent refresh (Admin + Super Admin). */
  const restoreProductRowPosition = (productId: string, savedScrollTop?: number) => {
    setFocusedProductId(productId);
    requestAnimationFrame(() => {
      const scroller = tableScrollRef.current;
      if (scroller && typeof savedScrollTop === 'number') {
        scroller.scrollTop = savedScrollTop;
      }
      const row = document.getElementById(`product-row-${productId}`);
      row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    window.setTimeout(() => {
      setFocusedProductId((current) => (current === productId ? null : current));
    }, 2200);
  };

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(searchQuery.trim()), 120);
    return () => window.clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    loadData();
  }, [debouncedSearch, lowStockOnly, statusFilter]);

  // Auto-dismiss toast so continuous add stays clear
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), toast.type === 'success' ? 2800 : 4000);
    return () => window.clearTimeout(t);
  }, [toast]);

  // After scan/type: green if item code is free, red if it already exists
  useEffect(() => {
    const modalOpen = isAddModalOpen || editingProduct !== null;
    const code = formData.itemCode.trim().toUpperCase();

    if (!modalOpen || !code) {
      setItemCodeStatus('idle');
      lastWarnedCodeRef.current = '';
      return;
    }

    setItemCodeStatus('checking');
    const seq = ++itemCodeCheckSeq.current;
    const timer = window.setTimeout(async () => {
      try {
        const res = await productService.list({ search: code });
        if (seq !== itemCodeCheckSeq.current) return;

        const match = (res.success && res.products
          ? res.products.find((p: Product) => (p.item_code || '').toUpperCase() === code)
          : null) || null;

        if (match && (!editingProduct || match.id !== editingProduct.id)) {
          setItemCodeStatus('exists');
          if (lastWarnedCodeRef.current !== code) {
            lastWarnedCodeRef.current = code;
            playFeedbackSound('warning');
            showToast(
              `Barcode ${code} exists (${match.item_name}). Same price adds stock; different price creates O/N versions.`,
              'warning'
            );
          }
        } else {
          setItemCodeStatus('available');
          if (lastWarnedCodeRef.current === code) {
            lastWarnedCodeRef.current = '';
          }
        }
      } catch {
        if (seq === itemCodeCheckSeq.current) {
          setItemCodeStatus('idle');
        }
      }
    }, 250);

    return () => window.clearTimeout(timer);
  }, [formData.itemCode, isAddModalOpen, editingProduct]);

  const fetchNextScaleCode = async () => {
    try {
      const res = await productService.list({});
      const codes = (res.success && res.products ? res.products : []).map((p: Product) => p.item_code);
      return suggestNextScaleCode(codes);
    } catch {
      return suggestNextScaleCode(products.map((p) => p.item_code));
    }
  };

  const resolveItemCodeForSave = (raw: string, unit: string) => {
    let itemCode = raw.trim().toUpperCase();
    if ((unit || '').toUpperCase() === 'KG') {
      const normalized = normalizeScaleCode(itemCode);
      if (normalized) itemCode = normalized;
    }
    return itemCode;
  };

  const openAddModal = () => {
    setItemCodeStatus('idle');
    lastWarnedCodeRef.current = '';
    setLastAdded(null);
    setFormData({
      itemCode: '',
      itemName: '',
      groupNumber: '',
      unit: 'PCS',
      quantity: 0,
      minimumQuantity: 5,
      cost: 0,
      retailPrice: 0,
      retailDiscount: 0,
      wholesalePrice: 0,
      isActive: 1,
    });
    setIsAddModalOpen(true);
    focusItemCode(false);
  };

  const openEditModal = async (product: Product) => {
    setItemCodeStatus('idle');
    setEditingProduct(product);
    setFormData({
      itemCode: product.item_code,
      itemName: product.item_name,
      groupNumber: product.group_number || '',
      unit: ((product.unit || '').toUpperCase() === 'KG' ? 'KG' : 'PCS') as 'PCS' | 'KG',
      quantity: product.quantity,
      minimumQuantity: product.minimum_quantity,
      cost: product.cost,
      retailPrice: product.retail_price,
      retailDiscount: product.retail_discount,
      wholesalePrice: product.wholesale_price,
      isActive: product.is_active,
    });
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.itemCode.trim() || !formData.itemName.trim()) {
      playFeedbackSound('error');
      showToast('Item code and product name are mandatory', 'error');
      focusItemCode();
      return;
    }
    if (formData.retailPrice < 0) {
      playFeedbackSound('error');
      showToast('Retail price must be a valid positive amount', 'error');
      return;
    }

    const unit = formData.unit || 'PCS';
    const itemCode = resolveItemCodeForSave(formData.itemCode, unit);
    const itemName = formData.itemName.trim();

    // Keep form field in sync if we padded a numeric scale code (e.g. 1 → 000001)
    if (itemCode !== formData.itemCode.trim().toUpperCase()) {
      setFormData((prev) => ({ ...prev, itemCode }));
    }

    try {
      if (editingProduct) {
        const res = await productService.update({
          id: editingProduct.id,
          itemCode,
          itemName,
          groupNumber: formData.groupNumber.trim(),
          unit,
          minimumQuantity: Number(formData.minimumQuantity),
          cost: isSuperAdmin ? Number(formData.cost) : Number(editingProduct.cost || 0),
          retailPrice: Number(formData.retailPrice),
          retailDiscount: Number(formData.retailDiscount),
          wholesalePrice: Number(formData.wholesalePrice),
          isActive: formData.isActive,
        });

        if (res.success) {
          playFeedbackSound('success');
          showToast(`Updated: ${itemCode} — ${itemName}`, 'success');
          const editedId = editingProduct.id;
          const savedScrollTop = tableScrollRef.current?.scrollTop;
          setEditingProduct(null);
          await loadData({ silent: true });
          restoreProductRowPosition(editedId, savedScrollTop);
        } else {
          playFeedbackSound('error');
          showToast(res.error || 'Failed to update product', 'error');
        }
      } else {
        await submitCreateOrReceive({
          itemCode,
          itemName,
          groupNumber: formData.groupNumber.trim(),
          unit,
          quantity: Number(formData.quantity) || 0,
          minimumQuantity: Number(formData.minimumQuantity) || 5,
          cost: isSuperAdmin ? (Number(formData.cost) || 0) : 0,
          retailPrice: Number(formData.retailPrice) || 0,
          retailDiscount: Number(formData.retailDiscount) || 0,
          wholesalePrice: Number(formData.wholesalePrice) || 0,
          confirmPriceChange: false,
        });
      }
    } catch (err: any) {
      playFeedbackSound('error');
      showToast(err.message || 'Error saving product', 'error');
    }
  };

  const resetAddFormAfterSave = async (itemCode: string, itemName: string, unit: string) => {
    setLastAdded({ itemCode, itemName, unit });
    setItemCodeStatus('idle');
    lastWarnedCodeRef.current = '';
    const keepKg = unit.toUpperCase() === 'KG';
    const nextCode = keepKg ? await fetchNextScaleCode() : '';
    setFormData({
      itemCode: nextCode,
      itemName: '',
      groupNumber: formData.groupNumber || '',
      unit: (unit.toUpperCase() === 'KG' ? 'KG' : 'PCS') as 'PCS' | 'KG',
      quantity: 0,
      minimumQuantity: formData.minimumQuantity || 5,
      cost: 0,
      retailPrice: 0,
      retailDiscount: 0,
      wholesalePrice: 0,
      isActive: 1,
    });
    loadData();
    focusItemCode(false);
  };

  const submitCreateOrReceive = async (payload: {
    itemCode: string;
    itemName: string;
    groupNumber?: string;
    unit: string;
    quantity: number;
    minimumQuantity: number;
    cost: number;
    retailPrice: number;
    retailDiscount: number;
    wholesalePrice: number;
    confirmPriceChange: boolean;
  }) => {
    const res = await productService.createOrReceive({
      ...payload,
      createdBy: user?.id,
    });

    if (res.success) {
      playFeedbackSound('success');
      const msg = res.message
        || (res.restocked
          ? `Stock updated: ${payload.itemCode}`
          : res.priceVersionCreated
            ? `Price versions O/N created for ${payload.itemCode}`
            : `Added: ${payload.itemCode} — ${payload.itemName}`);
      showToast(msg, 'success');
      setPendingPriceChange(null);
      await resetAddFormAfterSave(payload.itemCode, payload.itemName, payload.unit);
      return;
    }

    if (res.priceChangeDetected) {
      playFeedbackSound('warning');
      setPendingPriceChange({
        itemCode: payload.itemCode,
        itemName: payload.itemName,
        unit: payload.unit,
        quantity: payload.quantity,
        minimumQuantity: payload.minimumQuantity,
        cost: payload.cost,
        retailPrice: payload.retailPrice,
        retailDiscount: payload.retailDiscount,
        wholesalePrice: payload.wholesalePrice,
        existingPrice: Number(res.existingProduct?.existingPrice ?? 0),
        existingQuantity: Number(res.existingProduct?.existingQuantity ?? 0),
        message: res.message || 'Price Change Detected',
      });
      return;
    }

    playFeedbackSound('error');
    showToast(res.error || 'Failed to save product', 'error');
  };

  const confirmPendingPriceChange = async () => {
    if (!pendingPriceChange) return;
    setConfirmingPriceChange(true);
    try {
      await submitCreateOrReceive({
        itemCode: pendingPriceChange.itemCode,
        itemName: pendingPriceChange.itemName,
        unit: pendingPriceChange.unit,
        quantity: pendingPriceChange.quantity,
        minimumQuantity: pendingPriceChange.minimumQuantity,
        cost: pendingPriceChange.cost,
        retailPrice: pendingPriceChange.retailPrice,
        retailDiscount: pendingPriceChange.retailDiscount,
        wholesalePrice: pendingPriceChange.wholesalePrice,
        confirmPriceChange: true,
      });
    } finally {
      setConfirmingPriceChange(false);
    }
  };

  const handleDeleteProduct = async () => {
    if (!deletingProduct) return;
    setIsDeleting(true);
    try {
      const res = await productService.delete(deletingProduct.id);
      if (res.success) {
        showToast(res.message || 'Product deleted successfully', 'success');
        setDeletingProduct(null);
        if (editingProduct && editingProduct.id === deletingProduct.id) {
          setEditingProduct(null);
        }
        loadData();
      } else {
        showToast(res.error || 'Failed to delete product', 'error');
      }
    } catch (err: any) {
      showToast(err.message || 'Error deleting product', 'error');
    } finally {
      setIsDeleting(false);
    }
  };

  // Stock Adjustment
  const openAdjustModal = (product: Product) => {
    setAdjustingProduct(product);
    setAdjustForm({
      quantityChange: 0,
      reason: '',
    });
  };

  const handleAdjustStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustingProduct) return;
    if (adjustForm.quantityChange === 0) {
      showToast('Adjustment quantity cannot be 0', 'error');
      return;
    }
    if (!adjustForm.reason.trim()) {
      showToast('Reason for adjustment is mandatory', 'error');
      return;
    }

    try {
      const res = await stockService.adjust({
        productId: adjustingProduct.id,
        quantity: Number(adjustForm.quantityChange),
        reason: adjustForm.reason.trim(),
        adjustedBy: user?.id,
      });

      if (res.success) {
        showToast('Stock adjusted successfully', 'success');
        const adjustedId = adjustingProduct.id;
        const savedScrollTop = tableScrollRef.current?.scrollTop;
        setAdjustingProduct(null);
        await loadData({ silent: true });
        restoreProductRowPosition(adjustedId, savedScrollTop);
      } else {
        showToast(res.error || 'Failed to adjust stock', 'error');
      }
    } catch (err: any) {
      showToast(err.message || 'Error adjusting stock', 'error');
    }
  };

  // View Stock History
  const openHistoryModal = async (product: Product) => {
    setHistoryProduct(product);
    const res = await stockService.movements({ productId: product.id });
    if (res.success && res.movements) {
      setProductMovements(res.movements);
    }
  };

  // Bulk Export (Excel / CSV)
  const handleExportExcel = () => {
    if (!displayedProducts.length) {
      showToast('No products to export', 'warning');
      return;
    }
    try {
      exportProductsToExcel(displayedProducts, isSuperAdmin);
      showToast(`Exported ${displayedProducts.length} products to Excel (.xlsx)`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Excel export failed', 'error');
    }
  };

  const handleExportCsv = () => {
    if (!displayedProducts.length) {
      showToast('No products to export', 'warning');
      return;
    }
    try {
      exportProductsToCsv(displayedProducts, isSuperAdmin);
      showToast(`Exported ${displayedProducts.length} products to CSV`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'CSV export failed', 'error');
    }
  };

  // Bulk Import (Excel / CSV) — always skips items already in stock
  const openImportModal = () => {
    setImportRows([]);
    setImportFileName('');
    setImportDefaultGroup('');
    setImportProgress(null);
    setIsImportModalOpen(true);
    if (importFileInputRef.current) {
      importFileInputRef.current.value = '';
    }
  };

  const handleImportFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const rows = await parseProductFile(file);

      // Load existing item codes so already-available stock is flagged and never re-added
      const existingCodes = new Set<string>();
      try {
        const allRes = await productService.list({});
        if (allRes?.success && Array.isArray(allRes.products)) {
          for (const p of allRes.products) {
            if (p?.item_code) existingCodes.add(String(p.item_code).trim().toUpperCase());
          }
        }
      } catch {}

      const seenInFile = new Set<string>();
      const annotated = rows.map((r) => {
        const codeUpper = r.itemCode.trim().toUpperCase();
        if (r.error) return r;
        if (existingCodes.has(codeUpper)) {
          return { ...r, alreadyExists: true };
        }
        if (seenInFile.has(codeUpper)) {
          return { ...r, duplicateInFile: true };
        }
        seenInFile.add(codeUpper);
        return r;
      });

      setImportFileName(file.name);
      setImportRows(annotated);
      if (!annotated.length) {
        showToast('No product rows found in the selected file', 'warning');
      }
    } catch (err: any) {
      setImportRows([]);
      setImportFileName('');
      showToast(err?.message || 'Could not read Excel/CSV file', 'error');
    }
  };

  const handleRunBulkImport = async () => {
    const newRows = importRows.filter((r) => !r.error && !r.alreadyExists && !r.duplicateInFile);
    const preSkipped = importRows.filter((r) => r.alreadyExists || r.duplicateInFile).length;
    if (!newRows.length) {
      showToast(
        preSkipped > 0
          ? `All ${preSkipped} item(s) are already in stock — nothing added`
          : 'No valid new rows to import',
        'warning'
      );
      return;
    }

    setIsImporting(true);
    setImportProgress({ done: 0, total: newRows.length });

    // Re-verify existing codes right before inserting so existing stock is never modified
    const existingCodes = new Set<string>();
    try {
      const allRes = await productService.list({});
      if (allRes?.success && Array.isArray(allRes.products)) {
        for (const p of allRes.products) {
          if (p?.item_code) existingCodes.add(String(p.item_code).trim().toUpperCase());
        }
      }
    } catch {}

    let created = 0;
    let skipped = preSkipped;
    let failed = 0;

    for (let i = 0; i < newRows.length; i++) {
      const row = newRows[i];
      const codeUpper = row.itemCode.trim().toUpperCase();

      if (existingCodes.has(codeUpper)) {
        skipped += 1;
        setImportProgress({ done: i + 1, total: newRows.length });
        continue;
      }

      try {
        const res = await productService.createOrReceive({
          itemCode: codeUpper,
          itemName: row.itemName,
          groupNumber: row.groupNumber || importDefaultGroup.trim(),
          unit: row.unit,
          quantity: row.quantity,
          minimumQuantity: row.minimumQuantity,
          cost: isSuperAdmin ? row.cost : 0,
          retailPrice: row.retailPrice,
          retailDiscount: row.retailDiscount,
          wholesalePrice: row.wholesalePrice,
          createdBy: user?.id,
          confirmPriceChange: true,
        });

        if (res?.success) {
          created += 1;
          existingCodes.add(codeUpper);
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }

      setImportProgress({ done: i + 1, total: newRows.length });
    }

    setIsImporting(false);
    setIsImportModalOpen(false);
    await loadData();

    const parts = [];
    if (created > 0) parts.push(`${created} new added`);
    if (skipped > 0) parts.push(`${skipped} already in stock (skipped)`);
    if (failed > 0) parts.push(`${failed} failed`);
    playFeedbackSound(failed > 0 && created === 0 ? 'error' : 'success');
    showToast(`Import complete: ${parts.join(', ') || '0 items'}`, failed > 0 ? 'warning' : 'success');
  };

  const lowStockCount = products.filter((p) => p.quantity <= p.minimum_quantity).length;

  const displayedProducts = products.filter((p) => {
    if (unitFilter === 'ALL') return true;
    const unit = (p.unit || 'PCS').toUpperCase() === 'KG' ? 'KG' : 'PCS';
    return unit === unitFilter;
  });

  const totalPages = Math.max(1, Math.ceil(displayedProducts.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedProducts = displayedProducts.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [debouncedSearch, lowStockOnly, statusFilter, unitFilter]);

  return (
    <div className="p-4 h-full flex flex-col select-none gap-3 bg-[var(--pos-bg)]">
      {/* Toast above dialogs so add-product feedback is always visible */}
      {toast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[100] w-[min(92vw,28rem)] px-2 pointer-events-auto">
          <Toast
            message={toast.message}
            type={toast.type}
            onClose={() => setToast(null)}
            className="shadow-lg text-sm font-semibold py-3"
          />
        </div>
      )}

      {/* Page Header */}
      <PageHeader
        title="Stock"
        subtitle="Product inventory and price management"
        count={displayedProducts.length}
        actions={
          <div className="flex items-center gap-2">
            {withStockMode && lowStockCount > 0 && (
              <Button
                variant={lowStockOnly ? 'danger' : 'secondary'}
                size="sm"
                onClick={() => setLowStockOnly(!lowStockOnly)}
              >
                {lowStockOnly ? 'Showing Low Stock' : `${lowStockCount} Low Stock`}
              </Button>
            )}

            {canManageProducts && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleExportExcel}
                  title="Export products to Excel (.xlsx)"
                >
                  Export Excel
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleExportCsv}
                  title="Export products to CSV (.csv)"
                >
                  Export CSV
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={openImportModal}
                  title="Bulk import products from Excel or CSV"
                >
                  Import Excel/CSV
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={openAddModal}
                >
                  + Add Product
                </Button>
              </>
            )}
          </div>
        }
      />

      {/* Search & Filter Bar */}
      <div className="flex flex-wrap gap-2 items-center shrink-0 py-1">
        <div className="flex-1 min-w-[240px]">
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search product code or name..."
          />
        </div>

        <div className="w-36">
          <Select
            value={unitFilter}
            onChange={(e) => setUnitFilter(e.target.value as 'ALL' | 'PCS' | 'KG')}
            options={[
              { value: 'ALL', label: 'All Units' },
              { value: 'PCS', label: 'Pieces (PCS)' },
              { value: 'KG', label: 'Kilograms (KG)' },
            ]}
          />
        </div>

        <div className="w-40">
          <Select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            options={[
              { value: 'ACTIVE', label: 'Active Products' },
              { value: 'ALL', label: 'All Products' },
              { value: 'INACTIVE', label: 'Archived / Inactive' },
            ]}
          />
        </div>

        {(searchQuery || lowStockOnly || statusFilter !== 'ACTIVE' || unitFilter !== 'ALL') && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearchQuery('');
              setLowStockOnly(false);
              setStatusFilter('ACTIVE');
              setUnitFilter('ALL');
            }}
          >
            Clear Filters
          </Button>
        )}
      </div>

      {/* Products Data Table */}
      <div ref={tableScrollRef} className="pos-card flex-1 overflow-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead align="center">Group #</TableHead>
              <TableHead>Code</TableHead>
              <TableHead>Product</TableHead>
              <TableHead align="center">Unit</TableHead>
              {withStockMode && <TableHead align="right">Stock</TableHead>}
              {withStockMode && <TableHead align="right">Min Alert</TableHead>}
              {isSuperAdmin && <TableHead align="right">Cost</TableHead>}
              <TableHead align="right">Price</TableHead>
              <TableHead align="center">Status</TableHead>
              <TableHead align="right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={(isSuperAdmin ? 10 : 9) - (withStockMode ? 0 : 2)} className="py-12 text-center text-[var(--pos-text-muted)]">
                  Loading stock data...
                </TableCell>
              </TableRow>
            ) : displayedProducts.length === 0 ? (
              <TableRow>
                <TableCell colSpan={(isSuperAdmin ? 10 : 9) - (withStockMode ? 0 : 2)} className="py-12 text-center">
                  <EmptyState
                    title="No products found"
                    description="Try adjusting your search criteria or add a new product."
                  />
                </TableCell>
              </TableRow>
            ) : (
              paginatedProducts.map((p) => {
                const isLowStock = p.quantity <= p.minimum_quantity;
                const isKg = (p.unit || '').toUpperCase() === 'KG';
                const isFocused = focusedProductId === p.id;
                return (
                  <TableRow
                    key={p.id}
                    id={`product-row-${p.id}`}
                    selected={isFocused}
                    className={isFocused ? 'ring-1 ring-inset ring-blue-300' : undefined}
                  >
                    <TableCell align="center" monospace className="text-xs font-bold text-[var(--pos-accent)]">
                      {p.group_number || '—'}
                    </TableCell>
                    <TableCell monospace className="font-semibold text-xs text-[var(--pos-text)]">
                      {p.item_code}
                    </TableCell>
                    <TableCell className="font-medium text-[var(--pos-text)]">
                      <div className="flex flex-col gap-0.5">
                        <span>{p.item_name}</span>
                        {p.has_multiple_prices && (
                          <span className="inline-flex w-fit items-center px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-violet-50 text-violet-800 border border-violet-200">
                            Multiple Prices
                          </span>
                        )}
                        {withStockMode && p.price_versions && p.price_versions.filter((v) => Number(v.quantity) > 0).length > 0 && (
                          <div className="text-[10px] font-mono text-[var(--pos-text-muted)] space-y-0.5">
                            {p.price_versions
                              .filter((v) => Number(v.quantity) > 0)
                              .map((v) => (
                                <div key={v.version}>
                                  {v.version} — Rs. {Number(v.retail_price).toFixed(2)} —{' '}
                                  {(p.unit || '').toUpperCase() === 'KG'
                                    ? `${Number(v.quantity).toFixed(3)} kg`
                                    : `${Math.floor(v.quantity)} units`}
                                </div>
                              ))}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell align="center">
                      {isKg ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                          kg
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-bold bg-blue-50 text-blue-800 border border-blue-200">
                          pcs
                        </span>
                      )}
                    </TableCell>
                    {withStockMode && (
                      <TableCell align="right" monospace className="text-xs">
                        {p.quantity == null || Number(p.quantity) === 0 ? (
                          <span className="text-[var(--pos-text-muted)]">—</span>
                        ) : isLowStock ? (
                          <span className="text-[var(--pos-danger)] font-bold">
                            {isKg ? `${Number(p.quantity).toFixed(3)}` : `${Math.floor(p.quantity)}`}
                          </span>
                        ) : (
                          <span className="font-semibold text-[var(--pos-text)]">
                            {isKg ? `${Number(p.quantity).toFixed(3)}` : `${Math.floor(p.quantity)}`}
                          </span>
                        )}
                      </TableCell>
                    )}
                    {withStockMode && (
                      <TableCell align="right" monospace className="text-xs text-[var(--pos-text-muted)]">
                        {isKg ? `${Number(p.minimum_quantity).toFixed(3)}` : `${Math.floor(p.minimum_quantity)}`}
                      </TableCell>
                    )}
                    {isSuperAdmin && (
                      <TableCell align="right" monospace className="text-xs text-[var(--pos-text-muted)]">
                        {p.cost.toFixed(2)}
                      </TableCell>
                    )}
                    <TableCell align="right" monospace className="text-xs font-semibold text-[var(--pos-text)]">
                      Rs. {p.retail_price.toFixed(2)}
                    </TableCell>
                    <TableCell align="center">
                      <span
                        className={`text-[10px] font-semibold uppercase px-2 py-0.5 rounded ${p.is_active
                          ? 'bg-emerald-50 text-[var(--pos-success)] border border-emerald-200'
                          : 'bg-slate-100 text-[var(--pos-text-muted)] border border-slate-200'
                          }`}
                      >
                        {p.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </TableCell>
                    <TableCell align="right">
                      <div className="flex items-center justify-end gap-1.5">
                        {canManageProducts && (
                          <>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => openEditModal(p)}
                            >
                              Edit
                            </Button>
                            {withStockMode && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => openAdjustModal(p)}
                              >
                                Adjust
                              </Button>
                            )}
                          </>
                        )}
                        {withStockMode && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openHistoryModal(p)}
                            title="Audit Trail"
                          >
                            History
                          </Button>
                        )}
                        {canManageProducts && (
                          <Button
                            variant="danger"
                            size="sm"
                            className="text-rose-600 hover:text-white hover:bg-rose-600 border border-rose-200"
                            onClick={() => setDeletingProduct(p)}
                            title="Delete Product"
                          >
                            Delete
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination Bar (max 50 items per page) */}
      {displayedProducts.length > PAGE_SIZE && (
        <div className="shrink-0 flex items-center justify-between gap-2 px-1 text-xs text-[var(--pos-text-muted)]">
          <span>
            Showing{' '}
            <strong className="text-[var(--pos-text)]">
              {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, displayedProducts.length)}
            </strong>{' '}
            of <strong className="text-[var(--pos-text)]">{displayedProducts.length}</strong> items
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={safePage <= 1}
              onClick={() => {
                setCurrentPage((p) => Math.max(1, p - 1));
                tableScrollRef.current?.scrollTo({ top: 0 });
              }}
            >
              Previous
            </Button>
            <span className="font-mono font-semibold text-[var(--pos-text)]">
              Page {safePage} / {totalPages}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={safePage >= totalPages}
              onClick={() => {
                setCurrentPage((p) => Math.min(totalPages, p + 1));
                tableScrollRef.current?.scrollTo({ top: 0 });
              }}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {/* Add / Edit Product Dialog (Clean Grouped Form per Section 18) */}
      <Dialog
        isOpen={isAddModalOpen || editingProduct !== null}
        onClose={() => {
          setIsAddModalOpen(false);
          setEditingProduct(null);
          setItemCodeStatus('idle');
          setLastAdded(null);
          lastWarnedCodeRef.current = '';
        }}
        title={editingProduct ? 'Edit Product' : 'Add Product'}
        size="lg"
      >
        <form onSubmit={handleSaveProduct} className="space-y-4">
          {!editingProduct && lastAdded && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/90 px-3 py-2">
              <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-800 mb-1.5">
                Last added
              </div>
              <div className="flex items-center justify-between gap-2 text-xs text-emerald-950">
                <span className="font-mono font-semibold shrink-0">{lastAdded.itemCode}</span>
                <span className="truncate flex-1 text-emerald-900/90">{lastAdded.itemName}</span>
                <span className="text-[10px] font-bold text-emerald-700 shrink-0">
                  {(lastAdded.unit || 'PCS').toUpperCase()}
                </span>
              </div>
            </div>
          )}

          {/* SECTION 1: PRODUCT INFORMATION */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--pos-text-muted)] mb-2 border-b border-[var(--pos-border)] pb-1">
              Product Information
            </h3>
            <div className="grid grid-cols-1 gap-3">
              <Input
                ref={itemCodeInputRef}
                label={(formData.unit || '').toUpperCase() === 'KG' ? 'Scale Code (Item Code) *' : 'Item Code *'}
                required
                value={formData.itemCode}
                onChange={(e) =>
                  setFormData({ ...formData, itemCode: e.target.value.toUpperCase() })
                }
                placeholder={(formData.unit || '').toUpperCase() === 'KG' ? '000001' : undefined}
                monospace
                autoFocus={!editingProduct}
                error={undefined}
                helperText={
                  itemCodeStatus === 'exists'
                    ? 'Barcode exists — same price adds stock; different price asks to create O/N versions'
                    : itemCodeStatus === 'checking'
                      ? 'Checking item code…'
                      : itemCodeStatus === 'available'
                        ? ((formData.unit || '').toUpperCase() === 'KG'
                          ? 'Scale code available — first 6 digits of the 12-digit scale barcode'
                          : 'Item code is available')
                        : ((formData.unit || '').toUpperCase() === 'KG'
                          ? 'Use 6 digits: 000001, 000002, 000003… (onion, potato, sugar, …)'
                          : undefined)
                }
                rightIcon={
                  itemCodeStatus === 'exists' ? (
                    <svg className="w-5 h-5 text-rose-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-label="Item code already exists">
                      <circle cx="12" cy="12" r="9" strokeWidth="2" />
                      <path strokeLinecap="round" strokeWidth="2" d="M15 9l-6 6M9 9l6 6" />
                    </svg>
                  ) : itemCodeStatus === 'available' ? (
                    <svg className="w-5 h-5 text-emerald-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-label="Item code available">
                      <circle cx="12" cy="12" r="9" strokeWidth="2" />
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8.5 12.5l2.5 2.5 4.5-5" />
                    </svg>
                  ) : itemCodeStatus === 'checking' ? (
                    <span className="w-4 h-4 rounded-full border-2 border-slate-300 border-t-slate-500 animate-spin" aria-label="Checking" />
                  ) : undefined
                }
              />
            </div>
            <div className="mt-3 grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="sm:col-span-3">
                <Input
                  label="Product Name *"
                  required
                  value={formData.itemName}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, itemName: e.target.value }))
                  }
                />
              </div>
              <div>
                <Input
                  label="Group #"
                  value={formData.groupNumber}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, groupNumber: e.target.value.trim() }))
                  }
                  placeholder="e.g. 1"
                  monospace
                />
              </div>
            </div>

            {/* Measurement Unit Selection (Prominent in Section 1) */}
            <div className="mt-3">
              <label className="block text-xs font-semibold text-slate-700 tracking-wide mb-1.5">
                Measurement Unit *
              </label>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setFormData((prev) => ({
                      ...prev,
                      unit: 'PCS',
                      quantity: Math.floor(prev.quantity),
                      minimumQuantity: Math.floor(prev.minimumQuantity),
                    }));
                  }}
                  className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg border text-xs font-bold transition-all cursor-pointer ${(formData.unit || '').toUpperCase() === 'PCS'
                    ? 'bg-blue-50 border-blue-500 text-blue-800 ring-2 ring-blue-500/20 shadow-xs'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                >
                  <span className={`w-2.5 h-2.5 rounded-full ${(formData.unit || '').toUpperCase() === 'PCS' ? 'bg-blue-600' : 'bg-slate-300'}`}></span>
                  Pieces (Count / Pcs)
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    let nextCode = '';
                    if (!editingProduct && !formData.itemCode.trim()) {
                      nextCode = await fetchNextScaleCode();
                    }
                    setFormData((prev) => ({
                      ...prev,
                      unit: 'KG',
                      itemCode: prev.itemCode.trim() || nextCode,
                    }));
                  }}
                  className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg border text-xs font-bold transition-all cursor-pointer ${(formData.unit || '').toUpperCase() === 'KG'
                    ? 'bg-amber-50 border-amber-500 text-amber-800 ring-2 ring-amber-500/20 shadow-xs'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                >
                  <span className={`w-2.5 h-2.5 rounded-full ${(formData.unit || '').toUpperCase() === 'KG' ? 'bg-amber-600' : 'bg-slate-300'}`}></span>
                  Kilograms (Weight / Kg)
                </button>
              </div>
              {(formData.unit || '').toUpperCase() === 'KG' && (
                <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
                  <div className="font-bold mb-0.5">Scale barcode (12 digits)</div>
                  <div>
                    Label format: <span className="font-mono font-semibold">AAAAAA</span>
                    <span className="font-mono font-semibold text-amber-700">WWWWWW</span>
                    {' '}— first 6 = this scale code, last 6 = weight as xxx.xxx kg with no decimal
                    (e.g. <span className="font-mono">000004000080</span> = item 000004 @ 0.080 kg;
                    amount = price/kg × 0.080).
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* SECTION 2: PRICING */}
          <div className="pt-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--pos-text-muted)] mb-2 border-b border-[var(--pos-border)] pb-1">
              Pricing
            </h3>
            <div className={`grid ${isSuperAdmin ? 'grid-cols-2' : 'grid-cols-1'} gap-3`}>
              {isSuperAdmin && (
                <Input
                  label="Cost Price"
                  type="number"
                  step="0.01"
                  min="0"
                  value={formData.cost}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, cost: parseFloat(e.target.value) || 0 }))
                  }
                  monospace
                />
              )}
              <Input
                label="Price *"
                type="number"
                step="0.01"
                min="0"
                required
                value={formData.retailPrice}
                onChange={(e) =>
                  setFormData((prev) => ({
                    ...prev,
                    retailPrice: parseFloat(e.target.value) || 0,
                  }))
                }
                monospace
              />
            </div>
          </div>

          {/* SECTION 3: INVENTORY (shown only when Billing With Stock Count is enabled) */}
          {withStockMode && (
            <div className="pt-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--pos-text-muted)] mb-2 border-b border-[var(--pos-border)] pb-1">
                Inventory & Thresholds
              </h3>
            <div className={`grid ${editingProduct ? 'grid-cols-2' : 'grid-cols-2'} gap-3`}>
              {!editingProduct && (
                <Input
                  label={`Initial Stock (${(formData.unit || '').toUpperCase() === 'KG' ? 'Kilograms - e.g. 1.500' : 'Pieces - Integer Only'})`}
                  type="number"
                  step={(formData.unit || '').toUpperCase() === 'KG' ? 'any' : '1'}
                  min="0"
                  value={(formData.unit || '').toUpperCase() === 'KG' ? formData.quantity : (formData.quantity === 0 ? 0 : Math.floor(formData.quantity))}
                  onKeyDown={(e) => {
                    if ((formData.unit || '').toUpperCase() === 'PCS' && (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E' || e.key === '+')) {
                      e.preventDefault();
                    }
                  }}
                  onChange={(e) => {
                    if ((formData.unit || '').toUpperCase() === 'PCS') {
                      const clean = e.target.value.replace(/[^0-9]/g, '');
                      setFormData((prev) => ({
                        ...prev,
                        quantity: clean === '' ? 0 : parseInt(clean, 10),
                      }));
                    } else {
                      setFormData((prev) => ({
                        ...prev,
                        quantity: parseFloat(e.target.value) || 0,
                      }));
                    }
                  }}
                  monospace
                />
              )}
              <Input
                label={`Min Alert Stock (${(formData.unit || '').toUpperCase() === 'KG' ? 'Kilograms - e.g. 2.000' : 'Pieces - Integer Only'})`}
                type="number"
                step={(formData.unit || '').toUpperCase() === 'KG' ? 'any' : '1'}
                min="0"
                value={(formData.unit || '').toUpperCase() === 'KG' ? formData.minimumQuantity : (formData.minimumQuantity === 0 ? 0 : Math.floor(formData.minimumQuantity))}
                onKeyDown={(e) => {
                  if ((formData.unit || '').toUpperCase() === 'PCS' && (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E' || e.key === '+')) {
                    e.preventDefault();
                  }
                }}
                onChange={(e) => {
                  if ((formData.unit || '').toUpperCase() === 'PCS') {
                    const clean = e.target.value.replace(/[^0-9]/g, '');
                    setFormData((prev) => ({
                      ...prev,
                      minimumQuantity: clean === '' ? 0 : parseInt(clean, 10),
                    }));
                  } else {
                    setFormData((prev) => ({
                      ...prev,
                      minimumQuantity: parseFloat(e.target.value) || 0,
                    }));
                  }
                }}
                monospace
              />
              {editingProduct && (
                <Select
                  label="Status"
                  value={formData.isActive}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      isActive: parseInt(e.target.value, 10),
                    }))
                  }
                  options={[
                    { value: 1, label: 'Active' },
                    { value: 0, label: 'Inactive' },
                  ]}
                />
              )}
            </div>
          </div>
          )}

          {/* Form Actions */}
          <div className="pt-4 border-t border-[var(--pos-border)] flex items-center justify-between gap-2">
            <div>
              {editingProduct && canManageProducts && (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  className="text-rose-600 hover:text-white hover:bg-rose-600 border border-rose-200"
                  onClick={() => setDeletingProduct(editingProduct)}
                >
                  Delete Product
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setIsAddModalOpen(false);
                  setEditingProduct(null);
                  setLastAdded(null);
                  lastWarnedCodeRef.current = '';
                }}
              >
                {editingProduct ? 'Cancel' : lastAdded ? 'Done' : 'Cancel'}
              </Button>
              <Button type="submit" variant="primary">
                {editingProduct ? 'Save Product' : 'Add & Next'}
              </Button>
            </div>
          </div>
        </form>
      </Dialog>

      {/* Adjust Stock Dialog */}
      {adjustingProduct && (() => {
        const isAdjKg = (adjustingProduct.unit || '').toUpperCase() === 'KG';
        return (
          <Dialog
            isOpen={true}
            onClose={() => setAdjustingProduct(null)}
            title={`Adjust Stock: ${adjustingProduct.item_name}`}
            size="sm"
          >
            <form onSubmit={handleAdjustStock} className="space-y-3">
              <div className="text-xs text-[var(--pos-text-muted)]">
                Current Stock:{' '}
                <strong className="font-mono text-[var(--pos-text)]">
                  {isAdjKg
                    ? `${Number(adjustingProduct.quantity).toFixed(3)} Kilograms`
                    : `${Math.floor(adjustingProduct.quantity)} Pieces`}
                </strong>
              </div>

              <Input
                label={`Quantity Adjustment (+ restock, - reduce) [${isAdjKg ? 'Kilograms' : 'Pieces - Integer Only'}]`}
                type="number"
                step={isAdjKg ? 'any' : '1'}
                required
                value={adjustForm.quantityChange}
                onKeyDown={(e) => {
                  if (!isAdjKg && (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E')) {
                    e.preventDefault();
                  }
                }}
                onChange={(e) => {
                  if (!isAdjKg) {
                    const clean = e.target.value.replace(/[^0-9-]/g, '');
                    setAdjustForm({
                      ...adjustForm,
                      quantityChange: clean === '' || clean === '-' ? 0 : parseInt(clean, 10),
                    });
                  } else {
                    setAdjustForm({
                      ...adjustForm,
                      quantityChange: parseFloat(e.target.value) || 0,
                    });
                  }
                }}
                helperText={`Resulting stock will be: ${(adjustingProduct.quantity + adjustForm.quantityChange).toFixed(isAdjKg ? 3 : 0)} ${isAdjKg ? 'Kilograms' : 'Pieces'}`}
                monospace
              />

              <Input
                label="Reason for Adjustment *"
                required
                value={adjustForm.reason}
                onChange={(e) =>
                  setAdjustForm({ ...adjustForm, reason: e.target.value })
                }
                placeholder="e.g., Physical count adjustment, damaged item"
              />

              <div className="pt-3 border-t border-[var(--pos-border)] flex justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setAdjustingProduct(null)}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="primary">
                  Record Adjustment
                </Button>
              </div>
            </form>
          </Dialog>
        );
      })()}

      {/* Stock History Audit Dialog */}
      {historyProduct && (() => {
        const isHistKg = (historyProduct.unit || '').toUpperCase() === 'KG';
        return (
          <Dialog
            isOpen={true}
            onClose={() => setHistoryProduct(null)}
            title={`Stock Movements: ${historyProduct.item_name}`}
            subtitle={`Item Code: ${historyProduct.item_code}`}
            size="lg"
          >
            <div className="max-h-80 overflow-y-auto">
              {productMovements.length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--pos-text-muted)]">
                  No stock movements recorded for this item.
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date / Time</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead align="right">Qty</TableHead>
                      <TableHead>Reason</TableHead>
                      <TableHead>Ref ID</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {productMovements.map((m) => (
                      <TableRow key={m.id}>
                        <TableCell monospace className="text-xs text-[var(--pos-text-muted)]">
                          {slDateTime(m.created_at)}
                        </TableCell>
                        <TableCell>
                          <span className="text-[10px] font-bold uppercase text-[var(--pos-primary)]">
                            {m.movement_type}
                          </span>
                        </TableCell>
                        <TableCell align="right" monospace className="text-xs font-bold">
                          <span className={m.quantity < 0 ? 'text-[var(--pos-danger)]' : 'text-[var(--pos-success)]'}>
                            {m.quantity > 0 ? '+' : ''}
                            {isHistKg ? `${Number(m.quantity).toFixed(3)} kg` : `${m.quantity} pcs`}
                          </span>
                        </TableCell>
                        <TableCell className="text-xs text-[var(--pos-text)]">
                          {m.reason || '-'}
                        </TableCell>
                        <TableCell monospace className="text-[10px] text-[var(--pos-text-muted)]">
                          {m.reference_id ? m.reference_id.slice(0, 8) : '-'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </Dialog>
        );
      })()}

      {/* Price Change Detected — confirm before creating O/N versions */}
      <ConfirmDialog
        isOpen={pendingPriceChange !== null}
        onClose={() => setPendingPriceChange(null)}
        onConfirm={confirmPendingPriceChange}
        title="Price Change Detected"
        message={
          pendingPriceChange ? (
            <div className="space-y-2 text-slate-800">
              <p className="text-sm">
                Barcode <span className="font-mono font-bold">{pendingPriceChange.itemCode}</span> already exists.
              </p>
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs space-y-1">
                <div>
                  Existing: <strong>Rs. {pendingPriceChange.existingPrice.toFixed(2)}</strong>
                  {' '}({(pendingPriceChange.unit || '').toUpperCase() === 'KG'
                    ? `${Number(pendingPriceChange.existingQuantity).toFixed(3)} kg`
                    : `${Math.floor(pendingPriceChange.existingQuantity)} units`})
                </div>
                <div>
                  New: <strong>Rs. {pendingPriceChange.retailPrice.toFixed(2)}</strong>
                  {' '}({(pendingPriceChange.unit || '').toUpperCase() === 'KG'
                    ? `${Number(pendingPriceChange.quantity).toFixed(3)} kg`
                    : `${Math.floor(pendingPriceChange.quantity)} units`})
                </div>
              </div>
              <p className="text-xs text-slate-600">
                Confirm to keep existing stock as <strong>O (Old)</strong> and create <strong>N (New)</strong> at the new price.
                The old selling price will not be overwritten.
              </p>
            </div>
          ) : ''
        }
        confirmText="Create O / N Versions"
        variant="accent"
        loading={confirmingPriceChange}
      />

      {/* Bulk Import Products Dialog (Excel / CSV) */}
      <Dialog
        isOpen={isImportModalOpen}
        onClose={() => {
          if (!isImporting) setIsImportModalOpen(false);
        }}
        title="Bulk Import Products (Excel / CSV)"
        size="lg"
      >
        <div className="space-y-4 text-xs">
          <div className="p-3 rounded border border-[var(--pos-border)] bg-[var(--pos-bg-subtle)] space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-[var(--pos-text)]">
                Upload an Excel (.xlsx / .xls) or CSV (.csv) file
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => downloadImportTemplate('xlsx')}
                  className="text-[var(--pos-accent)] font-semibold hover:underline cursor-pointer"
                >
                  Download Excel Template
                </button>
                <span className="text-[var(--pos-text-muted)]">|</span>
                <button
                  type="button"
                  onClick={() => downloadImportTemplate('csv')}
                  className="text-[var(--pos-accent)] font-semibold hover:underline cursor-pointer"
                >
                  Download CSV Template
                </button>
              </div>
            </div>
            <p className="text-[11px] text-[var(--pos-text-muted)]">
              Supported columns: <span className="font-mono">group_number</span>,{' '}
              <span className="font-mono">item_code</span>,{' '}
              <span className="font-mono">item_name</span>, <span className="font-mono">unit</span> (PCS/KG),{' '}
              <span className="font-mono">quantity</span>, <span className="font-mono">minimum_quantity</span>,{' '}
              <span className="font-mono">cost</span>, <span className="font-mono">price</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <input
                ref={importFileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                disabled={isImporting}
                onChange={handleImportFileSelected}
                className="text-xs file:mr-3 file:py-1.5 file:px-3 file:rounded file:border file:border-[var(--pos-border)] file:bg-white file:text-xs file:font-semibold file:text-[var(--pos-text)] hover:file:bg-[var(--pos-bg-subtle)] cursor-pointer"
              />
              {importFileName && (
                <span className="text-[11px] font-mono text-[var(--pos-text-muted)] truncate max-w-[200px]">
                  {importFileName}
                </span>
              )}
            </div>
            <div className="w-36">
              <Input
                label="Default Group # (optional)"
                value={importDefaultGroup}
                disabled={isImporting}
                onChange={(e) => setImportDefaultGroup(e.target.value.trim())}
                placeholder="e.g. 1"
                monospace
              />
            </div>
          </div>

          <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
            Items whose item code is already available in stock will automatically be skipped and will not be added or modified.
          </p>

          {importRows.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--pos-text)]">
                  Preview ({importRows.filter((r) => !r.error && !r.alreadyExists && !r.duplicateInFile).length} new
                  {importRows.some((r) => r.alreadyExists || r.duplicateInFile)
                    ? `, ${importRows.filter((r) => r.alreadyExists || r.duplicateInFile).length} already in stock (skipped)`
                    : ''}
                  {importRows.some((r) => r.error)
                    ? `, ${importRows.filter((r) => r.error).length} invalid`
                    : ''}
                  )
                </span>
                {importProgress && (
                  <span className="font-mono font-bold text-[var(--pos-accent)]">
                    Importing {importProgress.done} / {importProgress.total}…
                  </span>
                )}
              </div>

              <div className="max-h-60 overflow-auto border border-[var(--pos-border)] rounded bg-white">
                <table className="w-full text-[11px] border-collapse">
                  <thead className="bg-[var(--pos-bg-subtle)] sticky top-0 border-b border-[var(--pos-border)]">
                    <tr>
                      <th className="text-left px-2 py-1.5">Row</th>
                      <th className="text-center px-2 py-1.5">Grp</th>
                      <th className="text-left px-2 py-1.5">Code</th>
                      <th className="text-left px-2 py-1.5">Name</th>
                      <th className="text-left px-2 py-1.5">Unit</th>
                      <th className="text-right px-2 py-1.5">Qty</th>
                      <th className="text-right px-2 py-1.5">Price</th>
                      <th className="text-left px-2 py-1.5">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importRows.slice(0, 100).map((row) => (
                      <tr
                        key={row.rowNumber}
                        className={`border-b border-[var(--pos-border)]/60 ${
                          row.error
                            ? 'bg-red-50 text-red-700'
                            : row.alreadyExists || row.duplicateInFile
                              ? 'bg-amber-50 text-amber-800'
                              : ''
                        }`}
                      >
                        <td className="px-2 py-1 font-mono">{row.rowNumber}</td>
                        <td className="px-2 py-1 text-center font-mono font-bold text-[var(--pos-accent)]">
                          {row.groupNumber || importDefaultGroup.trim() || '—'}
                        </td>
                        <td className="px-2 py-1 font-mono font-semibold">{row.itemCode || '—'}</td>
                        <td className="px-2 py-1">{row.itemName || '—'}</td>
                        <td className="px-2 py-1">{row.unit}</td>
                        <td className="px-2 py-1 text-right font-mono">{row.quantity}</td>
                        <td className="px-2 py-1 text-right font-mono">{row.retailPrice.toFixed(2)}</td>
                        <td className="px-2 py-1">
                          {row.error ? (
                            <span className="font-semibold text-red-600">{row.error}</span>
                          ) : row.alreadyExists ? (
                            <span className="font-semibold text-amber-700">Already in stock (skip)</span>
                          ) : row.duplicateInFile ? (
                            <span className="font-semibold text-amber-700">Duplicate in file (skip)</span>
                          ) : (
                            <span className="text-emerald-700 font-semibold">New — Ready</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {importRows.length > 100 && (
                  <div className="p-2 text-center text-[11px] text-[var(--pos-text-muted)]">
                    Showing first 100 of {importRows.length} rows…
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--pos-border)]">
            <Button
              type="button"
              variant="secondary"
              disabled={isImporting}
              onClick={() => setIsImportModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={
                isImporting ||
                importRows.filter((r) => !r.error && !r.alreadyExists && !r.duplicateInFile).length === 0
              }
              onClick={handleRunBulkImport}
            >
              {isImporting
                ? `Importing (${importProgress?.done || 0}/${importProgress?.total || 0})…`
                : (() => {
                    const count = importRows.filter(
                      (r) => !r.error && !r.alreadyExists && !r.duplicateInFile
                    ).length;
                    return `Import ${count} New Item${count === 1 ? '' : 's'}`;
                  })()}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Delete Product Confirmation Dialog */}
      <ConfirmDialog
        isOpen={deletingProduct !== null}
        onClose={() => setDeletingProduct(null)}
        onConfirm={handleDeleteProduct}
        title="Delete Product"
        message={
          deletingProduct ? (
            <div>
              <p className="mb-2 text-slate-800">
                Are you sure you want to delete <strong className="text-slate-900 font-bold">{deletingProduct.item_name}</strong> (Item Code: <span className="font-mono font-semibold text-slate-900">{deletingProduct.item_code}</span>)?
              </p>
              <p className="text-xs text-slate-500">
                If this item has no prior sales records, it will be completely removed. If it has past sales records, it will be archived and removed from active inventory.
              </p>
            </div>
          ) : ''
        }
        confirmText="Delete Product"
        variant="danger"
        loading={isDeleting}
      />
    </div>
  );
}
