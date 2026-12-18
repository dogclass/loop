// 安卓家里直连。只有安装包内的启动脚本能把加密握手中的公钥交进来。
// 后续清单必须由同一把钥匙签名，原生网络只用已核对的 SocketAddrV4。
use ed25519_dalek::{Signature, VerifyingKey};
use std::io::{Read, Write};
use std::net::{SocketAddrV4, TcpStream};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PORT: u16 = 43921;
const MAX_REPLY: usize = 1 << 20;
const LIFETIME: Duration = Duration::from_secs(120);

// 目标 SDK 37。只在收到第一份非空且已验签的地址清单时，在安卓主线程询问一次。
// 权限框不阻塞握手。系统拒绝连接时沿用中继，获准后下一轮探测自动切回。
#[cfg(target_os = "android")]
pub fn request_permission(webview: tauri::Webview) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static ASKED: AtomicBool = AtomicBool::new(false);
    if ASKED.load(Ordering::Relaxed) { return; }
    let _ = webview.with_webview(|view| {
        view.jni_handle().exec(|env, activity, _| {
            if ASKED.swap(true, Ordering::Relaxed) { return; }
            let result = (|| {
                if env.get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?.i()? < 37 {
                    return Ok(());
                }
                let name = env.new_string("android.permission.ACCESS_LOCAL_NETWORK")?;
                let status = env.call_method(
                    activity, "checkSelfPermission", "(Ljava/lang/String;)I", &[(&name).into()],
                )?;
                if status.i()? == 0 { return Ok(()); }
                let permissions = env.new_object_array(1, "java/lang/String", &name)?;
                env.call_method(
                    activity, "requestPermissions", "([Ljava/lang/String;I)V",
                    &[(&permissions).into(), 43921_i32.into()],
                ).map(|_| ())
            })();
            if result.is_err() {
                let _ = env.exception_clear();
            }
        });
    });
}

pub struct Gate {
    proof: String,
    current: Mutex<Option<Routes>>,
}

struct Routes {
    phone: String,
    session: String,
    serial: u64,
    key: VerifyingKey,
    addresses: Vec<SocketAddrV4>,
    since: Instant,
}

