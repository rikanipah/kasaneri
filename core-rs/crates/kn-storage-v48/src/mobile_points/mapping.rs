//! 只比较变更区的字符。保持与桌面 anchors.ts 一样的矩阵上限，按 Unicode 字符配对，输出 UTF-16 坐标。
use super::Range;
pub(super) fn pairs(old: &[u16], new: &[u16], offset: usize) -> Option<Vec<(usize, usize, usize)>> {
    if old.is_empty() || new.is_empty() || old.len().saturating_mul(new.len()) > 4_000_000 {
        return None;
    }
    let a: Vec<_> = String::from_utf16(old).ok()?.chars().collect();
    let b: Vec<_> = String::from_utf16(new).ok()?.chars().collect();
    let stride = b.len() + 1;
    let mut table = vec![0u16; (a.len() + 1) * stride];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            let k = i * stride + j;
            table[k] = if a[i] == b[j] {
                table[k + stride + 1] + 1
            } else {
                table[k + stride].max(table[k + 1])
            };
        }
    }
    let (mut i, mut j, mut x, mut y) = (0, 0, offset, offset);
    let mut out = vec![];
    while i < a.len() && j < b.len() {
        let k = i * stride + j;
        if a[i] == b[j] {
            let width = a[i].len_utf16();
            out.push((x, y, width));
            x += width;
            y += width;
            i += 1;
            j += 1;
        } else if table[k + stride] >= table[k + 1] {
            x += a[i].len_utf16();
            i += 1;
        } else {
            y += b[j].len_utf16();
            j += 1;
        }
    }
    Some(out)
}
pub(super) fn append(out: &mut Vec<Range>, pairs: &[(usize, usize, usize)], r: &Range) {
    for &(x, y, width) in &pairs[pairs.partition_point(|p| p.0 < r.start)..] {
        if x + width > r.end {
            break;
        }
        out.push(Range {
            start: y,
            end: y + width,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::Change;
    use super::*;
    #[test]
    fn mixed_edits_and_emoji() -> kn_kernel::KnResult<()> {
        let c = Change::new("😀短语\n第二段", "前😀短插语\n第二段后");
        assert_eq!(
            c.apply(&[Range { start: 2, end: 4 }], true)?,
            vec![Range { start: 3, end: 4 }, Range { start: 5, end: 6 }]
        );
        let c = Change::new("😀甲", "😁甲");
        assert!(c.apply(&[Range { start: 0, end: 2 }], false)?.is_empty());
        Ok(())
    }
}
