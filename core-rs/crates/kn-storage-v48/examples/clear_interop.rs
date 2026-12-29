//! 桌面构建后运行 cargo run -p kn-storage-v48 --example clear_interop。
//! 仅操作本进程新建的临时库，不接受外部资料库路径。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let status = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .args(["tests/mobile-clear-interop.cjs", step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    let seed: Value = serde_json::from_slice(&fs::read(root.join("seed.json"))?)?;
    let now = seed["now"].as_i64().ok_or("missing clock")?;
    for (name, count) in [("once", 1), ("repeat", 2)] {
        for i in 1..=count {
            let mut lib = LibraryConn::open(&root.join(name), false)?;
            mobile::call(
                &mut lib.conn,
                "mobileReset",
                json!({"id":seed["id"],"op":"clearAlgorithm","now":now+i*1000,"tz":"Asia/Shanghai"}),
            )?;
        }
    }
    desktop(root, "verify")
}

fn main() -> Result<()> {
    let root = std::env::temp_dir().join(format!("kn-clear-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    let result = exercise(&root);
    fs::remove_dir_all(root)?;
    result
}
