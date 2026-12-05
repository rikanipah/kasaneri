export const SYNC_FAILURE_KINDS=[
  'refused',
  'reset',
  'unreachable',
  'dns',
  'timeout',
  'clock',
  'auth',
  'http',
  'content',
  'settings',
  'other',
] as const;

export type SyncFailureKind=typeof SYNC_FAILURE_KINDS[number];

const TIMEOUT_CODES=new Set(['UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','ETIMEDOUT']);

export function failureKind(error:unknown):SyncFailureKind{
  if(!error)return 'other';
  const item=error as {name?:string;message?:string;status?:number;cause?:{code?:string};syncStage?:string};

  if(item.syncStage==='content')return 'content';
  if(item.syncStage==='settings')return 'settings';
  const code=String(item.cause?.code||(error as {code?:string}).code||'');
  const status=Number(item.status);
  if(code==='ECONNREFUSED')return 'refused';
  if(code==='ECONNRESET'||code==='EPIPE'||code==='UND_ERR_SOCKET'||code==='ERR_STREAM_PREMATURE_CLOSE')return 'reset';
  if(code==='EHOSTUNREACH'||code==='ENETUNREACH'||code==='EADDRNOTAVAIL')return 'unreachable';
  if(code==='EAI_AGAIN'||code==='ENOTFOUND')return 'dns';
  if(item.name==='TimeoutError'||TIMEOUT_CODES.has(code)||/timed? ?out/i.test(code))return 'timeout';
  if(status===401)return 'auth';
  if(status===408)return 'clock';
  if(status>0)return 'http';

  if(item.name==='SyncClockError'||/时钟/.test(String(item.message||'')))return 'clock';
  return 'other';
}
