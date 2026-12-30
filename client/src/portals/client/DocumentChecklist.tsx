import React from 'react';
import { AlertTriangle, CheckCircle2, Circle, Clock, Upload } from 'lucide-react';
import { Badge } from '../../components/common/Badge';

export type ChecklistItem = {
  key: string; label: string; category: string; required: boolean; state: 'VERIFIED' | 'UPLOADED' | 'REPLACE' | 'MISSING';
  fileName: string | null; uploadedAt: string | null; source: 'ASSESSMENT' | 'DOCUMENTS' | null; note: string | null;
};
export type ChecklistPillar = {
  key: string; label: string; maxPoints: number; rule: 'ANY' | 'ALL'; done: boolean; items: ChecklistItem[];
};

export const isOnFile = (item: ChecklistItem) => item.state === 'VERIFIED' || item.state === 'UPLOADED';

/** The papers still to upload. Where one of several is enough, that counts as a single paper. */
export function stillNeeded(pillar: ChecklistPillar): Array<{ label: string; category: string }> {
  if (pillar.done) return [];
  if (pillar.rule === 'ANY') return [{ label: pillar.label, category: pillar.items[0].category }];
  return pillar.items.filter((i) => i.required && !isOnFile(i)).map((i) => ({ label: i.label, category: i.category }));
}

export function pillarCount(pillar: ChecklistPillar): string {
  if (pillar.rule === 'ANY') return pillar.done ? 'Uploaded' : 'Needed';
  const required = pillar.items.filter((i) => i.required);
  return `${required.filter(isOnFile).length} of ${required.length} uploaded`;
}

const ICONS = {
  VERIFIED: <CheckCircle2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />,
  UPLOADED: <Clock aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[#0149C5]" />,
  REPLACE: <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />,
  MISSING: <Circle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />,
};

export function DocumentChecklist({ pillars, disabled, onUpload }: {
  pillars: ChecklistPillar[]; disabled: boolean; onUpload: (category: string, label: string) => void;
}) {
  const needed = pillars.flatMap(stillNeeded);
  return (
    <section aria-label="Documents checklist" className="space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs shadow-sm">
      <div>
        <h2 className="font-display text-base font-extrabold text-[#162E6E]">Your documents: uploaded and remaining</h2>
        <p className="mt-1 text-[#4A5878]">
          {needed.length
            ? <><strong className="text-[#162E6E]">Still needed ({needed.length}):</strong> {needed.map((n) => n.label).join(', ')}.</>
            : 'You have uploaded everything we need for the assessment.'}
        </p>
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {pillars.map((pillar) => (
          <div key={pillar.key} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-bold text-[#162E6E]">{pillar.label}</h3>
              <Badge tone={pillar.done ? 'green' : 'gold'}>{pillarCount(pillar)}</Badge>
            </div>
            <p className="mt-0.5 text-[11px] text-[#4A5878]">
              Up to {pillar.maxPoints} points{pillar.rule === 'ANY' ? ' · any one of these is enough' : ''}
            </p>
            <ul className="mt-2 divide-y divide-[#DCE4F2]">
              {pillar.items.map((item) => {
                const ok = isOnFile(item);
                const optional = !item.required || (pillar.rule === 'ANY' && pillar.done);
                return (
                  <li key={item.key} className="flex items-start gap-2 py-2">
                    {ICONS[item.state]}
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-[#0F1B3D]">{item.label}</p>
                      <p className="break-words text-[11px] text-[#4A5878]">
                        {item.state === 'VERIFIED' && 'Checked by MKASH'}
                        {item.state === 'UPLOADED' && 'Uploaded'}
                        {item.state === 'REPLACE' && <strong className="text-amber-800">Upload again</strong>}
                        {item.state === 'MISSING' && (optional ? 'Optional' : <strong className="text-amber-800">Not uploaded yet</strong>)}
                        {ok && item.fileName && <> · {item.fileName}{item.uploadedAt ? ' · ' + item.uploadedAt.slice(0, 10) : ''}{item.source === 'DOCUMENTS' ? ' · from Documents' : ''}</>}
                        {item.note && <> · {item.note}</>}
                      </p>
                    </div>
                    {!ok && (
                      <button type="button" disabled={disabled} aria-label={'Upload ' + item.label}
                        onClick={() => onUpload(item.category, item.label)}
                        className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-[#0149C5]/30 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#0149C5] hover:bg-blue-50 disabled:opacity-50">
                        <Upload className="h-3 w-3" /> Upload
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
