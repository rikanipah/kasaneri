import { t } from '../../core/i18n';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Asset } from '../../core/model';
import type { SqlCore } from '../connection';

export class AssetRepository {
  constructor(private readonly sql: SqlCore, private readonly dataDir: string, private readonly trashDir: string) {}

  registerAsset(asset:Asset):void {
    this.sql.query('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?)')
      .run(asset.id,asset.filename,asset.mime,asset.size,asset.relativePath);
  }

  getAsset(id:string):Asset|null {
    return this.sql.query('SELECT id,filename,mime,size,relative_path AS relativePath FROM assets WHERE id=?').get(id) as unknown as Asset|null;
  }

  private assetTrashManifest(){return join(this.trashDir,'assets','manifest.json');}
  private readAssetTrash():Array<Asset&{trashedAt:number;trashName:string}>{
    try{const value=JSON.parse(readFileSync(this.assetTrashManifest(),'utf8'));return Array.isArray(value)?value:[];}catch{return [];}
  }
  private writeAssetTrash(entries:Array<Asset&{trashedAt:number;trashName:string}>){
    const folder=join(this.trashDir,'assets');mkdirSync(folder,{recursive:true});
    const temporary=this.assetTrashManifest()+'.tmp';
    writeFileSync(temporary,JSON.stringify(entries,null,2),'utf8');renameSync(temporary,this.assetTrashManifest());
  }
  private assetFile(relativePath:string){return join(this.dataDir,'assets',relativePath);}
  assetUsage(limit=200){
    const totals=this.sql.query('SELECT count(*) n,COALESCE(SUM(size),0) bytes FROM assets').get()!;
    const unused=this.unusedAssets(limit);
    return {count:Number(totals.n),bytes:Number(totals.bytes),unused:unused.total,unusedBytes:unused.bytes,
      items:unused.items,trashed:this.readAssetTrash().length};
  }
  unusedAssets(limit=200){
    const rows=this.sql.query(`SELECT a.id,a.filename,a.mime,a.size,a.relative_path AS relativePath FROM assets a
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE instr(n.content,'[[asset:'||a.id)>0 OR instr(n.answer,'[[asset:'||a.id)>0
        OR instr(n.content_objects,'"assetId":"'||a.id||'"')>0 OR instr(n.answer_objects,'"assetId":"'||a.id||'"')>0)
      ORDER BY a.size DESC,a.filename LIMIT ?`).all(limit) as unknown as Asset[];
    const totals=this.sql.query(`SELECT count(*) n,COALESCE(SUM(size),0) bytes FROM assets a
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE instr(n.content,'[[asset:'||a.id)>0 OR instr(n.answer,'[[asset:'||a.id)>0
        OR instr(n.content_objects,'"assetId":"'||a.id||'"')>0 OR instr(n.answer_objects,'"assetId":"'||a.id||'"')>0)`).get()!;
    return {total:Number(totals.n),bytes:Number(totals.bytes),items:rows};
  }
  trashUnusedAssets(){
    const {items}=this.unusedAssets(10000),entries=this.readAssetTrash();let moved=0,bytes=0,missing=0;
    for(const asset of items){
      const source=this.assetFile(asset.relativePath);if(!existsSync(source)){missing++;continue;}
      const trashName=asset.id+'-'+basename(asset.relativePath),target=join(this.trashDir,'assets',trashName);
      mkdirSync(join(this.trashDir,'assets'),{recursive:true});
      try{renameSync(source,target);}catch{copyFileSync(source,target);unlinkSync(source);}
      entries.push({...asset,trashedAt:Date.now(),trashName});
      this.sql.query('DELETE FROM assets WHERE id=?').run(asset.id);
      moved++;bytes+=asset.size;
    }
    if(moved)this.writeAssetTrash(entries);
    return {moved,bytes,missing};
  }
  trashedAssets(){return this.readAssetTrash().map(({id,filename,mime,size,trashedAt})=>({id,filename,mime,size,trashedAt}));}
  restoreAsset(id:string){
    const entries=this.readAssetTrash(),index=entries.findIndex(entry=>entry.id===id);
    if(index<0)throw Error(t('回收站里没有这个附件。'));
    const entry=entries[index]!,source=join(this.trashDir,'assets',entry.trashName),target=this.assetFile(entry.relativePath);
    if(!existsSync(source))throw Error(t('回收站里的附件文件已丢失。'));
    mkdirSync(join(this.dataDir,'assets'),{recursive:true});
    try{renameSync(source,target);}catch{copyFileSync(source,target);unlinkSync(source);}
    this.registerAsset({id:entry.id,filename:entry.filename,mime:entry.mime,size:entry.size,relativePath:entry.relativePath});
    entries.splice(index,1);this.writeAssetTrash(entries);
    return true;
  }
  purgeTrashedAsset(id:string){
    const entries=this.readAssetTrash(),index=entries.findIndex(entry=>entry.id===id);
    if(index<0)throw Error(t('回收站里没有这个附件。'));
    const file=join(this.trashDir,'assets',entries[index]!.trashName);
    if(existsSync(file))unlinkSync(file);
    entries.splice(index,1);this.writeAssetTrash(entries);
    return true;
  }
}
