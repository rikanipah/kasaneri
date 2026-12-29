/** 用两种原生模型的冻结向量核对实验性估算，缺参数、跨模型与错误输入一律不冒充可用结果。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {buildSync}=require('esbuild');
const {DefaultScheduler}=require('ts-fsrs');
const {DEFAULT_SETTINGS}=require('../dist/storage-test.cjs');
const {outputFiles}=buildSync({
 entryPoints:['src/study/analytics/minimum-retention.ts'],bundle:true,write:false,platform:'node',
 packages:'external',loader:{'.md':'text'},format:'cjs',
});
const mod={exports:{}};
new Function('module','exports','require',outputFiles[0].text)(mod,mod.exports,require);
const {estimateMinimumRetention:estimate}=mod.exports;

for(const version of ['FSRS-6']){
 test('F08 新卡目标率模拟 '+version+' 默认权重、原生同值、调整参数和模型错配',async()=>{
   const input={...structuredClone(DEFAULT_SETTINGS),fsrsVersion:version,fsrsWeights:[]};
   assert.equal((await estimate({...input,fsrsVersion:'unsupported'})).recommendedRetention,null);
   const saved=structuredClone(input);
   const result=await estimate(input);
   assert.deepEqual(input,saved);
   assert.equal(result.version,version);
   assert.equal(result.source,'default');
   assert.equal(result.samples,64);
   assert.equal(result.horizonDays,365);
   assert.ok(result.recommendedRetention>=0.70&&result.recommendedRetention<=0.97);
   const reference=5.438111499789487;
   assert.ok(Math.abs(result.minWorkloadIndex-reference)<0.00001,JSON.stringify(result));
   const weights=[...(await DefaultScheduler({version})).model.config.weights];
   const same=await estimate({...input,fsrsWeights:weights});
   assert.deepEqual(same,{...result,source:'custom'});
   const changed=weights.slice();changed[2]*=1.3;
   const different=await estimate({...input,fsrsWeights:changed});
   assert.ok(Number.isFinite(different.minWorkloadIndex));
   assert.notEqual(different.minWorkloadIndex,result.minWorkloadIndex);
   for(const invalid of [null,undefined,weights.map(()=>NaN),Array(34).fill(.5)]) {
     const bad=await estimate({...input,fsrsWeights:invalid});
     assert.equal(bad.recommendedRetention,null);assert.equal(bad.minWorkloadIndex,null);assert.ok(bad.reason);
   }
 });
}
