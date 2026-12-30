import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FileText, Printer } from 'lucide-react';
import { apiFetch } from '../api/client';
import { Modal } from './common/Modal';
import { InstalmentTable, PlanSummary } from './InstalmentPlan';
import { barcode, statementModel, type StatementModel } from './statement/model';

const label = 'text-[11px] font-bold uppercase tracking-wide';
const card = 'rounded-xl border';

function Barcode({ text }: { text: string }) {
  const { bars, width } = barcode(text);
  return (
    <svg viewBox={`0 0 ${width} 40`} preserveAspectRatio="none" className="h-10 w-full max-w-[190px]" role="img" aria-label={'Barcode for ' + text} shapeRendering="crispEdges">
      {bars.map(([x, w]) => <rect key={x} x={x} y={0} width={w} height={40} fill="#0D172C" />)}
    </svg>
  );
}

export function StatementSheet({ m, children }: { m: StatementModel; children?: React.ReactNode }) {
  const tone = { good: 'text-[#126430]', bad: 'text-[#B11616]', plain: 'text-[#052585]' }[m.status.tone];
  const due = m.owing ? 'text-[#B11616]' : 'text-[#126430]';
  const mint = 'border-[#A9E0B2] bg-[#F3FDF4] text-[#126430]';
  const tiles = ['border-[#D5DFF2] bg-white text-[#142448]', 'border-[#BED2FA] bg-[#F1F6FF] text-[#052585]', mint, m.owing ? 'border-[#F8C6BE] bg-[#FFF5F6] text-[#B11616]' : mint];
  const soft = card + ' min-w-0 break-words border-[#D5DFF2] bg-[#F7F9FE] p-4';
  const cell = 'px-3 py-2.5', num = cell + ' whitespace-nowrap text-right tabular-nums';
  return (
    <article aria-label={'Loan statement ' + m.reference} className="overflow-hidden rounded-xl border border-[#D5DFF2] bg-white text-sm text-[#142448]">
      <header className="flex flex-wrap items-center justify-between gap-5 border-b-4 border-[#1F9D45] bg-gradient-to-r from-[#162E6E] to-[#0149C5] p-5 text-white sm:p-7">
        <div className="flex min-w-0 flex-wrap items-center gap-4">
          <img src={m.company.logo} alt="" className={'max-h-20 w-36 object-contain ' + (m.company.logo?.startsWith('data:') ? 'rounded-xl bg-white p-2' : '')} />
          <div className="min-w-0 break-words text-xs text-[#E1EBFF]">
            <strong className="block text-lg leading-tight text-[#7BE495]">{m.company.name}</strong>
            {m.company.lines.map((l) => <p key={l}>{l}</p>)}
          </div>
        </div>
        <div className="text-xs sm:text-right">
          <p className="font-bold uppercase tracking-widest text-[#B3F0BD]">{m.product}</p>
          <h2 className="text-xl font-extrabold tracking-wide text-white">{m.combined ? 'ADVANCE STATEMENT' : 'LOAN STATEMENT'}</h2>
          <p className="text-[#E1EBFF]">As at <b>{m.asOf}</b></p>
          <span className={'mt-2 inline-block rounded-full bg-white px-3 py-1 font-extrabold ' + tone}>{m.status.text}</span>
        </div>
      </header>
      <div className="space-y-3 p-4 sm:p-7">
        <div className="grid gap-3 sm:grid-cols-2">
          <section className={soft}>
            <h3 className={label + ' text-[#4B5B7C]'}>Prepared for</h3>
            <p className="mt-1 text-lg font-extrabold">{m.owner}</p>
            {m.ownerLines.map((l) => <p key={l} className="text-[#4B5B7C]">{l}</p>)}
          </section>
          <section className={soft}>
            <h3 className={label + ' text-[#4B5B7C]'}>Statement details</h3>
            <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5">
              {m.details.map(([k, v]) => <div key={k} className="contents"><dt className="text-[#4B5B7C]">{k}</dt><dd className="break-words font-semibold">{v}</dd></div>)}
            </dl>
          </section>
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {m.tiles.map(([k, v], i) => (
            <div key={k} className={card + ' min-w-0 p-3.5 ' + tiles[i]}>
              <p className={label + (i ? '' : ' text-[#4B5B7C]')}>{k}</p>
              <p className="mt-1 break-words text-lg font-extrabold tabular-nums">{v}</p>
            </div>
          ))}
        </div>
        {m.bars.map((b) => (
          <section key={b.title} className={card + ' border-[#D5DFF2] p-4'}>
            <div className="flex flex-wrap justify-between gap-x-3"><h3 className={label + ' text-[#4B5B7C]'}>{b.title}</h3><span className="text-[#4B5B7C]">{b.right}</span></div>
            <div className="my-2 h-2.5 overflow-hidden rounded-full bg-[#E6ECF7]" role="progressbar" aria-label={b.title} aria-valuenow={b.pct} aria-valuemin={0} aria-valuemax={100}>
              <div className={'h-full rounded-full ' + (b.good ? 'bg-[#469457]' : 'bg-[#F8860C]')} style={{ width: b.pct + '%' }} />
            </div>
            <div className="flex flex-wrap justify-between gap-x-3"><b>{b.left}</b><span className={b.good && m.owing ? 'text-[#B11616]' : 'text-[#4B5B7C]'}>{b.note}</span></div>
          </section>
        ))}
        {children ?? <>
        {/* Phones get rows instead of a wide table, so no amount hides behind a sideways scroll. */}
        <div className={card + ' overflow-hidden border-[#D5DFF2] sm:hidden'}>
          {!m.months.length && <p className="p-5 text-center text-[#4B5B7C]">No posted activity on this loan yet.</p>}
          {m.months.map((g) => (
            <section key={g.name}>
              <h3 className={'bg-[#EEF4FE] px-4 py-2 text-[#052585] ' + label}>{g.name}</h3>
              {g.lines.map((l, i) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-t border-[#E8EEF9] px-4 py-3">
                  <p className="break-words font-semibold">{l.text}</p>
                  <p className={'text-right font-bold tabular-nums ' + (l.credit ? 'text-[#126430]' : '')}>{l.credit || l.debit}</p>
                  <p className="break-words text-xs text-[#4B5B7C]">{l.date} · {l.ref}</p>
                  <p className="text-right text-xs tabular-nums text-[#4B5B7C]">Balance {l.balance}</p>
                </div>
              ))}
            </section>
          ))}
          {m.totals.map(([k, v], i) => <p key={k} className="flex flex-nowrap justify-between gap-3 border-t border-[#E8EEF9] bg-[#F7F9FE] px-4 py-2.5 font-bold"><span>{k}</span><span className={'shrink-0 whitespace-nowrap tabular-nums ' + (i ? 'text-[#126430]' : '')}>{v}</span></p>)}
          <p className={'flex flex-nowrap items-center justify-between gap-3 border-t border-[#D5DFF2] px-4 py-4 text-base font-extrabold ' + due + (m.owing ? ' bg-[#FFF1F3]' : ' bg-[#EAFAEC]')}><span className="uppercase">{m.result[0]}</span><span className="shrink-0 whitespace-nowrap tabular-nums">{m.result[1]}</span></p>
        </div>
        <div className={card + ' hidden overflow-x-auto border-[#D5DFF2] sm:block'}>
          <table className="w-full min-w-[620px] text-left">
            <thead className="bg-[#F7F9FE] text-[#4B5B7C]">
              <tr>{['Date', 'Description', 'Reference', 'Charged', 'Paid', 'Balance'].map((h, i) => <th key={h} scope="col" className={cell + ' ' + label + (i > 2 ? ' text-right' : '')}>{h}</th>)}</tr>
            </thead>
            {m.months.map((g) => (
              <tbody key={g.name} className="border-t border-[#D5DFF2]">
                <tr><th scope="rowgroup" colSpan={6} className={cell + ' bg-[#EEF4FE] text-left text-[#052585] ' + label}>{g.name}</th></tr>
                {g.lines.map((l, i) => (
                  <tr key={i} className="border-t border-[#E8EEF9] align-top">
                    <td className={cell + ' whitespace-nowrap'}>{l.date}</td>
                    <td className={cell + ' break-words'}>{l.text}</td>
                    <td className={cell + ' break-words text-[#4B5B7C]'}>{l.ref}</td>
                    <td className={num}>{l.debit}</td>
                    <td className={num + ' text-[#126430]'}>{l.credit}</td>
                    <td className={num + ' font-bold'}>{l.balance}</td>
                  </tr>
                ))}
                {g.closing && <tr className="border-t border-[#E8EEF9]"><td colSpan={5} className={cell + ' font-semibold italic text-[#4B5B7C]'}>Closing balance · {g.name}</td><td className={num + ' font-bold'}>{g.closing}</td></tr>}
              </tbody>
            ))}
            <tbody className="border-t border-[#D5DFF2]">
              {!m.months.length && <tr><td colSpan={6} className="p-6 text-center text-[#4B5B7C]">No posted activity on this loan yet.</td></tr>}
              {m.totals.map(([k, v], i) => <tr key={k} className="border-t border-[#E8EEF9] bg-[#F7F9FE] font-bold"><td colSpan={5} className={cell}>{k}</td><td className={num + (i ? ' text-[#126430]' : '')}>{v}</td></tr>)}
              <tr className={'border-t border-[#D5DFF2] font-extrabold ' + due + (m.owing ? ' bg-[#FFF1F3]' : ' bg-[#EAFAEC]')}>
                <td colSpan={4} className="px-3 py-4 text-base uppercase">{m.result[0]}</td>
                <td colSpan={2} className="whitespace-nowrap px-3 py-4 text-right text-lg tabular-nums">{m.result[1]}</td>
              </tr>
            </tbody>
          </table>
        </div>
        </>}
        {m.plan && <section className="space-y-3"><h3 className={label + ' text-[#052585]'}>Monthly instalments</h3><PlanSummary plan={m.plan} /><InstalmentTable rows={m.plan.rows} /></section>}
        {m.uses.map((u) => <p key={u} className="text-xs text-[#4B5B7C]">{u}</p>)}
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_230px]">
          <section className={soft}>
            <h3 className={label + ' text-[#4B5B7C]'}>{m.owing ? 'How to pay' : 'Account status'}</h3>
            <p className={'mt-1 text-base font-extrabold ' + (m.owing ? 'text-[#052585]' : 'text-[#126430]')}>{m.how.lead}</p>
            <p>{m.how.text}</p>
            {m.company.contact && <p className="mt-2 text-xs text-[#4B5B7C]">Questions? {m.company.contact}</p>}
          </section>
          <section className={card + ' flex min-w-0 flex-col items-center justify-center gap-1.5 border-[#D5DFF2] p-4 text-center'}>
            <h3 className={label + ' text-[#4B5B7C]'}>Statement reference</h3>
            <Barcode text={m.reference} />
            <p className="font-mono text-[11px] text-[#4B5B7C]">{m.reference}</p>
          </section>
        </div>
        <footer className="border-t border-[#D5DFF2] pt-3 text-center text-xs text-[#4B5B7C]">
          <p>Generated on {m.asOf}. Computer generated, no signature required.</p>
          {m.company.legal && <p>{m.company.legal}</p>}
        </footer>
      </div>
    </article>
  );
}

