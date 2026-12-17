// 把 ../app.ico 和版本信息编进 vpsc-window.exe（窗口和任务栏图标就用这里的 1 号图标资源）。
// 只用 Windows SDK 自带的 rc.exe，不引第三方 crate；找不到 rc.exe 就跳过（exe 没图标，但能用）。
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn find_rc() -> Option<PathBuf> {
    if let Ok(p) = env::var("RC_EXE") { return Some(PathBuf::from(p)); }
    let base = Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let mut vers: Vec<PathBuf> = fs::read_dir(base).ok()?.filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.join("x64").join("rc.exe").exists()).collect();
    vers.sort();
    vers.pop().map(|p| p.join("x64").join("rc.exe"))
}

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    // 回环版用自己的图标：build-product.js 用 VPSC_BUILD_ICON 指过来；没指就用 ../app.ico
    println!("cargo:rerun-if-env-changed=VPSC_BUILD_ICON");
    let ico = env::var("VPSC_BUILD_ICON").map(PathBuf::from).unwrap_or_else(|_| manifest.join("..").join("app.ico"));
    println!("cargo:rerun-if-changed={}", ico.display());
    println!("cargo:rerun-if-changed=build.rs");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let ver = env::var("CARGO_PKG_VERSION").unwrap();
    let v: Vec<&str> = ver.split('.').collect();
    let vc = format!("{},{},{},0", v[0], v.get(1).unwrap_or(&"0"), v.get(2).unwrap_or(&"0"));
    let rc = out.join("app.rc");
    // rc.exe 读 UTF-16LE（带 BOM）最稳，中文不会乱
    let text = format!(
        "1 ICON \"{ico}\"\r\n\
         1 VERSIONINFO\r\nFILEVERSION {vc}\r\nPRODUCTVERSION {vc}\r\nFILEOS 0x40004\r\nFILETYPE 1\r\nBEGIN\r\n\
         BLOCK \"StringFileInfo\"\r\nBEGIN\r\nBLOCK \"080404b0\"\r\nBEGIN\r\n\
         VALUE \"FileDescription\", \"VPS 控制台\"\r\nVALUE \"ProductName\", \"VPS 控制台\"\r\n\
         VALUE \"FileVersion\", \"{ver}\"\r\nVALUE \"ProductVersion\", \"{ver}\"\r\nVALUE \"OriginalFilename\", \"vpsc-window.exe\"\r\n\
         END\r\nEND\r\nBLOCK \"VarFileInfo\"\r\nBEGIN\r\nVALUE \"Translation\", 0x804, 1200\r\nEND\r\nEND\r\n",
        ico = ico.display().to_string().replace('\\', "\\\\"), vc = vc, ver = ver
    );
    let mut bytes = vec![0xFF, 0xFE];
    for u in text.encode_utf16() { bytes.extend_from_slice(&u.to_le_bytes()); }
    fs::write(&rc, bytes).unwrap();
    let Some(rc_exe) = find_rc() else { println!("cargo:warning=没找到 rc.exe，exe 不带图标"); return; };
    let res = out.join("app.res");
    let ok = Command::new(rc_exe).arg("/nologo").arg("/fo").arg(&res).arg(&rc).status().map(|s| s.success()).unwrap_or(false);
    if ok { println!("cargo:rustc-link-arg-bins={}", res.display()); } else { println!("cargo:warning=rc.exe 失败，exe 不带图标"); }
}
