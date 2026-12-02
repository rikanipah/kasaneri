import {mkdirSync,existsSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {copyTree} from './copy-tree.mjs';
export function copyNativeDependencies(appDirectory){
 const done=new Set();
 const copy=(name,parent,optional=false,lenient=false)=>{
  if(done.has(name))return;
  const paths=createRequire(parent).resolve.paths(name)||[];
  const root=paths.map(path=>join(path,name)).find(path=>existsSync(join(path,'package.json')));
  if(!root){if(optional||lenient)return;throw Error('缺少依赖 '+name);}
  done.add(name);
  const target=join(appDirectory,'node_modules',name);mkdirSync(target,{recursive:true});
  copyTree(root,target);
  const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  for(const dependency of Object.keys(manifest.dependencies||{}))copy(dependency,join(root,'package.json'),false,lenient);
  for(const dependency of Object.keys(manifest.optionalDependencies||{}))copy(dependency,join(root,'package.json'),true,true);
 };
 copy('sharp',resolve('package.json'));
 copy('@open-spaced-repetition/binding',resolve('package.json'),false,true);
 copy('@homebridge/node-pty-prebuilt-multiarch',resolve('package.json'),false,true);
 return [...done];
}

export function pruneForeignPlatforms(appDirectory,platform){
 const foreign=platform==='win32'
  ?['@img/sharp-linux-x64','@img/sharp-libvips-linux-x64','@open-spaced-repetition/binding-linux-x64-gnu']
  :['@img/sharp-win32-x64','@open-spaced-repetition/binding-win32-x64-msvc'];
 for(const name of foreign)rmSync(join(appDirectory,'node_modules',name),{recursive:true,force:true});
}
