import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { authService } from '../services/api';
import type { User, UserRole } from '../types';

const INACTIVITY_TIMEOUT_MS = 5 * 60 * 60 * 1000; // 5 hours
const LAST_ACTIVITY_KEY = 'pos_last_activity_at';
const ACTIVITY_THROTTLE_MS = 5000;

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  login: (username: string, password: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  hasRole: (...roles: UserRole[]) => boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const lastActivityRef = useRef<number>(Date.now());

  const recordActivity = useCallback(() => {
    const now = Date.now();
    lastActivityRef.current = now;
    try {
      localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
    } catch {
      // ignore storage errors
    }
  }, []);

  const logout = useCallback(() => {
    setUser(null);
    localStorage.removeItem('pos_user_id');
    localStorage.removeItem(LAST_ACTIVITY_KEY);
  }, []);

  // Check for existing session on mount (also expires if idle >= 1 hour)
  useEffect(() => {
    const storedUserId = localStorage.getItem('pos_user_id');
    const storedLastActivity = Number(localStorage.getItem(LAST_ACTIVITY_KEY) || 0);

    if (storedUserId && storedLastActivity > 0 && Date.now() - storedLastActivity >= INACTIVITY_TIMEOUT_MS) {
      localStorage.removeItem('pos_user_id');
      localStorage.removeItem(LAST_ACTIVITY_KEY);
      setIsLoading(false);
      return;
    }

    if (storedUserId) {
      authService.verify(storedUserId).then((result: any) => {
        if (result.success) {
          setUser(result.user);
          recordActivity();
        } else {
          localStorage.removeItem('pos_user_id');
          localStorage.removeItem(LAST_ACTIVITY_KEY);
        }
        setIsLoading(false);
      });
    } else {
      setIsLoading(false);
    }
  }, [recordActivity]);

  // Automatic logout after 1 hour of user inactivity
  useEffect(() => {
    if (!user) return;

    recordActivity();
    let lastWrite = Date.now();

    const onActivity = () => {
      const now = Date.now();
      lastActivityRef.current = now;
      if (now - lastWrite >= ACTIVITY_THROTTLE_MS) {
        lastWrite = now;
        try {
          localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
        } catch {
          // ignore
        }
      }
    };

    const checkInactivity = () => {
      const stored = Number(localStorage.getItem(LAST_ACTIVITY_KEY) || 0);
      const latest = Math.max(lastActivityRef.current, stored);
      if (Date.now() - latest >= INACTIVITY_TIMEOUT_MS) {
        logout();
      }
    };

    const events: (keyof WindowEventMap)[] = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'wheel',
      'click',
    ];
    for (const ev of events) {
      window.addEventListener(ev, onActivity, { passive: true });
    }
    window.addEventListener('focus', checkInactivity);
    document.addEventListener('visibilitychange', checkInactivity);

    const interval = setInterval(checkInactivity, 15000);

    return () => {
      clearInterval(interval);
      for (const ev of events) {
        window.removeEventListener(ev, onActivity);
      }
      window.removeEventListener('focus', checkInactivity);
      document.removeEventListener('visibilitychange', checkInactivity);
    };
  }, [user, logout, recordActivity]);

  const login = useCallback(async (username: string, password: string) => {
    const result = await authService.login(username, password);
    if (result.success) {
      setUser(result.user);
      localStorage.setItem('pos_user_id', result.user.id);
      recordActivity();
      return { success: true };
    }
    return { success: false, error: result.error };
  }, [recordActivity]);

  const hasRole = useCallback((...roles: UserRole[]) => {
    if (!user) return false;
    const current = (user.role || '').toUpperCase();
    if (current === 'SUPER_ADMIN') return true;
    return roles.map((r) => String(r).toUpperCase()).includes(current);
  }, [user]);

  return (
    <AuthContext.Provider value={{ user, isLoading, login, logout, hasRole }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
}
