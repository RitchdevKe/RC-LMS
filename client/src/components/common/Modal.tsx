import React, { useEffect } from 'react';
import { X } from 'lucide-react';

export const Modal: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidthClass?: string;
  children: React.ReactNode;
}> = ({ open, onClose, title, subtitle, maxWidthClass = 'max-w-2xl', children }) => {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/55 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className={`relative w-full ${maxWidthClass} max-h-[90vh] overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-2xl flex flex-col`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="h-1.5 w-full rc-spectrum-bar shrink-0" />
        <div className="flex items-start justify-between border-b border-[#E6E0F0] px-6 py-4 shrink-0">
          <div>
            <h3 className="text-lg font-bold text-[#310264]">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs text-[#5B4D72]">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#5B4D72] hover:bg-[#F6F4FA] hover:text-[#310264]"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="overflow-y-auto p-6">{children}</div>
      </div>
    </div>
  );
};
