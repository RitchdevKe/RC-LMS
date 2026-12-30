import { EmployerCreditLimits } from './EmployerCreditLimits';
import { Wallet, ArrowLeft, ClipboardCheck, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import type { AuthUser } from '../../types';
import { SmeWorkforceModule } from '../sme/SmeWorkforceModule';

interface Props {
  employer: { id: string; trading_name: string };
  user: AuthUser;
  initialReview?: {period:string;revision:number;late:boolean};
  startUpload?: boolean;
  close: () => void;
  reload: () => void;
  notify: (message: string) => void;
  error: (message: string) => void;
}

export function EmployerWorkforce({ employer, user, initialReview, startUpload, close, reload, notify, error }: Props) {
  const [section, setSection] = useState(initialReview || startUpload ? 'sme:roster-upload' : 'sme:roster');
  const [review, setReview] = useState(initialReview);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    const main=heading.current?.closest('main');
    if(main)main.scrollTop=0;
    heading.current?.focus({preventScroll:true});
  },[]);
  const tabs=[
    {id:'sme:roster',label:'Roster',Icon:Users},
    {id:'sme:roster-upload',label:'Monthly roll call',Icon:ClipboardCheck},
    {id:'limits',label:'Credit Limits',Icon:Wallet},
  ];
  // Roster history is a view of the roster.
  const current=section==='sme:roster-history'?'sme:roster':section;
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<React.ComponentProps<typeof SmeWorkforceModule>['data']>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState('');
  useVisibleRefresh(() => setRevision(n=>n+1));
  useEffect(() => {
    const controller = new AbortController();
    setRefreshing(!data);
    setFailure('');
    apiFetch('/sme/overview?smeId='+encodeURIComponent(employer.id), { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(err => { if (!controller.signal.aborted) setFailure(err.message); })
      .finally(() => { if (!controller.signal.aborted) setRefreshing(false); });
    return () => controller.abort();
  }, [employer.id, revision]);
  return <section aria-label="Employer workforce" className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-[#B7C8EB] bg-white px-4 py-2 text-sm font-semibold text-[#052A95] shadow-sm hover:bg-[#EFF4FF]" onClick={close}>
        <ArrowLeft size={17} aria-hidden="true"/>Back to employers
      </button>
      <h2 ref={heading} tabIndex={-1} className="min-w-0 break-words text-lg font-bold text-[#162E6E] outline-none">{employer.trading_name} · Workforce</h2>
    </div>
    <nav aria-label="Workforce features" className="flex flex-wrap gap-2.5">
      {tabs.map(({id,label,Icon})=>
        <button key={id} type="button" aria-pressed={current===id}
          className={`inline-flex min-h-11 grow items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold shadow-sm transition-colors sm:grow-0 ${current===id?'rc-btn-primary border-transparent':'border-[#B7C8EB] bg-white text-[#052A95] hover:bg-[#EFF4FF]'}`}
          onClick={() => { if(section!==id){setReview(undefined);setSection(id);} }}>
          <Icon size={17} aria-hidden="true"/>{label}
        </button>)}
    </nav>
    {section==='limits'?<EmployerCreditLimits employerId={employer.id} changed={reload}/> : failure ? <p role="alert">{failure} <button onClick={() => setRevision(n=>n+1)}>Retry</button></p> :
      data ? <fieldset disabled={refreshing} aria-busy={refreshing} className="min-w-0 border-0 p-0"><SmeWorkforceModule activeNav={section} data={data} user={user} employerScope={employer.id} initialReview={review} startUpload={startUpload}
        onNavigate={setSection} onReload={() => {setRevision(n=>n+1); reload();}} onNotify={notify} onError={error}/></fieldset> :
        <p>Loading workforce…</p>}
  </section>;
}
