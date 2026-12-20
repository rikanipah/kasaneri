/** 让独立进程在目录重命名边界直接退出，验证两种开库结果。 */
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const {recoverReplacement}=require('../dist/storage-test.cjs');
for(const commit of [false,true])test('替换进程异常退出，重启后'+(commit?'保留已提交的新库':'复原旧库和冲突目录'),t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-recover-swap-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
 const live=join(root,'library'),prepared=join(root,'staged');
 const previous=join(root,'import-backup-2026-12-20T10-21-15-123Z-ab120000');
 const locations={trash:join(root,'trash'),conflicts:join(root,'sync','conflicts')};
 for(const [folder,text] of [[live,'old'],[prepared,'new'],[locations.conflicts,'old']]){
 fs.mkdirSync(folder,{recursive:true});
 fs.writeFileSync(join(folder,'text'),text);
 }
 const program=`
 const {startReplacement}=require('./dist/storage-test.cjs');
 const fs=require('node:fs'),p=require('node:path');
 const {live,previous,prepared,locations,commit}=JSON.parse(process.argv[1]);
 const {key}=startReplacement(live,previous,prepared,locations);
 fs.renameSync(live,previous);
 fs.renameSync(locations.conflicts,p.join(p.dirname(locations.conflicts),'.kn-previous-'+key));
 fs.mkdirSync(locations.conflicts);
 fs.writeFileSync(p.join(locations.conflicts,'.kn-restore-'+key),'');
 fs.writeFileSync(p.join(locations.conflicts,'text'),'new');
 if(commit)fs.renameSync(prepared,live);
 process.exit(39);`;
 const result=spawnSync(process.execPath,['-e',program,JSON.stringify({live,previous,prepared,locations,commit})],{encoding:'utf8'});
 assert.equal(result.status,39,result.stderr);
 recoverReplacement(live,locations);
 recoverReplacement(live,locations);
 for(const folder of [live,locations.conflicts])assert.equal(fs.readFileSync(join(folder,'text'),'utf8'),commit?'new':'old');
});
