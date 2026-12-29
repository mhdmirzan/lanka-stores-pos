import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { settingsService, licenseService } from '../services/api';
import { Button, Input, Toast } from '../components/common';
import ElectronCloseButton from '../components/ElectronCloseButton';

export default function LoginPage() {
  const { user, login } = useAuth();
  const navigate = useNavigate();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [shopName, setShopName] = useState('');
  const [licenseNote, setLicenseNote] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      const role = (user.role || '').toUpperCase();
      navigate(role === 'CASHIER' ? '/pos' : '/menu', { replace: true });
    }
  }, [user, navigate]);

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
        // keep empty until Admin sets a store name
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await licenseService.status();
        if (cancelled || res?.success === false) return;
        if (res.expired) {
          setLicenseNote(
            'Access expired. Only Super Admin can sign in to renew another 365 days. Admin and Cashier login is locked.'
          );
        } else if (res.warning) {
          setLicenseNote(
            `Access expires in ${res.daysRemaining} day${res.daysRemaining === 1 ? '' : 's'}. Ask Super Admin to renew before login is locked.`
          );
        } else if (typeof res.daysRemaining === 'number') {
          setLicenseNote(`Access countdown: ${res.daysRemaining} days remaining.`);
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUsername = username.trim();
    if (!cleanUsername || !password) {
      setError('Please enter username and password');
      return;
    }

    setError(null);
    setLoading(true);

    try {
      const result = await login(cleanUsername, password);
      if (result.success) {
        navigate('/', { replace: true });
      } else {
        setError(result.error || 'Invalid credentials');
      }
    } catch (err: any) {
      setError(err.message || 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-screen bg-[var(--pos-bg)] !p-10 relative">
      <div className="fixed top-3 right-3 z-50">
        <ElectronCloseButton />
      </div>
      <div className="login-card !m-6 !p-10 !rounded-lg">
        <h1 className="text-2xl font-bold text-[var(--pos-text)] text-center !mb-7">
          {shopName || 'Your Store'}
        </h1>

        {error && (
          <div className="login-error !mb-4">
            <Toast message={error} type="error" onClose={() => setError(null)} />
          </div>
        )}

        {licenseNote && !error && (
          <div
            className={`mb-4 px-3.5 py-2.5 rounded-lg border text-sm leading-snug ${
              licenseNote.includes('expired')
                ? 'bg-rose-50 border-rose-300 text-rose-900'
                : licenseNote.includes('expires in')
                  ? 'bg-amber-50 border-amber-300 text-amber-950'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
            }`}
          >
            {licenseNote}
          </div>
        )}

        <form onSubmit={handleSubmit} className="login-form !gap-5">
          <Input
            label="Username"
            required
            autoFocus
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={loading}
            monospace
          />

          <Input
            label="Password"
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={loading}
          />

          <div className="!pt-1">
            <Button type="submit" variant="primary" size="lg" fullWidth disabled={loading}>
              {loading ? 'Signing in…' : 'Sign In'}
            </Button>
          </div>
        </form>

        <p className="login-footer">Powered by Buyra</p>
      </div>
    </div>
  );
}
