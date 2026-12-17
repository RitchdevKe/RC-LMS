import { useEffect, useState } from 'react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import type { AuthUser } from '../../types';
import { SmeWorkforceModule } from '../sme/SmeWorkforceModule';

interface Props {
  employer: { id: string; trading_name: string };
  user: AuthUser;
  close: () => void;
  reload: () => void;
  notify: (message: string) => void;
  error: (message: string) => void;
}

export function EmployerWorkforce({ employer, user, close, reload, notify, error }: Props) {
  const [section, setSection] = useState('sme:roster');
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
    <button type="button" className="rc-btn-soft" onClick={close}>Back to employers</button>
    <h2 className="text-lg font-bold">{employer.trading_name} · Workforce</h2>
    <div className="flex flex-wrap gap-3">{[['sme:roster','Roster'],['sme:roster-upload','Monthly roll call'],['sme:roster-history','Snapshots']].map(([id,label]) =>
      <button key={id} type="button" aria-pressed={section===id} className={section===id?'rc-btn-primary':'rc-btn-soft'} onClick={() => setSection(id)}>{label}</button>)}</div>
    {failure ? <p role="alert">{failure} <button onClick={() => setRevision(n=>n+1)}>Retry</button></p> :
      data ? <fieldset disabled={refreshing} aria-busy={refreshing} className="min-w-0 border-0 p-0"><SmeWorkforceModule activeNav={section} data={data} user={user} employerScope={employer.id}
        onNavigate={setSection} onReload={() => {setRevision(n=>n+1); reload();}} onNotify={notify} onError={error}/></fieldset> :
        <p>Loading workforce…</p>}
  </section>;
}