/** The statement with its Download and Print buttons. Printing uses the same PDF, so paper and file are identical. */
export function LoanStatement({ data, onClose }: { data: any; onClose?: () => void }) {
  const m = useMemo(() => (data ? statementModel(data) : null), [data]);
  if (!m) return null;
  return <div className="min-w-0">
    <StatementSheet m={m}/>
    <StatementActions m={m} onClose={onClose}/>
  </div>;
}

export function StatementActions({m,onClose}:{m:StatementModel;onClose?:()=>void}) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('');

  async function output(kind: 'save' | 'print') {
    if (busy) return;
    setBusy(kind);
    setError('');
    try {
      const doc = await (await import('./statement/pdf')).statementPdf(m!);
      // Phones cannot print a PDF from inside a page, so they get the file, which they can open and print.
      if (kind === 'save' || !navigator.pdfViewerEnabled || matchMedia('(pointer: coarse)').matches) return void doc.save(m!.file + '.pdf');
      document.querySelectorAll('iframe[title="Statement to print"]').forEach((f) => f.remove());
      const url = URL.createObjectURL(doc.output('blob')), frame = document.createElement('iframe');
      frame.title = 'Statement to print';
      frame.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0';
      frame.onload = () => { setTimeout(() => { frame.contentWindow?.focus(); frame.contentWindow?.print(); }, 250); };
      frame.src = url;
      document.body.appendChild(frame);
      setTimeout(() => { frame.remove(); URL.revokeObjectURL(url); }, 10 * 60_000);
    } catch {
      setError('The PDF could not be created. Try again.');
    } finally {
      setBusy('');
    }
  }

  const button = 'min-h-11 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-xl px-2 text-sm font-bold disabled:opacity-50 sm:flex-none sm:px-4 ';
  const quiet = 'border border-[#D5DFF2] bg-white text-[#052585] hover:bg-[#F1F6FF] ' + button;
  return (
      <div className={'flex flex-wrap items-center justify-end gap-2 bg-white py-3 ' + (onClose ? 'sticky -bottom-6 z-10 -mx-6 -mb-6 mt-4 border-t border-[#D5DFF2] px-6' : '')}>
        {error && <p role="alert" className="mr-auto text-sm text-red-800">{error}</p>}
        {onClose && <button type="button" onClick={onClose} className={'hidden sm:inline-flex ' + quiet}>Close</button>}
        <button type="button" disabled={!!busy} onClick={() => output('save')} className={'inline-flex ' + quiet}><Download size={16} />{busy === 'save' ? 'Preparing…' : 'Download PDF'}</button>
        <button type="button" disabled={!!busy} onClick={() => output('print')} className={'rc-btn-primary inline-flex ' + button}><Printer size={16} />{busy === 'print' ? 'Preparing…' : <span>Print<span className="hidden sm:inline"> statement</span></span>}</button>
      </div>
  );
}

