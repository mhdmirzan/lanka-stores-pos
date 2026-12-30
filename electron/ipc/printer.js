/**
 * Thermal receipt printing (XP-80C / 80mm).
 * Billing path: multipage 297mm slices (previous working system) so long bills
 * print page 1, 2, 3… instead of clipping on a single short page.
 *
 * Reliability: temp HTML file for large bills, off-screen shown window,
 * load timeouts (avoids hang on hidden BrowserWindow / data URL limits).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { BrowserWindow, screen } = require('electron');

const WINDOW_W = 306; // ~81mm at 96dpi
const MAX_WINDOW_H = 3800; // max offscreen window height in px
const PAGE_W_MICRONS = 80000; // 80mm thermal roll width
const PAGE_H_LONG_MICRONS = 297000; // 297mm max slice height
const FALLBACK_DEVICE_NAMES = ['XP-80C', 'XP-80', 'XP80C'];

function log(...args) {
  console.log('[IPC][printer]', ...args);
}

function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(fallback);
    }, ms);
    Promise.resolve(promise)
      .then((value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(fallback);
      });
  });
}

function isVirtualPrinter(p) {
  return /pdf|onenote|xps|fax|microsoft print to pdf|send to oneNote|onenote \(desktop\)|microsoft xps/i.test(
    `${p.name || ''} ${p.displayName || ''} ${p.description || ''}`
  );
}

function printerHaystack(p) {
  return `${p.name || ''} ${p.displayName || ''} ${p.description || ''}`.toLowerCase();
}

function isThermalPrinter(p) {
  return /pos|thermal|receipt|80mm|58mm|xp-?\d*|epson|tm-|star |citizen|bixolon|xprinter|rongta|gprinter|zebra|tsc |gainscha|hprt|munbyn|printer\s*80/i.test(
    printerHaystack(p)
  );
}

function pickReceiptPrinter(printers) {
  const list = (printers || []).filter((p) => p && p.name);
  if (!list.length) return null;
  const physical = list.filter((p) => !isVirtualPrinter(p));
  if (!physical.length) return null;
  const thermal = physical.find(isThermalPrinter);
  const def = physical.find((p) => p.isDefault);
  return (thermal || def || physical[0]).name;
}

function electronPrint(webContents, opts, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (success, error) => {
      if (settled) return;
      settled = true;
      resolve({ success: !!success, error: error || null });
    };
    try {
      log('webContents.print()', {
        silent: opts.silent,
        deviceName: opts.deviceName || '(system default)',
        usePrinterDefaultPageSize: !!opts.usePrinterDefaultPageSize,
      });
      webContents.print({ ...opts }, (success, failureReason) => {
        log('print callback', { success: !!success, failureReason: failureReason || null });
        finish(success, failureReason || null);
      });
    } catch (err) {
      finish(false, err?.message || String(err));
      return;
    }
    setTimeout(() => finish(false, 'Print timed out'), timeoutMs);
  });
}

async function listPrintersSafe(webContents, timeoutMs = 2500) {
  if (!webContents || webContents.isDestroyed()) return [];
  try {
    const printers = await withTimeout(webContents.getPrintersAsync(), timeoutMs, null);
    return Array.isArray(printers) ? printers : [];
  } catch (err) {
    log('getPrintersAsync failed:', err?.message || err);
    return [];
  }
}

/**
 * Receipt body CSS mirrors ReceiptModal preview — do not change layout/dimensions here.
 */
