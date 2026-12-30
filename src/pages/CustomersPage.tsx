import React, { useState, useEffect, useMemo } from 'react';
import { ExternalLink } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { customerService, invoiceService, settingsService, systemService } from '../services/api';
import type { Customer, CustomerBillSummary, CustomerPayment, Invoice } from '../types';
import { slDateTime } from '../utils/datetime';
import ReceiptModal from '../components/ReceiptModal';
import {
  PageHeader,
  Button,
  Input,
  Select,
  Dialog,
  EmptyState,
  Toast,
} from '../components/common';

const fmtRs = (val?: number | null) =>
  Math.round(Number(val || 0)).toLocaleString('en-US', { maximumFractionDigits: 0 });

export default function CustomersPage() {
  const { user } = useAuth();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ACTIVE' | 'ALL'>('ACTIVE');
  const [deviceId, setDeviceId] = useState('');

  // Add / Edit Customer Modal
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [formName, setFormName] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formActive, setFormActive] = useState(1);
  const [savingForm, setSavingForm] = useState(false);

  // View Ledger Modal
  const [ledgerCustomer, setLedgerCustomer] = useState<Customer | null>(null);
  const [ledgerBills, setLedgerBills] = useState<CustomerBillSummary[]>([]);
  const [ledgerPayments, setLedgerPayments] = useState<CustomerPayment[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(false);

  // Quick Invoice / Receipt Preview from Customer Ledger
  const [previewInvoice, setPreviewInvoice] = useState<Invoice | null>(null);
  const [shopSettings, setShopSettings] = useState<any>({});

  // Pay Credit Modal
  const [payingCustomer, setPayingCustomer] = useState<Customer | null>(null);
  const [payAmountText, setPayAmountText] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [savingPayment, setSavingPayment] = useState(false);

  const [toast, setToast] = useState<{
    message: string;
    type: 'success' | 'error' | 'warning' | 'info';
  } | null>(null);

  const showToast = (
    message: string,
    type: 'success' | 'error' | 'warning' | 'info' = 'info'
  ) => {
    setToast({ message, type });
  };

  useEffect(() => {
    loadCustomers();
    systemService.getDeviceId().then((res) => {
      if (res?.success && res.deviceId) setDeviceId(res.deviceId);
    });
    settingsService.get().then((res) => {
      if (res?.success && res.settings) setShopSettings(res.settings);
    });
  }, [statusFilter]);

  const handleOpenInvoice = async (billId: string) => {
    try {
      const res = await invoiceService.get(billId, { viewerRole: user?.role });
      if (res?.success && res.invoice) {
        setPreviewInvoice(res.invoice);
      } else {
        showToast(res?.error || 'Could not load invoice details', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error loading invoice', 'error');
    }
  };

  const loadCustomers = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await customerService.list({
        includeInactive: statusFilter === 'ALL',
      });
      if (res?.success && Array.isArray(res.customers)) {
        setCustomers(res.customers);
      } else if (res?.error) {
        showToast(res.error, 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Failed to load customers', 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const filteredCustomers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return customers;
    return customers.filter(
      (c) =>
        String(c.customer_number ?? '') === q ||
        String(c.customer_number ?? '').startsWith(q) ||
        c.name.toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q)
    );
  }, [customers, searchQuery]);

  const totalOutstandingCredit = useMemo(
    () =>
      filteredCustomers.reduce(
        (sum, c) => sum + Math.round(Number(c.credit_due || 0)),
        0
      ),
    [filteredCustomers]
  );

  // Open Add Modal
  const openAddModal = () => {
    setEditingCustomer(null);
    setFormName('');
    setFormPhone('');
    setFormAddress('');
    setFormNotes('');
    setFormActive(1);
    setIsFormOpen(true);
  };

  // Open Edit Modal
  const openEditModal = (c: Customer) => {
    setEditingCustomer(c);
    setFormName(c.name || '');
    setFormPhone(c.phone || '');
    setFormAddress(c.address || '');
    setFormNotes(c.notes || '');
    setFormActive(c.is_active === 0 ? 0 : 1);
    setIsFormOpen(true);
  };

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = formName.trim();
    if (!cleanName) {
      showToast('Customer name is required', 'error');
      return;
    }

    setSavingForm(true);
    try {
      const res = editingCustomer
        ? await customerService.update({
            id: editingCustomer.id,
            name: cleanName,
            phone: formPhone.trim(),
            address: formAddress.trim(),
            notes: formNotes.trim(),
            isActive: formActive,
          })
        : await customerService.create({
            name: cleanName,
            phone: formPhone.trim(),
            address: formAddress.trim(),
            notes: formNotes.trim(),
          });

      if (res?.success) {
        showToast(
          editingCustomer ? `Updated ${cleanName}` : `Added customer: ${cleanName}`,
          'success'
        );
        setIsFormOpen(false);
        await loadCustomers(true);
      } else {
        showToast(res?.error || 'Failed to save customer', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error saving customer', 'error');
    } finally {
      setSavingForm(false);
    }
  };

  // Open View Ledger Modal
  const openLedgerModal = async (c: Customer) => {
    setLedgerCustomer(c);
    setLedgerBills([]);
    setLedgerPayments([]);
    setLoadingLedger(true);
    try {
      const res = await customerService.getLedger(c.id);
      if (res?.success) {
        if (res.customer) setLedgerCustomer(res.customer);
        setLedgerBills(Array.isArray(res.bills) ? res.bills : []);
        setLedgerPayments(Array.isArray(res.payments) ? res.payments : []);
      } else {
        showToast(res?.error || 'Failed to load customer history', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error loading customer history', 'error');
    } finally {
      setLoadingLedger(false);
    }
  };

  // Open Pay Credit Modal
  const openPayCreditModal = (c: Customer) => {
    setPayingCustomer(c);
    setPayAmountText('');
    setPayNotes('');
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingCustomer) return;

    const amount = Math.round(Number(payAmountText.replace(/,/g, '')) || 0);
    if (amount <= 0) {
      showToast('Enter a valid payment amount greater than 0', 'error');
      return;
    }

    setSavingPayment(true);
    try {
      const res = await customerService.recordPayment({
        customerId: payingCustomer.id,
        amount,
        notes: payNotes.trim(),
        receivedBy: user?.id,
        deviceId,
      });

      if (res?.success) {
        showToast(
          `Recorded Rs. ${fmtRs(amount)} credit payment for ${payingCustomer.name}`,
          'success'
        );
        const paidId = payingCustomer.id;
        setPayingCustomer(null);
        await loadCustomers(true);
        if (ledgerCustomer && ledgerCustomer.id === paidId) {
          const refreshed = await customerService.getLedger(paidId);
          if (refreshed?.success) {
            if (refreshed.customer) setLedgerCustomer(refreshed.customer);
            setLedgerBills(Array.isArray(refreshed.bills) ? refreshed.bills : []);
            setLedgerPayments(Array.isArray(refreshed.payments) ? refreshed.payments : []);
          }
        }
      } else {
        showToast(res?.error || 'Failed to record credit payment', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error recording payment', 'error');
    } finally {
      setSavingPayment(false);
    }
  };

  return (
    <div className="p-4 h-full flex flex-col select-none gap-3 bg-[var(--pos-bg)]">
      {toast && (
        <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />
      )}

      <PageHeader
        title="Customers"
        subtitle="Regular customer credit balances & payment history"
        count={filteredCustomers.length}
        actions={
          <div className="flex items-center gap-3">
            <span className="text-sm text-[var(--pos-text-muted)]">
              Total Credit Due:{' '}
              <strong className="font-mono text-base text-[var(--pos-danger)]">
                Rs. {fmtRs(totalOutstandingCredit)}
              </strong>
            </span>
            <Button variant="primary" size="sm" onClick={openAddModal}>
              + Add Customer
            </Button>
          </div>
        }
      />

      {/* Search & Status Filter */}
      <div className="flex flex-wrap gap-2 items-center shrink-0 py-1">
        <div className="flex-1 min-w-[240px]">
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search customer by #, name, or phone..."
          />
        </div>
        <div className="w-44">
          <Select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'ACTIVE' | 'ALL')}
            options={[
              { value: 'ACTIVE', label: 'Active Customers' },
              { value: 'ALL', label: 'All Customers' },
            ]}
          />
        </div>
      </div>

      {/* Customers Table — showing only Credit Due on the main table */}
      <div className="pos-card flex-1 overflow-auto bg-white">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-[var(--pos-bg-subtle)] border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
            <tr>
              <th className="py-2 px-3 text-center w-16">#</th>
              <th className="py-2 px-3 text-left">Customer Name</th>
              <th className="py-2 px-3 text-left">Phone</th>
              <th className="py-2 px-3 text-right">Credit Due</th>
              <th className="py-2 px-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {loading ? (
              <tr>
                <td colSpan={5} className="py-12 text-center text-base text-[var(--pos-text-muted)]">
                  Loading customers...
                </td>
              </tr>
            ) : filteredCustomers.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-12 text-center">
                  <EmptyState
                    title="No customers found"
                    description="Click '+ Add Customer' to add your first regular customer."
                  />
                </td>
              </tr>
            ) : (
              filteredCustomers.map((c) => {
                const due = Math.round(Number(c.credit_due || 0));
                return (
                  <tr
                    key={c.id}
                    className="bg-white hover:bg-[var(--pos-bg-subtle)] transition-colors"
                  >
                    <td className="py-3.5 px-3 text-center font-mono text-base font-bold leading-snug text-[var(--pos-accent)]">
                      {c.customer_number ?? '—'}
                    </td>
                    <td className="py-3.5 px-3 font-semibold text-base leading-snug text-[var(--pos-text)]">
                      <div className="flex items-center gap-2">
                        <span>{c.name}</span>
                        {c.is_active === 0 && (
                          <span className="text-xs font-semibold uppercase px-2 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
                            Inactive
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3.5 px-3 font-mono text-base leading-snug text-[var(--pos-text-muted)] whitespace-nowrap">
                      {c.phone || '—'}
                    </td>
                    <td className="py-3.5 px-3 text-right font-mono text-lg font-bold leading-snug whitespace-nowrap">
                      <span className={due > 0 ? 'text-[var(--pos-danger)]' : 'text-[var(--pos-success)]'}>
                        Rs. {fmtRs(due)}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {due > 0 && (
                          <Button
                            variant="success"
                            size="sm"
                            className="!h-9 !min-h-0 !py-0"
                            onClick={() => openPayCreditModal(c)}
                          >
                            Pay Credit
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          className="!h-9 !min-h-0 !py-0"
                          onClick={() => openLedgerModal(c)}
                        >
                          View
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="!h-9 !min-h-0 !py-0"
                          onClick={() => openEditModal(c)}
                        >
                          Edit
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Add / Edit Customer Dialog */}
      {isFormOpen && (
        <Dialog
          isOpen={true}
          onClose={() => setIsFormOpen(false)}
          title={editingCustomer ? `Edit Customer: ${editingCustomer.name}` : 'Add New Customer'}
          size="sm"
        >
          <form onSubmit={handleSaveCustomer} className="space-y-3">
            <Input
              label="Customer Name *"
              required
              autoFocus
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="e.g. Kamal Perera"
            />
            <Input
              label="Phone Number"
              value={formPhone}
              onChange={(e) => setFormPhone(e.target.value)}
              placeholder="e.g. 0771234567"
              monospace
            />
            <Input
              label="Address (optional)"
              value={formAddress}
              onChange={(e) => setFormAddress(e.target.value)}
            />
            <Input
              label="Notes (optional)"
              value={formNotes}
              onChange={(e) => setFormNotes(e.target.value)}
            />
            {editingCustomer && (
              <Select
                label="Status"
                value={formActive}
                onChange={(e) => setFormActive(parseInt(e.target.value, 10))}
                options={[
                  { value: 1, label: 'Active' },
                  { value: 0, label: 'Inactive' },
                ]}
              />
            )}
            <div className="pt-3 border-t border-[var(--pos-border)] flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setIsFormOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={savingForm}>
                {savingForm ? 'Saving...' : editingCustomer ? 'Save Changes' : 'Add Customer'}
              </Button>
            </div>
          </form>
        </Dialog>
      )}

      {/* View Customer Ledger Modal (Bills + Cash/Credit Summary + Credit Payments) */}
      {ledgerCustomer && (
        <Dialog
          isOpen={true}
          onClose={() => setLedgerCustomer(null)}
          title={ledgerCustomer.name}
          subtitle={ledgerCustomer.phone ? `Tel: ${ledgerCustomer.phone}` : 'Customer Ledger'}
          size="xl"
          footer={
            <div className="flex justify-between items-center gap-2 w-full">
              <div>
                {Math.round(Number(ledgerCustomer.credit_due || 0)) > 0 && (
                  <Button
                    variant="success"
                    size="sm"
                    onClick={() => openPayCreditModal(ledgerCustomer)}
                  >
                    Pay Credit
                  </Button>
                )}
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setLedgerCustomer(null)}
              >
                Close
              </Button>
            </div>
          }
        >
          <div className="space-y-4">
            {/* Summary Strip: Total Cash | Total Credit | Remaining Credit Due */}
            <div className="grid grid-cols-3 gap-3">
              <div className="p-3.5 rounded-lg border border-emerald-200 bg-emerald-50/70">
                <div className="text-xs font-bold uppercase tracking-wider text-emerald-800">
                  Total Cash
                </div>
                <div className="text-xl font-mono font-extrabold text-emerald-900 mt-1">
                  Rs. {fmtRs(ledgerCustomer.total_cash)}
                </div>
              </div>
              <div className="p-3.5 rounded-lg border border-slate-200 bg-[var(--pos-bg-subtle)]">
                <div className="text-xs font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
                  Total Credit
                </div>
                <div className="text-xl font-mono font-extrabold text-[var(--pos-text)] mt-1">
                  Rs. {fmtRs(ledgerCustomer.total_credit_billed)}
                </div>
              </div>
              <div
                className={`p-3.5 rounded-lg border ${
                  Math.round(Number(ledgerCustomer.credit_due || 0)) > 0
                    ? 'border-rose-200 bg-rose-50/80'
                    : 'border-emerald-200 bg-emerald-50/70'
                }`}
              >
                <div
                  className={`text-xs font-bold uppercase tracking-wider ${
                    Math.round(Number(ledgerCustomer.credit_due || 0)) > 0
                      ? 'text-rose-800'
                      : 'text-emerald-800'
                  }`}
                >
                  Credit Balance Due
                </div>
                <div
                  className={`text-xl font-mono font-extrabold mt-1 ${
                    Math.round(Number(ledgerCustomer.credit_due || 0)) > 0
                      ? 'text-rose-700'
                      : 'text-emerald-800'
                  }`}
                >
                  Rs. {fmtRs(ledgerCustomer.credit_due)}
                </div>
              </div>
            </div>

            {/* Bills Table */}
            <div>
              <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--pos-text-muted)] mb-2">
                Bills ({ledgerBills.length})
              </h3>
              <div className="border border-[var(--pos-border)] rounded-lg overflow-hidden bg-white max-h-64 overflow-y-auto">
                {loadingLedger ? (
                  <div className="py-8 text-center text-base text-[var(--pos-text-muted)]">
                    Loading bills...
                  </div>
                ) : ledgerBills.length === 0 ? (
                  <div className="py-8 text-center text-base text-[var(--pos-text-muted)]">
                    No bills recorded for this customer yet.
                  </div>
                ) : (
                  <table className="w-full border-collapse">
                    <thead className="sticky top-0 bg-[var(--pos-bg-subtle)] border-b border-slate-200 text-xs font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
                      <tr>
                        <th className="py-2 px-3 text-left">Bill ID</th>
                        <th className="py-2 px-3 text-left">Date & Time</th>
                        <th className="py-2 px-3 text-right">Amount</th>
                        <th className="py-2 px-3 text-right">Cash</th>
                        <th className="py-2 px-3 text-right">Credit</th>
                        <th className="py-2 px-3 text-center">Status</th>
                        <th className="py-2 px-2 text-center w-10"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {ledgerBills.map((bill) => (
                        <tr key={bill.id} className="bg-white">
                          <td className="py-2.5 px-3 font-mono font-semibold text-base text-[var(--pos-text)] whitespace-nowrap">
                            {bill.invoice_number}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-sm text-[var(--pos-text-muted)] whitespace-nowrap">
                            {slDateTime(bill.created_at)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-base font-bold text-[var(--pos-text)] whitespace-nowrap">
                            Rs. {fmtRs(bill.total_amount)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-base font-semibold text-emerald-700 whitespace-nowrap">
                            {bill.cash_amount > 0 ? `Rs. ${fmtRs(bill.cash_amount)}` : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-base font-semibold text-rose-600 whitespace-nowrap">
                            {bill.credit_amount > 0 ? `Rs. ${fmtRs(bill.credit_amount)}` : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            <span
                              className={`text-xs font-semibold uppercase px-2 py-0.5 rounded ${
                                bill.status === 'COMPLETED'
                                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                  : 'bg-rose-50 text-rose-700 border border-rose-200'
                              }`}
                            >
                              {bill.status}
                            </span>
                          </td>
                          <td className="py-2 px-2 text-center">
                            <button
                              type="button"
                              onClick={() => handleOpenInvoice(bill.id)}
                              className="!h-8 !w-8 !min-h-0 !p-0 rounded-md text-slate-500 hover:text-blue-700 hover:bg-blue-50 inline-flex items-center justify-center cursor-pointer transition-colors"
                              title={`Open invoice ${bill.invoice_number}`}
                              aria-label={`Open invoice ${bill.invoice_number}`}
                            >
                              <ExternalLink className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {/* Credit Repayments History */}
            {ledgerPayments.length > 0 && (
              <div>
                <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--pos-text-muted)] mb-2">
                  Credit Payments Received ({ledgerPayments.length})
                </h3>
                <div className="border border-[var(--pos-border)] rounded-lg overflow-hidden bg-white max-h-44 overflow-y-auto">
                  <table className="w-full border-collapse">
                    <thead className="sticky top-0 bg-[var(--pos-bg-subtle)] border-b border-slate-200 text-xs font-bold uppercase tracking-wider text-[var(--pos-text-muted)]">
                      <tr>
                        <th className="py-2 px-3 text-left">Date & Time</th>
                        <th className="py-2 px-3 text-left">Notes</th>
                        <th className="py-2 px-3 text-right">Amount Paid</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {ledgerPayments.map((p) => (
                        <tr key={p.id}>
                          <td className="py-2 px-3 font-mono text-sm text-[var(--pos-text-muted)] whitespace-nowrap">
                            {slDateTime(p.created_at)}
                          </td>
                          <td className="py-2 px-3 text-base text-[var(--pos-text)]">
                            {p.notes || 'Credit settlement'}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-base font-bold text-emerald-700 whitespace-nowrap">
                            Rs. {fmtRs(p.amount)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </Dialog>
      )}

      {/* Pay Credit Dialog */}
      {payingCustomer && (
        <Dialog
          isOpen={true}
          onClose={() => setPayingCustomer(null)}
          title={`Receive Credit Payment — ${payingCustomer.name}`}
          size="sm"
        >
          <form onSubmit={handleRecordPayment} className="space-y-4">
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 flex items-center justify-between">
              <span className="text-base font-semibold text-rose-900">Current Credit Due</span>
              <span className="font-mono text-lg font-extrabold text-rose-700">
                Rs. {fmtRs(payingCustomer.credit_due)}
              </span>
            </div>

            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Input
                  label="Payment Amount (Rs.) *"
                  required
                  autoFocus
                  type="text"
                  inputMode="numeric"
                  value={payAmountText}
                  onChange={(e) => {
                    const raw = e.target.value.replace(/[^0-9]/g, '');
                    setPayAmountText(raw ? Number(raw).toLocaleString('en-US') : '');
                  }}
                  placeholder="Enter cash received"
                  monospace
                />
              </div>
              <Button
                type="button"
                variant="secondary"
                className="h-[44px]"
                onClick={() =>
                  setPayAmountText(fmtRs(payingCustomer.credit_due))
                }
              >
                Full Amount
              </Button>
            </div>

            <Input
              label="Notes (optional)"
              value={payNotes}
              onChange={(e) => setPayNotes(e.target.value)}
              placeholder="e.g. Paid in cash"
            />

            <div className="pt-3 border-t border-[var(--pos-border)] flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setPayingCustomer(null)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="success" disabled={savingPayment}>
                {savingPayment ? 'Saving...' : 'Record Payment'}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {/* Invoice / Receipt Preview Modal */}
      <ReceiptModal
        isOpen={!!previewInvoice}
        onClose={() => setPreviewInvoice(null)}
        invoice={previewInvoice}
        shopSettings={{
          shopName: shopSettings.SHOP_NAME,
          shopAddress: shopSettings.SHOP_ADDRESS,
          shopPhone: shopSettings.SHOP_PHONE,
          receiptFooter: shopSettings.RECEIPT_FOOTER,
        }}
      />
    </div>
  );
}
