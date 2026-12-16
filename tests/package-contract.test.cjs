const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync,mkdirSync,writeFileSync}=require('node:fs');
const {resolve,join,dirname}=require('node:path');
const {tmpdir}=require('node:os');
const {spawnSync}=require('node:child_process');

function setup(t){
 const root=mkdtempSync(join(tmpdir(),'kn-package-contract-'));
 t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
 const put=(key,text)=>{const file=join(root,key);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,text)};
 const configure=map=>put('scripts/packages.mjs','export const SUBPACKAGES='+JSON.stringify(Object.fromEntries(
   Object.entries(map).map(([name,allowedSiblings])=>[name,{allowedSiblings}]))));
 const check=(expected,guard='packages')=>{
   const result=spawnSync(process.execPath,[resolve('scripts/check-'+guard+'.mjs'),root],{encoding:'utf8'});
   if(expected){assert.equal(result.status,1,result.stdout+result.stderr);assert.match(result.stderr,expected)}
   else assert.equal(result.status,0,result.stderr);
 };
 return {put,configure,check};
}

test('子包可由单文件或多个同族零件实现，件数不触发诊断',t=>{
 const {put,configure,check}=setup(t);
 configure({'study/a':[],'study/b':['study/a']});
 put('src/study/a/index.ts','export const one = 1;');
 const parts=Array.from({length:12},(_,i)=>'part'+i);
 for(const p of parts)put('src/study/b/'+p+'.ts',"import {one} from '../a'; export const "+p+" = one;");
 put('src/study/b/index.ts',parts.map(p=>"export * from './"+p+"';").join('\n'));
 put('src/study/host.ts',"export * from './b';");
 check();
});
test('登记表即使逐边互相放行，也不能形成直接或间接环路',t=>{
 const {put,configure,check}=setup(t);
 for(const name of ['a','b','c'])put('src/study/'+name+'/index.ts','export {};');
 configure({'study/a':['study/b'],'study/b':['study/a'],'study/c':[]});
 check(/study\/a → study\/b → study\/a/);
 configure({'study/a':['study/b'],'study/b':['study/c'],'study/c':['study/a']});
 check(/study\/a → study\/b → study\/c → study\/a/);
 configure({'study/a':['study/deleted'],'study/b':[],'study/c':[]});
 check(/未登记.*study\/deleted/);
});
test('动态导入、类型引用、重导出、插值后的引用统一走入口',t=>{
 const {put,configure,check}=setup(t);
 configure({'study/a':[]});
 put('src/study/a/index.ts','export * from "./private";');
 put('src/study/a/private.ts','export type T = number;');
 const head='const msg = `n=${({n:1}).n} ${`m=${1}`}`;\n';
 for(const line of ["void import(('./a/private'));","require('./a/private');","export * from './a/private.js';","type T=import('./a/private').T;","void import(`./a/private`);","import './a/private';"]){
   put('src/study/use.ts',head+line);check(/绕过子包/);
 }
 put('src/study/use.ts',head+"x.import('./a/private'); x?.require('./a/private'); const msg2=\"import './a/private'\"; import type {T} from './a';");
 check();
});
test('分层边界拦截副作用导入与插值之后的跨域引用，注释和普通文本不误报',t=>{
 const {put,check}=setup(t);
 put('src/study/data.ts','export const n = 1;');
 put('src/reading/use.ts',"import '../study/data';");
 check(/reading 不许依赖 study/,'boundaries');
 put('src/reading/use.ts',"const n = `v=${1}`; void import(`../study/data`);");
 check(/reading 不许依赖 study/,'boundaries');
 put('src/reading/use.ts',"// import {n} from '../study/data';\nconst x=\"import {n} from '../study/data'\";");
 check(null,'boundaries');
});