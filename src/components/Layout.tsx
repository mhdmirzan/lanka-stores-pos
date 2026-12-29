import React, { useState, useEffect, useRef } from 'react';
import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { syncService, approvalService, billDeletionService, settingsService, licenseService } from '../services/api';
import type { BillItemDeletion } from '../types';
import { StatusIndicator } from './common/StatusIndicator';
import ElectronCloseButton from './ElectronCloseButton';
import { slDate, slTime } from '../utils/datetime';

type LicenseStatus = {
  success?: boolean;
  daysRemaining?: number;
  expired?: boolean;
  warning?: boolean;
  expiresAt?: string;
  periodDays?: number;
};

function playNotificationChime() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.setValueAtTime(587.33, ctx.currentTime);
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.1);
    gain.gain.setValueAtTime(0.25, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.4);
  } catch {}
}

export default function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [pendingSync, setPendingSync] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [shopName, setShopName] = useState('');
  const [license, setLicense] = useState<LicenseStatus | null>(null);
  const [licenseAlertDismissed, setLicenseAlertDismissed] = useState(false);

  // Real-time Wholesale Approvals (For Admin & Super Admin)
  const [pendingApprovals, setPendingApprovals] = useState<any[]>([]);
  const prevCountRef = useRef(0);
  const roleUpper = (user?.role || '').toUpperCase().trim();
  const isAdminOrSuper = roleUpper === 'ADMIN' || roleUpper === 'SUPER_ADMIN' || roleUpper === 'SUPERADMIN' || roleUpper === 'MANAGER';
  const isSuperAdmin = roleUpper === 'SUPER_ADMIN' || roleUpper === 'SUPERADMIN';
  const isAdminOrCashier =
    roleUpper === 'ADMIN' || roleUpper === 'CASHIER' || roleUpper === 'MANAGER';

  useEffect(() => {
    let cancelled = false;
    const loadLicense = async (force = false) => {
      if (!force && document.hidden) return;
      try {
        const res = await licenseService.status();
        if (!cancelled && res?.success !== false) {
          setLicense(res);
          if (res.expired && isAdminOrCashier && !isSuperAdmin) {
            logout();
            navigate('/login');
          }
        }
      } catch {
        // ignore
      }
    };
    loadLicense(true);
    const timer = window.setInterval(() => loadLicense(false), 15_000);
    const onLicenseUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<LicenseStatus>).detail;
      if (detail && detail.success !== false) {
        setLicense(detail);
        setLicenseAlertDismissed(false);
      } else {
        loadLicense();
      }
    };
    window.addEventListener('license:updated', onLicenseUpdated as EventListener);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('license:updated', onLicenseUpdated as EventListener);
    };
  }, [isAdminOrCashier, isSuperAdmin, logout, navigate]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await settingsService.get('SHOP_NAME');
        if (cancelled) return;
        const raw =
          res?.setting?.setting_value ??
          res?.value ??
          (typeof res?.setting === 'string' ? res.setting : '');
        if (raw) setShopName(String(raw).trim());
      } catch {
        // keep empty; header falls back to Buyra
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  const approvalsInFlightRef = useRef(false);
  const checkApprovals = async () => {
    if (!isAdminOrSuper || document.hidden || approvalsInFlightRef.current) return;
    approvalsInFlightRef.current = true;
    try {
      const res = await approvalService.getPending();
      if (res && res.success && Array.isArray(res.requests)) {
        if (res.requests.length > prevCountRef.current) {
          playNotificationChime();
        }
        prevCountRef.current = res.requests.length;
        setPendingApprovals(res.requests);
      }
    } catch (err) {
      console.warn('[Layout] Approvals poll error:', err);
    } finally {
      approvalsInFlightRef.current = false;
    }
  };

  useEffect(() => {
    if (!isAdminOrSuper) return;
    checkApprovals();
    const interval = setInterval(checkApprovals, 5000);
    return () => clearInterval(interval);
  }, [isAdminOrSuper, user]);

  useEffect(() => {
    const brand = shopName ? `${shopName} · Buyra` : 'Buyra';
    if (isAdminOrSuper && pendingApprovals.length > 0) {
      document.title = `🔔 (${pendingApprovals.length}) Wholesale Approval Request - ${brand}`;
    } else {
      document.title = brand;
    }
  }, [isAdminOrSuper, pendingApprovals.length, shopName]);

  const handleRespondApproval = async (requestId: string, status: 'APPROVED' | 'REJECTED') => {
    try {
      await approvalService.respond({
        requestId,
        status,
        approvedBy: user?.id,
        approvedByName: user?.fullName || user?.username,
      });
      setPendingApprovals((prev) => prev.filter((r) => r.id !== requestId));
      prevCountRef.current = Math.max(0, prevCountRef.current - 1);
    } catch (e: any) {
      alert(`Error responding to request: ${e.message}`);
    }
  };

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Check sync queue status
  const checkSync = async () => {
    try {
      const result = await syncService.status();
      if (result.success) {
        setPendingSync(result.pendingCount);
      }
    } catch {
      // offline status failure
    }
  };

  useEffect(() => {
    checkSync();
    const interval = setInterval(checkSync, 15000);
    return () => clearInterval(interval);
  }, []);

  const handleManualSync = async () => {
    setIsSyncing(true);
    try {
      await syncService.trigger();
      await checkSync();
    } finally {
      setTimeout(() => setIsSyncing(false), 500);
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const isMenuPage = location.pathname === '/' || location.pathname === '/menu';

  const [viewBillRequestId, setViewBillRequestId] = useState<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // POS toolbar state (synced from POSPage while on /pos)
  const isPosPage = location.pathname === '/pos';
  const [posToolbar, setPosToolbar] = useState({
    soundEnabled: true,
    cartEmpty: true,
    parkedCount: 0,
    wholesaleApproved: false,
    approvalPending: false,
  });

  useEffect(() => {
    if (!isPosPage) {
      setShortcutsOpen(false);
      return;
    }
    const onState = (ev: Event) => {
      const detail = (ev as CustomEvent<typeof posToolbar>).detail;
      if (detail) setPosToolbar(detail);
    };
    window.addEventListener('pos:toolbar-state', onState as EventListener);
    window.dispatchEvent(new CustomEvent('pos:toolbar-request'));
    return () => window.removeEventListener('pos:toolbar-state', onState as EventListener);
  }, [isPosPage]);

  const sendPosCommand = (action: string) => {
    window.dispatchEvent(new CustomEvent('pos:command', { detail: { action } }));
  };

  // Bill item deletion notifications
  const [billDeletionAlerts, setBillDeletionAlerts] = useState<BillItemDeletion[]>([]);
  const [unseenDeletionCount, setUnseenDeletionCount] = useState(0);
  const [deletionPanelOpen, setDeletionPanelOpen] = useState(false);
  const [latestDeletionBanner, setLatestDeletionBanner] = useState<string | null>(null);
  const deletionPrevCountRef = useRef(0);
  const deletionBannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const deletionsInFlightRef = useRef(false);
  const refreshBillDeletions = async (force = false) => {
    if ((!force && document.hidden) || deletionsInFlightRef.current) return;
    deletionsInFlightRef.current = true;
    try {
      const [listRes, countRes] = await Promise.all([
        billDeletionService.list({
          limit: 15,
          cashierId: isAdminOrSuper ? undefined : user?.id,
          unseenByAdminOnly: isAdminOrSuper ? false : undefined,
        }),
        isAdminOrSuper ? billDeletionService.countUnseenAdmin() : Promise.resolve(null),
      ]);

      if (listRes.success && Array.isArray(listRes.deletions)) {
        setBillDeletionAlerts(listRes.deletions as BillItemDeletion[]);
      }

      if (isAdminOrSuper && countRes?.success) {
        const count = countRes.count || 0;
        if (count > deletionPrevCountRef.current) {
          playNotificationChime();
        }
        deletionPrevCountRef.current = count;
        setUnseenDeletionCount(count);
      }
    } catch (err) {
      console.warn('[Layout] Bill deletion poll error:', err);
    } finally {
      deletionsInFlightRef.current = false;
    }
  };

  useEffect(() => {
    refreshBillDeletions(true);
    const interval = setInterval(() => refreshBillDeletions(false), 8000);
    const onDeleted = (ev: Event) => {
      const detail = (ev as CustomEvent<{ message?: string }>).detail;
      if (detail?.message) {
        setLatestDeletionBanner(detail.message);
        if (deletionBannerTimerRef.current) clearTimeout(deletionBannerTimerRef.current);
        deletionBannerTimerRef.current = setTimeout(() => setLatestDeletionBanner(null), 12000);
      }
      refreshBillDeletions(true);
    };
    window.addEventListener('pos:bill-item-deleted', onDeleted);
    return () => {
      clearInterval(interval);
      window.removeEventListener('pos:bill-item-deleted', onDeleted);
      if (deletionBannerTimerRef.current) clearTimeout(deletionBannerTimerRef.current);
    };
  }, [isAdminOrSuper, user?.id]);

  const openDeletionHistory = async () => {
    if (isAdminOrSuper) {
      await billDeletionService.markAdminSeen();
      setUnseenDeletionCount(0);
      deletionPrevCountRef.current = 0;
      navigate('/bill-deletions');
      return;
    }
    setDeletionPanelOpen((v) => !v);
  };

  const daysLeft = license?.daysRemaining ?? null;
  const showLicenseWarning =
    !!license &&
    !license.expired &&
    !!license.warning &&
    isAdminOrCashier &&
    !licenseAlertDismissed;

  /** Compact header chips — overrides global button min-height/padding so boxes sit inside the bar */
  const headerToolbarBtn =
    '!h-9 !min-h-0 !py-0 !px-3 text-base !font-medium rounded-md bg-white hover:bg-[var(--pos-border)] text-[var(--pos-text)] border border-[var(--pos-border)] inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap leading-none box-border';

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[var(--pos-bg)] select-none">
      {/* Top Operational Bar (Full Width across all users) */}
      <header className="h-14 px-4 bg-white border-b border-[var(--pos-border)] flex items-center justify-between shrink-0 select-none text-base">
        {/* Left: Back to Menu / Menu Button & Terminal Context */}
        <div className="flex items-center gap-2.5 min-w-0">
          {!isMenuPage ? (
            <button
              type="button"
              onClick={() => navigate('/menu')}
              className={headerToolbarBtn}
              title="Return to Main Menu"
            >
              <span className="opacity-60">←</span>
              <span>Main Menu</span>
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[var(--pos-accent)] shrink-0" />
              <span className="font-bold text-[var(--pos-text)] tracking-wider uppercase text-base">
                {shopName || 'Buyra'}
              </span>
            </div>
          )}

          <span className="text-[var(--pos-border)] select-none" aria-hidden>
            |
          </span>
          <StatusIndicator
            isOnline={isOnline}
            pendingCount={pendingSync}
            onSync={handleManualSync}
            isSyncing={isSyncing}
          />
          <span className="text-[var(--pos-border)] select-none" aria-hidden>
            |
          </span>
          <span className="text-[var(--pos-text-muted)] truncate">
            Role:{' '}
            <strong className="text-[var(--pos-text)] font-semibold">
              {user?.role === 'SUPER_ADMIN'
                ? 'Super Admin'
                : user?.role === 'ADMIN'
                  ? 'Admin'
                  : user?.role === 'CASHIER'
                    ? 'Cashier'
                    : user?.role || '—'}
            </strong>
          </span>
        </div>

        {/* Right: POS actions, shortcuts, Alerts & Sign Out */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Pulsing Pending Approvals Badge for Admin */}
          {isAdminOrSuper && pendingApprovals.length > 0 && (
            <div className="flex items-center gap-1.5 h-7 px-2.5 bg-amber-500 text-white font-medium text-xs rounded-md animate-pulse">
              <span>{pendingApprovals.length} Approval{pendingApprovals.length > 1 ? 's' : ''}</span>
            </div>
          )}

          {isPosPage && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => sendPosCommand('toggleSound')}
                className={headerToolbarBtn}
                title={`Audio feedback: ${posToolbar.soundEnabled ? 'On' : 'Muted'}`}
              >
                {posToolbar.soundEnabled ? 'Sound' : 'Mute'}
              </button>

              {posToolbar.parkedCount > 0 && (
                <button
                  type="button"
                  onClick={() => sendPosCommand('openParked')}
                  className={headerToolbarBtn}
                >
                  Held ({posToolbar.parkedCount})
                </button>
              )}

              <button
                type="button"
                onClick={() => sendPosCommand('holdBill')}
                disabled={posToolbar.cartEmpty}
                className={headerToolbarBtn}
                title="Hold Bill (F4)"
              >
                Hold
              </button>
            </div>
          )}

          {isPosPage && isAdminOrSuper && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setShortcutsOpen((v) => !v)}
                className={headerToolbarBtn}
                title="Keyboard shortcuts"
              >
                Shortcuts
              </button>
              {shortcutsOpen && (
                <>
                  <button
                    type="button"
                    className="fixed inset-0 z-[9998] cursor-default"
                    aria-label="Close shortcuts"
                    onClick={() => setShortcutsOpen(false)}
                  />
                  <div className="absolute right-0 top-full mt-1 z-[9999] w-56 bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden">
                    <div className="px-3 py-2 bg-slate-900 text-white text-xs font-bold flex justify-between items-center">
                      <span>Keyboard shortcuts</span>
                      <button
                        type="button"
                        className="text-slate-300 hover:text-white cursor-pointer"
                        onClick={() => setShortcutsOpen(false)}
                      >
                        ✕
                      </button>
                    </div>
                    <ul className="py-1 text-xs text-slate-700">
                      {[
                        ['F2 / F3', 'Focus search'],
                        ['F4', 'Hold bill'],
                        ['F8', 'Toggle payment'],
                        ['F9', 'Complete sale'],
                        ['Esc', 'Clear bill'],
                      ].map(([key, label]) => (
                        <li
                          key={key}
                          className="px-3 py-1.5 flex justify-between items-center gap-3 hover:bg-slate-50"
                        >
                          <span className="font-mono font-bold text-[11px] px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200">
                            {key}
                          </span>
                          <span className="text-slate-600">{label}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </>
              )}
            </div>
          )}

          {isPosPage && !isAdminOrSuper && (
            <div className="hidden lg:flex items-center gap-1 text-[10px] font-mono text-[var(--pos-text-muted)]">
              <span className="h-7 px-1.5 inline-flex items-center rounded-md bg-[var(--pos-bg-subtle)] border border-[var(--pos-border)]">F2</span>
              <span className="h-7 px-1.5 inline-flex items-center rounded-md bg-[var(--pos-bg-subtle)] border border-[var(--pos-border)]">F8</span>
              <span className="h-7 px-1.5 inline-flex items-center rounded-md bg-[var(--pos-bg-subtle)] border border-[var(--pos-border)]">F9</span>
            </div>
          )}

          {latestDeletionBanner && (
            <div
              className="hidden md:flex max-w-[12rem] lg:max-w-xs items-center h-7 px-2 rounded-md border border-amber-200 bg-amber-50 text-[11px] text-amber-950 font-medium leading-none truncate"
              title={latestDeletionBanner}
            >
              {latestDeletionBanner}
            </div>
          )}

          <span className="text-[var(--pos-border)] select-none mx-0.5" aria-hidden>
            |
          </span>

          {/* Temporarily hidden: Bill item deletion notifications (left of Sign Out)
          <div className="relative">
            <button
              type="button"
              onClick={openDeletionHistory}
              className={`relative ${headerToolbarBtn}`}
              title={
                isAdminOrSuper
                  ? 'View bill item deletion notifications'
                  : 'Recent bill item removals'
              }
            >
              Alerts
              {isAdminOrSuper && unseenDeletionCount > 0 && (
                <span className="ml-0.5 min-w-[16px] h-4 px-1 rounded-full bg-rose-600 text-white text-[10px] font-semibold inline-flex items-center justify-center leading-none">
                  {unseenDeletionCount > 99 ? '99+' : unseenDeletionCount}
                </span>
              )}
            </button>

            {deletionPanelOpen && !isAdminOrSuper && (
              <>
                <button
                  type="button"
                  className="fixed inset-0 z-[9998] cursor-default"
                  aria-label="Close alerts"
                  onClick={() => setDeletionPanelOpen(false)}
                />
                <div className="absolute right-0 top-full mt-1 z-[9999] w-[min(22rem,calc(100vw-2rem))] bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden">
                  <div className="px-3 py-2 bg-slate-900 text-white text-xs font-bold flex justify-between items-center">
                    <span>Bill item alerts</span>
                    <button
                      type="button"
                      className="text-slate-300 hover:text-white cursor-pointer"
                      onClick={() => setDeletionPanelOpen(false)}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
                    {billDeletionAlerts.length === 0 ? (
                      <p className="p-4 text-xs text-slate-500 text-center">No recent alerts</p>
                    ) : (
                      billDeletionAlerts.slice(0, 8).map((row) => (
                        <div key={row.id} className="p-3 text-xs text-slate-700 leading-snug">
                          {row.message}
                          <div className="text-[10px] text-slate-400 font-mono mt-1">
                            {slTime(row.created_at)}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
          */}

          {/* System Logout Button (Visible for all users) */}
          <button
            type="button"
            onClick={handleLogout}
            className="!h-9 !min-h-0 !py-0 !px-3 text-base !font-medium rounded-md bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 inline-flex items-center justify-center cursor-pointer transition-colors whitespace-nowrap leading-none box-border"
            title="Sign out of POS terminal"
          >
            Sign Out
          </button>

          {/* Electron-only Kiosk Exit Button (✕) */}
          <ElectronCloseButton />
        </div>
      </header>

      {/* Access expiry warning for Admin / Cashier */}
      {showLicenseWarning && (
        <div className="shrink-0 px-4 py-2 bg-amber-50 border-b border-amber-300 text-amber-950 text-xs flex items-center justify-between gap-3">
          <span className="font-semibold">
            Access expires soon: {daysLeft} day{daysLeft === 1 ? '' : 's'} remaining.
            Contact Super Admin to renew access before login is locked.
          </span>
          <button
            type="button"
            onClick={() => setLicenseAlertDismissed(true)}
            className="text-[11px] font-bold px-2 py-1 rounded border border-amber-400 bg-white hover:bg-amber-100 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Page Viewport (Full width, no left sidebar) */}
      <main className="flex-1 overflow-auto bg-[var(--pos-bg)] flex flex-col min-h-0">
        <Outlet />
      </main>

      {/* Always-visible access countdown (renewal date managed in Super Admin Settings) */}
      <footer
        className={`shrink-0 h-8 px-4 border-t grid grid-cols-3 items-center gap-3 text-[11px] select-none ${
          license?.expired || (daysLeft != null && daysLeft <= 7)
            ? 'bg-red-700 border-red-800 text-white'
            : 'bg-blue-900 border-blue-950 text-blue-50'
        }`}
      >
        <span className="font-medium text-left truncate">
          {license?.expired
            ? 'Access expired — update renewal date in Settings'
            : daysLeft != null
              ? `Access countdown: ${daysLeft} day${daysLeft === 1 ? '' : 's'} remaining`
              : 'Access countdown: loading…'}
        </span>
        <span className="font-bold tracking-wide text-center truncate">
          Buyra POS
        </span>
        <span className="font-medium text-right truncate">
          {license?.expiresAt ? `Renews ${slDate(license.expiresAt)}` : ''}
        </span>
      </footer>

      {/* Admin Real-Time Wholesale Approval Notification Modal */}
      {isAdminOrSuper && pendingApprovals.length > 0 && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-sm w-full overflow-hidden animate-in zoom-in-95 duration-150">
            <div className="bg-slate-900 text-white px-4 py-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-amber-400 text-base">🔔</span>
                <span className="font-bold text-sm">Wholesale Request</span>
              </div>
              <span className="text-[11px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2 py-0.5 rounded font-mono font-bold">
                Pending
              </span>
            </div>

            <div className="p-4 flex flex-col gap-3">
              {pendingApprovals.slice(0, 1).map((req) => {
                let parsedBill: any = null;
                try {
                  if (req.details && req.details.startsWith('{')) {
                    parsedBill = JSON.parse(req.details);
                  }
                } catch {}

                const isViewBillOpen = viewBillRequestId === req.id;

                return (
                  <div key={req.id} className="flex flex-col gap-3">
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 flex flex-col gap-1.5 text-xs">
                      <div className="flex justify-between items-center py-0.5 border-b border-slate-200">
                        <span className="text-slate-500 font-medium">Cashier</span>
                        <strong className="text-slate-900 font-bold">{req.cashier_name || 'Cashier'}</strong>
                      </div>
                      <div className="flex justify-between items-center py-0.5 border-b border-slate-200">
                        <span className="text-slate-500 font-medium">Terminal</span>
                        <span className="font-mono font-bold text-slate-800">
                          {req.device_id || 'POS-TERMINAL'}
                        </span>
                      </div>
                      <div className="flex justify-between items-center py-0.5 border-b border-slate-200">
                        <span className="text-slate-500 font-medium">Time</span>
                        <span className="text-slate-600 font-mono">{slTime(req.created_at)}</span>
                      </div>

                      {parsedBill ? (
                        <div className="pt-1 flex flex-col gap-1.5">
                          <div className="flex justify-between items-center">
                            <span className="text-slate-500 font-medium">Bill Items</span>
                            <span className="font-mono font-bold text-slate-900 bg-white px-2 py-0.5 rounded border border-slate-200">
                              {parsedBill.itemCount || (parsedBill.items ? parsedBill.items.length : 0)} items
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setViewBillRequestId(isViewBillOpen ? null : req.id)}
                            className="w-full py-1 text-xs text-blue-600 hover:text-blue-800 font-semibold cursor-pointer text-center underline"
                          >
                            {isViewBillOpen ? 'Hide Bill' : 'View Bill'}
                          </button>
                          {isViewBillOpen && parsedBill.items && (
                            <div className="max-h-36 overflow-y-auto bg-white border border-slate-200 rounded p-2 text-[11px] space-y-1">
                              <div className="flex justify-between font-bold text-slate-700 border-b border-slate-200 pb-1">
                                <span>Product</span>
                                <span>Qty × Rate</span>
                              </div>
                              {parsedBill.items.map((it: any, idx: number) => (
                                <div key={idx} className="flex justify-between items-center text-slate-600 py-0.5">
                                  <span className="truncate max-w-[130px] font-medium">{it.name}</span>
                                  <span className="font-mono text-slate-800 text-[10px]">
                                    {(it.unit || '').toUpperCase() === 'KG' ? Number(it.qty).toFixed(3) + ' kg' : Math.floor(it.qty) + ' pcs'} × Rs.{Number(it.rate).toFixed(2)}
                                  </span>
                                </div>
                              ))}
                              {parsedBill.total !== undefined && (
                                <div className="flex justify-between font-bold text-slate-900 border-t border-slate-200 pt-1 mt-1">
                                  <span>Total</span>
                                  <span className="font-mono">Rs. {Number(parsedBill.total).toFixed(2)}</span>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      ) : req.details ? (
                        <div className="flex justify-between items-center py-0.5">
                          <span className="text-slate-500 font-medium">Details</span>
                          <span className="font-bold text-amber-700">{req.details}</span>
                        </div>
                      ) : null}
                    </div>

                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => handleRespondApproval(req.id, 'REJECTED')}
                        className="flex-1 py-2 px-3 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-lg border border-slate-300 cursor-pointer transition-colors"
                      >
                        Reject
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRespondApproval(req.id, 'APPROVED')}
                        className="flex-1 py-2 px-3 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-lg cursor-pointer transition-colors"
                      >
                        Approve
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
