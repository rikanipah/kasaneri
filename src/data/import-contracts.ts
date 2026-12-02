import {t} from '../core/i18n';
import type {Asset} from '../core/model';
import type {AnkiImportReport} from './import-anki';

export interface ImportAssetInput{path:string}
export interface ImportAnkiExportInput{bundle:string;media:string}
export interface ImportActions{
  importAsset:{input:ImportAssetInput;output:Asset};
  importAnkiExport:{input:ImportAnkiExportInput;output:AnkiImportReport};
}
export type ImportRequest=<K extends keyof ImportActions>(
  action:K,payload:ImportActions[K]['input'])=>Promise<ImportActions[K]['output']>;

const MAX_PATH_LENGTH=4096;

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function filePath(value:unknown):string{
  if(typeof value!=='string'||!value.trim()||value.length>MAX_PATH_LENGTH||value.includes('\0'))invalid();
  return value;
}

export function readImportAsset(input:unknown):ImportAssetInput{
  const value=record(input);
  return {path:filePath(value.path)};
}
export function readImportAnkiExport(input:unknown):ImportAnkiExportInput{
  const value=record(input);
  return {bundle:filePath(value.bundle),media:filePath(value.media)};
}
