import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Check } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import {
  productService,
  invoiceService,
  customerService,
  settingsService,
  systemService,
  approvalService,
  billDeletionService,
} from '../services/api';
import type { Product, CartItem, Invoice, PriceVersion, Customer } from '../types';
import {
  nextBillReference,
  formatDeletedItemLabel,
  buildDeletionMessage,
} from '../utils/posBill';
import { effectiveWholesalePrice } from '../utils/pricing';
import { slTime } from '../utils/datetime';
import { cashierDisplayName } from '../utils/cashierLabel';
import {
  isScaleBarcodeCandidate,
  parseScaleBarcode,
  formatWeightKg,
  extractScaleBarcodeDigits,
  productMatchesScalePlu,
  scalePluLookupVariants,
  scaleLineAmount,
  sanitizeBarcodeDigits,
} from '../utils/scaleBarcode';
import ReceiptModal from '../components/ReceiptModal';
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
  PriceDisplay,
  QuantityControl,
  EmptyState,
  Toast,
} from '../components/common';

interface ParkedSale {
  id: string;
  timestamp: string;
  items: CartItem[];
  subtotal: number;
  isWholesale?: boolean;
  approvedByName?: string;
  customerId?: string | null;
  customerName?: string | null;
}

type PriceVersionPrompt = {
  product: Product;
  sellable: PriceVersion[];
  autoAdd: boolean;
  forceQty?: number;
  forceScaleAdd?: boolean;
  lockQtyFromScale?: boolean;
};

function getSellableVersions(prod: Product, enforceStock = true): PriceVersion[] {
  const versions = prod.price_versions || prod.sellable_versions || [];
  if (versions.length === 0) return [];
  if (!enforceStock) return versions;
  if (prod.sellable_versions && prod.sellable_versions.length > 0) {
    return prod.sellable_versions;
  }
  return versions.filter((v) => Number(v.quantity) > 0);
}

function parseBillingStockMode(settings: any): boolean {
  // true = WITH_STOCK (default / current behavior)
  let map: Record<string, string> = {};
  if (Array.isArray(settings)) {
    settings.forEach((s: any) => {
      if (s?.setting_key) map[s.setting_key] = s.setting_value;
    });
  } else if (settings && typeof settings === 'object') {
    map = settings;
  }
  const mode = String(map['BILLING_STOCK_MODE'] || 'WITH_STOCK').toUpperCase().trim();
  return mode !== 'WITHOUT_STOCK';
}

function applyPriceVersion(prod: Product, ver: PriceVersion | null): Product {
  if (!ver) return prod;
  return {
    ...prod,
    retail_price: ver.retail_price,
    retail_discount: ver.retail_discount,
    wholesale_price: ver.wholesale_price,
    cost: ver.cost,
    quantity: ver.quantity,
  };
}

