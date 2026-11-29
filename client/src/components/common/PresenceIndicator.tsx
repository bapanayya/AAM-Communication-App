import React from 'react';
import { PresenceStatus } from '../../types';

interface PresenceIndicatorProps {
  status?: PresenceStatus;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showText?: boolean;
  className?: string;
}

export const PresenceIndicator: React.FC<PresenceIndicatorProps> = ({
  status = 'offline',
  size = 'sm',
  showText = false,
  className = '',
}) => {
  const sizeClasses = {
    xs: 'w-2 h-2',
    sm: 'w-2.5 h-2.5',
    md: 'w-3 h-3',
    lg: 'w-3.5 h-3.5',
  }[size];

  // 🟢 Green Ball: Online & on the app
  if (status === 'app_online') {
    return (
      <div className={`inline-flex items-center space-x-1.5 ${className}`} title="Online & on AAM app">
        <span className="relative flex items-center justify-center">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
          <span
            className={`${sizeClasses} rounded-full bg-emerald-500 ring-2 ring-slate-900 shadow-[0_0_8px_rgba(16,185,129,0.9)]`}
          />
        </span>
        {showText && <span className="text-[11px] text-emerald-400 font-medium">Online (In App)</span>}
      </div>
    );
  }

  // 🟠 Orange Ball: Active internet connection, but not on the app
  if (status === 'device_connected') {
    return (
      <div
        className={`inline-flex items-center space-x-1.5 ${className}`}
        title="Active internet connection (Away from app)"
      >
        <span className="relative flex items-center justify-center">
          <span
            className={`${sizeClasses} rounded-full bg-amber-500 ring-2 ring-slate-900 shadow-[0_0_8px_rgba(245,158,11,0.9)]`}
          />
        </span>
        {showText && <span className="text-[11px] text-amber-400 font-medium">Internet Active (Away)</span>}
      </div>
    );
  }

  // 🔴 Red Ball: Offline
  return (
    <div className={`inline-flex items-center space-x-1.5 ${className}`} title="Offline">
      <span className="relative flex items-center justify-center">
        <span
          className={`${sizeClasses} rounded-full bg-rose-500 ring-2 ring-slate-900 shadow-[0_0_8px_rgba(244,63,94,0.7)]`}
        />
      </span>
      {showText && <span className="text-[11px] text-slate-400 font-medium">Offline</span>}
    </div>
  );
};
