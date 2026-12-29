import React, { useState } from 'react';
import { Minus, Square, Copy, X } from 'lucide-react';
import { Button, Dialog } from './common';

interface ElectronCloseButtonProps {
  className?: string;
}

/**
 * Electron-only top-right window controls: Minimize (—), Maximize/Restore (❐/□), and Close (✕)
 * with an "Exit POS?" confirmation dialog. Renders nothing in web browsers.
 */
export const ElectronCloseButton: React.FC<ElectronCloseButtonProps> = ({ className = '' }) => {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(true);

  const isElectron =
    typeof window !== 'undefined' && Boolean((window as any).electronAPI?.invoke);

  if (!isElectron) return null;

  const handleMinimize = async () => {
    try {
      await (window as any).electronAPI.invoke('window:minimize');
    } catch (err) {
      console.error('[ElectronWindowControls] Failed to minimize:', err);
    }
  };

  const handleToggleMaximize = async () => {
    try {
      const res = await (window as any).electronAPI.invoke('window:toggleMaximize');
      if (typeof res?.isMaximized === 'boolean') {
        setIsMaximized(res.isMaximized);
      } else {
        setIsMaximized((prev) => !prev);
      }
    } catch (err) {
      console.error('[ElectronWindowControls] Failed to toggle maximize:', err);
    }
  };

  const handleConfirmExit = async () => {
    try {
      await (window as any).electronAPI.invoke('app:quit');
    } catch (err) {
      console.error('[ElectronWindowControls] Failed to quit app:', err);
    }
  };

  return (
    <>
      <div className={`inline-flex items-center gap-1 shrink-0 ${className}`}>
        <button
          type="button"
          onClick={handleMinimize}
          className="!h-8 !w-8 !min-h-0 !p-0 rounded-md bg-white hover:bg-slate-100 text-slate-600 hover:text-slate-900 border border-slate-200 inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
          title="Minimize"
          aria-label="Minimize"
        >
          <Minus className="w-3.5 h-3.5" strokeWidth={2.2} />
        </button>

        <button
          type="button"
          onClick={handleToggleMaximize}
          className="!h-8 !w-8 !min-h-0 !p-0 rounded-md bg-white hover:bg-slate-100 text-slate-600 hover:text-slate-900 border border-slate-200 inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
          title={isMaximized ? 'Restore Down' : 'Full Screen'}
          aria-label={isMaximized ? 'Restore Down' : 'Full Screen'}
        >
          {isMaximized ? (
            <Copy className="w-3.5 h-3.5" strokeWidth={2} />
          ) : (
            <Square className="w-3.5 h-3.5" strokeWidth={2} />
          )}
        </button>

        <button
          type="button"
          onClick={() => setConfirmOpen(true)}
          className="!h-8 !w-8 !min-h-0 !p-0 rounded-md bg-white hover:bg-rose-600 text-slate-600 hover:text-white border border-slate-200 hover:border-rose-600 inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
          title="Exit POS"
          aria-label="Exit POS"
        >
          <X className="w-4 h-4" strokeWidth={2.3} />
        </button>
      </div>

      <Dialog
        isOpen={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title="Exit POS?"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-sm text-[var(--pos-text-muted)]">
            Are you sure you want to close the POS application?
          </p>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setConfirmOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={handleConfirmExit}
              autoFocus
            >
              Exit POS
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
};

export default ElectronCloseButton;
