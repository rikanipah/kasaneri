import { t } from '../core/i18n';
import type {ChildrenPage,DirectoryBranch,TreeNode} from '../core/model';
import {Repository,metadataColumns,nodeColumns} from '../data/database';
export type DirectoryType='topic'|'material'|'cloze';
export class DirectoryProjection {
  private key='';
  constructor(private repository:Repository){}
  invalidate(){this.key='';try{this.repository.db.exec('DROP TABLE IF EXISTS directory_projection');}catch{}}
  private prepare(input:unknown):boolean {
    if(!Array.isArray(input))return false;
    const types=[...new Set(input)];if(types.some(type=>!['topic','material','cloze'].includes(type)))throw Error(t('目录筛选无效。'));
    if(types.length===3)return false;

    const key=types.sort().join(',')||'none';if(this.key===key)return true;
    const db=this.repository;

    db.db.exec(`CREATE TEMP TABLE IF NOT EXISTS directory_projection(filter_key TEXT NOT NULL,id TEXT NOT NULL,parent_id TEXT,position INTEGER NOT NULL,PRIMARY KEY(filter_key,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS directory_projection_parent ON directory_projection(filter_key,parent_id,position,id);`);
    if(db.query('SELECT 1 FROM directory_projection WHERE filter_key=? LIMIT 1').get(key)){this.key=key;return true;}
    db.transaction(()=>{

      const skeleton=db.query(`SELECT
        (SELECT json_group_array(json_array(id,parent_id,position)) FROM nodes INDEXED BY nodes_parent_order WHERE deleted_at IS NULL) AS hierarchy,
        (SELECT json_group_array(json_array(id,folder_id,kind)) FROM nodes INDEXED BY nodes_folder WHERE deleted_at IS NULL) AS kinds`).get()!;
      type Node={parentId:string|null;folderId:string|null;position:number;visible:boolean};
      const visible=new Set<string>(['folder',...types]);
      const nodes=new Map<string,Node>();
      const kinds=JSON.parse(skeleton.kinds as string) as [string,string|null,string][];
      for(const [id,folderId,kind] of kinds)nodes.set(id,{parentId:null,folderId,position:0,visible:visible.has(kind)});
      const hierarchy=JSON.parse(skeleton.hierarchy as string) as [string,string|null,number][];
      for(const [id,parentId,position] of hierarchy){
        const node=nodes.get(id)!;
        node.parentId=parentId;
        node.position=position;
      }
      const hiddenParents=new Map<string,string|null>();
      const chain:string[]=[];
      const batchSize=128;
      const batch:(string|number|null)[]=[];
      const insert=db.query('INSERT INTO directory_projection VALUES(?,?,?,?)');

      const insertBatch=db.query('INSERT INTO directory_projection VALUES'+Array(batchSize).fill('(?,?,?,?)').join(','));

      for(const [id,node] of nodes){
        if(!node.visible)continue;
        let ancestorId=node.parentId;
        if(ancestorId!==null){
          while(ancestorId!==null){
            const ancestor=nodes.get(ancestorId);
            if(!ancestor){ancestorId=null;break;}
            if(ancestor.visible)break;
            const cached=hiddenParents.get(ancestorId);
            if(cached!==undefined){ancestorId=cached;break;}

            hiddenParents.set(ancestorId,null);
            chain.push(ancestorId);
            ancestorId=ancestor.parentId;
          }
          if(ancestorId!==null)for(const hiddenId of chain)hiddenParents.set(hiddenId,ancestorId);
          chain.length=0;
        }
        const parentId=node.parentId===null?null:ancestorId===null||ancestorId===id?node.folderId:ancestorId;
        batch.push(key,id,parentId,node.position);
        if(batch.length===batchSize*4){
          insertBatch.run(...batch);
          batch.length=0;
        }
      }
      for(let i=0;i<batch.length;i+=4)insert.run(batch[i],batch[i+1],batch[i+2],batch[i+3]);
    });
    this.key=key;return true;
  }
  children(input:{parentId?:string|null;cursor?:ChildrenPage['cursor'];limit?:number;types?:DirectoryType[]}={}):ChildrenPage {
    if(!this.prepare(input.types))return this.repository.children(input);
    const limit=Math.max(1,Math.min(250,input.limit||150)),cursor=input.cursor,args:any[]=[this.key,input.parentId||null];
    const predicate=cursor?'AND(v.position>? OR(v.position=? AND v.id>?))':'';
    if(cursor)args.push(cursor.position,cursor.position,cursor.id);args.push(limit+1);
    const rows=this.repository.query(`SELECT ${metadataColumns},EXISTS(SELECT 1 FROM directory_projection child WHERE child.filter_key=v.filter_key AND child.parent_id=n.id) AS projectedChildren
      FROM directory_projection v JOIN nodes n ON n.id=v.id WHERE v.filter_key=? AND v.parent_id IS ? ${predicate} ORDER BY v.position,v.id LIMIT ?`).all(...args);
    const items=rows.slice(0,limit).map(row=>{const {projectedChildren,...node}=row;return {...node,hasChildren:!!projectedChildren};}) as unknown as TreeNode[];
    const last=items.at(-1);return {items,cursor:rows.length>limit&&last?{position:last.position,id:last.id}:null};
  }
  branches(types?:DirectoryType[]):DirectoryBranch[] {
    const db=this.repository.db;
    const limit=256*1024*1024;

    const filtered=Array.isArray(types)&&new Set(types).size<3;
    const mmapSize=filtered&&process.platform==='win32'?Number(this.repository.query('PRAGMA mmap_size').get()?.mmap_size??limit):limit;
    if(mmapSize<limit)db.exec(`PRAGMA mmap_size=${limit}`);
    let rows;
    try{
      const projected=this.prepare(types);
      const source=projected?'directory_projection v JOIN nodes n ON n.id=v.id':'nodes n';
      const parent=projected?'v.parent_id':'n.parent_id';
      const position=projected?'v.position':'n.position';
      rows=this.repository.query(`SELECT ${nodeColumns},${parent} AS visibleParentId
        FROM ${source} WHERE ${projected?'v.filter_key=? AND ':''}n.deleted_at IS NULL ORDER BY ${parent},${position},n.id`).all(...(projected?[this.key]:[]));
    }finally{
      if(mmapSize<limit)db.exec(`PRAGMA mmap_size=${mmapSize}`);
    }
    const groups=new Map<string|null,TreeNode[]>();
    for(const {visibleParentId,...row} of rows){
      const parentId=typeof visibleParentId==='string'?visibleParentId:null;
      let items=groups.get(parentId);
      if(!items)groups.set(parentId,items=[]);
      items.push(row as unknown as TreeNode);
    }
    for(const items of groups.values()){
      for(const node of items)node.hasChildren=groups.has(node.id);
    }
    return [...groups].map(([parentId,items])=>({parentId,items}));
  }

