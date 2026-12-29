import React from 'react';

export interface StatusIndicatorProps {
  isOnline: boolean;
  pendingCount?: number;
  onSync?: () => void;
  isSyncing?: boolean;
  className?: string;
}

export const StatusIndicator: React.FC<StatusIndicatorProps> = ({
  isOnline,
  pendingCount = 0,
  onSync,
  isSyncing = false,
  className = '',
}) => {
  return (
    <div className={`inline-flex items-center gap-2.5 text-base font-medium ${className}`}>
      <span className="flex items-center gap-1.5">
        <span
          className={`w-2.5 h-2.5 rounded-full shrink-0 ${
            isOnline ? 'bg-emerald-500' : 'bg-rose-500'
          }`}
        />
        <span className={isOnline ? 'text-emerald-700 font-semibold' : 'text-rose-600 font-semibold'}>
          {isOnline ? 'Online' : 'Offline'}
        </span>
      </span>

      {pendingCount > 0 && (
        <button
          type="button"
          onClick={onSync}
          disabled={isSyncing}
          className="!h-9 !min-h-0 px-3 py-0 rounded-md text-base font-mono font-bold bg-amber-100 text-amber-950 hover:bg-amber-200 border border-amber-400 inline-flex items-center transition-colors cursor-pointer whitespace-nowrap"
          title="Click to synchronize pending transactions"
        >
          {isSyncing ? 'Syncing...' : `${pendingCount} pending`}
        </button>
      )}
    </div>
  );
};
