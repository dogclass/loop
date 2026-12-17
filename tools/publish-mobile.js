#!/usr/bin/env node
'use strict';
// 发回环手机 App 的在线更新（和电脑版同一个存储桶、同一把发布私钥；App 怎么用见 product/mobile/web/boot.js）：
//   node tools/publish-mobile.js shell [--version 1.2.20.1] [--dry]
//       发手机界面（product/mobile/shell/m.* + App 专用的 app.js / app.css）：装了的 App 后台下载，下次打开就是新界面。
//       界面没变就什么都不传。默认版本号取 VERSION；同一版本号下界面又改了，用第四段（1.2.20.1）。
//       电脑版 `publish-update.js --edition loop` 发完会自动跑这一步。
//   node tools/publish-mobile.js apk [<安装包.apk>] [--force] [--dry]
//       发新安装包：App 底部出一条「下载安装」。不给文件就从 GitHub 取当前提交构建好的正式包（要装 gh）。
//       发之前核对安装包的签名证书是不是回环的正式证书（docs/ops-private-mobile.md 记着指纹）。
//   node tools/publish-mobile.js cors
//       给存储桶加跨域规则：App 的网页视图读更新清单要它（只放行 App 自己的来源、只读），只用设一次。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { putTo, CRED } = require('./publish-update.js');

const ROOT = path.resolve(__dirname, '..');
const arg = (k, d = '') => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const die = (m) => { console.error('✗ ' + m); process.exit(1); };
const fail = (m) => { throw new Error(m); };
const VER = /^\d+(\.\d+){2,3}$/;
// 安卓正式签名证书的 SHA-256（docs/ops-private-mobile.md）
const CERT = 'A4:16:3D:5D:6B:2C:FE:7B:0E:02:20:94:52:9A:D4:A3:40:19:92:58:9B:62:B2:F8:E9:72:55:49:F9:B2:1C:B5';
const APP_ORIGINS = ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'];
const TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', html: 'text/html; charset=utf-8' };

function feedInfo() {
  const feed = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8')).loopFeed || '';
  const fm = /^https:\/\/([a-z0-9-]+)\.oss-([a-z0-9-]+)\.aliyuncs\.com\/(.*)latest\.json$/.exec(feed);
  if (!fm) fail('product/update.json 的 loopFeed 不是 OSS 地址：' + (feed || '（空）'));
  const [, bucket, region, prefix] = fm;
  return { bucket, region, prefix, base: `https://${bucket}.oss-${region}.aliyuncs.com/${prefix}` };
}
function vcmp(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
  return 0;
}
function signer() {
  const keyFile = process.env.VPSC_SIGN_KEY || path.join(os.homedir(), '.vpsc-release', 'update_ed25519.pem');
  if (!fs.existsSync(keyFile)) fail('找不到更新签名私钥 ' + keyFile + '（和电脑版打包用的是同一把，从备份恢复）');
  return crypto.createPrivateKey(fs.readFileSync(keyFile));
}
// 清单 = {body: JSON 原文, sig: 对 body 的 Ed25519 签名（十六进制）}；用随包的公钥验一遍，钥匙不是一对就别传
function signed(obj, key, pubkey = fs.readFileSync(path.join(ROOT, 'product', 'update-pubkey.pem'), 'utf8')) {
  const body = JSON.stringify(obj);
  const sig = crypto.sign(null, Buffer.from(body), key).toString('hex');
  if (!crypto.verify(null, Buffer.from(body), pubkey, Buffer.from(sig, 'hex'))) fail('签名私钥和仓库里的公钥（product/update-pubkey.pem）不是一对');
  return Buffer.from(JSON.stringify({ body, sig }) + '\n');
}
const parseSigned = (buf) => (buf ? JSON.parse(JSON.parse(buf).body) : null);

