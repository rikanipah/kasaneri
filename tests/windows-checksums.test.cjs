// DSH-03：Windows 发布包校验脚本的小测试（只读文件，不运行夹具里的 exe）
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,readFileSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {spawnSync}=require('node:child_process');
const {pathToFileURL}=require('node:url');

const script=resolve('scripts/windows-checksums.mjs');
const parent=resolve('test-data');mkdirSync(parent,{recursive:true});

function release(){
 const dir=mkdtempSync(join(parent,'win-checksums-'));
 writeFileSync(join(dir,'Kasaneri.exe'),'fixture-exe-not-executable');
 writeFileSync(join(dir,'version'),'1.0');
 mkdirSync(join(dir,'resources'),{recursive:true});
 writeFileSync(join(dir,'resources','app.asar'),'fixture-asar');
 return dir;
}
function run(dir){return spawnSync(process.execPath,[script,dir],{encoding:'utf8'});}

test('Windows 发布包校验：完整包通过、额外文件与缺少文件都会被报出来',async()=>{
 const {writeWindowsChecksums}=await import(pathToFileURL(script).href);

 // 1) 生成清单 → 校验通过
 const dir=release();
 try{
  await writeWindowsChecksums(dir);
  const manifest=readFileSync(join(dir,'SHA256SUMS.txt'),'utf8');
  assert.match(manifest,/^[0-9a-f]{64} {2}Kasaneri\.exe$/mu,'清单要包含主程序');
  assert.match(manifest,/resources\/app\.asar/u,'清单要包含子目录文件');
  const ok=run(dir);
  assert.equal(ok.status,0,ok.stderr);
  assert.match(ok.stdout,/校验通过/);
 }finally{rmSync(dir,{recursive:true,force:true});}

 // 2) 多一个文件 → 报告「额外文件」
 const extraDir=release();
 try{
  await writeWindowsChecksums(extraDir);
  writeFileSync(join(extraDir,'多余的.txt'),'extra');
  const result=run(extraDir);
  assert.equal(result.status,1);
  assert.match(result.stderr,/额外文件/);
 }finally{rmSync(extraDir,{recursive:true,force:true});}

 // 3) 少一个文件 → 报告「缺少文件」
 const missingDir=release();
 try{
  await writeWindowsChecksums(missingDir);
  rmSync(join(missingDir,'version'),{force:true});
  assert.equal(existsSync(join(missingDir,'version')),false);
  const result=run(missingDir);
  assert.equal(result.status,1);
  assert.match(result.stderr,/缺少文件/);
 }finally{rmSync(missingDir,{recursive:true,force:true});}
});