fn identifier(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn endpoint(s: &str) -> Option<SocketAddrV4> {
    let addr = s.parse::<SocketAddrV4>().ok()?;
    let [a, b, _, _] = addr.ip().octets();
    let tail = a == 100 && (64..=127).contains(&b);
    (addr.port() == PORT && addr.to_string() == s && (addr.ip().is_private() || tail)).then_some(addr)
}

impl Gate {
    #[cfg(target_os = "android")]
    pub fn new() -> Self {
        let mut random = [0u8; 32];
        let proof = match std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut random)) {
            Ok(()) => random.iter().map(|b| format!("{b:02x}")).collect(),
            Err(_) => String::new(), // 不能生成启动凭据时只走中继
        };
        Self { proof, current: Mutex::new(None) }
    }

    #[cfg(target_os = "android")]
    pub fn script(&self) -> String {
        include_str!("../../web/direct.js").replace("__LOOP_DIRECT_BOOT__", &self.proof)
    }

    pub fn install(&self, proof: &str, body: &str, key: &str, sig: &str) -> Option<Vec<u8>> {
        if body.len() > 512 || self.proof.is_empty() {
            return None;
        }
        let mut fields = body.split('|');
        if fields.next()? != "loop-direct:v1" { return None; }
        let phone = fields.next()?;
        let session = fields.next()?;
        let serial = fields.next()?.parse::<u64>().ok()?;
        let list = fields.next()?;
        if fields.next().is_some() || !phone.starts_with("rp_") || phone.len() != 15 || !identifier(phone)
            || !(16..=64).contains(&session.len()) || !identifier(session) {
            return None;
        }
        let key = VerifyingKey::from_bytes(&super::hex::<32>(key)?).ok()?;
        let mut current = self.current.lock().ok()?;
        if serial == 0 {
            // 同一轮握手不能重装首份清单，避免把已经撤下的地址加回来。
            if proof != self.proof || current.as_ref().is_some_and(|r| r.session == session) {
                return None;
            }
        } else {
            let pinned = current.as_ref()?;
            if pinned.key != key || pinned.phone != phone || pinned.session != session || serial <= pinned.serial {
                return None;
            }
        }
        let signature = Signature::from_bytes(&super::hex::<64>(sig)?);
        key.verify_strict(body.as_bytes(), &signature).ok()?;
        let mut addresses = Vec::new();
        if !list.is_empty() {
            for entry in list.split(',') {
                let addr = endpoint(entry)?;
                if addresses.len() >= 8 || addresses.contains(&addr) { return None; }
                addresses.push(addr);
            }
        }
        // 返回给选路器的只有各项的优先级。0 是局域网，1 是 Tailscale。
        let tiers = addresses.iter().map(|a| u8::from(!a.ip().is_private())).collect();
        *current = Some(Routes {
            phone: phone.into(), session: session.into(), serial, key, addresses, since: Instant::now(),
        });
        Some(tiers)
    }

    pub fn clear(&self, session: &str) {
        if let Ok(mut current) = self.current.lock() {
            if current.as_ref().is_some_and(|r| r.session == session) { *current = None; }
        }
    }

    fn target(&self, session: &str, serial: u64, slot: usize) -> Option<(SocketAddrV4, String)> {
        let current = self.current.lock().ok()?;
        let r = current.as_ref()?;
        if session != r.session || serial != r.serial || r.since.elapsed() >= LIFETIME { return None; }
        Some((*r.addresses.get(slot)?, r.phone.clone()))
    }

    pub fn post(
        &self,
        session: &str,
        serial: u64,
        slot: usize,
        data: &str,
        probe: bool,
    ) -> Option<String> {
        if !(39..=360000).contains(&data.len()) || !identifier(data) { return None; }
        let (addr, phone) = self.target(session, serial, slot)?;
        let deadline = Instant::now() + Duration::from_millis(if probe { 1800 } else { 4500 });
        let mut stream = TcpStream::connect_timeout(&addr.into(), Duration::from_millis(650)).ok()?;
        self.target(session, serial, slot)?; // 建连时可能已换过清单
        let body = format!(r#"{{"phone":"{phone}","data":"{data}"}}"#);
        let request = format!(
            "POST /phone/direct HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let mut rest = request.as_bytes();
        while !rest.is_empty() {
            stream.set_write_timeout(Some(deadline.checked_duration_since(Instant::now())?)).ok()?;
            let n = stream.write(rest).ok()?;
            if n == 0 { return None; }
            rest = &rest[n..];
        }
        let mut reply = Vec::new();
        let mut buf = [0u8; 16384];
        loop {
            stream.set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?)).ok()?;
            let n = stream.read(&mut buf).ok()?;
            if n == 0 { break; }
            if reply.len() + n > MAX_REPLY + 4096 { return None; }
            reply.extend_from_slice(&buf[..n]);
        }
        self.target(session, serial, slot)?;
        response(&reply)
    }
}

