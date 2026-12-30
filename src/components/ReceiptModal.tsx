import React, { useState } from 'react';
import type { Invoice, SalesReturn } from '../types';
import { slDateTime } from '../utils/datetime';

interface ReceiptModalProps {
  isOpen: boolean;
  onClose: () => void;
  invoice?: Invoice | null;
  salesReturn?: SalesReturn | null;
  fallbackCashierName?: string;
  shopSettings?: {
    shopName?: string;
    shopAddress?: string;
    shopPhone?: string;
    receiptFooter?: string;
  };
}

export default function ReceiptModal({
  isOpen,
  onClose,
  invoice,
  salesReturn,
  shopSettings,
}: ReceiptModalProps) {
  const [isPrinting, setIsPrinting] = useState(false);
  const [printError, setPrintError] = useState('');

  if (!isOpen || (!invoice && !salesReturn)) return null;

  const handlePrint = async () => {
    setPrintError('');
    const receiptEl = document.getElementById('printable-receipt');
    const receiptHtml = receiptEl ? receiptEl.innerHTML : '';

    if (window.electronAPI?.invoke) {
      setIsPrinting(true);
      try {
        const result = await window.electronAPI.invoke('printer:printReceipt', { html: receiptHtml });
        if (!result?.success) {
          setPrintError(result?.error || 'Printer is not ready');
          window.print();
        }
      } catch (err: any) {
        setPrintError(err?.message || 'Print failed');
        window.print();
      } finally {
        setIsPrinting(false);
      }
      return;
    }

    window.print();
  };

  const shopName = shopSettings?.shopName || 'Lanka Stores';
  const shopAddress = shopSettings?.shopAddress || '';
  const shopPhone = shopSettings?.shopPhone || '';
  const receiptFooter =
    shopSettings?.receiptFooter || 'Thank you for shopping with us!';

  const fmtAmt = (val: number) =>
    Math.round(Number(val || 0)).toLocaleString('en-US', {
      maximumFractionDigits: 0,
    });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 select-none">
      {/* Preview CSS mirroring electron/ipc/printer.js (exact JMF Mini Super receipt font & line heights) */}
      <style>{`
        #printable-receipt.rcpt {
          width: 76mm;
          margin: 0 auto;
          padding: 4mm 3mm;
          background: #fff;
          color: #000;
          font-family: Arial, Helvetica, "Segoe UI", sans-serif;
          font-size: 12.5px;
          line-height: 1.25;
          font-weight: 600;
          box-sizing: border-box;
        }
        #printable-receipt.rcpt * { box-sizing: border-box; }
        #printable-receipt .rcpt-logo {
          display: flex;
          justify-content: center;
          align-items: center;
          width: 100%;
          margin: 0 0 4px;
        }
        #printable-receipt .rcpt-logo svg {
          width: 48px;
          height: 48px;
          display: block;
        }
        #printable-receipt .rcpt-shop {
          display: block;
          width: 100%;
          text-align: center;
          font-family: "Times New Roman", Times, serif;
          font-size: 24px;
          font-weight: 900;
          line-height: 1.25;
          margin: 0 0 6px;
          word-break: break-word;
        }
        #printable-receipt .rcpt-sub {
          display: block;
          width: 100%;
          text-align: center;
          font-size: 12.5px;
          font-weight: 500;
          margin-top: 2px;
        }
        #printable-receipt .rcpt-meta-col {
          display: block;
          width: 100%;
          text-align: center;
          font-size: 12.5px;
          font-weight: 800;
          line-height: 1.55;
        }
        #printable-receipt .rcpt-meta-col > span {
          display: block;
          margin-top: 3px;
          width: 100%;
          text-align: center;
        }
        #printable-receipt .rcpt-dash { border: 0; border-top: 1px dashed #000; margin: 4px 0; }
        #printable-receipt .rcpt-solid { border: 0; border-top: 1.5px solid #000; margin: 4px 0; }
        #printable-receipt .rcpt-double { border: 0; border-top: 3px double #000; margin: 4px 0; }
        #printable-receipt .rcpt-item {
          display: table;
          width: 100%;
          table-layout: fixed;
          margin-bottom: 8px;
        }
        #printable-receipt .rcpt-item-num {
          display: table-cell;
          width: 2.8ch;
          vertical-align: top;
          font-size: 12.5px;
          font-weight: 600;
          line-height: 1.45;
        }
        #printable-receipt .rcpt-item-body {
          display: table-cell;
          width: auto;
          vertical-align: top;
        }
        #printable-receipt .rcpt-item-top {
          display: block;
          width: 100%;
          font-size: 12.5px;
          font-weight: 700;
          line-height: 1.45;
          word-break: break-word;
        }
        #printable-receipt .rcpt-item-vals {
          display: table;
          width: 100%;
          table-layout: fixed;
          margin-top: 4px;
          font-size: 12.5px;
          font-weight: 600;
          line-height: 1.45;
        }
        #printable-receipt .rcpt-item-vals > span {
          display: table-cell;
          width: 33.33%;
          text-align: right;
          white-space: nowrap;
          font-variant-numeric: tabular-nums;
          padding-left: 1.5mm;
        }
        #printable-receipt .rcpt-cols-head .rcpt-item-vals > span { font-weight: 700; }
        #printable-receipt .rcpt-totals { display: block; width: 100%; }
        #printable-receipt .rcpt-total-row {
          display: table;
          width: 100%;
          table-layout: fixed;
          font-size: 12.5px;
          font-weight: 700;
          line-height: 1.7;
          padding: 2px 0;
        }
        #printable-receipt .rcpt-total-row.strong { font-size: 12.5px; font-weight: 800; }
        #printable-receipt .rcpt-total-row.light,
        #printable-receipt .rcpt-total-row.light .val { font-weight: 600; }
        #printable-receipt .rcpt-total-row > span:first-child {
          display: table-cell;
          width: 55%;
          text-align: left;
        }
        #printable-receipt .rcpt-total-row > span:last-child,
        #printable-receipt .rcpt-total-row .val {
          display: table-cell;
          width: 45%;
          text-align: right;
          white-space: nowrap;
          font-variant-numeric: tabular-nums;
        }
        #printable-receipt .rcpt-total-row.net,
        #printable-receipt .rcpt-total-row.net > span:first-child,
        #printable-receipt .rcpt-total-row.net .val {
          font-size: 13.5px;
          font-weight: 900;
        }
        #printable-receipt .rcpt-foot {
          display: block;
          width: 100%;
          text-align: center;
          font-size: 12.5px;
          font-weight: 800;
          padding: 5px 0 2px;
        }
        #printable-receipt .rcpt-system {
          display: block;
          width: 100%;
          text-align: center;
          font-size: 11px;
          font-weight: 600;
          margin-top: 4px;
          padding: 4px 0;
          border-top: 1px dotted #000;
          border-bottom: 1px dotted #000;
        }
        #printable-receipt .rcpt-cancel {
          border: 2px solid #000;
          font-weight: 900;
          padding: 2px 0;
          margin-top: 4px;
          font-size: 12.5px;
          text-align: center;
          width: 100%;
        }
      `}</style>

      <div className="bg-white rounded-lg border border-[var(--pos-border)] shadow-xl max-w-sm w-full max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in duration-100">
        {/* Modal Header */}
        <div className="p-3.5 px-4 border-b border-[var(--pos-border)] flex justify-between items-center bg-[var(--pos-bg-subtle)] print:hidden">
          <span className="font-bold text-xs uppercase tracking-wider text-[var(--pos-text)]">
            Preview
          </span>
        </div>

        {/* Receipt Content (Exact JMF Mini Super 80mm Thermal Layout) */}
        <div className="overflow-y-auto flex-1 bg-white select-text py-2">
          <div id="printable-receipt" className="rcpt">
            {/* Lanka Stores Light-Theme Line-Art Thermal Logo */}
            <div className="rcpt-logo">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 64 64"
                width="48"
                height="48"
                aria-label="Lanka Stores Logo"
              >
                {/* Airy light-theme outer ring */}
                <circle cx="32" cy="32" r="29" fill="none" stroke="#000" strokeWidth="2.2" />
                {/* Clean outline shopping bag handle */}
                <path
                  d="M24.5 23 C24.5 15.5, 39.5 15.5, 39.5 23"
                  fill="none"
                  stroke="#000"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                />
                {/* Light-theme outline shopping bag body (no dark fill) */}
                <path
                  d="M19.5 23 H44.5 L46.5 45 C46.7 46.8, 45.3 48.5, 43.5 48.5 H20.5 C18.7 48.5, 17.3 46.8, 17.5 45 Z"
                  fill="none"
                  stroke="#000"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                />
                {/* Crisp black LS monogram on white background */}
                <text
                  x="32"
                  y="41.5"
                  textAnchor="middle"
                  fill="#000"
                  fontFamily="Times New Roman, Times, serif"
                  fontSize="17"
                  fontWeight="900"
                  letterSpacing="0.5"
                >
                  LS
                </text>
              </svg>
            </div>

            {/* Shop Header */}
            <div className="rcpt-shop">{shopName}</div>
            {shopAddress && <div className="rcpt-sub">{shopAddress}</div>}
            {shopPhone && <div className="rcpt-sub">Tel. {shopPhone}</div>}

            <hr className="rcpt-dash" />

            {/* Meta Info (Date/Time + Bill No only) */}
            <div className="rcpt-meta-col">
              {invoice && (
                <>
                  <span>{slDateTime(invoice.created_at)}</span>
                  <span>Bill No: {invoice.invoice_number}</span>
                  {invoice.customer_name && (
                    <span>Customer: {invoice.customer_name}</span>
                  )}
                  {invoice.status === 'CANCELLED' && (
                    <div className="rcpt-cancel">*** CANCELLED ***</div>
                  )}
                </>
              )}

              {salesReturn && (
                <>
                  <span>SALES RETURN NOTE</span>
                  <span>{slDateTime(salesReturn.created_at)}</span>
                  <span>Return No: {salesReturn.return_number}</span>
                  <span>Orig Bill: {salesReturn.invoice_number}</span>
                  {salesReturn.reason && <span>Reason: {salesReturn.reason}</span>}
                </>
              )}
            </div>

            <hr className="rcpt-solid" />

            {/* Column Headers (Qty | Price | Total) */}
            <div className="rcpt-item rcpt-cols-head" style={{ marginBottom: '4px' }}>
              <div className="rcpt-item-num"></div>
              <div className="rcpt-item-body">
                <div className="rcpt-item-vals" style={{ marginTop: 0 }}>
                  <span>Qty</span>
                  <span>Price</span>
                  <span>Total</span>
                </div>
              </div>
            </div>

            {/* Invoice Items */}
            {invoice && invoice.items && (
              <div>
                {invoice.items.map((item, idx) => {
                  const qtyText = Number.isInteger(item.quantity)
                    ? String(item.quantity)
                    : Number(item.quantity).toFixed(3);
                  const quotedUnitPrice = Math.max(0, item.unit_price - (item.unit_discount || 0));
                  return (
                    <div key={idx} className="rcpt-item">
                      <div className="rcpt-item-num">{idx + 1}</div>
                      <div className="rcpt-item-body">
                        <div className="rcpt-item-top">{item.item_name}</div>
                        <div className="rcpt-item-vals">
                          <span>{qtyText}</span>
                          <span>{fmtAmt(quotedUnitPrice)}</span>
                          <span>{fmtAmt(item.amount)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Return Items */}
            {salesReturn && salesReturn.items && (
              <div>
                {salesReturn.items.map((item, idx) => {
                  const qtyText = Number.isInteger(item.quantity)
                    ? String(item.quantity)
                    : Number(item.quantity).toFixed(3);
                  return (
                    <div key={idx} className="rcpt-item">
                      <div className="rcpt-item-num">{idx + 1}</div>
                      <div className="rcpt-item-body">
                        <div className="rcpt-item-top">{item.item_name}</div>
                        <div className="rcpt-item-vals">
                          <span>{qtyText}</span>
                          <span>{fmtAmt(item.sales_price)}</span>
                          <span>{fmtAmt(item.quantity * item.sales_price)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <hr className="rcpt-solid" />

            {/* Totals */}
            {invoice && (
              <div className="rcpt-totals">
                <div className="rcpt-total-row">
                  <span>Gross Total Rs.</span>
                  <span className="val">{fmtAmt(invoice.subtotal)}</span>
                </div>
                <div className="rcpt-total-row light">
                  <span>Bill Discount Rs.</span>
                  <span className="val">{fmtAmt(invoice.total_discount || 0)}</span>
                </div>
                <hr className="rcpt-solid" />
                <div className="rcpt-total-row net">
                  <span>Net Total Rs.</span>
                  <span className="val">{fmtAmt(invoice.total_amount)}</span>
                </div>
                <hr className="rcpt-double" />
                {invoice.payment_method === 'CREDIT' ? (
                  <>
                    {(invoice.cash_amount ?? 0) > 0 && (
                      <div className="rcpt-total-row">
                        <span>Cash Paid</span>
                        <span className="val">{fmtAmt(invoice.cash_amount || 0)}</span>
                      </div>
                    )}
                    <div className="rcpt-total-row strong">
                      <span>Credit</span>
                      <span className="val">
                        {fmtAmt(invoice.credit_amount ?? invoice.total_amount)}
                      </span>
                    </div>
                  </>
                ) : invoice.payment_method === 'CASH' ? (
                  <>
                    <div className="rcpt-total-row">
                      <span>Cash</span>
                      <span className="val">{fmtAmt(invoice.cash_received || 0)}</span>
                    </div>
                    <div className="rcpt-total-row">
                      <span>Balance</span>
                      <span className="val">{fmtAmt(invoice.cash_change || 0)}</span>
                    </div>
                  </>
                ) : (
                  <div className="rcpt-total-row">
                    <span>Payment</span>
                    <span className="val">{invoice.payment_method}</span>
                  </div>
                )}
                <div className="rcpt-total-row">
                  <span>No. of Items</span>
                  <span className="val">{invoice.items?.length || 0}</span>
                </div>
              </div>
            )}

            {salesReturn && salesReturn.items && (
              <div className="rcpt-totals">
                <div className="rcpt-total-row net">
                  <span>Net Refund Rs.</span>
                  <span className="val">
                    {fmtAmt(
                      salesReturn.items.reduce((sum, it) => sum + it.quantity * it.sales_price, 0)
                    )}
                  </span>
                </div>
              </div>
            )}

            <hr className="rcpt-dash" />

            {/* Footer */}
            <div className="rcpt-foot">{receiptFooter}</div>
            <div className="rcpt-system">System by: +94768787111 (Buyra)</div>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="p-3 px-4 border-t border-[var(--pos-border)] flex justify-end gap-2 bg-[var(--pos-bg-subtle)] print:hidden">
          {printError && (
            <span className="mr-auto text-xs text-rose-600 self-center">{printError}</span>
          )}
          <button
            onClick={handlePrint}
            disabled={isPrinting}
            className="pos-btn pos-btn-primary pos-btn-sm"
          >
            {isPrinting ? 'Printing...' : 'Print Receipt'}
          </button>
          <button
            onClick={onClose}
            className="pos-btn pos-btn-secondary pos-btn-sm"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
