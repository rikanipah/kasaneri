const assert=require('node:assert/strict');
const {test}=require('node:test');
const {parser:markdownParser}=require('@lezer/markdown');
const {latexMarkdownExtension,markdownRenderer}=require('../dist/storage-test.cjs');

const configured=markdownParser.configure(latexMarkdownExtension);

function collectNodes(doc){
  const tree=configured.parse(doc);
  const nodes=[];
  tree.iterate({
    enter(node){
      nodes.push({name:node.name,from:node.from,to:node.to,text:doc.slice(node.from,node.to)});
    },
  });
  return nodes;
}

test('LaTeX 语法树隔离：样本1 跨公式下标与星号不逃逸污染外部斜体',()=>{
  const sample=[
    '判断任意条件下是否会有液态水出现，核心判据只有一个：',
    '先假设水全部为气态，算出水蒸气的分压 $p_{\\text{H}_2\\text{O}}$，再与该温度下纯水的饱和蒸气压 $p^*_{\\text{H}_2\\text{O}}(T)$ 比较：',
    '',
    '因为 $p_{\\text{H}_2\\text{O}} = p^*_{\\text{H}_2\\text{O}}$，水蒸气**刚好达到饱和**，尚未发生凝结；但若在 $100^\\circ\\text{C}$ 下继续放热，或稍微降温、加压，就会立即有液态水出现。',
  ].join('\n');
  const nodes=collectNodes(sample);
  const emphasis=nodes.filter(n=>n.name==='Emphasis');
  const strong=nodes.filter(n=>n.name==='StrongEmphasis');
  const inlineMath=nodes.filter(n=>n.name==='InlineMath');
  assert.equal(emphasis.length,0,'公式内部 _ 和 * 不得在正文产生任何 Emphasis 节点');
  assert.equal(strong.length,1);
  assert.equal(strong[0].text,'**刚好达到饱和**');
  assert.equal(inlineMath.length,4);
});

test('LaTeX 语法树隔离：样本2 块公式内方括号与转义大括号不产生 Link 或 Escape 节点',()=>{
  const sample='$$\\{[\\text{Fe(OH)}_3]_m \\cdot n\\text{FeO}^+ \\cdot (n-x)\\text{Cl}^-\\}^{x+} \\cdot x\\text{Cl}^-$$';
  const nodes=collectNodes(sample);
  assert.equal(nodes.some(n=>n.name==='BlockMath'),true);
  assert.equal(nodes.some(n=>n.name==='Link'),false,'公式内 […] 不得解析为 Link');
  assert.equal(nodes.some(n=>n.name==='Escape'),false,'公式内 \\{ 不得解析为 Escape');
  assert.equal(nodes.some(n=>n.name==='Emphasis'),false);

  // 同样的公式若出现在行内（前后有正文），InlineMath 内部同样零 Link / Escape
  const inlineSample='胶团结构：'+sample+' 很稳定。';
  const inlineNodes=collectNodes(inlineSample);
  assert.equal(inlineNodes.some(n=>n.name==='InlineMath'),true);
  assert.equal(inlineNodes.some(n=>n.name==='Link'),false);
  assert.equal(inlineNodes.some(n=>n.name==='Escape'),false);
});

test('LaTeX 紧邻无空格加粗：支持 **渗透压$\\Pi$**与溶质 与 的**$\\Pi$渗透压**，拒绝闭合前带空格的 **渗透压$\\Pi$ **',()=>{
  const sample1='在一定温度下，**渗透压$\\Pi$**与溶质的物质的量浓度 $c$ 及热力学温度 $T$ 成正比。';
  const nodes1=collectNodes(sample1);
  const strong1=nodes1.filter(n=>n.name==='StrongEmphasis');
  assert.equal(strong1.length,1);
  assert.equal(strong1[0].text,'**渗透压$\\Pi$**');
  assert.equal(nodes1.filter(n=>n.name==='InlineMath').length,3);

  const sample2='溶质的**$\\Pi$渗透压**很大。';
  const nodes2=collectNodes(sample2);
  const strong2=nodes2.filter(n=>n.name==='StrongEmphasis');
  assert.equal(strong2.length,1);
  assert.equal(strong2[0].text,'**$\\Pi$渗透压**');

  const sample3='在一定温度下，**渗透压$\\Pi$ **与溶质浓度成正比。';
  const nodes3=collectNodes(sample3);
  assert.equal(nodes3.filter(n=>n.name==='StrongEmphasis').length,0,'闭合 ** 前带空格不得加粗');

  // markdown-it 预览渲染器保持一致
  const html1=markdownRenderer.render(sample1);
  assert.match(html1,/<strong>渗透压<span data-math-source="\\Pi">/);
  const html2=markdownRenderer.render(sample2);
  assert.match(html2,/<strong><span data-math-source="\\Pi">[\s\S]*?<\/span>渗透压<\/strong>/);
  const html3=markdownRenderer.render(sample3);
  assert.doesNotMatch(html3,/<strong>/);
});
