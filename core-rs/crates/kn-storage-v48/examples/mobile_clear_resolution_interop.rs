//! 在同一待决库副本上对比桌面裁决、本地裁决和旧基线接收裁决。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let status = Command::new("node")
        .current_dir(&workspace)
        .arg("tests/mobile-clear-resolution-interop.cjs")
        .args([step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn read(root: &Path, name: &str) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(root.join(name))?)?)
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    let expected = read(root, "expected.json")?;
    for choice in ["discard", "keep"] {
        let mut local = LibraryConn::open(&root.join(choice), false)?;
        let db = &mut local.conn;
        let list = mobile::call(db, "mobileClearRatingsList", json!({}))?;
        assert_eq!(list, expected[choice]["list"]);
        let args = json!({"cardId":list[0]["cardId"],"token":list[0]["token"],"choice":choice,"tz":expected["tz"]});
        for _ in 0..2 {
            mobile::call(db, "mobileClearRatingsResolve", args.clone())?;
        }
        let decisions = mobile::call(db, "mobileClearDecisionsCollect", json!({}))?;
        assert_eq!(decisions, expected[choice]["decisions"]);
        let mut peer = LibraryConn::open(&root.join(format!("matched-{choice}")), false)?;
        let remote = &mut peer.conn;
        let markers = mobile::call(
            remote,
            "mobileClearMarkersApply",
            json!({"markers":expected["markers"]}),
        )?;
        assert_eq!(markers["deferred"], 1);
        let incoming = json!({"decisions":decisions,"tz":expected["tz"]});
        for applied in [1, 0] {
            let status = mobile::call(remote, "mobileClearDecisionsApply", incoming.clone())?;
            assert_eq!(status, json!({"applied":applied,"deferred":0,"disputed":0}));
        }
    }
    desktop(root, "verify")
}
fn main() -> Result<()> {
    let root = std::env::temp_dir().join(format!("kn-clear-resolution-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    println!("clear resolution: {}", root.display());
    exercise(&root)?;
    fs::remove_dir_all(root)?;
    Ok(())
}