function buildPrintHtml(receiptBody) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <title>Receipt</title>
  <style>
    @page { size: 80mm 297mm; margin: 0; }
    html, body {
      margin: 0 !important; padding: 0 !important;
      width: 76mm !important; max-width: 76mm !important;
      margin: 0; padding: 0; width: 80mm; max-width: 80mm;
      height: auto !important; min-height: 0 !important;
      background: #fff; color: #000;
      font-family: Arial, Helvetica, "Segoe UI", sans-serif !important;
      font-size: 12.5px; line-height: 1.25; font-weight: 600;
      -webkit-print-color-adjust: exact; print-color-adjust: exact;
      overflow: visible !important;
      zoom: 1 !important;
    }
    body { display: block !important; text-align: left !important; overflow: visible !important; }
    /* Print-safe centering: equal side space regardless of DPI */
    .rcpt-center {
      width: 76mm !important; max-width: 76mm !important;
      border-collapse: collapse !important; margin: 0 auto !important;
      table-layout: fixed !important;
    }
    .rcpt-center td {
      padding: 0 !important; margin: 0 !important;
      text-align: left !important; vertical-align: top !important;
    }
    #printable-receipt, #printable-receipt.rcpt {
      width: 85% !important; max-width: 85% !important;
      margin: 0 !important;
      padding: 2mm 2mm 2mm 2mm !important; box-sizing: border-box !important;
      overflow: visible !important; height: auto !important; max-height: none !important;
    }
    #printable-receipt *, .rcpt * { box-sizing: border-box !important; max-width: 100% !important; }
    .rcpt-logo {
      display: block !important; width: 100% !important; text-align: center !important;
      margin: 0 0 4px !important;
    }
    .rcpt-logo svg {
      width: 48px !important; height: 48px !important;
      display: inline-block !important; vertical-align: middle !important;
    }
    .rcpt-shop {
      display: block !important; width: 100% !important; text-align: center !important;
      font-family: "Times New Roman", Times, serif !important;
      font-size: 24px !important; font-weight: 900 !important; line-height: 1.25 !important;
      margin: 0 0 6px !important; word-break: break-word !important;
    }
    .rcpt-sub, .rcpt-meta, .rcpt-meta-col, .rcpt-meta-col > span, .rcpt-meta-name, .rcpt-foot, .rcpt-system {
      display: block !important; width: 100% !important; text-align: center !important;
      word-break: break-word !important; white-space: normal !important;
    }
    .rcpt-sub { font-size: 12.5px !important; font-weight: 500 !important; margin-top: 2px !important; }
    .rcpt-meta-col { font-size: 12.5px !important; font-weight: 800 !important; line-height: 1.55 !important; }
    .rcpt-meta-col > span, .rcpt-meta-name {
      display: block !important; margin-top: 3px !important;
      width: 100% !important; text-align: center !important;
      font-size: 12.5px !important; font-weight: 800 !important;
    }
    .rcpt-dash, .rcpt-solid, .rcpt-double { width: 100% !important; border: 0 !important; margin: 4px 0 !important; }
    .rcpt-dash { border-top: 1px dashed #000 !important; }
    .rcpt-solid { border-top: 1.5px solid #000 !important; }
    .rcpt-double { border-top: 3px double #000 !important; }
    .rcpt-item {
      display: table !important; width: 100% !important; table-layout: fixed !important;
      margin-bottom: 8px !important; page-break-inside: avoid !important; break-inside: avoid !important;
    }
    .rcpt-item-num {
      display: table-cell !important; width: 2.8ch !important; vertical-align: top !important;
      font-size: 12.5px !important; font-weight: 600 !important; line-height: 1.45 !important;
    }
    .rcpt-item-body { display: table-cell !important; width: auto !important; vertical-align: top !important; }
    .rcpt-item-top {
      display: block !important; width: 100% !important; font-size: 12.5px !important; font-weight: 700 !important;
      line-height: 1.45 !important; word-break: break-word !important; white-space: normal !important;
    }
    .rcpt-item-vals {
      display: table !important; width: 100% !important; table-layout: fixed !important;
      margin-top: 4px !important; font-size: 12.5px !important; font-weight: 600 !important; line-height: 1.45 !important;
    }
    .rcpt-item-vals .c, .rcpt-item-vals > span {
      display: table-cell !important; width: 33.33% !important; text-align: right !important;
      white-space: nowrap !important; overflow: visible !important; font-variant-numeric: tabular-nums !important;
      padding-left: 1.5mm !important;
    }
    .rcpt-cols-head .rcpt-item-vals > span { font-weight: 700 !important; }
    .rcpt-totals { display: block !important; width: 100% !important; page-break-inside: avoid !important; break-inside: avoid !important; }
    .rcpt-total-row {
      display: table !important; width: 100% !important; table-layout: fixed !important;
      font-size: 12.5px !important; font-weight: 700 !important; line-height: 1.7 !important; padding: 2px 0 !important;
    }
    .rcpt-total-row.strong { font-size: 12.5px !important; font-weight: 800 !important; }
    .rcpt-total-row.light, .rcpt-total-row.light .val { font-weight: 600 !important; }
    .rcpt-total-row > span:first-child { display: table-cell !important; width: 55% !important; text-align: left !important; }
    .rcpt-total-row > span:last-child, .rcpt-total-row .val {
      display: table-cell !important; width: 45% !important; text-align: right !important;
      white-space: nowrap !important; overflow: visible !important; font-variant-numeric: tabular-nums !important;
    }
    .rcpt-total-row.net, .rcpt-total-row.net > span:first-child, .rcpt-total-row.net .val {
      font-size: 13.5px !important; font-weight: 900 !important;
    }
    .rcpt-foot { font-size: 12.5px !important; font-weight: 800 !important; padding: 5px 0 2px !important; }
    .rcpt-system {
      font-size: 11px !important; font-weight: 600 !important; margin-top: 4px !important; padding: 4px 0 !important;
      border-top: 1px dotted #000 !important; border-bottom: 1px dotted #000 !important;
    }
    .rcpt-cancel {
      border: 2px solid #000 !important; font-weight: 900 !important; padding: 2px 0 !important;
      margin-top: 4px !important; font-size: 12.5px !important; text-align: center !important; width: 100% !important;
    }
  </style>
</head>
<body>
  <table class="rcpt-center" role="presentation"><tr><td>
    <div id="printable-receipt" class="rcpt">${receiptBody}</div>
  </td></tr></table>
</body>
</html>`;
}

async function listPrintersSafe(webContents, timeoutMs = 2500) {
  if (!webContents || webContents.isDestroyed()) return [];
  try {
    const printers = await withTimeout(webContents.getPrintersAsync(), timeoutMs, null);
    return Array.isArray(printers) ? printers : [];
  } catch {
    return [];
  }
}

async function measureHeight(webContents) {
  try {
    const px = await withTimeout(
      webContents.executeJavaScript(`
        (() => {
          const el = document.getElementById('printable-receipt') || document.body;
          return Math.ceil(Math.max(
            el.scrollHeight || 0,
            el.offsetHeight || 0,
            document.body.scrollHeight || 0,
            document.documentElement.scrollHeight || 0
          ));
        })()
      `),
      5000,
      900
    );
    return Math.max(400, Number(px) || 400);
  } catch {
    return 900;
  }
}

function placeOffscreen(win, contentHeightPx) {
  const targetH = Math.max(400, Math.min(Number(contentHeightPx) || 900, MAX_WINDOW_H));
  try {
    const disp = screen.getPrimaryDisplay();
    const { width } = disp.bounds;
    try {
      win.setContentSize(WINDOW_W, targetH);
    } catch {
      win.setSize(WINDOW_W, Math.min(targetH + 40, 4000));
    }
    win.setPosition(width + 80, 40);
    if (!win.isVisible()) win.showInactive();
  } catch {
    try {
      win.setPosition(-32000, -32000);
      try {
        win.setContentSize(WINDOW_W, targetH);
      } catch {
        // ignore
      }
      if (!win.isVisible()) win.showInactive();
    } catch {
      // ignore
    }
  }
}

/**
 * Extract the inner body HTML if a full HTML document was passed,
 * otherwise return the receipt HTML snippet as-is.
 */
function extractReceiptBody(html) {
  if (!html || typeof html !== 'string') return '';
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return bodyMatch ? bodyMatch[1] : html;
}

/**
 * @param {Electron.WebContents} senderWebContents
 * @param {{ html?: string, allowDialog?: boolean }} payload
 */
async function printReceipt(senderWebContents, { html, allowDialog = true } = {}) {
  let tmpPath = null;
  let printWin = null;

  try {
    const receiptBody = extractReceiptBody(html);
    if (!receiptBody.trim()) {
      return { success: false, error: 'Receipt content is empty' };
    }

    console.log('[IPC][printer] start, htmlLen=', receiptBody.length);

    // Temp file (not data URL) so large bills are not truncated by URL length
    tmpPath = path.join(
      os.tmpdir(),
      `pos-receipt-${Date.now()}-${Math.random().toString(36).slice(2)}.html`
    );
    fs.writeFileSync(tmpPath, buildPrintHtml(receiptBody), 'utf8');

    printWin = new BrowserWindow({
      show: false,
      width: WINDOW_W,
      height: 900,
      skipTaskbar: true,
      focusable: true,
      // Avoid per-monitor DPI surprises that shift print layout vs your PC
      webPreferences: {
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        zoomFactor: 1,
      },
    });
    console.log('[IPC][printer] window created');

    const loaded = await withTimeout(
      (async () => {
        await printWin.loadFile(tmpPath);
        try {
          // Lock zoom so 125%/150% Windows scaling does not nudge the bill aside
          printWin.webContents.setZoomFactor(1);
          printWin.webContents.setZoomLevel(0);
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 50));
        return true;
      })(),
      15000,
      false
    );
    if (!loaded) {
      return { success: false, error: 'Timed out loading receipt for print' };
    }
    console.log('[IPC][printer] document loaded');

    const settleMs = receiptBody.length > 20000 ? 800 : receiptBody.length > 8000 ? 550 : 400;
    await new Promise((r) => setTimeout(r, settleMs));

    // Windows spooler often ignores print from a fully hidden window
    placeOffscreen(printWin, 1200);
    await new Promise((r) => setTimeout(r, 150));

    let printers = await listPrintersSafe(printWin.webContents, 3000);
    if (!printers.length && senderWebContents && !senderWebContents.isDestroyed()) {
      printers = await listPrintersSafe(senderWebContents, 2500);
    }
    const deviceName = pickReceiptPrinter(printers);
    console.log(
      '[IPC][printer] printers=',
      printers.map((p) => `${p.name}${p.isDefault ? '*' : ''}`),
      'chosen=',
      deviceName || '(none)'
    );

    const contentH = await measureHeight(printWin.webContents);
    placeOffscreen(printWin, contentH + 40);
    await new Promise((r) => setTimeout(r, 200));

    // Billing system: slice into ≤297mm pages so XP-80C prints the full roll
    const microns = Math.ceil(contentH * (25400 / 96)) + 20000; // extra pad
    const pageHeightMicrons =
      microns <= PAGE_H_LONG_MICRONS
        ? Math.min(Math.max(microns, 80000), PAGE_H_LONG_MICRONS)
        : PAGE_H_LONG_MICRONS;

    console.log('[IPC][printer] contentH=', contentH, 'pageHµm=', pageHeightMicrons);

    const attempts = [];

    if (deviceName) {
      // Primary: multipage 80×297mm (or fitted height under 297mm)
      attempts.push({
        label: `silent-multipage:${deviceName}`,
        timeoutMs: 90000,
        opts: {
          silent: true,
          printBackground: true,
          deviceName,
          margins: { marginType: 'none' },
          pagesPerSheet: 1,
          copies: 1,
          scaleFactor: 100,
          landscape: false,
          preferCSSPageSize: false,
          pageSize: { width: PAGE_W_MICRONS, height: pageHeightMicrons },
        },
      });
      // Fallback: printer continuous / default size (full roll, no custom cut)
      attempts.push({
        label: `silent-default-size:${deviceName}`,
        timeoutMs: 60000,
        opts: {
          silent: true,
          printBackground: true,
          deviceName,
          margins: { marginType: 'none' },
          copies: 1,
          landscape: false,
          usePrinterDefaultPageSize: true,
        },
      });
    }

    attempts.push({
      label: 'silent:system-default',
      timeoutMs: 45000,
      opts: {
        silent: true,
        printBackground: true,
        margins: { marginType: 'none' },
        copies: 1,
        usePrinterDefaultPageSize: true,
      },
    });

    if (allowDialog) {
      attempts.push({
        label: 'print-dialog',
        timeoutMs: 180000,
        opts: {
          silent: false,
          printBackground: true,
          margins: { marginType: 'none' },
          copies: 1,
          usePrinterDefaultPageSize: true,
        },
      });
    }

    let lastError = null;
    for (const attempt of attempts) {
      if (!printWin || printWin.isDestroyed()) {
        return { success: false, error: 'Print window closed unexpectedly' };
      }
      placeOffscreen(printWin, contentH + 40);
      console.log('[IPC][printer] attempt', attempt.label);
      const printed = await electronPrint(printWin.webContents, attempt.opts, attempt.timeoutMs);
      if (printed.success) {
        const spoolWait = contentH > 3000 ? 6000 : contentH > 1500 ? 4000 : 2500;
        await new Promise((r) => setTimeout(r, spoolWait));
        console.log('[IPC][printer] OK via', attempt.label);
        return {
          success: true,
          printer: attempt.opts.deviceName || deviceName || 'default',
          method: attempt.opts.silent === false ? 'electron-dialog' : 'electron-silent',
        };
      }
      lastError = printed.error;
      console.warn('[IPC][printer] failed', attempt.label, printed.error);
    }

    return {
      success: false,
      error:
        lastError ||
        'Could not print. Set your thermal printer as Windows default and try again.',
    };
  } catch (error) {
    console.error('[IPC][printer] error:', error);
    return { success: false, error: error.message || String(error) };
  } finally {
    try {
      if (printWin && !printWin.isDestroyed()) printWin.close();
    } catch {
      // ignore
    }
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

module.exports = {
  pickReceiptPrinter,
  printReceipt,
};