  removalRoots(ids:string[]):{selected:number;roots:TreeNode[]} {
    const rows=this.repository.query(`WITH RECURSIVE selected(id,parent_id) AS (
      SELECT id,parent_id FROM nodes WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
    ), ancestors(origin,id) AS (
      SELECT id,parent_id FROM selected WHERE parent_id IS NOT NULL
      UNION
      SELECT a.origin,n.parent_id FROM ancestors a JOIN nodes n ON n.id=a.id
      WHERE n.parent_id IS NOT NULL AND a.id NOT IN (SELECT id FROM selected)
    ), covered(origin) AS (
      SELECT DISTINCT a.origin FROM ancestors a JOIN selected s ON s.id=a.id WHERE a.origin<>a.id
    )
    SELECT ${metadataColumns},c.origin IS NULL AS isRoot FROM selected s JOIN nodes n ON n.id=s.id
    LEFT JOIN covered c ON c.origin=s.id ORDER BY n.position,n.id`).all(JSON.stringify(ids)) as unknown as Array<TreeNode&{isRoot:number}>;
    return {selected:rows.length,roots:rows.flatMap(({isRoot,...node})=>isRoot?[node]:[])};
  }

  path(id:string,types?:DirectoryType[]):TreeNode[] {
    if(!this.prepare(types))return this.repository.path(id);
    const node=this.repository.query('SELECT folder_id FROM nodes WHERE id=? AND deleted_at IS NULL').get(id);if(!node)return [];
    let cursor:string|null=this.repository.query('SELECT 1 FROM directory_projection WHERE filter_key=? AND id=?').get(this.key,id)?id:String(node.folder_id||'')||null;
    const result:TreeNode[]=[],seen=new Set<string>();
    while(cursor){
      if(seen.has(cursor))throw Error(t('目录包含循环。'));seen.add(cursor);
      const row=this.repository.query(`SELECT ${metadataColumns},v.parent_id AS projectedParent,
        EXISTS(SELECT 1 FROM directory_projection child WHERE child.filter_key=v.filter_key AND child.parent_id=n.id) AS projectedChildren
        FROM directory_projection v JOIN nodes n ON n.id=v.id WHERE v.filter_key=? AND v.id=?`).get(this.key,cursor);
      if(!row)break;const {projectedParent,projectedChildren,...value}=row;result.unshift({...value,hasChildren:!!projectedChildren} as unknown as TreeNode);
      cursor=projectedParent?String(projectedParent):null;
    }
    return result;
  }
}
