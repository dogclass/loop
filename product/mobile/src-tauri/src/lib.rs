// 回环手机版外壳：把同一套界面装进系统的网页视图，补上扫码、核对在线更新签名、打开下载地址和安卓家里直连。
// 直连的地址限制由原生端执行，业务权限仍由电脑判断。

use ed25519_dalek::pkcs8::DecodePublicKey;
use ed25519_dalek::{Signature, VerifyingKey};
#[cfg(any(target_os = "android", test))]
mod direct;

// 和电脑版在线更新同一把发布密钥（私钥只在负责人电脑上，公钥进仓库）。手机壳和新版安装包的清单都要它签过才认。
const UPDATE_PUBKEY: &str = include_str!("../../../update-pubkey.pem");

fn hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    let b = s.as_bytes();
    if b.len() != N * 2 || !b.iter().all(u8::is_ascii_hexdigit) { return None; }
    let mut out = [0u8; N];
    for (i, pair) in b.chunks(2).enumerate() {
        out[i] = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    Some(out)
}

fn verify(body: &str, sig: &str) -> bool {
    let Ok(key) = VerifyingKey::from_public_key_pem(UPDATE_PUBKEY) else { return false };
    let Some(raw) = hex(sig) else { return false };
    key.verify_strict(body.as_bytes(), &Signature::from_bytes(&raw)).is_ok()
}

/// 在线更新清单的签名核对：body 是清单原文（签名就签在这串字节上），sig 是 128 位十六进制。
/// 放在 Rust 里核：国内不少手机的系统网页视图版本旧，网页里的 WebCrypto 不一定支持 Ed25519。
#[tauri::command]
fn verify_release(body: String, sig: String) -> bool {
    body.len() <= 256 * 1024 && sig.len() <= 200 && verify(&body, &sig)
}

#[cfg(target_os = "android")]
type Direct = std::sync::Arc<direct::Gate>;

#[cfg(target_os = "android")]
#[tauri::command]
fn phone_direct_routes(
    state: tauri::State<'_, Direct>,
    webview: tauri::Webview,
    proof: String,
    body: String,
    key: String,
    sig: String,
) -> Option<Vec<u8>> {
    let tiers = state.install(&proof, &body, &key, &sig)?;
    if !tiers.is_empty() {
        direct::request_permission(webview);
    }
    Some(tiers)
}

#[cfg(target_os = "android")]
#[tauri::command]
fn phone_direct_clear(state: tauri::State<'_, Direct>, session: String) {
    state.clear(&session);
}

// 不接受网址、地址、端口、路径、请求头或手机编号。只能选当前已验签清单里的某一项。
#[cfg(target_os = "android")]
#[tauri::command]
async fn phone_direct(
    state: tauri::State<'_, Direct>,
    session: String,
    serial: u64,
    slot: usize,
    data: String,
    probe: bool,
) -> Result<String, ()> {
    let gate = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || gate.post(&session, serial, slot, &data, probe))
        .await
        .map_err(|_| ())?
        .ok_or(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = {
        let gate = Direct::new(direct::Gate::new());
        builder
            .append_invoke_initialization_script(gate.script())
            .manage(gate)
            .invoke_handler(tauri::generate_handler![
                verify_release, phone_direct_routes, phone_direct_clear, phone_direct
            ])
    };
    #[cfg(not(target_os = "android"))]
    let builder = builder.invoke_handler(tauri::generate_handler![verify_release]);
    builder
        .setup(|_app| {
            #[cfg(mobile)]
            {
                _app.handle().plugin(tauri_plugin_barcode_scanner::init())?;
                _app.handle().plugin(tauri_plugin_opener::init())?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("回环手机版启动失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_garbage() {
        assert!(VerifyingKey::from_public_key_pem(UPDATE_PUBKEY).is_ok(), "公钥要能读");
        assert!(!verify("{}", "not hex"));
        assert!(!verify("{}", &"0".repeat(128)));
        assert!(!verify("{}", &"zz".repeat(64)));
        assert!(!verify_release("x".repeat(300 * 1024), "0".repeat(128)));
    }

    // 用真的发布私钥签的样例（tools/test/mobile-update.test.js 会生成并校对同一份）
    #[test]
    fn accepts_real_signature_when_given() {
        if let (Ok(body), Ok(sig)) = (std::env::var("LOOP_SIG_BODY"), std::env::var("LOOP_SIG_HEX")) {
            assert!(verify(&body, &sig));
            assert!(!verify(&(body + " "), &sig));
        }
    }
}
