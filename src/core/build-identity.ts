export interface BuildIdentity {commit:string;digest:string;schema:number}

export function parseBuildIdentity(input:unknown):BuildIdentity|null{
  if(!input||typeof input!=='object')return null;
  const value=input as Record<string,unknown>;
  if(value.dirty===true||typeof value.commit!=='string'||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit)||
      typeof value.digest!=='string'||!/^[a-f0-9]{64}$/.test(value.digest)||
      !Number.isSafeInteger(value.schema)||Number(value.schema)<1)return null;
  return {commit:value.commit,digest:value.digest,schema:Number(value.schema)};
}
