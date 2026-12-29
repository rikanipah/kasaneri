//! Anki/Kasaneri 卡片浏览器搜索语法解析器（支持扁平词条与括号/AND/OR/取反 AST，跨端唯一实现）。
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTerm {
    pub field: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub op: Option<String>,
    pub negated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SearchAstNode {
    And { items: Vec<SearchAstNode> },
    Or { items: Vec<SearchAstNode> },
    Not { inner: Box<SearchAstNode> },
    Term { term: SearchTerm },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSearchSimple {
    pub terms: Vec<SearchTerm>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSearchAst {
    pub terms: Vec<SearchTerm>,
    pub ast: Option<SearchAstNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn plain_term(value: &str, negated: bool) -> SearchTerm {
    SearchTerm {
        field: String::new(),
        key: None,
        value: value.to_string(),
        op: None,
        negated,
    }
}

fn split_comparison(s: &str) -> Option<(&str, &str)> {
    for op in [">=", "<=", "!=", "=", "<", ">"] {
        if let Some(val) = s.strip_prefix(op) {
            if !val.is_empty() {
                return Some((op, val));
            }
        }
    }
    None
}

fn is_valid_state(s: &str, rich: bool) -> bool {
    matches!(
        s,
        "new"
            | "learning"
            | "review"
            | "suspended"
            | "buried"
            | "due"
            | "unscheduled"
            | "completed"
            | "blocked"
            | "push"
            | "hold"
            | "leech"
            | "topic"
            | "material"
            | "cloze"
    ) || (rich && matches!(s, "paused" | "extract"))
}

fn is_valid_prop(s: &str, rich: bool) -> bool {
    matches!(s, "ivl" | "reps" | "lapses" | "ease" | "due") || (rich && s == "priority")
}

fn parse_term(raw: &str, rich: bool) -> SearchTerm {
    let (negated, text) = match raw.strip_prefix('-') {
        Some(stripped) if !stripped.is_empty() => (true, stripped),
        _ => (false, raw),
    };
    let Some(colon) = text.find(':') else {
        return plain_term(text, negated);
    };
    if colon == 0 || colon == text.len() - 1 {
        return plain_term(text, negated);
    }
    let field = text[..colon].to_ascii_lowercase();
    let rest = &text[colon + 1..];
    match field.as_str() {
        "deck" | "tag" => SearchTerm {
            field,
            key: None,
            value: rest.to_string(),
            op: None,
            negated,
        },
        "folder" | "system" if rich => SearchTerm {
            field,
            key: None,
            value: rest.to_string(),
            op: None,
            negated,
        },
        "is" => {
            let val = rest.to_ascii_lowercase();
            if is_valid_state(&val, rich) {
                SearchTerm {
                    field,
                    key: None,
                    value: val,
                    op: None,
                    negated,
                }
            } else {
                plain_term(text, negated)
            }
        }
        "prop" => {
            let key_len = rest.bytes().take_while(|b| b.is_ascii_lowercase()).count();
            if key_len > 0 && is_valid_prop(&rest[..key_len], rich) {
                if let Some((op, val)) = split_comparison(&rest[key_len..]) {
                    return SearchTerm {
                        field,
                        key: Some(rest[..key_len].to_string()),
                        value: val.to_string(),
                        op: Some(op.to_string()),
                        negated,
                    };
                }
            }
            plain_term(text, negated)
        }
        "review" => match split_comparison(rest) {
            Some((op, val)) => SearchTerm {
                field,
                key: None,
                value: val.to_string(),
                op: Some(op.to_string()),
                negated,
            },
            None => SearchTerm {
                field,
                key: None,
                value: rest.to_string(),
                op: Some("<=".to_string()),
                negated,
            },
        },
        "rated" | "added" | "edited" => {
            if split_comparison(rest).is_some() {
                plain_term(text, negated)
            } else {
                SearchTerm {
                    field,
                    key: None,
                    value: rest.to_string(),
                    op: None,
                    negated,
                }
            }
        }
        _ => plain_term(text, negated),
    }
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_valid_rated(s: &str) -> bool {
    match s.split_once(':') {
        Some((days, rating)) => is_digits(days) && matches!(rating, "1" | "2" | "3" | "4"),
        None => is_digits(s),
    }
}

fn validate_term(term: &SearchTerm, raw_token: &str) -> Option<String> {
    if term.op.is_some()
        && !matches!(
            term.field.as_str(),
            "tag" | "deck" | "folder" | "system" | "is" | ""
        )
    {
        let parsed = term.value.trim().parse::<f64>();
        if term.value.trim().is_empty() || !parsed.map(|v| v.is_finite()).unwrap_or(false) {
            return Some(format!("需要数字：{raw_token}"));
        }
    }
    if term.field == "rated" && !is_valid_rated(&term.value) {
        return Some(format!("需要数字：{raw_token}"));
    }
    if matches!(term.field.as_str(), "added" | "edited") && !is_digits(&term.value) {
        return Some(format!("需要数字：{raw_token}"));
    }
    None
}

/// 桌面 `src/catalog/search-syntax.ts` 等价扁平语法解析。
pub fn parse_search_simple(query: &str) -> ParsedSearchSimple {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for ch in query.trim().chars() {
        if ch == '"' {
            quoted = !quoted;
            continue;
        }
        if !quoted && ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }

    let mut terms = Vec::new();
    for token in tokens {
        let lower = token.to_ascii_lowercase();
        if lower == "and" {
            continue;
        }
        if lower == "or" {
            terms.push(plain_term("__OR__", false));
            continue;
        }
        let term = parse_term(&token, false);
        if let Some(err) = validate_term(&term, &token) {
            return ParsedSearchSimple {
                terms,
                error: Some(err),
            };
        }
        terms.push(term);
    }
    ParsedSearchSimple { terms, error: None }
}

#[derive(Debug, Clone)]
enum RichTok {
    LParen,
    RParen,
    NegLParen,
    Or,
    And,
    Word(String),
}

fn tokenize_rich(query: &str) -> Vec<RichTok> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut in_quote = false;
    let mut started_quoted = false;
    let flush = |buf: &mut String, started_quoted: &mut bool, out: &mut Vec<RichTok>| {
        if buf.is_empty() && !*started_quoted {
            return;
        }
        let raw = std::mem::take(buf);
        let q = *started_quoted;
        *started_quoted = false;
        if !q && raw.eq_ignore_ascii_case("or") {
            out.push(RichTok::Or);
        } else if !q && raw.eq_ignore_ascii_case("and") {
            out.push(RichTok::And);
        } else if !raw.is_empty() {
            out.push(RichTok::Word(raw));
        }
    };

    for ch in query.trim().chars() {
        if in_quote {
            if ch == '"' {
                in_quote = false;
            } else {
                buf.push(ch);
            }
            continue;
        }
        if ch == '"' {
            in_quote = true;
            if buf.is_empty() {
                started_quoted = true;
            }
            continue;
        }
        if ch == '(' {
            if buf == "-" && !started_quoted {
                buf.clear();
                out.push(RichTok::NegLParen);
            } else {
                flush(&mut buf, &mut started_quoted, &mut out);
                out.push(RichTok::LParen);
            }
            continue;
        }
        if ch == ')' {
            flush(&mut buf, &mut started_quoted, &mut out);
            out.push(RichTok::RParen);
            continue;
        }
        if ch.is_whitespace() {
            flush(&mut buf, &mut started_quoted, &mut out);
            continue;
        }
        buf.push(ch);
    }
    flush(&mut buf, &mut started_quoted, &mut out);
    out
}

struct AstParser<'a> {
    tokens: &'a [RichTok],
    pos: usize,
    flat_terms: Vec<SearchTerm>,
}

impl<'a> AstParser<'a> {
    fn parse_or(&mut self) -> Result<Option<SearchAstNode>, String> {
        let Some(first) = self.parse_and()? else {
            return Ok(None);
        };
        let mut items = vec![first];
        while matches!(self.tokens.get(self.pos), Some(RichTok::Or)) {
            self.pos += 1;
            self.flat_terms.push(plain_term("__OR__", false));
            if matches!(
                self.tokens.get(self.pos),
                None | Some(RichTok::RParen) | Some(RichTok::Or)
            ) {
                continue;
            }
            if let Some(next) = self.parse_and()? {
                items.push(next);
            }
        }
        Ok(Some(if items.len() == 1 {
            items.swap_remove(0)
        } else {
            SearchAstNode::Or { items }
        }))
    }

    fn parse_and(&mut self) -> Result<Option<SearchAstNode>, String> {
        let mut items = Vec::new();
        while let Some(tok) = self.tokens.get(self.pos) {
            if matches!(tok, RichTok::Or | RichTok::RParen) {
                break;
            }
            if matches!(tok, RichTok::And) {
                self.pos += 1;
                continue;
            }
            if let Some(atom) = self.parse_atom()? {
                items.push(atom);
            } else {
                break;
            }
        }
        if items.is_empty() {
            Err("空搜索分组".to_string())
        } else if items.len() == 1 {
            Ok(Some(items.swap_remove(0)))
        } else {
            Ok(Some(SearchAstNode::And { items }))
        }
    }

    fn parse_atom(&mut self) -> Result<Option<SearchAstNode>, String> {
        let Some(tok) = self.tokens.get(self.pos) else {
            return Ok(None);
        };
        match tok {
            RichTok::LParen | RichTok::NegLParen => {
                let negated = matches!(tok, RichTok::NegLParen);
                self.pos += 1;
                let inner = self.parse_or()?.ok_or_else(|| "空搜索分组".to_string())?;
                if !matches!(self.tokens.get(self.pos), Some(RichTok::RParen)) {
                    return Err("括号未闭合".to_string());
                }
                self.pos += 1;
                Ok(Some(if negated {
                    SearchAstNode::Not {
                        inner: Box::new(inner),
                    }
                } else {
                    inner
                }))
            }
            RichTok::Word(raw) => {
                self.pos += 1;
                let term = parse_term(raw, true);
                if let Some(err) = validate_term(&term, raw) {
                    return Err(err);
                }
                self.flat_terms.push(term.clone());
                Ok(Some(SearchAstNode::Term { term }))
            }
            _ => Err("搜索语法有误".to_string()),
        }
    }
}

/// 富搜索语法 AST 解析（支持括号 `(...)`、`-(` 取反、`AND`/`OR` 优先级、`folder:`/`system:`/`prop:priority`）。
pub fn parse_search_ast(query: &str) -> ParsedSearchAst {
    let tokens = tokenize_rich(query);
    if tokens.is_empty() {
        return ParsedSearchAst {
            terms: Vec::new(),
            ast: None,
            error: None,
        };
    }
    let mut parser = AstParser {
        tokens: &tokens,
        pos: 0,
        flat_terms: Vec::new(),
    };
    match parser.parse_or() {
        Ok(ast) => {
            if parser.pos < tokens.len() {
                ParsedSearchAst {
                    terms: parser.flat_terms,
                    ast: None,
                    error: Some("多余的右括号".to_string()),
                }
            } else {
                ParsedSearchAst {
                    terms: parser.flat_terms,
                    ast,
                    error: None,
                }
            }
        }
        Err(err) => ParsedSearchAst {
            terms: parser.flat_terms,
            ast: None,
            error: Some(err),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_simple_and_rich_ast() {
        let s = parse_search_simple("deck:日语 -tag:leech prop:ivl>=7 OR rated:7:1");
        assert!(s.error.is_none());
        assert_eq!(s.terms.len(), 5);
        assert_eq!(s.terms[2].key.as_deref(), Some("ivl"));
        assert_eq!(s.terms[2].op.as_deref(), Some(">="));

        let rich = parse_search_ast("-(is:buried OR tag:hold) folder:数学 prop:priority>=8");
        assert!(rich.error.is_none());
        assert!(matches!(rich.ast, Some(SearchAstNode::And { .. })));

        let bad = parse_search_ast("(is:due");
        assert_eq!(bad.error.as_deref(), Some("括号未闭合"));
    }
}
