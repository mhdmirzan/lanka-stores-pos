/**
 * Smoke-test receipt printing against the installed Windows printer.
 * Usage: npm run test:print
 */
const { app, BrowserWindow } = require('electron');
const { printReceipt } = require('../electron/ipc/printer');

app.whenReady().then(async () => {
  let win = null;
  let exitCode = 1;

  try {
    win = new BrowserWindow({
      show: false,
      width: 302,
      height: 400,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    await win.loadURL('about:blank');

    const html = `
      <div class="rcpt-shop">Lanka Stores</div>
      <div class="rcpt-sub">PRINT TEST ${new Date().toISOString()}</div>
      <hr class="rcpt-solid" />
      <div class="rcpt-item">
        <span class="rcpt-item-num">1</span>
        <div class="rcpt-item-body">
          <div class="rcpt-item-top">Test Item</div>
          <div class="rcpt-item-vals">
            <span class="c">1.00</span>
            <span class="c">10.00</span>
            <span class="c">0</span>
            <span class="c">10.00</span>
          </div>
        </div>
      </div>
      <hr class="rcpt-solid" />
      <div class="rcpt-totals">
        <div class="rcpt-total-row net"><span>Net Total Rs.</span><span class="val">10.00</span></div>
      </div>
      <div class="rcpt-foot">If you see this on paper, print works.</div>
    `;

    // allowDialog:false — smoke test must not wait on a print dialog
    const result = await printReceipt(win.webContents, { html, allowDialog: false });
    console.log('[test-print] result:', result);
    if (!result?.success) {
      throw new Error(result?.error || 'Print failed');
    }
    console.log('[test-print] SUCCESS — job sent to', result.printer);
    exitCode = 0;
  } catch (err) {
    console.error('[test-print] FAILED:', err?.message || err);
    exitCode = 1;
  } finally {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch {
      // ignore
    }
    app.exit(exitCode);
  }
});
