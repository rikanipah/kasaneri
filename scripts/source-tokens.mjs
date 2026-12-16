// 使用已安装编译器的扫描器，避免把注释里的示例识别为实际代码。
import { createScanner, SyntaxKind } from 'typescript/unstable/ast';
export function sourceTokens(text, templates = false) {
  const nesting = [];
  const scanner = createScanner(true, undefined, text),
    tokens = [];
  while (scanner.scan() !== SyntaxKind.EndOfFile) {
    if (tokens.length > text.length + 1) throw Error('扫描器未前进，位置 ' + scanner.getTokenStart());
    if (
      scanner.getTokenText() === '/' &&
      (['(', '=', '[', ',', ':', 'return', '=>', '!', '&&', '||', '?'].includes(tokens.at(-1)?.text) ||
        [SyntaxKind.TemplateHead, SyntaxKind.TemplateMiddle].includes(tokens.at(-1)?.kind))
    )
      scanner.reScanSlashToken();
    if (templates) {
      // 模板插值内部仍是代码。遇到对应的右花括号才继续扫描模板文本。
      const kind = scanner.getToken();
      if (kind === SyntaxKind.TemplateHead) nesting.push(0);
      else if (nesting.length && kind === SyntaxKind.OpenBraceToken) nesting[nesting.length - 1]++;
      else if (nesting.length && kind === SyntaxKind.CloseBraceToken) {
        if (nesting.at(-1)) nesting[nesting.length - 1]--;
        else if (scanner.reScanTemplateToken(false) === SyntaxKind.TemplateTail) nesting.pop();
      }
    }
    tokens.push({ text: scanner.getTokenText(), value: scanner.getTokenValue(), kind: scanner.getToken() });
  }
  return tokens;
}

// 子包和分层检查采用同一套静态路径识别规则，包括类型位置和副作用导入。
export function* sourceSpecifiers(source) {
  const tokens = sourceTokens(source, true);
  const literal = token =>
    token && [SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral].includes(token.kind);
  for (const [i, token] of tokens.entries()) {
    const keyword = token.text;
    if (!['import', 'export', 'require'].includes(keyword) || ['.', '?.'].includes(tokens[i - 1]?.text)) continue;
    const next = tokens[i + 1];
    if (keyword !== 'export' && next?.text === '(') {
      let j = i + 2;
      while (tokens[j]?.text === '(') j++;
      if (!literal(tokens[j])) continue;
      const limit = j + 1 + (j - (i + 2));
      let end = j + 1;
      while (end < limit && tokens[end]?.text === ')') end++;
      if (end === limit && [')', ','].includes(tokens[end]?.text)) yield tokens[j].value;
    } else if (keyword === 'require') {
      continue;
    } else if (keyword === 'import' && literal(next)) yield next.value;
    else {
      if (keyword === 'export' && !['type', '*', '{'].includes(next?.text)) continue;
      for (let j = i + 1; j < tokens.length && ![';', 'import', 'export'].includes(tokens[j].text); j++) {
        if (tokens[j].text === 'from' && literal(tokens[j + 1])) {
          yield tokens[j + 1].value;
          break;
        }
      }
    }
  }
}
