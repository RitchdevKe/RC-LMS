import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatKes } from '../../types';

export function useSalaryPrivacy(scope: string) {
  const [revealed, setRevealed] = useState<string | null>(null);
  useEffect(() => {
    const conceal = () => setRevealed(null);
    conceal();
    document.addEventListener('visibilitychange', conceal);
    window.addEventListener('pagehide', conceal);
    return () => {
      document.removeEventListener('visibilitychange', conceal);
      window.removeEventListener('pagehide', conceal);
    };
  }, [scope]);
  return {visible: revealed === scope, show: (on:boolean) => setRevealed(on ? scope : null)};
}

export function SalaryEye({visible,show}:{visible:boolean;show:(on:boolean)=>void}) {
  const label = visible ? 'Hide net salary' : 'Show net salary';
  return <button type="button" className="staff-eye" aria-label={label} title={label} onClick={()=>show(!visible)}>
    {visible ? <EyeOff size={18}/> : <Eye size={18}/>}
  </button>;
}

export function PrivateSalary({cents}:{cents:number}) {
  const privacy = useSalaryPrivacy(String(cents));
  return <span className="staff-private">
    <span>{privacy.visible ? formatKes(cents) : '••••••'}</span>
    <SalaryEye {...privacy}/>
  </span>;
}
