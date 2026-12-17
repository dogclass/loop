// 回环手机版外壳：只负责把同一套界面装进系统的网页视图，再补上网页做不了的几样（扫码、核对在线更新的签名、
// 用系统浏览器打开新版安装包的下载地址；之后是常驻通知栏的「正在值守」）。界面和权限判断都不在这里。

use ed25519_dalek::pkcs8::DecodePublicKey;
use ed25519_dalek::{Signature, VerifyingKey};

// 和电脑版在线更新同一把发布密钥（私钥只在负责人电脑上，公钥进仓库）。手机壳和新版安装包的清单都要它签过才认。
const UPDATE_PUBKEY: &str = include_str!("../../../update-pubkey.pem");

fn hex64(s: &str) -> Option<[u8; 64]> {
    let b = s.as_bytes();
    if b.len() != 128 { return None; }
    let mut out = [0u8; 64];
    for (i, pair) in b.chunks(2).enumerate() {
        out[i] = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    Some(out)
}

fn verify(body: &str, sig: &str) -> bool {
    let Ok(key) = VerifyingKey::from_public_key_pem(UPDATE_PUBKEY) else { return false };
    let Some(raw) = hex64(sig) else { return false };
    key.verify_strict(body.as_bytes(), &Signature::from_bytes(&raw)).is_ok()
}

/// 在线更新清单的签名核对：body 是清单原文（签名就签在这串字节上），sig 是 128 位十六进制。
/// 放在 Rust 里核：国内不少手机的系统网页视图版本旧，网页里的 WebCrypto 不一定支持 Ed25519。
#[tauri::command]
fn verify_release(body: String, sig: String) -> bool {
    body.len() <= 256 * 1024 && sig.len() <= 200 && verify(&body, &sig)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![verify_release])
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
