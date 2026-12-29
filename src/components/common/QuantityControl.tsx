import React from 'react';

export interface QuantityControlProps {
  value: number;
  onChange: (qty: number) => void;
  onEnter?: () => void;
  /** Fired when a barcode-like burst is detected — qty must never absorb scans. */
  onScannerInput?: (code: string) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  inputRef?: React.Ref<HTMLInputElement>;
}

/** Key gaps under this (ms) are treated as wedge-scanner bursts. */
const SCAN_GAP_MS = 45;
/** Digit runs this long (or more) are barcodes, never PCS qty. */
const BARCODE_MIN_DIGITS = 7;
/** Manual PCS qty typing cap (pieces). */
const PCS_MAX_DIGITS = 5;

export const QuantityControl: React.FC<QuantityControlProps> = ({
  value,
  onChange,
  onEnter,
  onScannerInput,
  min,
  max,
  step,
  unit,
  disabled = false,
  size = 'md',
  className = '',
  inputRef,
}) => {
  const isWeight = (unit || '').toUpperCase() === 'KG' || (step !== undefined && step < 1);
  const actualStep = step !== undefined ? step : (isWeight ? 0.25 : 1);
  const actualMin = min !== undefined ? min : (isWeight ? 0.001 : 1);

  const formatDisplay = (val: number) => {
    if (isWeight) {
      const fixed = Number(val).toFixed(3);
      return parseFloat(fixed).toString();
    }
    return Math.floor(val).toString();
  };

  const [textVal, setTextVal] = React.useState<string>(formatDisplay(value));
  const [isFocused, setIsFocused] = React.useState(false);

  const lastKeyAtRef = React.useRef(0);
  const scanBufferRef = React.useRef('');
  const scanModeRef = React.useRef(false);
  const preScanDisplayRef = React.useRef(formatDisplay(value));
  const valueRef = React.useRef(value);
  valueRef.current = value;

  React.useEffect(() => {
    if (!isFocused) {
      setTextVal(formatDisplay(value));
    }
  }, [value, isWeight, isFocused]);

  const restoreQtyDisplay = () => {
    const restored = formatDisplay(valueRef.current);
    setTextVal(restored);
  };

  const finishScannerBurst = (code: string) => {
    scanBufferRef.current = '';
    scanModeRef.current = false;
    lastKeyAtRef.current = 0;
    restoreQtyDisplay();
    const cleaned = code.replace(/\s/g, '');
    if (cleaned.length >= 3 && onScannerInput) {
      onScannerInput(cleaned);
    }
  };

  const looksLikeBarcodeDigits = (digits: string) =>
    digits.length >= BARCODE_MIN_DIGITS;

  const handleDecrement = () => {
    const rawNext = value - actualStep;
    const next = isWeight
      ? Math.max(actualMin, parseFloat(rawNext.toFixed(3)))
      : Math.max(actualMin, Math.floor(rawNext));
    if (value > actualMin) {
      onChange(next);
      setTextVal(next.toString());
    }
  };

  const handleIncrement = () => {
    const rawNext = value + actualStep;
    const calculated = isWeight
      ? parseFloat(rawNext.toFixed(3))
      : Math.floor(rawNext);
    const next = max !== undefined ? Math.min(max, calculated) : calculated;
    if (max === undefined || value < max) {
      onChange(next);
      setTextVal(next.toString());
    }
  };

  const applyManualPcs = (clean: string) => {
    if (clean === '') return;
    if (looksLikeBarcodeDigits(clean)) {
      finishScannerBurst(clean);
      return;
    }
    if (clean.length > PCS_MAX_DIGITS) {
      // Truncate / reject barcode-length typing into pieces
      finishScannerBurst(clean);
      return;
    }
    const val = parseInt(clean, 10);
    if (!isNaN(val) && val >= actualMin) {
      const finalVal = max !== undefined ? Math.min(max, val) : val;
      onChange(finalVal);
      setTextVal(String(finalVal));
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Scanner path uses keydown preventDefault — ignore if in scan mode
    if (scanModeRef.current) {
      e.preventDefault();
      return;
    }

    const raw = e.target.value;

    if (!isWeight) {
      const clean = raw.replace(/[^0-9]/g, '');
      if (looksLikeBarcodeDigits(clean) || clean.length > PCS_MAX_DIGITS) {
        finishScannerBurst(clean);
        return;
      }
      setTextVal(clean === '' ? '' : clean);
      if (clean === '') return;
      applyManualPcs(clean);
      return;
    }

    // KG: block absurd integer lengths (scale barcode dumped into weight)
    const digitsOnly = raw.replace(/\D/g, '');
    if (looksLikeBarcodeDigits(digitsOnly)) {
      finishScannerBurst(digitsOnly);
      return;
    }

    setTextVal(raw);
    if (raw === '' || raw === '.') return;
    if (!/^\d*(\.\d{0,3})?$/.test(raw)) return;
    const val = parseFloat(raw);
    if (!isNaN(val) && val > 0) {
      const rounded = parseFloat(val.toFixed(3));
      const finalVal = max !== undefined ? Math.min(max, rounded) : rounded;
      onChange(finalVal);
    }
  };

  const handleBlur = () => {
    setIsFocused(false);
    if (scanModeRef.current && scanBufferRef.current.length >= 3) {
      finishScannerBurst(scanBufferRef.current);
      return;
    }
    scanModeRef.current = false;
    scanBufferRef.current = '';

    if (textVal === '' || textVal === '.' || isNaN(parseFloat(textVal))) {
      setTextVal(formatDisplay(actualMin));
      onChange(actualMin);
      return;
    }

    let parsed = parseFloat(textVal);
    if (parsed < actualMin) parsed = actualMin;
    if (max !== undefined && parsed > max) parsed = max;

    const finalVal = isWeight ? parseFloat(parsed.toFixed(3)) : Math.floor(parsed);
    setTextVal(formatDisplay(finalVal));
    onChange(finalVal);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const now = Date.now();
    const gap = now - lastKeyAtRef.current;

    // Enter: complete scanner burst, or normal add-to-bill
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (scanModeRef.current && scanBufferRef.current.length >= 3) {
        finishScannerBurst(scanBufferRef.current);
        return;
      }
      // Long digit string already in field = barcode, not qty
      const digitsInField = textVal.replace(/\D/g, '');
      if (looksLikeBarcodeDigits(digitsInField) || (!isWeight && digitsInField.length > PCS_MAX_DIGITS)) {
        finishScannerBurst(digitsInField);
        return;
      }
      handleBlur();
      if (onEnter) onEnter();
      return;
    }

    if (e.key === 'Escape') {
      if (scanModeRef.current) {
        e.preventDefault();
        scanModeRef.current = false;
        scanBufferRef.current = '';
        restoreQtyDisplay();
      }
      return;
    }

    const isDigit = e.key >= '0' && e.key <= '9';
    const isDot = e.key === '.' || e.key === ',';

    if (isDigit || (isWeight && isDot)) {
      // Rapid burst → scanner (never write into qty)
      const rapid = lastKeyAtRef.current > 0 && gap < SCAN_GAP_MS;
      if (rapid || scanModeRef.current) {
        e.preventDefault();
        e.stopPropagation();
        if (!scanModeRef.current) {
          scanModeRef.current = true;
          preScanDisplayRef.current = formatDisplay(valueRef.current);
          // First scan char often lands as a slow key into qty — keep it in the barcode buffer
          scanBufferRef.current = textVal.replace(/\D/g, '');
          restoreQtyDisplay();
        }
        if (isDigit) scanBufferRef.current += e.key;
        else if (isDot && !scanBufferRef.current.includes('.')) scanBufferRef.current += '.';
        lastKeyAtRef.current = now;
        return;
      }

      // Slow manual typing — but PCS still cannot grow into barcode length
      if (!isWeight && isDigit) {
        const input = e.currentTarget;
        const start = input.selectionStart ?? textVal.length;
        const end = input.selectionEnd ?? textVal.length;
        const next = (textVal.slice(0, start) + e.key + textVal.slice(end)).replace(/[^0-9]/g, '');
        if (next.length > PCS_MAX_DIGITS || looksLikeBarcodeDigits(next)) {
          e.preventDefault();
          // If somehow a long string, treat as scan start
          if (looksLikeBarcodeDigits(next)) {
            scanModeRef.current = true;
            scanBufferRef.current = next;
          }
          lastKeyAtRef.current = now;
          return;
        }
      }

      lastKeyAtRef.current = now;
    } else if (
      e.key.length === 1 &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      scanModeRef.current
    ) {
      // Alphanumeric barcode characters during scan burst
      e.preventDefault();
      scanBufferRef.current += e.key;
      lastKeyAtRef.current = now;
      return;
    }

    if (!isWeight && (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E' || e.key === '+' || e.key === '-')) {
      e.preventDefault();
      return;
    }
    if (isWeight && (e.key === 'e' || e.key === 'E' || e.key === '+' || e.key === '-')) {
      e.preventDefault();
      return;
    }
    if (isWeight && e.key >= '0' && e.key <= '9') {
      const input = e.currentTarget;
      const currentVal = input.value;
      const dotIndex = currentVal.indexOf('.');
      if (dotIndex !== -1) {
        const selStart = input.selectionStart ?? currentVal.length;
        const decimals = currentVal.substring(dotIndex + 1);
        if (selStart > dotIndex && decimals.length >= 3 && input.selectionStart === input.selectionEnd) {
          e.preventDefault();
          return;
        }
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = (e.clipboardData.getData('text') || '').trim();
    const digits = pasted.replace(/\D/g, '');
    if (looksLikeBarcodeDigits(digits) || (!isWeight && digits.length > PCS_MAX_DIGITS)) {
      e.preventDefault();
      finishScannerBurst(pasted.replace(/\s/g, '') || digits);
    }
  };

  const isSm = size === 'sm';

  return (
    <div className={`inline-flex items-center border border-slate-300 rounded-md bg-white select-none ${className}`}>
      <button
        type="button"
        onClick={handleDecrement}
        disabled={disabled || value <= actualMin}
        className={`${isSm ? 'w-6 h-6 text-xs' : 'w-8 h-8 text-sm'} flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer font-bold`}
        aria-label="Decrease quantity"
      >
        -
      </button>
      <input
        ref={inputRef}
        type="text"
        value={textVal}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onFocus={(e) => {
          setIsFocused(true);
          scanModeRef.current = false;
          scanBufferRef.current = '';
          lastKeyAtRef.current = 0;
          e.currentTarget.select();
        }}
        onBlur={handleBlur}
        inputMode={isWeight ? 'decimal' : 'numeric'}
        autoComplete="off"
        disabled={disabled}
        className={`${isSm ? (isWeight ? 'w-16 h-6 text-xs' : 'w-9 h-6 text-xs') : (isWeight ? 'w-20 h-8 text-sm' : 'w-12 h-8 text-sm')} text-center font-mono font-bold text-slate-900 bg-transparent border-x border-slate-300 focus:outline-none focus:bg-blue-50`}
      />
      <button
        type="button"
        onClick={handleIncrement}
        disabled={disabled || (max !== undefined && value >= max)}
        className={`${isSm ? 'w-6 h-6 text-xs' : 'w-8 h-8 text-sm'} flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer font-bold`}
        aria-label="Increase quantity"
      >
        +
      </button>
    </div>
  );
};
