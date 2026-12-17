// VPS 控制台的程序窗口（个人版、发行版共用；由 local/server.js 启动）
//
//   vpsc-window.exe --url http://127.0.0.1:3900/ --data <WebView2 数据目录> [--width 1480 --height 940]
//
// - 用系统自带的 WebView2（Win10/11 都有）显示页面；窗口、图标、任务栏都是「VPS 控制台」自己的。
// - 只开本机地址（127.0.0.1 / localhost）；页面里 window.open 本机地址 → 再开一个本程序窗口，
//   外网地址 → 交给系统默认浏览器。
// - 页面里的全屏（远程桌面「全屏」按钮）→ 整个窗口无边框全屏。
// - 剪贴板读权限直接放行（粘贴截图到远程桌面要用）。
// - 没有系统标题栏：页面自己画顶栏（public/titlebar.js），拖动 / 缩放 / 最小化 / 最大化 / 关闭经 window.ipc 发过来；
//   最大化状态变了回调页面里的 vpscWinState，好换按钮图标。
//   页面里 window.open 出来的窗口（如工作台单独窗口，内容不是本控制台的页面、没有自绘顶栏）带 --native，保留系统标题栏。
// - 窗口关掉 = 本进程退出；server.js 靠这个判断「窗口关了」。
// - WebView2 起不来（极少见，系统里没 Edge 内核）→ 退出码 3，server.js 退回用 Edge/Chrome 的应用窗口。
#![windows_subsystem = "windows"]

use std::env;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows};
use tao::window::{Fullscreen, Icon, ResizeDirection, WindowBuilder};
use webview2_com::ContainsFullScreenElementChangedEventHandler;
use windows::core::{BOOL, HSTRING, PCWSTR};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use wry::{NewWindowResponse, WebContext, WebViewBuilder, WebViewExtWindows};

const TITLE: &str = match option_env!("VPSC_BUILD_NAME") { Some(name) => name, None => "VPS 控制台" };
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

enum Ev {
    Title(String),
    Fullscreen(bool),
    // （发消息的页面网址，消息）
    Win(String, String),
}

// 带 --isolate-preview 时注入每个框架的脚本（WebView2 上初始化脚本总会进子框架，所以自己分顶层和子框架）：
// - 顶层页面：告诉界面「这个窗口能隔离预览」，界面才出「试运行脚本」开关；
// - 子框架（回环里只有 HTML 预览）：在页面自己的脚本之前把 WebRTC 入口删掉。安全头管不到 WebRTC，
//   启动参数也关不掉（实测 webrtc 'block'、force-webrtc-ip-handling-policy、disable-webrtc 都照样发包）；
//   隔离框拿不到别的框的全局对象（实测 SecurityError），删掉以后页面没有办法再建连接。
const ISOLATE_JS: &str = "(function(){var t=false;try{t=window===window.top}catch(e){}if(t){window.vpscWin={v:2,runPreview:1};return}var k=['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCIceTransport','RTCDtlsTransport','RTCSctpTransport','WebTransport'];for(var i=0;i<k.length;i++){try{delete window[k[i]]}catch(e){}try{Object.defineProperty(window,k[i],{value:undefined,configurable:false,writable:false})}catch(e){}}})();";

// http://主机:端口 这一段（小写）；不是 http 网址、带用户名的都不认
fn origin_of(u: &str) -> Option<String> {
    let rest = u.strip_prefix("http://")?;
    let auth = rest.split(|c| c == '/' || c == '\\' || c == '?' || c == '#').next().unwrap_or("");
    if auth.is_empty() || auth.contains('@') { return None; }
    Some(auth.to_ascii_lowercase())
}

// 窗口消息（拖动、最小化、关闭…）只认控制台自己的页面。页面里嵌的框也拿得到 window.ipc：
// 别的端口（终端、桌面）、about:srcdoc 来源对不上；同一个地址下的隔离预览 /preview-run/… 单独排除。
fn from_console(src: &str, top: &str) -> bool {
    let (a, b) = match (origin_of(src), origin_of(top)) { (Some(a), Some(b)) => (a, b), _ => return false };
    if a != b { return false; }
    let path = &src["http://".len() + a.len()..];
    !path.to_ascii_lowercase().starts_with("/preview-run")
}

