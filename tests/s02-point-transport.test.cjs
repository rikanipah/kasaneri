const {test}=require('node:test');
const assert=require('node:assert/strict');
const {pullReadingPoints}=require('../dist/storage-test.cjs');
const item=id=>({id, events:[]});
const signal=new AbortController().signal;
test('阅读点分页先验游标、顺序、卡号、字节与数量，错误页不写库',async()=>{
 for(const page of [
   {items:[],next:'a'}, {items:[item('a')],next:'b'}, {items:[item('a'),item('a')],next:null},
   {items:[item('b'),item('a')],next:null}, {items:[item(' ')],next:null}, {items:[item('a')]},
   {items:[{id:'a',events:['文'.repeat(450000)]}],next:null},
   {items:Array.from({length:65},(_,i)=>item(String(100+i))),next:null}
 ]) {
  let writes=0;
  await assert.rejects(pullReadingPoints(async()=>page,async()=>{writes++},signal));
  assert.equal(writes,0);
 }
});
test('阅读点续页不接受倒退和对端编辑保护名单，取消请求后停止落库',async()=>{
 const trace=[];
 const call=async(action,payload)=>{
   trace.push(action);
   assert.deepEqual(payload,{items:[item('a')]});
   return {applied:1,conflicts:0,deferred:0};
 };
 const post=async(path,{after})=>{
   assert.equal(path,'/sync/content/points');
   trace.push(after);
   return {items:[item('a')],next:'a',protectedIds:['a']};
 };
 await assert.rejects(pullReadingPoints(post,call,signal));
 assert.deepEqual(trace,[null,'syncPointsReceive','a']);
 const abort=new AbortController();
 await assert.rejects(pullReadingPoints(async()=>{abort.abort();return {items:[item('a')],next:null}},call,abort.signal),{name:'AbortError'});
 assert.equal(trace.length,3);
});