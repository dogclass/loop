// VPS 控制台发行版启动器
//
// 安装目录结构：
//   vps-console.exe            ← 这个程序（桌面/开始菜单快捷方式指向它）
//   runtime\vpsc-node.exe      ← 内置 Node（改名是为了卸载/升级时只结束自己的 node，不碰别的）
//   app\local\server.js        ← 本机主程序（和个人版同一套代码，带 --product 运行）
//
// 它只做一件事：不弹黑框地启动 Node，然后自己退出。窗口（Edge 应用模式）由 server.js 打开，
// 已经在运行时 server.js 会直接把窗口调出来。日志写 %APPDATA%\VPSConsole\state\app.log。
#![windows_subsystem = "windows"]

use std::env;
use std::fs::{self, OpenOptions};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(hwnd: *mut core::ffi::c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
}

fn alert(msg: &str) {
    let w = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    unsafe { MessageBoxW(std::ptr::null_mut(), w(msg).as_ptr(), w(option_env!("VPSC_BUILD_NAME").unwrap_or("VPS 控制台")).as_ptr(), 0x10) };
}

fn main() {
    let dir = match env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)) {
        Some(d) => d,
        None => return alert("找不到程序所在目录"),
    };
    let node = dir.join("runtime").join(option_env!("VPSC_BUILD_RUNTIME").unwrap_or("vpsc-node.exe"));
    let script = dir.join("app").join("local").join("server.js");
    if !node.exists() || !script.exists() {
        return alert(&format!("安装不完整，缺少：\n{}\n请重新运行安装包。", if node.exists() { script.display() } else { node.display() }));
    }

    let edition = option_env!("VPSC_BUILD_EDITION").unwrap_or("product");
    let data = env::var_os("VPSC_DATA").filter(|_| edition == "loop").map(PathBuf::from).unwrap_or_else(|| env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| dir.clone()).join(option_env!("VPSC_BUILD_DATA").unwrap_or("VPSConsole")));
    let state = data.join("state");
    let _ = fs::create_dir_all(&state);
    let log_path = state.join("app.log");
    // 日志超过 2 MB 就换新的，旧的留一份
    if fs::metadata(&log_path).map(|m| m.len() > 2 << 20).unwrap_or(false) {
        let _ = fs::rename(&log_path, state.join("app.old.log"));
    }
    let (out, err) = match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(f) => match f.try_clone() {
            Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
            Err(_) => (Stdio::null(), Stdio::null()),
        },
        Err(_) => (Stdio::null(), Stdio::null()),
    };

    let mut args: Vec<String> = vec![script.display().to_string(), format!("--{}", edition), "--open".into()];
    args.extend(env::args().skip(1));
    let r = Command::new(&node)
        .args(&args)
        .current_dir(&dir)
        .env("VPSC_EDITION", edition)
        // 只从安装目录加载程序：用户环境里的 NODE_OPTIONS（--require 预加载）/ NODE_PATH 不带进来（台账 #16 / I6）
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    if let Err(e) = r {
        alert(&format!("启动失败：{}\n日志：{}", e, log_path.display()));
    }
}