fn arg(name: &str) -> Option<String> {
    let a: Vec<String> = env::args().collect();
    a.iter().position(|x| x == name).and_then(|i| a.get(i + 1).cloned())
}

// 只认 http://127.0.0.1 或 localhost（端口任意）。按网址结构取主机名，不能只比前缀：
// http://127.0.0.1:1@evil.com/ 的真实主机是 evil.com（前面那段是用户名和密码）
fn is_local(u: &str) -> bool {
    let rest = match u.strip_prefix("http://") { Some(r) => r, None => return false };
    let auth = rest.split(|c| c == '/' || c == '\\' || c == '?' || c == '#').next().unwrap_or("");
    if auth.contains('@') { return false; }
    let (host, port) = match auth.rsplit_once(':') { Some((h, p)) => (h, p), None => (auth, "") };
    if !port.chars().all(|c| c.is_ascii_digit()) { return false; }
    let host = host.to_ascii_lowercase();
    let console_host = host.strip_prefix("vpsc-").and_then(|h| h.strip_suffix(".localhost"))
        .map_or(false, |id| id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()));
    host == "127.0.0.1" || host == "localhost" || console_host
}

// 页面边缘那几像素发来的缩放方向
fn resize_dir(s: &str) -> Option<ResizeDirection> {
    Some(match s {
        "n" => ResizeDirection::North, "s" => ResizeDirection::South,
        "e" => ResizeDirection::East, "w" => ResizeDirection::West,
        "ne" => ResizeDirection::NorthEast, "nw" => ResizeDirection::NorthWest,
        "se" => ResizeDirection::SouthEast, "sw" => ResizeDirection::SouthWest,
        _ => return None,
    })
}