export default function POSPage() {
  const { user } = useAuth();
  const roleUpper = (user?.role || '').toUpperCase().trim();
  const roleNorm = roleUpper.replace(/[\s-]+/g, '_');
  const isAdminOrSuper =
    roleNorm === 'ADMIN' ||
    roleNorm === 'SUPER_ADMIN' ||
    roleNorm === 'SUPERADMIN' ||
    roleNorm === 'MANAGER';
  const isSuperAdmin = roleNorm === 'SUPER_ADMIN' || roleNorm === 'SUPERADMIN';
  const canUpdateCatalogPrice =
    roleNorm === 'ADMIN' || roleNorm === 'SUPER_ADMIN' || roleNorm === 'SUPERADMIN';

  // Product lookup (group # first + name / code / scanner)
  const [groupQuery, setGroupQuery] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [allProducts, setAllProducts] = useState<Product[]>([]);
  const [searchHighlightIndex, setSearchHighlightIndex] = useState(0);
  /** After a PCS barcode hit: show only this product in the list until it goes to the bill. */
  const [barcodePinnedProductId, setBarcodePinnedProductId] = useState<string | null>(null);
  const groupInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const priceInputRef = useRef<HTMLInputElement>(null);
  const searchResultsContainerRef = useRef<HTMLDivElement>(null);
  const barcodeProcessingRef = useRef(false);
  /** Debounce mid-scan auto-submit so 13-digit PCS codes don't fire at 11–12 digits. */
  const barcodeAutoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const focusSearch = () => {
    setTimeout(() => {
      groupInputRef.current?.focus();
      groupInputRef.current?.select();
    }, 50);
  };
  const addToBillButtonRef = useRef<HTMLButtonElement>(null);
  const quantityInputRef = useRef<HTMLInputElement>(null);

  // Active Selected Product & Price Configuration
  const [activeProduct, setActiveProduct] = useState<Product | null>(null);
  const [activePriceType, setActivePriceType] = useState<'RETAIL' | 'WHOLESALE'>('RETAIL');
  const [activeQty, setActiveQty] = useState<number>(1);
  /** True only for KG items loaded from a scale barcode (weight is fixed). */
  const [scaleQtyLocked, setScaleQtyLocked] = useState(false);
  /** When both O and N have stock, cashier must type O or N */
  const [priceVersionPrompt, setPriceVersionPrompt] = useState<PriceVersionPrompt | null>(null);
  const [priceVersionInput, setPriceVersionInput] = useState('');
  const priceVersionInputRef = useRef<HTMLInputElement>(null);
  const [activePriceVersion, setActivePriceVersion] = useState<'O' | 'N' | null>(null);
  const [activeRetailPrice, setActiveRetailPrice] = useState<number>(0);
  const [activePriceText, setActivePriceText] = useState<string>('');
  const [activeRetailDiscount, setActiveRetailDiscount] = useState<number>(0);
  const [activeWholesalePrice, setActiveWholesalePrice] = useState<number>(0);
  const [isUpdatingMasterPrice, setIsUpdatingMasterPrice] = useState(false);
  const [isCatalogPriceModalOpen, setIsCatalogPriceModalOpen] = useState(false);
  const [catalogEditRetailPrice, setCatalogEditRetailPrice] = useState(0);
  const [catalogEditRetailDiscount, setCatalogEditRetailDiscount] = useState(0);
  const [catalogEditWholesalePrice, setCatalogEditWholesalePrice] = useState(0);

  // Keep latest active product values in refs for async approval callbacks
  const activeProductRef = useRef(activeProduct);
  const activeQtyRef = useRef(activeQty);
  const activeWholesalePriceRef = useRef(activeWholesalePrice);
  useEffect(() => {
    activeProductRef.current = activeProduct;
    activeQtyRef.current = activeQty;
    activeWholesalePriceRef.current = activeWholesalePrice;
  }, [activeProduct, activeQty, activeWholesalePrice]);

  // Wholesale Approval State (For Cashier, strictly 1-bill authorization)
  const [isWholesaleApprovedForBill, setIsWholesaleApprovedForBill] = useState(false);
  const [approvedByName, setApprovedByName] = useState<string>('');
  const [wholesaleModalOpen, setWholesaleModalOpen] = useState(false);
  const [approvalRequestId, setApprovalRequestId] = useState<string | null>(null);
  const [approvalStatus, setApprovalStatus] = useState<'IDLE' | 'PENDING' | 'APPROVED' | 'REJECTED'>('IDLE');
  const [approvalErrorMessage, setApprovalErrorMessage] = useState('');
  const [showCashierBillDetails, setShowCashierBillDetails] = useState(false);

  // Audio feedback toggle
  const [soundEnabled, setSoundEnabled] = useState(true);

  // Cart state
  const [cart, setCart] = useState<CartItem[]>([]);
  /** Draft bill number shown on open bills (8 digits until sale is completed). */
  const [currentBillRef, setCurrentBillRef] = useState<string | null>(null);

  // Parked Sales (Hold / Recall) — persisted in localStorage until manually resumed or removed
  const [parkedSales, setParkedSales] = useState<ParkedSale[]>(() => {
    try {
      const raw = localStorage.getItem('pos_parked_sales_v1');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('pos_parked_sales_v1', JSON.stringify(parkedSales));
    } catch {
      // ignore storage quota errors
    }
  }, [parkedSales]);
  const [isParkedModalOpen, setIsParkedModalOpen] = useState(false);

  // Regular Customers (search dropdown + Cash/Credit billing)
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerDropdownOpen, setCustomerDropdownOpen] = useState(false);
  const customerInputRef = useRef<HTMLInputElement>(null);

  // Payment state
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'CARD' | 'CREDIT'>('CASH');
  const [cashReceived, setCashReceived] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // UI status toast
  const [toast, setToast] = useState<{
    message: string;
    variant: 'success' | 'error' | 'warning' | 'info';
  } | null>(null);

  // Cart discount popdown editor (Admin/Super Admin only)
  const [activeCartDiscountIndex, setActiveCartDiscountIndex] = useState<number | null>(null);

  // Receipt Modal
  const [completedInvoice, setCompletedInvoice] = useState<Invoice | null>(null);
  const [isReceiptOpen, setIsReceiptOpen] = useState(false);
  const [shopSettings, setShopSettings] = useState<any>({});
  /** true = enforce stock checks/deductions (default) */
  const [enforceStockCount, setEnforceStockCount] = useState(true);
  /** WITHOUT_STOCK mode: always show item count as 0; WITH_STOCK keeps real qty */
  const displayStockQty = (qty: number | null | undefined) =>
    enforceStockCount ? Number(qty) || 0 : 0;
  const [deviceId, setDeviceId] = useState<string>('');

  // "Other item" (not in catalog) — available to all POS roles
  const [isOtherItemOpen, setIsOtherItemOpen] = useState(false);
  const [otherItemName, setOtherItemName] = useState('');
  const [otherItemQty, setOtherItemQty] = useState('1');
  const [otherItemPrice, setOtherItemPrice] = useState('');
  const [otherItemDiscount, setOtherItemDiscount] = useState('0');
  const [otherItemUnit, setOtherItemUnit] = useState<'PCS' | 'KG'>('PCS');

  // Audio beep generator using Web Audio API
  const playSound = (type: 'scan' | 'success' | 'error' = 'scan') => {
    if (!soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      if (type === 'scan') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(1760, ctx.currentTime);
        gain.gain.setValueAtTime(0.08, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
        osc.start();
        osc.stop(ctx.currentTime + 0.08);
      } else if (type === 'success') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(523.25, ctx.currentTime);
        osc.frequency.setValueAtTime(783.99, ctx.currentTime + 0.1);
        gain.gain.setValueAtTime(0.12, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
        osc.start();
        osc.stop(ctx.currentTime + 0.3);
      } else if (type === 'error') {
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(220, ctx.currentTime);
        gain.gain.setValueAtTime(0.12, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
        osc.start();
        osc.stop(ctx.currentTime + 0.2);
      }
    } catch {
      // Audio not supported or blocked
    }
  };

  const toastTimerRef = useRef<any>(null);

  const showStatus = (message: string, variant: 'success' | 'error' | 'warning' | 'info' = 'info') => {
    setToast({ message, variant });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
    }, 3500);
  };

  // Load initial settings, products, and regular customers
  const loadInitialData = async () => {
    try {
      const [sRes, dRes, pRes, cRes] = await Promise.all([
        settingsService.get(),
        systemService.getDeviceId(),
        productService.list({ isActive: true }),
        customerService.list().catch(() => ({ success: false, customers: [] })),
      ]);

      if (sRes.success && sRes.settings) {
        setShopSettings(sRes.settings);
        setEnforceStockCount(parseBillingStockMode(sRes.settings));
      }
      if (dRes.success) setDeviceId(dRes.deviceId);
      if (pRes.success && pRes.products) {
        setAllProducts(pRes.products.filter((p: Product) => p.is_active !== 0));
      }
      if (cRes?.success && Array.isArray(cRes.customers)) {
        setCustomers(cRes.customers);
      }
    } catch (err: any) {
      console.error('Failed to load initial POS data', err);
    }
  };

  useEffect(() => {
    loadInitialData();
    groupInputRef.current?.focus();
  }, []);

  const posToolbarHandlersRef = useRef({
    holdBill: () => {},
    wholesale: () => {},
    otherItem: () => {},
  });

  // Header toolbar (Layout) ↔ POS command bridge
  useEffect(() => {
    const onCommand = (ev: Event) => {
      const action = (ev as CustomEvent<{ action?: string }>).detail?.action;
      if (!action) return;
      if (action === 'toggleSound') setSoundEnabled((v) => !v);
      else if (action === 'holdBill') posToolbarHandlersRef.current.holdBill();
      else if (action === 'openParked') setIsParkedModalOpen(true);
      else if (action === 'wholesale') posToolbarHandlersRef.current.wholesale();
      else if (action === 'otherItem') posToolbarHandlersRef.current.otherItem();
    };
    window.addEventListener('pos:command', onCommand as EventListener);
    return () => window.removeEventListener('pos:command', onCommand as EventListener);
  }, []);

  useEffect(() => {
    const publishToolbarState = () => {
      window.dispatchEvent(
        new CustomEvent('pos:toolbar-state', {
          detail: {
            soundEnabled,
            cartEmpty: cart.length === 0,
            parkedCount: parkedSales.length,
            wholesaleApproved: isWholesaleApprovedForBill,
            approvalPending: approvalStatus === 'PENDING',
          },
        })
      );
    };
    publishToolbarState();
    window.addEventListener('pos:toolbar-request', publishToolbarState as EventListener);
    return () => {
      window.removeEventListener('pos:toolbar-request', publishToolbarState as EventListener);
    };
  }, [
    soundEnabled,
    cart.length,
    parkedSales.length,
    isWholesaleApprovedForBill,
    approvalStatus,
  ]);

  /** Resolve O/N when needed, then continue into selectProductWithVersion */
  const selectProduct = (
    prod: Product,
    autoAddImmediately = false,
    forceQty?: number,
    options?: { forceScaleAdd?: boolean; lockQtyFromScale?: boolean; priceVersion?: 'O' | 'N' | null }
  ) => {
    if (prod.is_active === 0) {
      playSound('error');
      showStatus(`Cannot add ${prod.item_name}: Product is inactive`, 'error');
      return;
    }

    // Cart line reopen with a known version
    if (options?.priceVersion === 'O' || options?.priceVersion === 'N') {
      const ver = (prod.price_versions || []).find((v) => v.version === options.priceVersion) || null;
      selectProductWithVersion(prod, ver, autoAddImmediately, forceQty, options);
      return;
    }

    const hasVersionRows = !!(prod.price_versions && prod.price_versions.length > 0);
    if (hasVersionRows) {
      const sellable = getSellableVersions(prod, enforceStockCount);
      if (sellable.length === 0) {
        playSound('error');
        showStatus(
          enforceStockCount
            ? `No stock for ${prod.item_name}`
            : `No price versions for ${prod.item_name}`,
          'error'
        );
        return;
      }
      if (sellable.length > 1) {
        setPriceVersionPrompt({
          product: prod,
          sellable,
          autoAdd: autoAddImmediately || !!options?.forceScaleAdd,
          forceQty,
          forceScaleAdd: options?.forceScaleAdd,
          lockQtyFromScale: options?.lockQtyFromScale,
        });
        setPriceVersionInput('');
        setTimeout(() => priceVersionInputRef.current?.focus(), 50);
        return;
      }
      selectProductWithVersion(prod, sellable[0], autoAddImmediately, forceQty, options);
      return;
    }

    // Legacy single-price product (no version rows)
    selectProductWithVersion(prod, null, autoAddImmediately, forceQty, options);
  };

  const selectProductWithVersion = (
    prod: Product,
    ver: PriceVersion | null,
    autoAddImmediately = false,
    forceQty?: number,
    options?: { forceScaleAdd?: boolean; lockQtyFromScale?: boolean }
  ) => {
    const priced = applyPriceVersion(prod, ver);
    const priceVersion = ver ? (ver.version as 'O' | 'N') : null;
    const defaultMode = isWholesaleApprovedForBill ? 'WHOLESALE' : 'RETAIL';
    const isKg = (priced.unit || '').toUpperCase() === 'KG';

    const inCart = cart.find(
      (it) => it.product.id === priced.id && (it.priceVersion || null) === priceVersion
    );
    const resolvedWholesale = (inCart && inCart.priceType === 'WHOLESALE' && inCart.unitPrice > 0)
      ? inCart.unitPrice
      : effectiveWholesalePrice(priced);

    const initialQty = forceQty !== undefined ? forceQty : 1;
    const fromScaleBarcode = !!(options?.forceScaleAdd || options?.lockQtyFromScale || inCart?.qtyLockedFromScale) && isKg;

    playSound('scan');

    const shouldAutoAdd = autoAddImmediately || options?.forceScaleAdd;
    if (shouldAutoAdd && options?.forceScaleAdd && isKg) {
      const unitP = defaultMode === 'WHOLESALE' ? resolvedWholesale : (priced.retail_price || 0);
      const unitD = defaultMode === 'WHOLESALE' ? 0 : (priced.retail_discount || 0);
      addItemToCartWithValues(
        priced,
        initialQty,
        defaultMode,
        unitP,
        unitD,
        true,
        true,
        priceVersion
      );
      setActiveProduct(null);
      setActiveQty(1);
      setActivePriceVersion(null);
      setScaleQtyLocked(false);
      setBarcodePinnedProductId(null);
      setSearchQuery('');
      focusSearch();
      return;
    }

    setActiveProduct(priced);
    setActiveQty(initialQty);
    setActivePriceType(defaultMode);
    setActiveRetailPrice(priced.retail_price || 0);
    setActivePriceText(priced.retail_price != null ? String(priced.retail_price) : '');
    setActiveRetailDiscount(priced.retail_discount || 0);
    setActiveWholesalePrice(resolvedWholesale);
    setActivePriceVersion(priceVersion);
    setScaleQtyLocked(fromScaleBarcode);

    if (shouldAutoAdd) {
      const unitP = defaultMode === 'WHOLESALE' ? resolvedWholesale : (priced.retail_price || 0);
      const unitD = defaultMode === 'WHOLESALE' ? 0 : (priced.retail_discount || 0);
      addItemToCartWithValues(
        priced,
        initialQty,
        defaultMode,
        unitP,
        unitD,
        true,
        false,
        priceVersion
      );
    } else if (!fromScaleBarcode) {
      setTimeout(() => {
        const priceInput = priceInputRef.current;
        if (priceInput) {
          priceInput.focus();
          priceInput.select();
        } else {
          const qtyInput = quantityInputRef.current;
          if (qtyInput) {
            qtyInput.focus();
            qtyInput.select();
          } else {
            addToBillButtonRef.current?.focus();
          }
        }
      }, 50);
    }
  };

  const confirmPriceVersionChoice = (raw?: string) => {
    if (!priceVersionPrompt) return;
    const choice = (raw ?? priceVersionInput).trim().toUpperCase();
    if (choice !== 'O' && choice !== 'N') {
      playSound('error');
      showStatus('Enter O for Old or N for New only', 'error');
      setPriceVersionInput('');
      priceVersionInputRef.current?.focus();
      return;
    }
    const ver = priceVersionPrompt.sellable.find((v) => v.version === choice);
    if (!ver) {
      playSound('error');
      showStatus(`${choice} has no available stock`, 'error');
      setPriceVersionInput('');
      return;
    }
    const prompt = priceVersionPrompt;
    setPriceVersionPrompt(null);
    setPriceVersionInput('');
    selectProductWithVersion(
      prompt.product,
      ver,
      prompt.autoAdd,
      prompt.forceQty,
      { forceScaleAdd: prompt.forceScaleAdd, lockQtyFromScale: prompt.lockQtyFromScale }
    );
  };

  // Add item to cart with given values
  const addItemToCartWithValues = (
    prod: Product,
    qty: number,
    priceType: 'RETAIL' | 'WHOLESALE',
    unitPrice: number,
    unitDiscount: number,
    isIncrement: boolean = false,
    qtyLockedFromScale: boolean = false,
    priceVersion: 'O' | 'N' | null = null
  ) => {
    if (!prod.is_active) {
      playSound('error');
      showStatus(`Product ${prod.item_name} is inactive`, 'error');
      return;
    }

    if (qty <= 0) {
      showStatus('Quantity must be greater than 0', 'error');
      return;
    }

    const enforcedPriceType: 'RETAIL' | 'WHOLESALE' = isWholesaleApprovedForBill ? 'WHOLESALE' : 'RETAIL';
    // Whole-number unit price & discount (>= .5 rounds up, < .5 rounds down)
    const effectiveUnitPrice = Math.round(unitPrice);
    const safeDiscount =
      enforcedPriceType === 'WHOLESALE'
        ? 0
        : Math.round(Math.max(0, Math.min(effectiveUnitPrice, unitDiscount)));
    const availableQty = Number(prod.quantity);

    setCart((prevCart) => {
      // Same barcode can appear twice: once as O and once as N
      const existingIndex = prevCart.findIndex(
        (item) => item.product.id === prod.id && (item.priceVersion || null) === (priceVersion || null)
      );

      if (existingIndex > -1) {
        const currentItem = prevCart[existingIndex];
        const newQty = isIncrement ? currentItem.quantity + qty : qty;

        if (newQty <= 0) {
          showStatus('Quantity must be greater than 0', 'error');
          return prevCart;
        }

        if (enforceStockCount && newQty > availableQty) {
          playSound('error');
          showStatus(
            `Insufficient ${priceVersion ? priceVersion + ' ' : ''}stock for ${prod.item_name}. Available: ${(prod.unit || '').toUpperCase() === 'KG' ? Number(availableQty).toFixed(3) + ' kg' : Math.floor(availableQty) + ' pcs'}`,
            'error'
          );
          return prevCart;
        }

        const lineGross = Math.round(effectiveUnitPrice * newQty);
        const amount = Math.round((effectiveUnitPrice - safeDiscount) * newQty);
        const discount = Math.max(0, lineGross - amount);

        const updatedItem = {
          ...currentItem,
          priceType: enforcedPriceType,
          quantity: newQty,
          unitPrice: effectiveUnitPrice,
          unitDiscount: safeDiscount,
          discount,
          amount,
          qtyLockedFromScale: qtyLockedFromScale || currentItem.qtyLockedFromScale,
          priceVersion,
        };
        playSound('scan');
        // Newest activity stays at top
        return [updatedItem, ...prevCart.filter((_, i) => i !== existingIndex)];
      }

      if (enforceStockCount && qty > availableQty) {
        playSound('error');
        showStatus(
          `Insufficient ${priceVersion ? priceVersion + ' ' : ''}stock for ${prod.item_name}. Available: ${(prod.unit || '').toUpperCase() === 'KG' ? Number(availableQty).toFixed(3) + ' kg' : Math.floor(availableQty) + ' pcs'}`,
          'error'
        );
        return prevCart;
      }

      const lineGross = Math.round(effectiveUnitPrice * qty);
      const amount = Math.round((effectiveUnitPrice - safeDiscount) * qty);
      const discount = Math.max(0, lineGross - amount);

      playSound('scan');
      return [
        {
          product: prod,
          quantity: qty,
          priceType: enforcedPriceType,
          unitPrice: effectiveUnitPrice,
          unitDiscount: safeDiscount,
          discount,
          amount,
          qtyLockedFromScale: qtyLockedFromScale || undefined,
          priceVersion,
        },
        ...prevCart,
      ];
    });
  };

  // Add currently active product to bill
  const handleAddActiveProductToCart = (isIncrement: boolean = true) => {
    if (!activeProduct) return;

    // Scale-barcode KG weight is fixed — do not allow manual qty add/change
    if (scaleQtyLocked) {
      showStatus('Scale weight is fixed. Scan another scale barcode to add more.', 'info');
      focusSearch();
      return;
    }

    if (enforceStockCount && activeProduct.quantity <= 0) {
      playSound('error');
      showStatus(`Cannot add ${activeProduct.item_name}: Out of stock`, 'error');
      return;
    }

    const systemPrice = Math.round(Number(activeProduct.retail_price) || 0);
    const enteredPrice = Math.round(Math.max(0, Number(activeRetailPrice) || 0));
    const unitDiscount =
      enteredPrice < systemPrice
        ? Math.round(systemPrice - enteredPrice)
        : 0;
    const unitPrice = unitDiscount > 0 ? systemPrice : enteredPrice;

    addItemToCartWithValues(
      activeProduct,
      activeQty,
      'RETAIL',
      unitPrice,
      unitDiscount,
      isIncrement,
      false,
      activePriceVersion
    );

    // Reset active product state after item enters the cart
    setActiveProduct(null);
    setActiveQty(1);
    setActivePriceVersion(null);
    setScaleQtyLocked(false);
    setBarcodePinnedProductId(null);
    setGroupQuery('');
    setSearchQuery('');
    focusSearch();
  };

  // ─── Wholesale Approval Handlers (Cashier requires Admin / Super Admin authorization) ───
  const applyWholesaleToItem = (approverName: string = 'Admin', targetProd: Product, approvedRate?: number) => {
    const masterProd = allProducts.find((p) => p.id === targetProd.id) || targetProd;
    const finalPrice = (approvedRate && approvedRate > 0)
      ? approvedRate
      : (activeWholesalePriceRef.current > 0
        ? activeWholesalePriceRef.current
        : effectiveWholesalePrice(masterProd));

    setCart((prevCart) => {
      const existingIdx = prevCart.findIndex((it) => it.product.id === targetProd.id);
      if (existingIdx > -1) {
        // Item is already in the cart: update unit price in-place and recalculate amount without duplicating qty
        const updated = [...prevCart];
        const it = updated[existingIdx];
        updated[existingIdx] = {
          ...it,
          priceType: 'WHOLESALE',
          unitPrice: finalPrice,
          unitDiscount: 0,
          discount: 0,
          amount: finalPrice * it.quantity,
        };
        return updated;
      } else {
        // Item was only in the active pane: add it to the cart now at the approved wholesale rate
        const qtyToAdd = (activeProductRef.current && activeProductRef.current.id === targetProd.id)
          ? activeQtyRef.current
          : 1;
        return [
          {
            product: targetProd,
            quantity: qtyToAdd,
            priceType: 'WHOLESALE',
            unitPrice: finalPrice,
            unitDiscount: 0,
            discount: 0,
            amount: finalPrice * qtyToAdd,
          },
          ...prevCart,
        ];
      }
    });

    // If target product was the active product, reset active pane so cashier can scan next item
    if (activeProductRef.current && activeProductRef.current.id === targetProd.id) {
      setActiveProduct(null);
      setActiveQty(1);
      setBarcodePinnedProductId(null);
      setSearchQuery('');
    }

    playSound('success');
    showStatus(`Wholesale rate (Rs. ${Number(finalPrice).toFixed(2)}) applied for "${targetProd.item_name}" by ${approverName}!`, 'success');
    focusSearch();
  };

  const applyWholesaleToEntireBill = (approverName: string = 'Admin') => {
    // 1. Authorize Wholesale mode for this transaction bill
    setIsWholesaleApprovedForBill(true);
    setApprovedByName(approverName);
    setActivePriceType('WHOLESALE');

    // Step A: Convert and recalculate ALL items currently in the cart to wholesale unit pricing
    setCart((prevCart) => {
      return prevCart.map((item) => {
        const masterProd = allProducts.find((p) => p.id === item.product.id) || item.product;
        let wPrice = masterProd.wholesale_price;
        if (!wPrice || wPrice <= 0) {
          wPrice = item.priceType === 'WHOLESALE' && item.unitPrice > 0
            ? item.unitPrice
            : effectiveWholesalePrice(masterProd);
        }

        const numericPrice = Number(wPrice);
        const amount = Math.round(numericPrice * item.quantity * 100) / 100;
        return {
          ...item,
          priceType: 'WHOLESALE' as const,
          unitPrice: numericPrice,
          unitDiscount: 0,
          discount: 0,
          amount,
        };
      });
    });

    // Step B: If there is an active product in the pane, switch it to wholesale price and keep it active
    const pendingProd = activeProductRef.current;
    if (pendingProd) {
      const masterProd = allProducts.find((p) => p.id === pendingProd.id) || pendingProd;
      const inCart = cart.find((it) => it.product.id === pendingProd.id);
      const wPrice = (inCart && inCart.priceType === 'WHOLESALE' && inCart.unitPrice > 0)
        ? inCart.unitPrice
        : effectiveWholesalePrice(masterProd);

      setActivePriceType('WHOLESALE');
      setActiveWholesalePrice(wPrice);
      setTimeout(() => {
        addToBillButtonRef.current?.focus();
      }, 100);
    } else {
      focusSearch();
    }

    playSound('success');
    showStatus('Approved', 'success');
  };

  const handleWholesaleBillClick = () => {
    if (isWholesaleApprovedForBill) {
      showStatus('Wholesale rate is already active for this bill', 'info');
      return;
    }

    setWholesaleModalOpen(true);
    setApprovalErrorMessage('');
    sendWholesaleRequest();
  };

  const sendWholesaleRequest = async () => {
    try {
      setApprovalStatus('PENDING');
      setApprovalErrorMessage('');

      const billSummary = {
        itemCount: cart.length,
        total: totalAmount,
        items: cart.map((it) => ({
          code: it.product.item_code,
          name: it.product.item_name,
          qty: it.quantity,
          unit: it.product.unit || 'PCS',
          rate: it.unitPrice,
          amount: it.amount,
        })),
      };

      const res = await approvalService.create({
        requestType: 'WHOLESALE_BILL',
        cashierId: user?.id,
        cashierName: user?.fullName || user?.username,
        deviceId,
        details: JSON.stringify(billSummary),
      });

      if (res.success && res.requestId) {
        setApprovalRequestId(res.requestId);
      } else {
        setApprovalStatus('IDLE');
        setApprovalErrorMessage(res.error || 'Could not send request');
      }
    } catch (err: any) {
      setApprovalStatus('IDLE');
      setApprovalErrorMessage(err.message || 'Failed to send request');
    }
  };

  // Poll for Admin Approval (runs continuously in background until resolved)
  useEffect(() => {
    if (!approvalRequestId || approvalStatus !== 'PENDING') return;

    const interval = setInterval(async () => {
      try {
        const res = await approvalService.check(approvalRequestId);
        if (res.success && res.request) {
          if (res.request.status === 'APPROVED') {
            clearInterval(interval);
            setApprovalStatus('APPROVED');
            setWholesaleModalOpen(false);
            setShowCashierBillDetails(false);
            const approver = res.request.approved_by_name || 'Admin';
            applyWholesaleToEntireBill(approver);
          } else if (res.request.status === 'REJECTED') {
            clearInterval(interval);
            setApprovalStatus('REJECTED');
            setApprovalErrorMessage('Rejected');
            playSound('error');
            showStatus('Rejected', 'error');
          }
        }
      } catch {
        // ignore network error
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [approvalRequestId, approvalStatus]);

  /** Find any active product by scale PLU (000004 / 4 / etc). */
  const resolveProductForScalePlu = async (scalePlu: string): Promise<Product | null> => {
    const fromCatalog = allProducts.find(
      (p) => p.is_active !== 0 && productMatchesScalePlu(p.item_code, scalePlu)
    );
    if (fromCatalog) return fromCatalog;

    for (const variant of scalePluLookupVariants(scalePlu)) {
      const res = await productService.getByItemCode(variant);
      if (res.success && res.product && res.product.is_active !== 0) {
        return res.product;
      }
    }
    return null;
  };

  /**
   * Exact item_code match(es) only.
   * Digits-only equality applies only when the stored code is also pure digits
   * (so 25825588521O / 25825588521N are NOT collapsed into 25825588521).
   */
  const findExactProductsByCode = (raw: string): Product[] => {
    const code = String(raw || '').trim();
    if (!code) return [];
    const digits = sanitizeBarcodeDigits(code);
    const upper = code.toUpperCase();
    const queryPureDigits = /^\d+$/.test(code.replace(/[\s-]/g, ''));

    return allProducts.filter((p) => {
      if (p.is_active === 0) return false;
      const stored = String(p.item_code || '').trim();
      if (!stored) return false;
      if (stored === code || stored.toUpperCase() === upper) return true;
      if (queryPureDigits && digits.length >= 7) {
        const storedNorm = stored.replace(/[\s-]/g, '');
        if (/^\d+$/.test(storedNorm) && sanitizeBarcodeDigits(stored) === digits) {
          return true;
        }
      }
      return false;
    });
  };

  const findExactProductByCode = (raw: string): Product | null => {
    const matches = findExactProductsByCode(raw);
    return matches.length === 1 ? matches[0] : null;
  };

  /** All active products whose item_code starts with the query (case-insensitive). */
  const findPrefixCodeMatches = (raw: string): Product[] => {
    const code = String(raw || '').trim();
    if (!code) return [];
    const upper = code.toUpperCase();
    return allProducts.filter((p) => {
      if (p.is_active === 0) return false;
      const stored = String(p.item_code || '').trim().toUpperCase();
      return stored.length > 0 && stored.startsWith(upper);
    });
  };

  /** Codes ending in O/N (e.g. 25825588521O) — never auto-select; Enter / click only. */
  const itemCodeRequiresEnter = (code: string | null | undefined): boolean =>
    /[ON]$/i.test(String(code || '').trim());

  const processBarcodeQuery = async (
    rawQuery: string,
    opts?: { quietFail?: boolean; allowOnSelect?: boolean }
  ) => {
    if (barcodeProcessingRef.current) return;
    const query = rawQuery.trim();
    if (!query) {
      if (activeProduct && (!enforceStockCount || activeProduct.quantity > 0)) {
        handleAddActiveProductToCart(true);
      }
      return;
    }

    barcodeProcessingRef.current = true;
    try {
      const digitsOnly = sanitizeBarcodeDigits(query);
      const digitCount = digitsOnly.length;

      const pinPcsSearchHit = (prod: Product) => {
        const isPcs = (prod.unit || '').toUpperCase() !== 'KG';
        if (isPcs) {
          setBarcodePinnedProductId(prod.id);
          setSearchQuery(prod.item_code);
          setSearchHighlightIndex(0);
        } else {
          setBarcodePinnedProductId(null);
          setSearchQuery('');
        }
      };

      const listOnlyWithoutSelect = (codeToShow: string) => {
        setBarcodePinnedProductId(null);
        setSearchQuery(codeToShow);
        setSearchHighlightIndex(0);
        setActiveProduct(null);
      };

      // Keep base code in the field and list every prefix match (e.g. …O and …N)
      const showAmbiguousCodeMatches = (matches: Product[]) => {
        listOnlyWithoutSelect(query);
        playSound('scan');
        showStatus(
          `${matches.length} codes match "${query}" — type the rest (e.g. O or N), then press Enter`,
          'info'
        );
      };

      // O/N suffix codes: list only unless Enter explicitly allowed selection
      const selectExactHit = (prod: Product) => {
        if (itemCodeRequiresEnter(prod.item_code) && !opts?.allowOnSelect) {
          listOnlyWithoutSelect(String(prod.item_code || query));
          return;
        }
        selectProduct(prod, false);
        pinPcsSearchHit(prod);
      };

      // ── 1) Exact full item_code first (PCS / EAN / stored codes) ──────────
      const exactMatches = findExactProductsByCode(query);
      if (exactMatches.length === 1) {
        selectExactHit(exactMatches[0]);
        return;
      }
      if (exactMatches.length > 1) {
        showAmbiguousCodeMatches(exactMatches);
        return;
      }

      // ── 1b) Shared prefix (25825588521 → 25825588521O + 25825588521N) ─────
      // Do not auto-pick; leave the scanned base and list all matches.
      const prefixMatches = findPrefixCodeMatches(query);
      if (prefixMatches.length > 1) {
        showAmbiguousCodeMatches(prefixMatches);
        return;
      }
      if (prefixMatches.length === 1) {
        const only = prefixMatches[0];
        const stored = String(only.item_code || '').trim();
        if (stored.toUpperCase() === query.toUpperCase()) {
          selectExactHit(only);
          return;
        }
        // Incomplete unique code — show the one candidate; user finishes typing or Enter
        listOnlyWithoutSelect(query);
        return;
      }

      let res = await productService.getByItemCode(query);
      if ((!res.success || !res.product) && digitsOnly && digitsOnly !== query) {
        res = await productService.getByItemCode(digitsOnly);
      }
      if (res.success && res.product) {
        if (res.product.is_active === 0) {
          playSound('error');
          showStatus(`Product "${res.product.item_name}" is inactive`, 'error');
          return;
        }
        selectExactHit(res.product);
        return;
      }

      // ── 2) Scale label (11–12 digits) only when no item_code prefix matches ─
      if (digitCount >= 11 && digitCount <= 12) {
        const scaleDigits = extractScaleBarcodeDigits(query);
        if (scaleDigits && isScaleBarcodeCandidate(scaleDigits)) {
          const scale = parseScaleBarcode(scaleDigits);
          if (scale) {
            const scaleProduct = await resolveProductForScalePlu(scale.scaleCode);
            if (scaleProduct && (scaleProduct.unit || '').toUpperCase() === 'KG') {
              const masterProd = allProducts.find((p) => p.id === scaleProduct.id) || scaleProduct;
              const isWholesale = isWholesaleApprovedForBill;
              const retail = masterProd.retail_price || 0;
              const netUnit = isWholesale
                ? effectiveWholesalePrice(masterProd)
                : Math.max(0, retail - (masterProd.retail_discount || 0));
              const lineAmount = scaleLineAmount(netUnit, scale.weightKg);

              selectProduct(scaleProduct, true, scale.weightKg, { forceScaleAdd: true });
              setSearchQuery('');
              showStatus(
                `${scaleProduct.item_name}: ${formatWeightKg(scale.weightKg)} × Rs. ${netUnit.toFixed(2)}/kg = Rs. ${lineAmount.toFixed(2)}`,
                'success'
              );
              focusSearch();
              return;
            }
          }
        }
        // Mid-scan / not a KG scale label — stay quiet (scanner may still be typing PCS/EAN)
        if (opts?.quietFail) return;
      }

      // ── 3) No fuzzy LIKE auto-pick for scans (wrong item). Name search is Search mode. ──
      if (opts?.quietFail) return;
      playSound('error');
      showStatus(`Product not found: "${query}"`, 'error');
    } finally {
      window.setTimeout(() => {
        barcodeProcessingRef.current = false;
      }, 250);
    }
  };

  const openCatalogPriceModal = () => {
    if (!canUpdateCatalogPrice || !activeProduct) return;
    setCatalogEditRetailPrice(activeRetailPrice);
    setCatalogEditRetailDiscount(activeRetailDiscount);
    setCatalogEditWholesalePrice(activeWholesalePrice);
    setIsCatalogPriceModalOpen(true);
  };

  // Admin Only: Save updated prices to SQLite master catalog (via modal)
  const handleSaveMasterPrice = async () => {
    if (!canUpdateCatalogPrice || !activeProduct) return;

    setIsUpdatingMasterPrice(true);
    try {
      const res = await productService.update({
        id: activeProduct.id,
        retailPrice: catalogEditRetailPrice,
        retailDiscount: catalogEditRetailDiscount,
        wholesalePrice: catalogEditWholesalePrice,
        updatedBy: user?.id,
      });

      if (res.success) {
        playSound('success');
        showStatus('Product prices updated in catalog', 'success');
        setActiveRetailPrice(catalogEditRetailPrice);
        setActiveRetailDiscount(catalogEditRetailDiscount);
        setActiveWholesalePrice(catalogEditWholesalePrice);
        const updatedProd: Product = {
          ...activeProduct,
          retail_price: catalogEditRetailPrice,
          retail_discount: catalogEditRetailDiscount,
          wholesale_price: catalogEditWholesalePrice,
        };
        setActiveProduct(updatedProd);
        setAllProducts((prev) =>
          prev.map((p) => (p.id === activeProduct.id ? updatedProd : p))
        );
        setIsCatalogPriceModalOpen(false);
      } else {
        playSound('error');
        showStatus(res.error || 'Failed to update catalog prices', 'error');
      }
    } catch (err: any) {
      playSound('error');
      showStatus(err.message || 'Error updating prices', 'error');
    } finally {
      setIsUpdatingMasterPrice(false);
    }
  };

  // Filtered Search Results — empty until Group # or Name/Code is entered (POS only)
  const filteredSearchResults = useMemo(() => {
    // PCS barcode: keep a single matched row visible until it is billed
    if (barcodePinnedProductId) {
      const pinned = allProducts.find(
        (p) => p.id === barcodePinnedProductId && p.is_active !== 0
      );
      return pinned ? [pinned] : [];
    }

    const gRaw = groupQuery.trim();
    const qRaw = searchQuery.trim();
    const q = qRaw.toLowerCase();
    if (!gRaw && !q) return [];

    // Filter by exact group number first (when entered), then by name/code (when entered)
    const matched = allProducts.filter((p) => {
      if (p.is_active === 0) return false;
      if (gRaw) {
        const prodGroup = String(p.group_number ?? '').trim();
        if (prodGroup !== gRaw) return false;
      }
      if (!q) return true;
      const code = String(p.item_code || '').toLowerCase();
      const name = String(p.item_name || '').toLowerCase();
      return code.startsWith(q) || code.includes(q) || name.includes(q);
    });

    matched.sort((a, b) => {
      if (q) {
        const aCode = String(a.item_code || '').toLowerCase();
        const bCode = String(b.item_code || '').toLowerCase();
        const aPrefix = aCode.startsWith(q) ? 0 : 1;
        const bPrefix = bCode.startsWith(q) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
        if (aCode.length !== bCode.length) return aCode.length - bCode.length;
        return aCode.localeCompare(bCode);
      }
      return String(a.item_name || '').localeCompare(String(b.item_name || ''));
    });

    return matched.slice(0, 50);
  }, [allProducts, groupQuery, searchQuery, barcodePinnedProductId]);

  // Reset / clamp keyboard highlight when search results change
  useEffect(() => {
    setSearchHighlightIndex(0);
  }, [groupQuery, searchQuery]);

  useEffect(() => {
    if (filteredSearchResults.length === 0) {
      setSearchHighlightIndex(0);
      return;
    }
    setSearchHighlightIndex((prev) =>
      Math.min(prev, filteredSearchResults.length - 1)
    );
  }, [filteredSearchResults.length]);

  // Keep highlighted search row visible while arrow-navigating
  useEffect(() => {
    const row = searchResultsContainerRef.current?.querySelector(
      `[data-search-row-index="${searchHighlightIndex}"]`
    ) as HTMLElement | null;
    row?.scrollIntoView({ block: 'nearest' });
  }, [searchHighlightIndex]);

  useEffect(() => {
    if (cart.length > 0 && !currentBillRef) {
      setCurrentBillRef(nextBillReference());
    }
  }, [cart.length, currentBillRef]);

  const resetDraftBillReference = () => setCurrentBillRef(null);

  const recordCartItemRemoval = async (item: CartItem) => {
    const billRef = currentBillRef || nextBillReference();
    if (!currentBillRef) setCurrentBillRef(billRef);

    const label = formatDeletedItemLabel(item);
    const message = buildDeletionMessage(label, billRef);

    try {
      await billDeletionService.create({
        billReference: billRef,
        productId: item.product.id,
        productName: item.product.item_name,
        itemCode: item.product.item_code,
        quantity: item.quantity,
        unit: item.product.unit || 'PCS',
        unitPrice: item.unitPrice,
        lineAmount: item.amount,
        cashierId: user?.id,
        cashierName: user?.fullName || user?.username,
        deviceId,
        message,
      });
    } catch {
      // Still show cashier feedback even if persistence fails
    }

    showStatus(message, 'warning');
    window.dispatchEvent(
      new CustomEvent('pos:bill-item-deleted', { detail: { message, billReference: billRef } })
    );
  };

  // Calculate cart totals (all whole numbers)
  const subtotal = cart.reduce((sum, item) => sum + Math.round(item.unitPrice * item.quantity), 0);
  const totalDiscount = cart.reduce((sum, item) => sum + Math.round(item.discount), 0);
  const totalAmount = Math.max(0, subtotal - totalDiscount);

  const numCashReceived = Math.round(parseFloat(cashReceived) || 0);
  const creditCashPaid =
    paymentMethod === 'CREDIT' ? Math.min(numCashReceived, totalAmount) : totalAmount;
  const creditPortion =
    paymentMethod === 'CREDIT' ? Math.max(0, totalAmount - creditCashPaid) : 0;
  const cashChange =
    (paymentMethod === 'CASH' || paymentMethod === 'CREDIT') && numCashReceived >= totalAmount
      ? numCashReceived - totalAmount
      : 0;
  const isCashInsufficient =
    paymentMethod === 'CASH' && cart.length > 0 && numCashReceived < totalAmount;
  const isCreditMissingCustomer =
    paymentMethod === 'CREDIT' && cart.length > 0 && !selectedCustomer;

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return customers.slice(0, 30);
    return customers
      .filter(
        (c) =>
          String(c.customer_number ?? '') === q ||
          String(c.customer_number ?? '').startsWith(q) ||
          c.name.toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q)
      )
      .slice(0, 30);
  }, [customers, customerSearch]);

  // Cart operations
  const updateCartQuantity = (index: number, newQty: number) => {
    const item = cart[index];
    if (item?.qtyLockedFromScale) {
      showStatus('Scale weight is fixed. Scan another scale barcode to add more.', 'info');
      return;
    }

    if (newQty <= 0) {
      removeCartItem(index);
      return;
    }

    if (enforceStockCount && newQty > item.product.quantity) {
      playSound('error');
      showStatus(
        `Insufficient stock. Max available: ${(item.product.unit || '').toUpperCase() === 'KG' ? Number(item.product.quantity).toFixed(3) + ' kg' : Math.floor(item.product.quantity) + ' pcs'}`,
        'error'
      );
      return;
    }

    const updated = [...cart];
    const discount = item.unitDiscount * newQty;
    const amount = item.unitPrice * newQty - discount;

    updated[index] = {
      ...item,
      quantity: newQty,
      discount,
      amount,
    };
    setCart(updated);
  };

  const updateCartUnitDiscount = (index: number, discountValue: number) => {
    if (!isAdminOrSuper) return;

    const item = cart[index];
    const safeDiscount = Math.max(0, Math.min(item.unitPrice, discountValue));
    const discount = safeDiscount * item.quantity;
    const amount = item.unitPrice * item.quantity - discount;

    const updated = [...cart];
    updated[index] = {
      ...item,
      unitDiscount: safeDiscount,
      discount,
      amount,
    };
    setCart(updated);
  };

  const removeCartItem = (index: number) => {
    const item = cart[index];
    if (!item) return;

    void recordCartItemRemoval(item);
    playSound('scan');
    setCart((prev) => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length === 0) resetDraftBillReference();
      return next;
    });
    if (activeProduct?.id === item.product.id) {
      setActiveProduct(null);
    }
  };

  const clearCart = () => {
    if (cart.length === 0) return;
    if (!isAdminOrSuper) {
      playSound('error');
      showStatus('Only Admin or Super Admin can clear the bill', 'error');
      return;
    }
    if (window.confirm('Clear all items from current bill?')) {
      setCart([]);
      resetDraftBillReference();
      setCashReceived('');
      setIsWholesaleApprovedForBill(false);
      setApprovedByName('');
      setActivePriceType('RETAIL');
      focusSearch();
    }
  };

  // Hold Sale (Park)
  const handleHoldSale = () => {
    if (cart.length === 0) {
      showStatus('Cannot hold an empty bill', 'info');
      return;
    }
    const newParked: ParkedSale = {
      id: Date.now().toString(),
      timestamp: slTime(new Date()),
      items: [...cart],
      subtotal: totalAmount,
      isWholesale: isWholesaleApprovedForBill,
      approvedByName,
      customerId: selectedCustomer?.id || null,
      customerName: selectedCustomer?.name || null,
    };
    setParkedSales((prev) => [newParked, ...prev]);
    setCart([]);
    resetDraftBillReference();
    setCashReceived('');
    setSelectedCustomer(null);
    setCustomerSearch('');
    setPaymentMethod('CASH');
    setIsWholesaleApprovedForBill(false);
    setApprovedByName('');
    setActivePriceType('RETAIL');
    showStatus('Bill held on park queue', 'info');
  };

  // Recall Sale
  const handleRecallSale = (parked: ParkedSale) => {
    if (cart.length > 0) {
      if (!window.confirm('Current bill items will be replaced by the held bill. Continue?')) {
        return;
      }
    }
    setCart(parked.items);
    if (parked.customerId) {
      const found = customers.find((c) => c.id === parked.customerId) || null;
      setSelectedCustomer(found);
      setCustomerSearch(found?.name || parked.customerName || '');
    } else {
      setSelectedCustomer(null);
      setCustomerSearch('');
    }
    setIsWholesaleApprovedForBill(!!parked.isWholesale);
    setApprovedByName(parked.approvedByName || '');
    setActivePriceType(parked.isWholesale ? 'WHOLESALE' : 'RETAIL');
    setParkedSales((prev) => prev.filter((p) => p.id !== parked.id));
    setIsParkedModalOpen(false);
    showStatus('Held bill restored', 'success');
  };

  const resetOtherItemForm = () => {
    setOtherItemName('');
    setOtherItemQty('1');
    setOtherItemPrice('');
    setOtherItemDiscount('0');
    setOtherItemUnit('PCS');
  };

  const openOtherItemModal = () => {
    if (!isAdminOrSuper) return;
    resetOtherItemForm();
    setIsOtherItemOpen(true);
  };

  const addOtherItemToCart = () => {
    if (!isAdminOrSuper) return;
    const name = otherItemName.trim();
    if (!name) {
      playSound('error');
      showStatus('Enter item name', 'error');
      return;
    }
    const qty = Number(otherItemQty);
    const price = Number(otherItemPrice);
    const disc = Math.max(0, Number(otherItemDiscount) || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      playSound('error');
      showStatus('Quantity must be greater than 0', 'error');
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      playSound('error');
      showStatus('Enter a valid unit price', 'error');
      return;
    }
    if (disc > price) {
      playSound('error');
      showStatus('Discount cannot exceed unit price', 'error');
      return;
    }

    const lineId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `other-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    const unitPrice = Math.round(price * 100) / 100;
    const unitDiscount = Math.round(disc * 100) / 100;
    const discount = Math.round(unitDiscount * qty * 100) / 100;
    const amount = Math.round((unitPrice * qty - discount) * 100) / 100;

    const syntheticProduct: Product = {
      id: lineId,
      item_code: 'OTHER',
      item_name: name,
      unit: otherItemUnit,
      quantity: 999999,
      minimum_quantity: 0,
      cost: 0,
      retail_price: unitPrice,
      retail_discount: unitDiscount,
      wholesale_price: unitPrice,
      is_active: 1,
    };

    setCart((prev) => [
      {
        product: syntheticProduct,
        quantity: qty,
        priceType: 'RETAIL',
        unitPrice,
        unitDiscount,
        discount,
        amount,
        priceVersion: null,
        isOtherItem: true,
      },
      ...prev,
    ]);
    playSound('success');
    showStatus(`Other item added: ${name}`, 'success');
    setIsOtherItemOpen(false);
    focusSearch();
  };

  // Complete Sale & Print
  const handleCompleteSale = async () => {
    if (cart.length === 0) {
      playSound('error');
      showStatus('Bill is empty. Scan or search items first.', 'error');
      return;
    }

    if (paymentMethod === 'CASH') {
      if (!cashReceived || numCashReceived < totalAmount) {
        playSound('error');
        showStatus('Cash tendered is less than total amount', 'error');
        return;
      }
    }

    if (paymentMethod === 'CREDIT' && !selectedCustomer) {
      playSound('error');
      showStatus('Please select a customer for Credit billing', 'error');
      customerInputRef.current?.focus();
      setCustomerDropdownOpen(true);
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = {
        cashierId: user?.id,
        customerId: selectedCustomer?.id || null,
        customerName: selectedCustomer?.name || null,
        items: cart.map((item) =>
          item.isOtherItem
            ? {
                isOtherItem: true,
                itemName: item.product.item_name,
                itemCode: 'OTHER',
                unit: item.product.unit || 'PCS',
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                unitDiscount: item.unitDiscount,
                priceType: 'RETAIL',
                priceVersion: null,
              }
            : {
                productId: item.product.id,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                unitDiscount: item.unitDiscount,
                priceType: item.priceType || 'RETAIL',
                priceVersion: item.priceVersion || null,
              }
        ),
        paymentMethod,
        cashReceived: paymentMethod === 'CASH' || paymentMethod === 'CREDIT' ? numCashReceived : null,
        deviceId,
      };

      const result = await invoiceService.create(payload);

      if (result.success && result.invoice) {
        playSound('success');
        const fullInvoice: Invoice = {
          id: result.invoice.id,
          invoice_number: result.invoice.invoiceNumber,
          cashier_id: user?.id || '',
          cashier_name: cashierDisplayName(user),
          customer_id: result.invoice.customerId ?? selectedCustomer?.id ?? null,
          customer_name: result.invoice.customerName ?? selectedCustomer?.name ?? null,
          subtotal: result.invoice.subtotal,
          total_discount: result.invoice.totalDiscount,
          total_amount: result.invoice.totalAmount,
          payment_method: result.invoice.paymentMethod,
          cash_received: result.invoice.cashReceived,
          cash_change: result.invoice.cashChange,
          cash_amount: result.invoice.cashAmount,
          credit_amount: result.invoice.creditAmount,
          status: 'COMPLETED',
          price_type: isWholesaleApprovedForBill ? 'WHOLESALE' : 'RETAIL',
          sync_status: 'PENDING',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          items: result.invoice.items.map((it: any) => {
            const originalCartItem = cart.find((c) => c.product.id === it.productId);
            const itemPriceType = (originalCartItem?.priceType || (isWholesaleApprovedForBill ? 'WHOLESALE' : 'RETAIL')) as 'RETAIL' | 'WHOLESALE';
            return {
              id: it.productId,
              invoice_id: result.invoice.id,
              product_id: it.productId,
              item_code: it.itemCode,
              item_name: it.itemName,
              unit_price: it.unitPrice,
              quantity: it.quantity,
              unit_discount: it.unitDiscount,
              discount: it.discount,
              amount: it.amount,
              price_type: itemPriceType,
              created_at: new Date().toISOString(),
            };
          }),
        };

        setCart([]);
        resetDraftBillReference();
        setCashReceived('');
        setSelectedCustomer(null);
        setCustomerSearch('');
        setPaymentMethod('CASH');
        setIsWholesaleApprovedForBill(false);
        setApprovedByName('');
        setActivePriceType('RETAIL');
        // Always open receipt for printing — Admin / Cashier / Super Admin.
        // Do not block print by item count or bill amount (history lists may still hide > LKR 10,000).
        setCompletedInvoice(fullInvoice);
        setIsReceiptOpen(true);
        showStatus(`Sale completed: #${result.invoice.invoiceNumber}`, 'success');
        loadInitialData();
      } else {
        playSound('error');
        showStatus(result.error || 'Failed to complete transaction', 'error');
      }
    } catch (err: any) {
      playSound('error');
      showStatus(err.message || 'Error processing transaction', 'error');
    } finally {
      setIsSubmitting(false);
      focusSearch();
    }
  };

  // Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // O/N price version prompt — keyboard only
      if (priceVersionPrompt) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setPriceVersionPrompt(null);
          setPriceVersionInput('');
          focusSearch();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          confirmPriceVersionChoice();
          return;
        }
        if (e.key === 'o' || e.key === 'O' || e.key === 'n' || e.key === 'N') {
          e.preventDefault();
          confirmPriceVersionChoice(e.key.toUpperCase());
          return;
        }
        return;
      }

      // Arrow navigation through product results (while Group # or Name/Code search is focused)
      if (filteredSearchResults.length > 0) {
        const target = e.target as HTMLElement;
        const inGroupField = target === groupInputRef.current;
        const inSearchField = target === searchInputRef.current;
        const inSearchResults = Boolean(target?.closest?.('[data-search-results-table]'));

        if (inGroupField || inSearchField || inSearchResults) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSearchHighlightIndex((prev) =>
              Math.min(prev + 1, filteredSearchResults.length - 1)
            );
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setSearchHighlightIndex((prev) => Math.max(prev - 1, 0));
            return;
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            const q = searchQuery.trim();
            // Exact full code (including …O / …N) → select only on Enter
            if (inSearchField && q && findExactProductByCode(q)) {
              void processBarcodeQuery(q, { allowOnSelect: true });
              return;
            }
            // Still ambiguous (…O and …N both match) — never auto-pick on Enter
            if (inSearchField && q && findPrefixCodeMatches(q).length > 1) {
              showStatus('Type O or N to complete the code, then press Enter', 'info');
              return;
            }
            const highlighted = filteredSearchResults[searchHighlightIndex];
            if (highlighted) {
              // Highlighted O/N row: only select when the typed code is already complete
              if (inSearchField && itemCodeRequiresEnter(highlighted.item_code)) {
                const typed = q.toUpperCase();
                const full = String(highlighted.item_code || '').trim().toUpperCase();
                if (typed !== full) {
                  showStatus('Type O or N to complete the code, then press Enter', 'info');
                  return;
                }
              }
              selectProduct(highlighted);
              return;
            }
            if (inSearchField && q) void processBarcodeQuery(q, { allowOnSelect: true });
            return;
          }
        }
      }

      // 1. Enter: If active product is loaded, add to bill immediately
      if (e.key === 'Enter') {
        if (isReceiptOpen || isParkedModalOpen) return;
        const target = e.target as HTMLElement;

        // Quantity / Price fields handle Enter themselves
        if (target === quantityInputRef.current || target === priceInputRef.current) {
          return;
        }
        // Group / Search Enter handled above
        if (target === groupInputRef.current || target === searchInputRef.current) {
          return;
        }
        // If inside a textarea or cash tender input, don't intercept
        if (target?.tagName === 'TEXTAREA') {
          return;
        }

        if (activeProduct && (!enforceStockCount || activeProduct.quantity > 0)) {
          e.preventDefault();
          handleAddActiveProductToCart();
          return;
        }
      } else if (e.key === 'F2' || e.key === 'F3') {
        e.preventDefault();
        focusSearch();
      } else if (e.key === 'F4') {
        e.preventDefault();
        handleHoldSale();
      } else if (e.key === 'F8') {
        e.preventDefault();
        setPaymentMethod((prev) => (prev === 'CASH' ? 'CREDIT' : 'CASH'));
      } else if (e.key === 'F9') {
        e.preventDefault();
        if (cart.length > 0 && !isCashInsufficient && !isCreditMissingCustomer && !isSubmitting) {
          handleCompleteSale();
        }
      } else if (e.key === 'Escape') {
        if (isParkedModalOpen) {
          setIsParkedModalOpen(false);
        } else if (activeProduct) {
          setActiveProduct(null);
          setBarcodePinnedProductId(null);
          setGroupQuery('');
          setSearchQuery('');
          focusSearch();
        } else if (groupQuery || searchQuery) {
          setGroupQuery('');
          setSearchQuery('');
          focusSearch();
        } else if (cart.length > 0 && isAdminOrSuper) {
          clearCart();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeProduct,
    groupQuery,
    searchQuery,
    searchHighlightIndex,
    filteredSearchResults,
    activeQty,
    activePriceType,
    activeRetailPrice,
    activeRetailDiscount,
    activeWholesalePrice,
    cart,
    isCashInsufficient,
    isCreditMissingCustomer,
    selectedCustomer,
    isSubmitting,
    totalAmount,
    paymentMethod,
    cashReceived,
    isParkedModalOpen,
    isReceiptOpen,
    priceVersionPrompt,
    priceVersionInput,
  ]);

  // Net price calculation for active product (whole-number rounding: >= .5 up, < .5 down)
  const systemUnitPrice = Math.round(Number(activeProduct?.retail_price) || 0);
  const enteredUnitPrice = Math.round(Math.max(0, Number(activeRetailPrice) || 0));
  const autoUnitDiscount =
    activeProduct && enteredUnitPrice < systemUnitPrice
      ? Math.round(systemUnitPrice - enteredUnitPrice)
      : 0;
  const selectedNetUnitPrice = enteredUnitPrice;
  const lineItemTotal = Math.round(selectedNetUnitPrice * activeQty);

  posToolbarHandlersRef.current = {
    holdBill: () => handleHoldSale(),
    wholesale: () => handleWholesaleBillClick(),
    otherItem: () => openOtherItemModal(),
  };

  return (
    <div className="h-full flex flex-col pt-2 px-6 pb-6 select-none overflow-hidden gap-2 bg-[var(--pos-bg)]">
      {/* Toast Alert Banner */}
      {toast && (
        <Toast
          message={toast.message}
          type={toast.variant}
          onClose={() => setToast(null)}
        />
      )}

      {/* O / N price version picker (keyboard: O, N, or type + Enter) */}
      <Dialog
        isOpen={!!priceVersionPrompt}
        onClose={() => {
          setPriceVersionPrompt(null);
          setPriceVersionInput('');
          focusSearch();
        }}
        title="Multiple price versions found"
        size="sm"
      >
        {priceVersionPrompt && (
          <div className="space-y-3">
            <div>
              <div className="font-bold text-slate-900">{priceVersionPrompt.product.item_name}</div>
              <div className="text-xs font-mono text-slate-500 mt-0.5">
                {priceVersionPrompt.product.item_code}
              </div>
            </div>
            <p className="text-xs text-slate-600">
              Enter <span className="font-bold">O</span> for Old or <span className="font-bold">N</span> for New.
            </p>
            <ul className="space-y-1.5">
              {priceVersionPrompt.sellable.map((v) => (
                <li
                  key={v.version}
                  className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-sm ${
                    v.version === 'O'
                      ? 'bg-orange-50 border-orange-200 text-orange-950'
                      : 'bg-violet-50 border-violet-200 text-violet-950'
                  }`}
                >
                  <span className="font-bold font-mono">{v.version}</span>
                  <span>Rs. {Number(v.retail_price).toFixed(2)}</span>
                  <span className="text-xs font-semibold">
                    {(priceVersionPrompt.product.unit || '').toUpperCase() === 'KG'
                      ? `${displayStockQty(v.quantity).toFixed(3)} kg`
                      : `${Math.floor(displayStockQty(v.quantity))} available`}
                  </span>
                </li>
              ))}
            </ul>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                confirmPriceVersionChoice();
              }}
              className="flex gap-2 items-center"
            >
              <Input
                ref={priceVersionInputRef}
                value={priceVersionInput}
                onChange={(e) => setPriceVersionInput(e.target.value.toUpperCase().slice(0, 1))}
                placeholder="O or N"
                monospace
                autoFocus
                className="text-center text-lg font-bold"
              />
              <Button type="submit" variant="primary">
                Add
              </Button>
            </form>
            <p className="text-[10px] text-slate-500">Tip: press O or N on the keyboard, then Enter. Esc to cancel.</p>
          </div>
        )}
      </Dialog>

      {/* Main workspace: search+catalog (left) | billing (right, aligned to top) */}
      <div className="flex-1 grid grid-cols-[13fr_11fr] gap-3 min-h-0">
        {/* LEFT: Group # + Name/Code search + results + product details */}
        <div className="flex flex-col gap-3 overflow-hidden min-h-0">
          <div className="shrink-0 flex items-center gap-2">
            <div className="w-32 shrink-0">
              <Input
                ref={groupInputRef}
                value={groupQuery}
                onChange={(e) => {
                  setBarcodePinnedProductId(null);
                  setGroupQuery(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight') {
                    const el = e.currentTarget;
                    if (!el.value || el.selectionStart === el.value.length) {
                      e.preventDefault();
                      searchInputRef.current?.focus();
                    }
                  }
                }}
                placeholder="Group #"
                monospace
                autoFocus
              />
            </div>
            <div className="flex-1 min-w-0">
              <Input
                ref={searchInputRef}
                value={searchQuery}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') {
                    const el = e.currentTarget;
                    if (!el.value || el.selectionStart === 0) {
                      e.preventDefault();
                      groupInputRef.current?.focus();
                      groupInputRef.current?.select();
                    }
                  }
                }}
                onChange={(e) => {
                  const v = e.target.value;
                  // Typing a new query releases the PCS barcode single-row pin
                  setBarcodePinnedProductId(null);
                  setSearchQuery(v);
                  if (barcodeAutoTimerRef.current) {
                    clearTimeout(barcodeAutoTimerRef.current);
                    barcodeAutoTimerRef.current = null;
                  }
                  const digits = sanitizeBarcodeDigits(v.trim());
                  const trimmed = v.trim();
                  // Multiple codes share this prefix (e.g. …O and …N) — keep listing, no auto-pick
                  if (trimmed && findPrefixCodeMatches(trimmed).length > 1) {
                    return;
                  }
                  // Exact PCS/EAN: resolve once a complete stored code is in the field
                  // (debounce so longer codes are not cut off at a shorter exact match)
                  {
                    const exactHit =
                      findExactProductByCode(trimmed) || findExactProductByCode(digits);
                    // O/N codes: never auto-select — user must press Enter
                    if (exactHit && itemCodeRequiresEnter(exactHit.item_code)) {
                      return;
                    }
                    if (exactHit && (exactHit.unit || '').toUpperCase() !== 'KG') {
                      barcodeAutoTimerRef.current = setTimeout(() => {
                        barcodeAutoTimerRef.current = null;
                        const current = searchInputRef.current?.value?.trim() || trimmed;
                        const curDigits = sanitizeBarcodeDigits(current);
                        if (findPrefixCodeMatches(current).length > 1) return;
                        const stillExact =
                          findExactProductByCode(current) || findExactProductByCode(curDigits);
                        if (stillExact && itemCodeRequiresEnter(stillExact.item_code)) return;
                        if (
                          stillExact &&
                          (stillExact.unit || '').toUpperCase() !== 'KG' &&
                          (current === String(stillExact.item_code).trim() ||
                            curDigits === sanitizeBarcodeDigits(stillExact.item_code))
                        ) {
                          void processBarcodeQuery(current, { quietFail: true });
                        }
                      }, 140);
                      return;
                    }
                  }
                  if (digits.length < 11 || digits.length > 12) return;
                  if (!extractScaleBarcodeDigits(v)) return;
                  // Shared product-code prefix wins over scale interpretation
                  if (findPrefixCodeMatches(trimmed).length > 0) return;

                  barcodeAutoTimerRef.current = setTimeout(() => {
                    barcodeAutoTimerRef.current = null;
                    const current = searchInputRef.current?.value?.trim() || trimmed;
                    const d = sanitizeBarcodeDigits(current);
                    if (d.length < 11 || d.length > 12) return;
                    if (findPrefixCodeMatches(current).length > 0) {
                      if (findExactProductByCode(current) || findExactProductByCode(d)) {
                        void processBarcodeQuery(current, { quietFail: true });
                      }
                      return;
                    }
                    if (findExactProductByCode(current) || findExactProductByCode(d)) {
                      void processBarcodeQuery(current, { quietFail: true });
                      return;
                    }
                    const scale = parseScaleBarcode(extractScaleBarcodeDigits(current) || '');
                    if (!scale) return;
                    const kgHit = allProducts.some(
                      (p) =>
                        p.is_active !== 0 &&
                        (p.unit || '').toUpperCase() === 'KG' &&
                        productMatchesScalePlu(p.item_code, scale.scaleCode)
                    );
                    if (kgHit) {
                      void processBarcodeQuery(current, { quietFail: true });
                    }
                  }, 120);
                }}
                placeholder="Search item name or code (← Group)..."
              />
            </div>

            {/* Customer Search Dropdown (right side of item search, left of bill panel) */}
            <div className="relative w-56 shrink-0">
              {selectedCustomer ? (
                <div className="h-[44px] px-3 rounded-lg border border-blue-400 bg-blue-50/70 flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setCustomerDropdownOpen((v) => !v);
                    }}
                    className="flex-1 min-w-0 text-left !min-h-0 cursor-pointer"
                    title="Change customer"
                  >
                    <div className="text-sm font-bold text-blue-950 truncate leading-tight">
                      {selectedCustomer.customer_number ? `#${selectedCustomer.customer_number} ` : ''}
                      {selectedCustomer.name}
                    </div>
                    {Math.round(Number(selectedCustomer.credit_due || 0)) > 0 && (
                      <div className="text-[11px] font-mono font-semibold text-rose-700 leading-tight">
                        Due: Rs. {Math.round(Number(selectedCustomer.credit_due || 0)).toLocaleString('en-US')}
                      </div>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCustomer(null);
                      setCustomerSearch('');
                      setCustomerDropdownOpen(false);
                      if (paymentMethod === 'CREDIT') setPaymentMethod('CASH');
                      focusSearch();
                    }}
                    className="text-blue-700 hover:text-rose-600 font-bold text-sm px-1 !min-h-0 cursor-pointer shrink-0"
                    title="Clear customer (Walk-in)"
                    aria-label="Clear customer"
                  >
                    ✕
                  </button>
                </div>
              ) : (
                <input
                  ref={customerInputRef}
                  type="text"
                  value={customerSearch}
                  onFocus={() => setCustomerDropdownOpen(true)}
                  onChange={(e) => {
                    setCustomerSearch(e.target.value);
                    setCustomerDropdownOpen(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setCustomerDropdownOpen(false);
                      focusSearch();
                    } else if (e.key === 'Enter' && filteredCustomers.length > 0) {
                      e.preventDefault();
                      const picked = filteredCustomers[0];
                      setSelectedCustomer(picked);
                      setCustomerSearch(picked.name);
                      setCustomerDropdownOpen(false);
                      focusSearch();
                    }
                  }}
                  placeholder="Customer (# / name)..."
                  className="w-full h-[44px] px-3 text-base text-slate-900 bg-white border border-slate-300 rounded-lg transition-colors focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
                />
              )}

              {customerDropdownOpen && (
                <>
                  <button
                    type="button"
                    className="fixed inset-0 z-30 cursor-default !min-h-0"
                    aria-label="Close customer dropdown"
                    onClick={() => setCustomerDropdownOpen(false)}
                  />
                  <div className="absolute right-0 top-full mt-1 z-40 w-72 max-h-64 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-xl divide-y divide-slate-100">
                    <div className="px-3 py-1.5 bg-[var(--pos-bg-subtle)] text-[11px] font-bold uppercase tracking-wider text-[var(--pos-text-muted)] flex justify-between items-center">
                      <span>Regular Customers</span>
                      {selectedCustomer && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedCustomer(null);
                            setCustomerSearch('');
                            setCustomerDropdownOpen(false);
                            if (paymentMethod === 'CREDIT') setPaymentMethod('CASH');
                          }}
                          className="text-rose-600 hover:underline font-semibold normal-case cursor-pointer !min-h-0"
                        >
                          Walk-in
                        </button>
                      )}
                    </div>
                    {filteredCustomers.length === 0 ? (
                      <div className="px-3 py-4 text-center text-sm text-[var(--pos-text-muted)]">
                        {customers.length === 0
                          ? 'No customers added yet (add in Customers menu).'
                          : 'No matching customer found.'}
                      </div>
                    ) : (
                      filteredCustomers.map((c) => {
                        const due = Math.round(Number(c.credit_due || 0));
                        const isPicked = selectedCustomer?.id === c.id;
                        return (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              setSelectedCustomer(c);
                              setCustomerSearch(c.name);
                              setCustomerDropdownOpen(false);
                              focusSearch();
                            }}
                            className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 cursor-pointer transition-colors !min-h-0 ${
                              isPicked ? 'bg-blue-50' : 'hover:bg-slate-50'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="text-base font-semibold text-[var(--pos-text)] truncate">
                                {c.customer_number ? (
                                  <span className="font-mono font-bold text-[var(--pos-accent)] mr-1.5">
                                    #{c.customer_number}
                                  </span>
                                ) : null}
                                {c.name}
                              </div>
                              {c.phone && (
                                <div className="text-xs font-mono text-[var(--pos-text-muted)]">
                                  {c.phone}
                                </div>
                              )}
                            </div>
                            {due > 0 && (
                              <span className="text-xs font-mono font-bold text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded shrink-0">
                                Rs. {due.toLocaleString('en-US')}
                              </span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>

            {isAdminOrSuper && cart.length > 0 && (
              <Button
                variant="danger"
                size="sm"
                onClick={clearCart}
                shortcut="Esc"
              >
                Clear
              </Button>
            )}
          </div>

          <div className="pos-card p-3 flex flex-col flex-1 min-h-0 overflow-hidden">
              <div
                ref={searchResultsContainerRef}
                data-search-results-table
                className="rounded flex-1 min-h-[15.6rem] overflow-y-auto bg-white"
              >
                {filteredSearchResults.length === 0 ? (
                  <div className="py-6 text-center text-xs text-[var(--pos-text-muted)]">
                    {groupQuery.trim() || searchQuery.trim()
                      ? 'No products match the group or search criteria.'
                      : ''}
                  </div>
                ) : (
                  <table className="w-full border-collapse table-fixed">
                    <thead className="sticky top-0 z-10 bg-[var(--pos-bg-subtle)] border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
                      <tr className="divide-x divide-slate-200">
                        <th className="py-1.5 px-3 text-center w-14">Grp</th>
                        <th className="py-1.5 px-3 text-left w-36">Code</th>
                        <th className="py-1.5 px-3 text-left">Product</th>
                        <th className="py-1.5 px-3 text-left w-24">Unit</th>
                        <th className="py-1.5 px-3 text-right w-36">Price</th>
                        {enforceStockCount && <th className="py-1.5 px-3 text-right w-24">Stock</th>}
                        <th className="py-1.5 px-3 text-center w-14"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {filteredSearchResults.map((prod, index) => {
                        const isSelected = activeProduct?.id === prod.id;
                        const isHighlighted = index === searchHighlightIndex;
                        const isKg = (prod.unit || '').toUpperCase() === 'KG';
                        const stockQty = displayStockQty(prod.quantity);
                        return (
                          <tr
                            key={prod.id}
                            data-search-row-index={index}
                            onClick={() => {
                              setSearchHighlightIndex(index);
                              selectProduct(prod);
                            }}
                            className={`divide-x divide-slate-200 cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-emerald-50/70'
                                : isHighlighted
                                  ? 'bg-blue-50 ring-1 ring-inset ring-blue-400'
                                  : 'bg-white hover:bg-slate-50'
                            }`}
                          >
                            <td className="py-3 px-3 text-center font-mono font-bold text-base leading-snug text-[var(--pos-accent)]">
                              {prod.group_number || '—'}
                            </td>
                            <td className="py-3 px-3 font-mono font-semibold text-base leading-snug text-[var(--pos-text-muted)] whitespace-nowrap truncate">
                              {prod.item_code}
                            </td>
                            <td className="py-3 px-3 font-semibold text-base leading-snug text-[var(--pos-text)]">
                              <span className="block truncate" title={prod.item_name}>
                                {prod.item_name}
                              </span>
                            </td>
                            <td className="py-3 px-3 text-left font-mono font-semibold text-base leading-snug text-[var(--pos-text)] uppercase">
                              {isKg ? 'KG' : 'PCS'}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-bold text-lg leading-snug text-[var(--pos-text)] whitespace-nowrap">
                              Rs. {Math.round(prod.retail_price)}
                            </td>
                            {enforceStockCount && (
                              <td className="py-3 px-3 text-right font-mono font-bold text-base leading-snug whitespace-nowrap">
                                <span
                                  className={
                                    stockQty <= 0
                                      ? 'text-[var(--pos-danger)]'
                                      : stockQty <= prod.minimum_quantity
                                        ? 'text-amber-700'
                                        : 'text-[var(--pos-text)]'
                                  }
                                >
                                  {stockQty === 0
                                    ? '—'
                                    : isKg
                                      ? stockQty.toFixed(3)
                                      : Math.floor(stockQty)}
                                </span>
                              </td>
                            )}
                            <td className="py-2.5 px-3 text-center">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSearchHighlightIndex(index);
                                  selectProduct(prod);
                                }}
                                title={isSelected ? 'Selected' : 'Select item'}
                                aria-label={isSelected ? 'Selected' : 'Select item'}
                                className={`!min-h-0 !h-6 !w-6 !p-0 rounded-full border-2 border-[#28a745] inline-flex items-center justify-center cursor-pointer transition-colors ${
                                  isSelected
                                    ? 'bg-[#28a745] text-white'
                                    : 'bg-white text-[#28a745] hover:bg-emerald-50'
                                }`}
                              >
                                <Check size={14} strokeWidth={3} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

          {/* PRODUCT DETAILS & PRICING PANEL */}
          <div className="pos-card p-3 shrink-0 flex flex-col justify-between overflow-y-auto">
            {!activeProduct ? (
              <div className="py-4 flex flex-col items-center justify-center text-center">
                <EmptyState
                  title="No Product Selected"
                  description="Enter a Group # or search by name/code to select an item."
                />
              </div>
            ) : (
              <div className="flex flex-col justify-between gap-2.5">
                {/* Header Information */}
                <div className="flex items-center justify-between gap-3 border-b border-[var(--pos-border)] pb-2 flex-wrap">
                  <div className="flex items-center gap-2.5 flex-wrap min-w-0">
                    <h2 className="text-xl font-bold text-[var(--pos-text)] tracking-tight">
                      {activeProduct.item_name}
                    </h2>
                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-bold font-mono border ${(activeProduct.unit || '').toUpperCase() === 'KG'
                      ? 'bg-amber-100 text-amber-900 border-amber-300'
                      : 'bg-blue-100 text-blue-900 border-blue-300'
                      }`}>
                      {(activeProduct.unit || '').toUpperCase() === 'KG' ? 'kg' : 'pcs'}
                    </span>
                    {cart.some((it) => it.product.id === activeProduct.id) && (
                      <div className="ml-2 px-2.5 py-1 bg-blue-50 border border-blue-200 rounded-md inline-flex items-center gap-1.5 text-xs text-blue-950">
                        <span className="w-4 h-4 rounded-full bg-blue-600 text-white inline-flex items-center justify-center text-[10px] font-bold">i</span>
                        <span className="font-bold">Already in bill</span>
                      </div>
                    )}
                  </div>

                  {enforceStockCount && (
                    <div className="text-right shrink-0 flex items-center gap-2">
                      <span className="text-xs text-[var(--pos-text-muted)]">Stock:</span>
                      <span className={`text-base font-mono font-bold ${displayStockQty(activeProduct.quantity) <= 0
                        ? 'text-[var(--pos-danger)]'
                        : displayStockQty(activeProduct.quantity) <= activeProduct.minimum_quantity
                          ? 'text-[var(--pos-warning)]'
                          : 'text-[var(--pos-success)]'
                        }`}>
                        {displayStockQty(activeProduct.quantity) <= 0
                          ? 'Out of Stock'
                          : (activeProduct.unit || '').toUpperCase() === 'KG'
                            ? `${displayStockQty(activeProduct.quantity).toFixed(3)} kg`
                            : `${Math.floor(displayStockQty(activeProduct.quantity))} pcs`}
                      </span>
                    </div>
                  )}
                </div>

                {/* Single Inline Row: Price [input] | Qty [control] | Total [amount] | [Add] */}
                <div className="p-3 bg-[var(--pos-bg-subtle)] rounded-lg border border-[var(--pos-border)] flex items-center justify-between gap-4 flex-wrap">
                  {/* Editable Price (inline label + input) */}
                  <div className="flex items-center gap-2">
                    <span className="text-base font-bold text-[var(--pos-text)] whitespace-nowrap">
                      Price
                    </span>
                    <div className="w-[140px] flex items-center border border-slate-300 rounded-lg bg-white px-2.5 focus-within:ring-2 focus-within:ring-blue-500">
                      <span className="text-base font-mono font-bold text-[var(--pos-text-muted)] mr-1.5">Rs.</span>
                      <input
                        ref={priceInputRef}
                        type="text"
                        inputMode="decimal"
                        value={activePriceText}
                        onChange={(e) => {
                          const raw = e.target.value.replace(/[^0-9.]/g, '');
                          // Prevent multiple decimals and strip leading zero before another digit (e.g. 08 -> 8)
                          const parts = raw.split('.');
                          const normalized =
                            parts.length > 1
                              ? `${parts[0].replace(/^0+(?=\d)/, '')}.${parts.slice(1).join('')}`
                              : raw.replace(/^0+(?=\d)/, '');
                          setActivePriceText(normalized);
                          const val = parseFloat(normalized);
                          setActiveRetailPrice(Number.isFinite(val) && val >= 0 ? val : 0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            quantityInputRef.current?.focus();
                            quantityInputRef.current?.select();
                          }
                        }}
                        className="w-full py-1.5 h-11 text-2xl font-mono font-bold bg-transparent text-[var(--pos-text)] outline-none"
                      />
                    </div>
                    {autoUnitDiscount > 0 && (
                      <span className="text-[11px] font-mono font-bold text-emerald-800 bg-emerald-100 border border-emerald-200 px-1.5 py-0.5 rounded whitespace-nowrap">
                        -Rs. {Math.round(autoUnitDiscount).toLocaleString('en-US', { maximumFractionDigits: 0 })}
                      </span>
                    )}
                  </div>

                  {/* Quantity (inline label + control) */}
                  <div className="flex items-center gap-2">
                    <span className="text-base font-bold text-[var(--pos-text)] whitespace-nowrap">
                      {scaleQtyLocked
                        ? 'Weight'
                        : `Qty (${(activeProduct.unit || '').toUpperCase() === 'KG' ? 'kg' : 'pcs'})`}
                    </span>
                    {scaleQtyLocked ? (
                      <div className="inline-flex items-center gap-2">
                        <span className="px-3 py-1.5 rounded-md border border-amber-300 bg-amber-50 text-amber-950 font-mono font-bold text-2xl">
                          {Number(activeQty).toFixed(3)} kg
                        </span>
                        <span className="text-[10px] text-amber-800 font-semibold">Locked</span>
                      </div>
                    ) : (
                      <div className="w-32 flex items-center bg-white border border-slate-300 rounded-lg px-2.5 focus-within:border-blue-600 focus-within:ring-1 focus-within:ring-blue-600">
                        <input
                          ref={quantityInputRef}
                          type="number"
                          min={(activeProduct.unit || '').toUpperCase() === 'KG' ? 0.001 : 1}
                          max={enforceStockCount ? activeProduct.quantity : undefined}
                          step={(activeProduct.unit || '').toUpperCase() === 'KG' ? 0.001 : 1}
                          value={activeQty === 0 ? '' : activeQty}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => {
                            const raw = e.target.value;
                            if (/^\d{8,}$/.test(raw.trim())) {
                              setSearchQuery(raw.trim());
                              void processBarcodeQuery(raw.trim());
                              focusSearch();
                              return;
                            }
                            if (raw === '') {
                              setActiveQty(0);
                              return;
                            }
                            const parsed = Number(raw);
                            if (Number.isFinite(parsed) && parsed >= 0) {
                              const maxAllowed = enforceStockCount ? activeProduct.quantity : undefined;
                              setActiveQty(
                                maxAllowed !== undefined ? Math.min(parsed, maxAllowed) : parsed
                              );
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddActiveProductToCart(true);
                            }
                          }}
                          className="w-full py-1.5 h-11 text-2xl font-mono font-bold text-center bg-transparent text-[var(--pos-text)] outline-none"
                        />
                      </div>
                    )}
                  </div>

                  {/* Line Total + Add Button (inline) */}
                  <div className="flex items-center gap-4">
                    <div className="flex items-center gap-2">
                      <span className="text-base font-bold text-[var(--pos-text)] whitespace-nowrap">
                        Total
                      </span>
                      <PriceDisplay amount={lineItemTotal} size="lg" className="!text-3xl !font-extrabold text-[var(--pos-text)] leading-none" />
                    </div>

                    <div>
                      {!scaleQtyLocked && (
                      <div className="flex items-center gap-2">
                        {cart.some((it) => it.product.id === activeProduct.id) ? (
                          <Button
                            ref={addToBillButtonRef}
                            variant="primary"
                            size="lg"
                            onClick={() => handleAddActiveProductToCart(true)}
                            disabled={enforceStockCount && activeProduct.quantity <= 0}
                            title="Add this quantity to the existing invoice line"
                          >
                            Add
                          </Button>
                        ) : (
                          <Button
                            ref={addToBillButtonRef}
                            variant="primary"
                            size="lg"
                            onClick={() => handleAddActiveProductToCart(false)}
                            disabled={enforceStockCount && activeProduct.quantity <= 0}
                          >
                            Add
                          </Button>
                        )}
                      </div>
                    )}
                    {scaleQtyLocked && (
                      <span className="text-[11px] text-amber-800 max-w-[140px] leading-snug">
                        Scan another scale label to add more weight.
                      </span>
                    )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT ZONE: Cart & Checkout (11/24 - ALWAYS VISIBLE) */}
        <div className="flex flex-col gap-3 overflow-hidden min-h-0">
          {/* Bill header */}
          <div className="shrink-0 min-h-[42px] px-3 py-1.5 rounded-lg border border-[var(--pos-border)] bg-white flex items-center gap-2">
            {currentBillRef ? (
              <span className="text-base font-mono font-bold text-[var(--pos-text)]">
                No. {currentBillRef}
              </span>
            ) : (
              <span className="text-base font-mono font-bold text-[var(--pos-text-muted)]">No. —</span>
            )}
            <span className="ml-auto text-base px-2.5 py-0.5 rounded bg-[var(--pos-bg-subtle)] text-[var(--pos-text)] font-mono font-bold border border-[var(--pos-border)] shrink-0">
              {cart.length} items
            </span>
          </div>

          {/* Cart Table Container — grows to fill vertical space */}
          <div className="pos-card flex-1 min-h-0 flex flex-col overflow-hidden">
            {isWholesaleApprovedForBill && (
              <div className="px-4 py-2 bg-gradient-to-r from-emerald-50 via-teal-50 to-emerald-50 border-b border-emerald-200 flex items-center justify-between text-xs text-emerald-950 shrink-0">
                <div className="flex items-center gap-2">
                  <span className="w-5 h-5 rounded-full bg-emerald-600 text-white flex items-center justify-center text-[10px] font-bold shadow-xs">✓</span>
                  <span className="font-semibold">Wholesale Pricing Authorized by {approvedByName || 'Admin'}</span>
                </div>
                <span className="text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-emerald-200 text-emerald-900 uppercase">
                  This Bill Only
                </span>
              </div>
            )}

            {/* Cart Items Table Body */}
            <div className="flex-1 overflow-y-auto bg-white">
              {cart.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center p-6">
                  <EmptyState
                    title="Cart is empty"
                    description="Scan an item code or select an item from the left to start this bill."
                  />
                </div>
              ) : (
                <table className="w-full border-collapse">
                  <thead className="sticky top-0 z-10 bg-[var(--pos-bg-subtle)] border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
                    <tr>
                      <th className="py-1.5 px-3 text-left">Product</th>
                      <th className="py-1.5 px-3 text-center w-32">Qty & Unit</th>
                      <th className="py-1.5 px-3 text-right">Unit Price</th>
                      <th className="py-1.5 px-3 text-right">Amount</th>
                      <th className="py-1.5 px-2 text-center w-9"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {cart.map((item, index) => (
                      <tr
                        key={item.product.id}
                        onClick={() =>
                          selectProduct(item.product, false, item.quantity, {
                            lockQtyFromScale: !!item.qtyLockedFromScale,
                            priceVersion: item.priceVersion || null,
                          })
                        }
                        className="bg-white hover:bg-[var(--pos-bg-subtle)] cursor-pointer select-none transition-colors"
                        title={
                          item.qtyLockedFromScale
                            ? 'Scale weight is fixed — scan another scale barcode to add more'
                            : 'Click to view details / adjust quantity in left product panel'
                        }
                      >
                        {/* Read-Only Product Name Only */}
                        <td className="py-3 px-3 font-semibold text-base leading-snug text-[var(--pos-text)]">
                          {item.product.item_name}
                        </td>

                        {/* Read-Only Qty & Unit Display */}
                        <td className="py-2.5 px-3 text-center">
                          <span className={`inline-block text-base font-mono font-bold leading-snug px-2.5 py-0.5 rounded border shadow-2xs whitespace-nowrap ${(item.product.unit || '').toUpperCase() === 'KG'
                            ? 'bg-amber-50 text-amber-900 border-amber-300'
                            : 'bg-blue-50 text-blue-900 border-blue-300'
                            }`}>
                            {(item.product.unit || '').toUpperCase() === 'KG'
                              ? `${Number(item.quantity).toFixed(3)} kg`
                              : `${Math.floor(item.quantity)} pcs`}
                          </span>
                        </td>

                        {/* Quoted Unit Price Display (whole number) */}
                        <td className="py-3 px-3 text-right font-mono text-base font-semibold leading-snug text-[var(--pos-text-muted)] whitespace-nowrap">
                          Rs. {Math.round(Math.max(0, item.unitPrice - item.unitDiscount)).toLocaleString('en-US', { maximumFractionDigits: 0 })}
                        </td>

                        {/* Read-Only Amount Display (whole number) */}
                        <td className="py-3 px-3 text-right font-mono text-lg font-bold leading-snug text-[var(--pos-text)] whitespace-nowrap">
                          Rs. {Math.round(item.amount).toLocaleString('en-US', { maximumFractionDigits: 0 })}
                        </td>

                        <td className="py-2.5 px-2 text-center" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => removeCartItem(index)}
                            className="text-[var(--pos-text-muted)] hover:text-[var(--pos-danger)] font-bold text-base cursor-pointer transition-colors px-1 !min-h-0"
                            title="Remove item from bill"
                          >
                            ✕
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          {/* PAYMENT PANEL — Left: Cash/Credit toggle + Subtotal, Discount, Balance/Credit, Cash Received+Exact | Right: Total Payable + Complete Sale */}
          <div className="pos-card p-2.5 shrink-0">
            <div className="grid grid-cols-[minmax(250px,1fr)_1.5fr] gap-2.5 items-stretch">
              {/* Left column: Cash/Credit switch + 4 stacked lines */}
              <div className="flex flex-col justify-between gap-1.5 min-w-0 px-0.5">
                {/* Cash / Credit Toggle */}
                <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-100 border border-slate-200">
                  <button
                    type="button"
                    onClick={() => setPaymentMethod('CASH')}
                    className={`!h-8 !min-h-0 !py-0 rounded-md text-sm font-bold cursor-pointer transition-colors ${
                      paymentMethod === 'CASH'
                        ? 'bg-slate-900 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Cash
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPaymentMethod('CREDIT');
                      if (!selectedCustomer) {
                        showStatus('Select a customer for Credit billing', 'info');
                        setCustomerDropdownOpen(true);
                        customerInputRef.current?.focus();
                      }
                    }}
                    className={`!h-8 !min-h-0 !py-0 rounded-md text-sm font-bold cursor-pointer transition-colors ${
                      paymentMethod === 'CREDIT'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Credit
                  </button>
                </div>

                {/* Line 1: Subtotal */}
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-base font-semibold text-black shrink-0">
                    Subtotal
                  </span>
                  <span className="font-mono text-base font-bold text-[var(--pos-text)] whitespace-nowrap">
                    Rs. {Math.round(subtotal).toLocaleString('en-US', { maximumFractionDigits: 0 })}
                  </span>
                </div>

                {/* Line 2: Discount */}
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-base font-semibold text-black shrink-0">
                    Discount
                  </span>
                  <span
                    className={`font-mono text-base font-bold whitespace-nowrap ${
                      totalDiscount > 0 ? 'text-[var(--pos-danger)]' : 'text-[var(--pos-text-muted)]'
                    }`}
                  >
                    {totalDiscount > 0
                      ? `-Rs. ${Math.round(totalDiscount).toLocaleString('en-US', { maximumFractionDigits: 0 })}`
                      : 'Rs. 0'}
                  </span>
                </div>

                {/* Line 3: Balance (for Cash) or Credit Amount (for Credit) */}
                {paymentMethod === 'CREDIT' ? (
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="text-base font-semibold text-black shrink-0">Credit</span>
                    <span className="font-mono text-base font-bold text-amber-700 whitespace-nowrap">
                      Rs. {Math.round(creditPortion).toLocaleString('en-US', { maximumFractionDigits: 0 })}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="text-base font-semibold text-black shrink-0">Balance</span>
                    <span
                      className={`font-mono text-base font-bold whitespace-nowrap ${
                        isCashInsufficient
                          ? 'text-[var(--pos-danger)]'
                          : 'text-[var(--pos-success)]'
                      }`}
                    >
                      Rs.{' '}
                      {Math.round(
                        isCashInsufficient
                          ? totalAmount - numCashReceived
                          : cashChange
                      ).toLocaleString('en-US', { maximumFractionDigits: 0 })}
                    </span>
                  </div>
                )}

                {/* Line 4: Cash Received + Exact (optional partial cash when Credit) */}
                {(paymentMethod === 'CASH' || paymentMethod === 'CREDIT') && (
                  <div className="flex items-stretch gap-1.5 min-w-0">
                    <div className="relative flex-1 min-w-0">
                      {!cashReceived && (
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-base font-normal text-slate-400 pointer-events-none select-none truncate max-w-[calc(100%-0.75rem)]">
                          {paymentMethod === 'CREDIT' ? 'Cash paid (opt)' : 'Cash received'}
                        </span>
                      )}
                      <input
                        type="text"
                        inputMode="decimal"
                        value={(() => {
                          if (!cashReceived) return '';
                          const parts = cashReceived.split('.');
                          const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
                          return parts.length > 1 ? `${intPart}.${parts[1]}` : intPart;
                        })()}
                        onChange={(e) => {
                          const raw = e.target.value.replace(/,/g, '');
                          if (raw === '' || /^\d*\.?\d*$/.test(raw)) {
                            setCashReceived(raw);
                          }
                        }}
                        className="w-full h-[40px] px-3 pr-7 text-base font-bold font-mono text-slate-900 bg-white border border-slate-300 rounded-lg transition-colors focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
                      />
                      {cashReceived && (
                        <button
                          type="button"
                          onClick={() => setCashReceived('')}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--pos-text-muted)] hover:text-[var(--pos-text)] text-sm cursor-pointer p-0.5 !min-h-0"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="md"
                      className="h-[40px] !min-h-0 px-3 shrink-0 font-semibold text-base"
                      onClick={() => setCashReceived(totalAmount.toString())}
                    >
                      Exact
                    </Button>
                  </div>
                )}
              </div>

              {/* Right column: Total Payable + Complete Sale */}
              <div className="flex flex-col gap-2 min-w-0">
                <div className="flex-1 bg-[var(--pos-bg-subtle)] px-3 py-2 rounded-lg border border-[var(--pos-border)] flex flex-col items-center justify-center text-center min-w-0 overflow-hidden">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
                    Total Payable
                  </div>
                  <PriceDisplay amount={totalAmount} size="hero" className="text-[var(--pos-text)] font-extrabold mt-0.5" />
                </div>

                <Button
                  variant={paymentMethod === 'CREDIT' ? 'primary' : 'success'}
                  size="lg"
                  fullWidth
                  disabled={cart.length === 0 || isCashInsufficient || isCreditMissingCustomer || isSubmitting}
                  onClick={handleCompleteSale}
                  shortcut="F9"
                  className="py-3 text-base font-bold shrink-0"
                >
                  {isSubmitting
                    ? 'Processing Sale...'
                    : paymentMethod === 'CREDIT'
                      ? 'Complete Credit Sale'
                      : 'Complete Sale'}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Held / Parked Sales Dialog */}
      <Dialog
        isOpen={isParkedModalOpen}
        onClose={() => setIsParkedModalOpen(false)}
        title="Held Bills (Parked)"
        size="sm"
      >
        <div className="space-y-2 max-h-72 overflow-y-auto">
          {parkedSales.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--pos-text-muted)]">
              No bills currently on hold.
            </div>
          ) : (
            parkedSales.map((p) => (
              <div
                key={p.id}
                className="p-3 bg-[var(--pos-bg-subtle)] border border-[var(--pos-border)] rounded flex justify-between items-center"
              >
                <div>
                  <div className="font-bold text-xs text-[var(--pos-text)]">
                    Time: {p.timestamp} ({p.items.length} items)
                  </div>
                  <div className="text-[11px] text-[var(--pos-text-muted)] mt-0.5">
                    {p.items.map((it) => it.product.item_name).slice(0, 2).join(', ')}
                    {p.items.length > 2 ? '...' : ''}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <PriceDisplay amount={p.subtotal} size="sm" className="font-bold" />
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => handleRecallSale(p)}
                  >
                    Resume
                  </Button>
                  <button
                    type="button"
                    onClick={() => setParkedSales((prev) => prev.filter((item) => item.id !== p.id))}
                    className="!h-8 !w-8 !min-h-0 !p-0 rounded-md border border-rose-200 bg-white hover:bg-rose-50 text-rose-600 font-bold text-sm inline-flex items-center justify-center cursor-pointer transition-colors"
                    title="Remove held bill"
                    aria-label="Remove held bill"
                  >
                    ✕
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </Dialog>

      {/* Wholesale Request Modal */}
      {wholesaleModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-sm w-full overflow-hidden animate-in zoom-in-95 duration-150">
            {/* Header */}
            <div className="bg-slate-900 text-white px-4 py-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-amber-400 text-base">🔒</span>
                <h3 className="font-bold text-sm">Wholesale Request</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setApprovalStatus('IDLE');
                  setWholesaleModalOpen(false);
                }}
                className="text-slate-400 hover:text-white text-lg font-bold cursor-pointer w-7 h-7 rounded-full flex items-center justify-center hover:bg-slate-800 transition-colors"
                title="Cancel and close"
              >
                ✕
              </button>
            </div>

            <div className="p-4 flex flex-col gap-3">
              {/* Bill Details */}
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs flex flex-col gap-1.5">
                <div className="flex justify-between items-center">
                  <span className="font-medium text-slate-600">Bill Items</span>
                  <span className="font-bold font-mono text-slate-900 bg-white border border-slate-200 px-2 py-0.5 rounded">
                    {cart.length} item{cart.length === 1 ? '' : 's'}
                  </span>
                </div>
                {cart.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowCashierBillDetails(!showCashierBillDetails)}
                    className="w-full text-center py-0.5 text-xs text-blue-600 hover:text-blue-800 font-semibold cursor-pointer underline"
                  >
                    {showCashierBillDetails ? 'Hide Bill' : 'View Bill'}
                  </button>
                )}
                {showCashierBillDetails && cart.length > 0 && (
                  <div className="max-h-36 overflow-y-auto bg-white border border-slate-200 rounded p-2 text-[11px] space-y-1">
                    <div className="flex justify-between font-bold text-slate-700 border-b border-slate-200 pb-1">
                      <span>Product</span>
                      <span>Qty × Rate</span>
                    </div>
                    {cart.map((it, idx) => (
                      <div key={idx} className="flex justify-between items-center text-slate-600 py-0.5">
                        <span className="truncate max-w-[130px] font-medium">{it.product.item_name}</span>
                        <span className="font-mono text-slate-800 text-[10px]">
                          {(it.product.unit || '').toUpperCase() === 'KG' ? Number(it.quantity).toFixed(3) + ' kg' : Math.floor(it.quantity) + ' pcs'} × Rs.{Number(it.unitPrice).toFixed(2)}
                        </span>
                      </div>
                    ))}
                    <div className="flex justify-between font-bold text-slate-900 border-t border-slate-200 pt-1 mt-1">
                      <span>Total</span>
                      <span className="font-mono">Rs. {Number(totalAmount).toFixed(2)}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* Status Area */}
              {isAdminOrSuper ? (
                <div className="flex flex-col gap-3">
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-950 flex flex-col gap-1">
                    <span className="font-bold flex items-center gap-1.5 text-emerald-900">
                      <span>🛡️</span> Admin Verification
                    </span>
                    <span className="text-slate-600">
                      Logged in as <strong>{user?.fullName || user?.username}</strong> ({user?.role}). Click below to verify and unlock wholesale rates for this bill.
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setWholesaleModalOpen(false);
                        applyWholesaleToEntireBill(user?.fullName || user?.username || 'Admin');
                      }}
                      className="flex-1 py-2.5 px-3 bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs rounded-lg shadow-xs cursor-pointer transition-colors"
                    >
                      Verify & Authorize Wholesale
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setApprovalStatus('IDLE');
                        setWholesaleModalOpen(false);
                      }}
                      className="py-2.5 px-3 text-xs text-slate-600 hover:bg-slate-100 rounded border border-slate-300 font-medium cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : approvalStatus === 'PENDING' ? (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-center gap-2.5 py-4 px-3 text-xs font-semibold text-amber-900 bg-amber-50 rounded-lg border border-amber-200">
                    <svg className="animate-spin h-5 w-5 text-amber-600 shrink-0" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
                    </svg>
                    <span>Waiting for Admin verification...</span>
                  </div>
                  <p className="text-[11px] text-slate-500 text-center leading-relaxed">
                    A notification has been sent to the Admin screen. Please wait until approved. The bill remains on retail rates until verified.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setApprovalStatus('IDLE');
                      setWholesaleModalOpen(false);
                    }}
                    className="w-full py-2 px-3 text-xs text-rose-600 hover:bg-rose-50 rounded border border-rose-200 font-semibold cursor-pointer transition-colors text-center"
                  >
                    Cancel Request
                  </button>
                </div>
              ) : approvalStatus === 'REJECTED' ? (
                <div className="flex flex-col gap-3">
                  <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700 font-semibold flex items-center gap-2">
                    <span>✕</span>
                    <span>{approvalErrorMessage || 'Rejected'}</span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setWholesaleModalOpen(false)}
                      className="flex-1 py-2 px-3 text-xs text-slate-600 hover:bg-slate-100 rounded border border-slate-300 font-medium cursor-pointer"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={() => sendWholesaleRequest()}
                      className="flex-1 py-2 px-3 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-lg shadow-xs cursor-pointer transition-colors"
                    >
                      Try Again
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => sendWholesaleRequest()}
                    className="w-full py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-lg shadow-xs cursor-pointer transition-colors"
                  >
                    Submit Request
                  </button>
                  <button
                    type="button"
                    onClick={() => setWholesaleModalOpen(false)}
                    className="w-full py-2 px-3 text-xs text-slate-600 hover:bg-slate-100 rounded border border-slate-300 font-medium cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Printable 80mm Receipt Modal */}
      <ReceiptModal
        isOpen={isReceiptOpen}
        onClose={() => {
          setIsReceiptOpen(false);
          focusSearch();
        }}
        invoice={completedInvoice}
        shopSettings={shopSettings}
        fallbackCashierName={cashierDisplayName(user)}
      />
    </div>
  );
}
