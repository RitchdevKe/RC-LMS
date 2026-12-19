// The SME web portal is CLIENT. Its borrower may be a company or an
// individual. The internal SME portal code is reserved for Payroll.
type Scope = {portal:string;smeId?:string|null;individualId?:string|null};

export function companyClient(auth:Scope) {
  return auth.portal==='CLIENT' && !!auth.smeId && !auth.individualId;
}

export function clientOwner(auth:Scope) {
  if(companyClient(auth))return {type:'SME' as const,id:auth.smeId!};
  if(auth.portal==='CLIENT' && auth.individualId && !auth.smeId)
    return {type:'INDIVIDUAL' as const,id:auth.individualId};
  throw new Error('Expected one linked client borrower');
}

export function ownsClientRecord(auth:Scope,type:unknown,id:unknown) {
  const owner=clientOwner(auth);
  return owner.type===type && owner.id===id;
}