fn open_external(u: &str) {
    if !(u.starts_with("http://") || u.starts_with("https://")) { return; }
    unsafe {
        ShellExecuteW(None, &HSTRING::from("open"), &HSTRING::from(u), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_messages_only_from_console_page() {
        let top = "http://127.0.0.1:3900/#/code/abc";
        assert!(from_console("http://127.0.0.1:3900/", top));
        assert!(from_console("http://127.0.0.1:3900/?x=1#/flow", top));
        assert!(from_console("http://LOCALHOST:3900/", "http://localhost:3900/"));
        // 同一个地址下的隔离预览
        assert!(!from_console("http://127.0.0.1:3900/preview-run/abcdef", top));
        assert!(!from_console("http://127.0.0.1:3900/Preview-Run/abcdef", top));
        // 别的端口（终端、桌面、工作台）、别的主机、非 http、带用户名
        assert!(!from_console("http://127.0.0.1:17681/_vpsc/open/", top));
        assert!(!from_console("http://localhost:3900/", top));
        assert!(!from_console("about:srcdoc", top));
        assert!(!from_console("about:blank", top));
        assert!(!from_console("https://127.0.0.1:3900/", top));
        assert!(!from_console("http://127.0.0.1:3900@evil.example/", top));
        assert!(!from_console("", top));
        // 顶层网址取不到时一律不认
        assert!(!from_console("http://127.0.0.1:3900/", ""));
    }
}

fn main() {
    let mut url = arg("--url").unwrap_or_else(|| "http://127.0.0.1:3900/".into());
    // 启动票只从父进程的匿名管道接收，进程命令行里只放 stdin 标记。
    if url == "stdin" {
        url.clear();
        if std::io::stdin().take(4096).read_to_string(&mut url).is_err() { std::process::exit(2); }
    }
    if !is_local(&url) { std::process::exit(2); }
    let data = arg("--data").map(PathBuf::from);
    let w: f64 = arg("--width").and_then(|s| s.parse().ok()).unwrap_or(1480.0);
    let native = env::args().any(|x| x == "--native");
    // 回环窗口带这个参数（local/server.js）；3900 控制台不带，行为不变（它的视频桌面框要用 WebRTC）
    let isolate = env::args().any(|x| x == "--isolate-preview");
    let h: f64 = arg("--height").and_then(|s| s.parse().ok()).unwrap_or(940.0);

    let event_loop = EventLoopBuilder::<Ev>::with_user_event().build();
    let icon = Icon::from_resource(1, None).ok();
    let window = match WindowBuilder::new()
        .with_title(TITLE)
        .with_inner_size(LogicalSize::new(w, h))
        .with_window_icon(icon.clone())
        .with_taskbar_icon(icon)
        .with_decorations(native)
        .with_undecorated_shadow(!native)
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(_) => std::process::exit(3),
    };

    let me = env::current_exe().ok();
    let data_for_popup = data.clone();
    let mut ctx = WebContext::new(data);
    let p_title = event_loop.create_proxy();
    let p_ipc = event_loop.create_proxy();
    let webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_url(&url)
        .with_clipboard(true)
        // 告诉页面：在自己的窗口里，没有系统标题栏，要自己画顶栏
        .with_initialization_script_for_main_only(if native { "" } else if isolate { ISOLATE_JS } else { "window.vpscWin={v:1};" }, true)
        .with_ipc_handler(move |req| { let _ = p_ipc.send_event(Ev::Win(req.uri().to_string(), req.body().clone())); })
        .with_new_window_req_handler(move |u, _| {
            if is_local(&u) {
                if let Some(me) = &me {
                    let mut c = Command::new(me);
                    c.arg("--url").arg(&u).arg("--native");
                    if let Some(d) = &data_for_popup { c.arg("--data").arg(d); }
                    let _ = c.creation_flags(CREATE_NO_WINDOW).spawn();
                }
            } else {
                open_external(&u);
            }
            NewWindowResponse::Deny
        })
        // 顶层页面只许在本机控制台里跳；外面的网址（工作台、终端里的链接等）交给系统浏览器
        .with_navigation_handler(|u| {
            if is_local(&u) || u.starts_with("about:") { return true; }
            open_external(&u);
            false
        })
        .with_document_title_changed_handler(move |t| { let _ = p_title.send_event(Ev::Title(t)); })
        .build(&window);
    let webview = match webview {
        Ok(v) => v,
        Err(_) => std::process::exit(3),
    };

    // 页面全屏 ↔ 窗口全屏
    let p_full = event_loop.create_proxy();
    unsafe {
        let mut token = 0i64;
        let _ = webview.webview().add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(s) = sender {
                    let mut on = BOOL::default();
                    s.ContainsFullScreenElement(&mut on)?;
                    let _ = p_full.send_event(Ev::Fullscreen(on.as_bool()));
                }
                Ok(())
            })),
            &mut token,
        );
    }

    let mut last_max: Option<bool> = None;
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let _keep = &webview;
        let check = matches!(event, Event::WindowEvent { event: WindowEvent::Resized(_), .. } | Event::UserEvent(Ev::Win(..)));
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => *flow = ControlFlow::Exit,
            Event::UserEvent(Ev::Title(t)) => window.set_title(if t.trim().is_empty() { TITLE } else { &t }),
            Event::UserEvent(Ev::Fullscreen(on)) => window.set_fullscreen(if on { Some(Fullscreen::Borderless(None)) } else { None }),
            Event::UserEvent(Ev::Win(src, _)) if !from_console(&src, &webview.url().unwrap_or_default()) => {}
            Event::UserEvent(Ev::Win(_, m)) => match m.as_str() {
                "drag" => { let _ = window.drag_window(); }
                "min" => window.set_minimized(true),
                "max" => window.set_maximized(!window.is_maximized()),
                "close" => *flow = ControlFlow::Exit,
                "state" => last_max = None,
                r => if let Some(d) = resize_dir(r) { if !window.is_maximized() { let _ = window.drag_resize_window(d); } },
            },
            _ => {}
        }
        // 最大化状态变了（含双击顶栏、贴边拖动、Win+↑）→ 告诉页面换按钮图标
        if check {
            let m = window.is_maximized();
            if last_max != Some(m) { last_max = Some(m); let _ = webview.evaluate_script(&format!("window.vpscWinState&&vpscWinState({{max:{}}})", m)); }
        }
    });
}
