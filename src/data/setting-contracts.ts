import {t} from '../core/i18n';

export interface SettingRead{key:string}
export interface SettingWrite{key:string;value:unknown}
export interface SyncSettingsSave{
  config:{enabled:boolean;startEnabled:boolean;port:number;peers:{name:string;address:string}[]};
  secret:{pass:string};
  name:string;
}
export interface SettingActions{
  settingGet:{input:SettingRead;output:unknown};
  settingSet:{input:SettingWrite;output:void};
  syncSaveSettings:{input:SyncSettingsSave;output:void};
}
export type SettingRequest=<K extends keyof SettingActions>(action:K,payload:SettingActions[K]['input'])=>Promise<SettingActions[K]['output']>;

const MAX_SETTING_LENGTH=65536;

const KEY_PATTERN=/^[A-Za-z0-9:._-]{1,160}$/u;
const MAX_PEERS=50,MAX_NAME=80;

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function text(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
export function readSettingRead(input:unknown):SettingRead{
  const value=record(input),key=value.key;
  if(typeof key!=='string'||!KEY_PATTERN.test(key))invalid();
  return {key};
}
export function readSettingWrite(input:unknown):SettingWrite{
  const value=record(input),key=value.key;
  if(typeof key!=='string'||!KEY_PATTERN.test(key)||value.value===undefined)invalid();
  let serialized:string|undefined;
  try{serialized=JSON.stringify(value.value);}catch{invalid();}
  if(serialized===undefined||serialized.length>MAX_SETTING_LENGTH)invalid();
  return {key,value:value.value};
}
export function readSyncSettingsSave(input:unknown):SyncSettingsSave{
  const value=record(input),config=record(value.config),secret=record(value.secret);
  const {enabled,startEnabled,port,peers}=config;
  if(typeof enabled!=='boolean'||typeof startEnabled!=='boolean')invalid();
  if(typeof port!=='number'||!Number.isSafeInteger(port)||port<1024||port>65535)invalid();
  if(!Array.isArray(peers)||peers.length>MAX_PEERS)invalid();
  const normalized=peers.map(item=>{
    const peer=record(item),address=text(peer.address);
    if(peer.name!==undefined&&typeof peer.name!=='string')invalid();
    return {address,name:peer.name??address};
  });
  const pass=secret.pass;

  if(typeof pass!=='string')invalid();
  const name=text(value.name);
  if(name.length>MAX_NAME)invalid();
  return {config:{enabled,startEnabled,port,peers:normalized},secret:{pass},name};
}