export function StatementButton({ id, advance = false, account }: { id: string; advance?: boolean; account?: string }) {
  const [data, show] = useState<any>(), [busy, wait] = useState(false), [error, fail] = useState('');
  async function load() {
    wait(true);
    fail('');
    try {
      const result = await apiFetch<{ statement: any }>((advance ? '/employee/advances/' : '/credit/facilities/') + encodeURIComponent(id) + '/statement');
      if (!result.statement) throw Error('This loan account is unavailable.');
      show(result.statement);
    } catch (e: any) { fail(e.message); } finally { wait(false); }
  }
  const close = () => show(undefined);
  return (
    <>
      <button type="button" className="inline-flex min-h-10 max-w-full flex-wrap items-center gap-1 rounded-lg border border-[#CED9EF] bg-white px-3 py-2 text-xs font-semibold text-[#052585]" disabled={busy} onClick={load}>
        <FileText size={15} />{busy ? 'Opening…' : 'Statement'}{account && ' · ' + account}
      </button>
      {error && <span role="alert" className="text-xs text-red-800">{error}</span>}
      {/* Drawn on the page itself, so a portal's own header can never cover the close button. */}
      {data && createPortal(<Modal open title={'Loan statement · ' + data.account} onClose={close} maxWidthClass="max-w-4xl"><LoanStatement data={data} onClose={close} /></Modal>, document.body)}
    </>
  );
}
