import {createHash} from 'node:crypto';

export const MAX_SLIP_MB=10;

export function bankSlip(input:unknown) {
  if(typeof input!=='string'||input.length>MAX_SLIP_MB*1024*1024*4/3+64)return;
  const match=/^data:(application\/pdf|image\/jpeg|image\/png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(input);
  if(!match)return;
  const data=Buffer.from(match[2],'base64');
  if(data.length<16||data.length>MAX_SLIP_MB*1024*1024||data.toString('base64')!==match[2])return;
  const file=match[1]==='application/pdf' ? {ext:'pdf',header:'255044462d',end:'%%EOF'} :
    match[1]==='image/jpeg' ? {ext:'jpg',header:'ffd8ff',end:'\xff\xd9'} :
      {ext:'png',header:'89504e470d0a1a0a',end:'IEND'};
  if(!data.subarray(0,8).toString('hex').startsWith(file.header)||!data.subarray(-256).includes(Buffer.from(file.end,'latin1')))return;
  return {data,meta:{ext:file.ext,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}};
}