// 不使用系统代理、DNS 或重定向。只接受电脑发出的定长密文，最终仍须通过 AES-GCM 和本次随机数核对。
fn response(bytes: &[u8]) -> Option<String> {
    let (head, data) = std::str::from_utf8(bytes).ok()?.split_once("\r\n\r\n")?;
    if head.len() > 4096 || !(39..=MAX_REPLY).contains(&data.len()) || !identifier(data) { return None; }
    let mut lines = head.split("\r\n");
    if lines.next()? != "HTTP/1.1 200 OK" { return None; }
    let mut length = None;
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("transfer-encoding") { return None; }
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() { return None; }
            length = Some(value.trim().parse::<usize>().ok()?);
        }
    }
    (length == Some(data.len())).then(|| data.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    const SESSION: &str = "1234567890abcdef";
    const LAN: &str = "192.168.1.3:43921";
    const TAIL: &str = "100.99.0.9:43921";

    fn grant(seed: u8, serial: u64, list: &str) -> (String, String, String) {
        let signing = SigningKey::from_bytes(&[seed; 32]);
        let body = format!("loop-direct:v1|rp_abcdefghijkl|{SESSION}|{serial}|{list}");
        let hex = |raw: &[u8]| raw.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let sig = hex(&signing.sign(body.as_bytes()).to_bytes());
        (body, hex(signing.verifying_key().as_bytes()), sig)
    }

    #[test]
    fn accepts_desktop_signature() {
        // local/phone-direct.js 用测试密钥 Buffer.alloc(32, 7) 和这两张网卡生成。
        let gate = Gate { proof: "boot".into(), current: Mutex::new(None) };
        let body = format!("loop-direct:v1|rp_abcdefghijkl|{SESSION}|0|{LAN},{TAIL}");
        let key = "22b0a58cb79ff16a87d195e63098172473ca67d7956090ed27d57b28041bb9d6";
        let sig = "30907f3287a84663a752799b94dbb7f133a15a653fb35907a62905e3350ca3cf\
                   eec34b8e7e7c97ec23c9f72ad0775f6fc7d627b9089f05d8559a9d3528b9ff02";
        assert_eq!(gate.install("boot", &body, key, sig), Some(vec![0, 1]));
    }

    #[test]
    fn only_the_pinned_desktop_can_issue_targets() {
        let gate = Gate { proof: "boot".into(), current: Mutex::new(None) };
        let (body, key, sig) = grant(1, 0, &format!("{LAN},{TAIL}"));
        assert!(gate.install("", &body, &key, &sig).is_none());
        assert!(gate.target(SESSION, 0, 0).is_none());
        assert!(gate.install("boot", &body.replace(LAN, "10.0.0.1:43921"), &key, &sig).is_none());
        assert_eq!(gate.install("boot", &body, &key, &sig), Some(vec![0, 1]));
        assert_eq!(gate.target(SESSION, 0, 0).unwrap().0.to_string(), LAN);
        assert_eq!(gate.target(SESSION, 0, 1).unwrap().0.to_string(), TAIL);
        assert!(gate.target(SESSION, 0, 2).is_none());
        assert!(gate.post(SESSION, 0, 2, &"A".repeat(40), true).is_none());
        assert!(gate.target("another-session", 0, 0).is_none());
        assert!(gate.post(SESSION, 0, 1, "x\r\nHost: other", false).is_none());
        let (bad, _, bad_sig) = grant(1, 1, "192.168.1.3:80");
        assert!(gate.install("", &bad, &key, &bad_sig).is_none());
        let (dup, _, dup_sig) = grant(1, 1, &format!("{LAN},{LAN}"));
        assert!(gate.install("", &dup, &key, &dup_sig).is_none());
        let (fake, other, sig) = grant(2, 1, LAN);
        assert!(gate.install("", &fake, &other, &sig).is_none());
        let (next, key, sig) = grant(1, 1, TAIL);
        assert_eq!(gate.install("", &next, &key, &sig), Some(vec![1]));
        assert!(gate.install("", &next, &key, &sig).is_none());
        assert!(gate.target(SESSION, 0, 0).is_none());
        assert_eq!(gate.target(SESSION, 1, 0).unwrap().0.to_string(), TAIL);
        gate.current.lock().unwrap().as_mut().unwrap().since -= LIFETIME;
        assert!(gate.target(SESSION, 1, 0).is_none());
        let (off, key, sig) = grant(1, 2, "");
        assert_eq!(gate.install("", &off, &key, &sig), Some(vec![]));
        assert!(gate.target(SESSION, 2, 0).is_none());
        let (old, key, sig) = grant(1, 0, LAN);
        assert!(gate.install("boot", &old, &key, &sig).is_none());
        gate.clear(SESSION);
        let (later, key, sig) = grant(1, 3, LAN);
        assert!(gate.install("", &later, &key, &sig).is_none());
    }

    #[test]
    fn rejects_other_ports_names_ranges_and_redirects() {
        for bad in ["10.0.0.2:80", "localhost:43921", "0.0.0.0:43921", "127.0.0.1:43921",
            "172.32.1.1:43921", "100.63.1.1:43921", "100.128.0.1:43921", "8.8.8.8:43921",
            "169.254.169.254:43921", "[::1]:43921", "10.0.0.1:43921/other", "10.0.0.1:43921\r\n"] {
            assert!(endpoint(bad).is_none(), "{bad}");
        }
        let data = "A".repeat(40);
        let ok = format!("HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{data}");
        assert_eq!(response(ok.as_bytes()), Some(data));
        assert!(response(ok.replace("200 OK", "302 Found\r\nLocation: http://localhost/").as_bytes()).is_none());
        assert!(response(ok.replace("40", "41").as_bytes()).is_none());
    }
}
