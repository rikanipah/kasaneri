//! 原文与安卓展示文本之间的 UTF-16 坐标转换。
use crate::mobile_points as points;
use kn_kernel::{CardDetail, CardSaveRequest, KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};

pub(super) fn invalid() -> KnError {
    KnError::InvalidInput("附件或阅读点与原文不一致，请重新打开卡片".into())
}
fn box_text(b: &Value) -> KnResult<String> {
    let mut parts = vec![b["id"].as_str().ok_or_else(invalid)?.to_owned()];
    for k in ["x", "y", "width", "height"] {
        let n = b[k].as_f64().ok_or_else(invalid)?;
        parts.push(if n == 0.0 {
            "0".into()
        } else if n.abs() < 1e-6 {
            format!("{n:e}")
        } else {
            n.to_string()
        });
    }
    Ok(parts.join(","))
}
fn token(e: &Value) -> KnResult<String> {
    let mut out = format!("![[asset:{}", e["assetId"].as_str().ok_or_else(invalid)?);
    if let Some(v) = e["display"].as_str().filter(|v| !v.is_empty()) {
        out.push('|');
        out.push_str(v);
    }
    if let Some(v) = e["name"].as_str().filter(|v| !v.is_empty()) {
        out.push_str("|ir-name=");
        for b in v.bytes() {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                out.push(b as char)
            } else {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    if !e["mask"].is_null() {
        out.push_str("|ir-mask=");
        out.push_str(&box_text(&e["mask"])?);
    }
    if let Some(boxes) = e["boxes"].as_array().filter(|v| !v.is_empty()) {
        out.push_str("|ir-boxes=");
        out.push_str(
            &boxes
                .iter()
                .map(box_text)
                .collect::<KnResult<Vec<_>>>()?
                .join(";"),
        );
    }
    out.push_str("]]");
    Ok(out)
}
struct Span {
    at: usize,
    end: usize,
    token: String,
}
pub(super) struct Field {
    pub raw: String,
    pub display: String,
    objects: Vec<Value>,
    spans: Vec<Span>,
}
impl Field {
    pub(super) fn new(raw: &str, encoded: &str) -> KnResult<Self> {
        let objects: Vec<Value> = serde_json::from_str(encoded).map_err(|_| invalid())?;
        let units: Vec<_> = raw.encode_utf16().collect();
        let mut display = String::new();
        let mut spans = vec![];
        let mut from = 0;
        let mut extra = 0;
        for o in &objects {
            let at = o["at"].as_u64().ok_or_else(invalid)? as usize;
            if at < from || units.get(at) != Some(&0xfffc) {
                return Err(invalid());
            }
            display.push_str(&String::from_utf16(&units[from..at]).map_err(|_| invalid())?);
            let token = token(&o["embed"])?;
            let start = at + extra;
            let end = start + token.encode_utf16().count();
            display.push_str(&token);
            spans.push(Span { at, end, token });
            extra = end - at - 1;
            from = at + 1;
        }
        display.push_str(&String::from_utf16(&units[from..]).map_err(|_| invalid())?);
        Ok(Self {
            raw: raw.into(),
            display,
            objects,
            spans,
        })
    }
    pub fn project(&self, pos: usize) -> usize {
        let i = self.spans.partition_point(|s| s.at < pos);
        if i == 0 {
            pos
        } else {
            let s = &self.spans[i - 1];
            pos + s.end - s.at - 1
        }
    }
    fn apply(&self, text: &mut Option<String>, encoded: &mut Option<String>) -> KnResult<()> {
        let Some(next) = text else { return Ok(()) };
        if *next == self.display {
            *next = self.raw.clone();
            return Ok(());
        }
        if self.spans.is_empty() {
            return Ok(());
        }
        let mut rest = next.as_str();
        let mut raw = String::new();
        let mut offset = 0;
        let mut objects = self.objects.clone();
        for (s, o) in self.spans.iter().zip(&mut objects) {
            let (before, after) = rest.split_once(&s.token).ok_or_else(invalid)?;
            if before.contains("![[asset:") || before.contains('\u{fffc}') {
                return Err(invalid());
            }
            offset += before.encode_utf16().count();
            o["at"] = json!(offset);
            raw.push_str(before);
            raw.push('\u{fffc}');
            offset += 1;
            rest = after;
        }
        if rest.contains("![[asset:") || rest.contains('\u{fffc}') {
            return Err(invalid());
        }
        raw.push_str(rest);
        *next = raw;
        *encoded = Some(json!(objects).to_string());
        Ok(())
    }
}
pub(super) type Document = [Field; 2];
pub(super) fn read(c: &CardDetail) -> KnResult<Document> {
    Ok([
        Field::new(&c.content, &c.content_objects)?,
        Field::new(&c.answer, &c.answer_objects)?,
    ])
}
pub(super) fn decorate(db: &Connection, c: &CardDetail, out: &mut Value) -> KnResult<()> {
    let doc = read(c)?;
    out["assetKinds"] = crate::assets::kinds(db, c)?;
    out["readingPoints"] = points::project(db, &c.id, &doc)?;
    out["anchorHighlights"] = crate::mobile_anchors::project(db, &c.id, &doc)?;
    let [q, a] = doc;
    out["content"] = Value::String(q.display);
    out["answer"] = Value::String(a.display);
    out.as_object_mut()
        .ok_or_else(invalid)?
        .remove("contentObjects");
    out.as_object_mut()
        .ok_or_else(invalid)?
        .remove("answerObjects");
    Ok(())
}
pub(super) fn save(db: &Connection, c: &CardDetail, r: &mut CardSaveRequest) -> KnResult<()> {
    let old = read(c)?;
    old[0].apply(&mut r.content, &mut r.content_objects)?;
    old[1].apply(&mut r.answer, &mut r.answer_objects)?;
    let q = r.content.as_deref().unwrap_or(&c.content);
    let a = r.answer.as_deref().unwrap_or(&c.answer);
    if q != c.content || a != c.answer {
        let next = [
            Field::new(
                q,
                r.content_objects.as_deref().unwrap_or(&c.content_objects),
            )?,
            Field::new(a, r.answer_objects.as_deref().unwrap_or(&c.answer_objects))?,
        ];
        points::rebase(db, &c.id, &old, &next)?;
        crate::mobile_anchors::rebase(db, &c.id, &old, &next)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn attachment_offsets() -> KnResult<()> {
        let o = json!([{"at":2,"embed":{"assetId":"x","name":"图 1","boxes":[]},"extra":true}]);
        let f = Field::new("😀\u{fffc}后", &o.to_string())?;
        assert_eq!(f.display, "😀![[asset:x|ir-name=%E5%9B%BE%201]]后");
        assert_eq!(f.project(3), f.display.encode_utf16().count() - 1);
        let mut text = Some(format!("前{}", f.display));
        let mut enc = None;
        f.apply(&mut text, &mut enc)?;
        assert_eq!(text.as_deref(), Some("前😀\u{fffc}后"));
        assert!(enc.unwrap_or_default().contains("\"at\":3"));
        for bad in ["删除".to_owned(), f.display.repeat(2)] {
            assert!(f.apply(&mut Some(bad), &mut None).is_err());
        }
        Ok(())
    }
}
