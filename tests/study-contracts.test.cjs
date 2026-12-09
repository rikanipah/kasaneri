const {test}=require('node:test');
const {execFileSync}=require('node:child_process');
const {join,dirname}=require('node:path');
test('study IPC contracts reject invalid submissions, enrollment modes and undo snapshots',()=>{
 execFileSync(process.execPath,[join(dirname(require.resolve('typescript/package.json')),'bin','tsc'),'--ignoreConfig','--noEmit','--strict','--skipLibCheck','--esModuleInterop','--target','ES2022','--module','Node16','--moduleResolution','Node16','--types','node',join(__dirname,'study-contracts.typecheck.ts')],{cwd:join(__dirname,'..'),stdio:'pipe'});
});