// 匿名读桶（和 App 一样）：不存在返回 null
function bucketIo(info, cred) {
  return {
    async get(key) {
      const r = await fetch(info.base + key, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (r.status === 404) return null;
      if (!r.ok) fail(`读 ${key} 失败：HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    },
    async has(key, sha256) {
      const r = await fetch(info.base + key, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
      if (r.status === 404) return false;
      if (!r.ok) fail(`查 ${key} 失败：HTTP ${r.status}`);
      return !sha256 || r.headers.get('x-oss-meta-sha256') === sha256;
    },
    put: (key, buf, type, extra) => putTo(info, cred(), info.prefix + key, buf, type, extra),
  };
}
const loadCred = () => {
  if (!fs.existsSync(CRED)) fail('还没配 AccessKey：先运行 node tools/publish-update.js --setup');
  return JSON.parse(fs.readFileSync(CRED, 'utf8'));
};

// ---------------------------------------------------------------- 手机界面
// io: { get(key) → Buffer|null, has(key, sha256) → bool, put(key, buf, type, extra) }
async function publishShell({ io, key, version, pubkey, log = console.log }) {
  const { build } = require('../product/mobile/build-web.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-shell-'));
  try {
    const { manifest, shell } = build({ out: tmp, version });
    const prev = parseSigned(await io.get('mobile/shell.json'));
    const same = (a, b) => JSON.stringify(a.files.map(f => [f.path, f.sha256]).sort()) === JSON.stringify(b.files.map(f => [f.path, f.sha256]).sort());
    if (prev && prev.minApp === manifest.minApp && same(prev, manifest)) {
      log(`手机界面没变（线上 ${prev.version}），不用发`);
      return { skipped: true, version: prev.version };
    }
    if (prev && vcmp(manifest.version, prev.version) <= 0) {
      fail(`手机界面线上已是 ${prev.version}，要发的是 ${manifest.version}：界面又改了就用更高的版本号，比如 --version ${prev.version.split('.').slice(0, 3).join('.')}.${Number(prev.version.split('.')[3] || 0) + 1}`);
    }
    // 文件按内容存（文件名就是 sha256），永不覆盖；清单最后传（清单在，文件一定在）
    for (const f of manifest.files) {
      const k = 'mobile/shell/' + f.sha256;
      if (await io.has(k)) continue;
      log('  上传 ' + f.path);
      await io.put(k, shell.get(f.path), TYPES[f.path.split('.').pop()] || 'application/octet-stream', { 'cache-control': 'public, max-age=31536000, immutable' });
    }
    await io.put('mobile/shell.json', signed(manifest, key, pubkey), 'application/json', { 'cache-control': 'no-cache' });
    log(`✓ 手机界面 ${manifest.version} 已发布（装了的 App 下次打开就是新界面，最低要安装包 ${manifest.minApp}）`);
    return { skipped: false, version: manifest.version };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- 安装包
// 从 APK 签名块（v2 / v3）取签名证书的 SHA-256。只为发错包时拦一下；安装时真正把关的是安卓系统
// （证书不同的包装不上去覆盖）。
function apkCert(b) {
  let e = b.length - 22;
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) fail('不是安装包（zip 结构不对）');
  const cd = b.readUInt32LE(e + 16);
  if (cd < 32 || b.toString('latin1', cd - 16, cd) !== 'APK Sig Block 42') fail('安装包没有 v2 / v3 签名');
  const end = cd - 24;
  let p = cd - Number(b.readBigUInt64LE(end)) - 8 + 8;
  const lp = (o) => [b.readUInt32LE(o), o + 4];
  const fps = [];
  while (p < end) {
    const len = Number(b.readBigUInt64LE(p)), id = b.readUInt32LE(p + 8);
    if (id === 0x7109871a || id === 0xf05368c0) {
      const [, signers] = lp(p + 12);
      const [, signer] = lp(signers);
      const [, data] = lp(signer);
      const [nDig, digests] = lp(data);
      const [, certs] = lp(digests + nDig);
      const [nCert, cert] = lp(certs);
      fps.push(crypto.createHash('sha256').update(b.subarray(cert, cert + nCert)).digest('hex').toUpperCase().match(/../g).join(':'));
    }
    p += 8 + len;
  }
  if (!fps.length) fail('安装包没有 v2 / v3 签名');
  return fps;
}
function fromCi() {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const runs = JSON.parse(execFileSync('gh', ['run', 'list', '--workflow', 'mobile.yml', '--commit', sha, '--status', 'success', '--json', 'databaseId', '--limit', '1'], { cwd: ROOT, encoding: 'utf8' }));
  if (!runs.length) fail(`GitHub 上没有提交 ${sha.slice(0, 7)} 构建成功的手机版：先推上去等构建完，或者直接给安装包路径`);
  const dir = path.join(ROOT, 'out', 'loop-android-' + runs[0].databaseId);
  if (!fs.existsSync(dir)) execFileSync('gh', ['run', 'download', String(runs[0].databaseId), '-n', 'loop-android', '-D', dir], { cwd: ROOT, stdio: 'inherit' });
  const apk = fs.readdirSync(dir).find(f => /^loop-android-[\d.]+-release\.apk$/.test(f));
  if (!apk) fail('这次构建里没有正式包（loop-android-<版本>-release.apk）：签名 Secrets 配了吗');
  return path.join(dir, apk);
}
async function publishApk({ io, key, file, pubkey, force = false, now = Date.now(), cert = CERT, log = console.log }) {
  const name = path.basename(file);
  const version = (/^loop-android-(\d+\.\d+\.\d+)-release\.apk$/.exec(name) || [])[1];
  if (!version) fail('安装包文件名要是 loop-android-<版本>-release.apk（CI 出的就是）：' + name);
  const buf = fs.readFileSync(file);
  const fps = apkCert(buf);
  if (!fps.every(f => f === cert)) fail('安装包不是用回环正式证书签的：' + fps.join(' / ') + '\n  应该是 ' + cert);
  const prev = parseSigned(await io.get('android/latest.json'));
  if (prev) {
    const c = vcmp(version, prev.version);
    if (c < 0) fail(`版本倒退：线上已是 ${prev.version}，要发的是 ${version}`);
    if (c === 0 && !force) fail(`线上已经是 ${prev.version}：同一版本重发要加 --force`);
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const k = `android/loop-${version}.apk`;
  if (await io.has(k, sha256)) log('  安装包已在桶里');
  else {
    log(`  上传 ${k}（${(buf.length / 1024 ** 2).toFixed(1)} MB）`);
    await io.put(k, buf, 'application/vnd.android.package-archive', { 'x-oss-meta-sha256': sha256, 'content-disposition': `attachment; filename="loop-${version}.apk"` });
  }
  const m = { kind: 'loop-android', version, url: feedInfo().base + k, sha256, size: buf.length, issuedAt: now };
  await io.put('android/latest.json', signed(m, key, pubkey), 'application/json', { 'cache-control': 'no-cache' });
  log(`✓ 安装包 ${version} 已发布：装了老版本的 App 下次打开会提示下载`);
  return m;
}

// ---------------------------------------------------------------- 存储桶跨域规则
const CORS_XML = '<?xml version="1.0" encoding="UTF-8"?>\n<CORSConfiguration>\n  <CORSRule>\n' +
  APP_ORIGINS.map(o => `    <AllowedOrigin>${o}</AllowedOrigin>\n`).join('') +
  '    <AllowedMethod>GET</AllowedMethod>\n    <AllowedMethod>HEAD</AllowedMethod>\n    <MaxAgeSeconds>600</MaxAgeSeconds>\n  </CORSRule>\n' +
  '  <ResponseVary>true</ResponseVary>\n</CORSConfiguration>\n';
// 带子资源（?cors）的桶级请求：OSS V4 签名，规则同 publish-update.js 的 putTo
async function bucketCall(info, cred, method, sub, body = '') {
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = now.slice(0, 8);
  const headers = { 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD', 'x-oss-date': now };
  if (body) Object.assign(headers, { 'content-md5': crypto.createHash('md5').update(body).digest('base64'), 'content-type': 'application/xml' });
  const signedH = Object.keys(headers).sort();
  const canon = [method, `/${info.bucket}/`, sub, signedH.map(h => `${h}:${headers[h]}\n`).join(''), '', 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${day}/${info.region}/oss/aliyun_v4_request`;
  const sts = ['OSS4-HMAC-SHA256', now, scope, crypto.createHash('sha256').update(canon).digest('hex')].join('\n');
  const kk = hmac(hmac(hmac(hmac('aliyun_v4' + cred.accessKeySecret, day), info.region), 'oss'), 'aliyun_v4_request');
  headers.authorization = `OSS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope},Signature=${hmac(kk, sts).toString('hex')}`;
  const r = await fetch(`https://${info.bucket}.oss-${info.region}.aliyuncs.com/?${sub}`, { method, headers, body: body || undefined, signal: AbortSignal.timeout(20000) });
  return { status: r.status, text: await r.text() };
}
// 用 App 的每个来源匿名读一次清单，看存储桶回不回跨域头（和手机上一样的读法，不要权限）
async function corsLive(info) {
  for (const origin of APP_ORIGINS) {
    const r = await fetch(info.base + 'latest.json', { method: 'HEAD', headers: { origin }, signal: AbortSignal.timeout(20000) });
    if (r.headers.get('access-control-allow-origin') !== origin) return false;
  }
  return true;
}
async function setCors(log = console.log) {
  const info = feedInfo();
  // 规则在控制台建过（发布子账号一般读不了桶配置）就到此为止
  if (await corsLive(info)) return log('✓ 跨域规则已生效：App 能读到更新清单');
  const cred = loadCred();
  const cur = await bucketCall(info, cred, 'GET', 'cors');
  if (cur.status === 200 && !APP_ORIGINS.every(o => cur.text.includes(o))) {
    fail('存储桶已经有别的跨域规则，设新的会把它们覆盖。去 OSS 控制台「数据安全 → 跨域设置」手动加一条：\n  来源 ' + APP_ORIGINS.join('、') + '，方法 GET、HEAD');
  }
  if (cur.status === 200) log('跨域规则已经有了');
  else if (cur.status === 404) {
    const r = await bucketCall(info, cred, 'PUT', 'cors', CORS_XML);
    if (r.status !== 200) {
      const code = (/<Code>([^<]*)/.exec(r.text) || [])[1] || r.status;
      fail(`设不上跨域规则（${code}）。${code === 'AccessDenied' ? '发布用的子账号只有写文件的权限，' : ''}去 OSS 控制台「数据安全 → 跨域设置」手动建一条：\n  来源 ${APP_ORIGINS.join('、')}，允许方法 GET、HEAD，缓存时间 600 秒`);
    }
    log('已给存储桶加跨域规则');
  } else fail(`查跨域规则失败：HTTP ${cur.status} ${((/<Code>([^<]*)/.exec(cur.text) || [])[1] || '')}${cur.status === 403 ? '（子账号没有读桶配置的权限：到 OSS 控制台「数据安全 → 跨域设置」手动建，来源 ' + APP_ORIGINS.join('、') + '，方法 GET、HEAD）' : ''}`);
  // 再像 App 一样读一次，确认真的放行了
  log((await corsLive(info)) ? '✓ App 能读到更新清单了' : '! 规则设了但读的时候还没生效，过一两分钟再跑一次核对');
}

// ---------------------------------------------------------------- 命令行
function dryIo() {
  const out = path.join(ROOT, 'dist', 'mobile-update');
  return {
    get: async () => null, has: async () => false,
    async put(key, buf) { const f = path.join(out, key); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); }, // guard:ok 发布产物，不是状态文件
  };
}
async function main() {
  const cmd = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (cmd === 'cors') return setCors();
  if (cmd !== 'shell' && cmd !== 'apk') fail('用法：node tools/publish-mobile.js shell|apk|cors（见文件开头）');
  const info = feedInfo();
  const io = dry ? dryIo() : bucketIo(info, loadCred);
  const key = signer();
  if (cmd === 'shell') {
    const version = arg('version') || undefined;
    if (version && !VER.test(version)) fail('版本号要是 1.2.3 或 1.2.3.4');
    await publishShell({ io, key, version });
  } else {
    const file = process.argv[3] && !process.argv[3].startsWith('--') ? path.resolve(process.argv[3]) : fromCi();
    await publishApk({ io, key, file, force: process.argv.includes('--force') });
  }
  if (dry) console.log('（试跑：只写到了 dist/mobile-update/，没上传）');
}

module.exports = { publishShell, publishApk, apkCert, signed, vcmp, feedInfo, bucketIo, loadCred, signer, CERT, APP_ORIGINS };
if (require.main === module) main().catch((e) => die(e.message));
