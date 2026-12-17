#!/usr/bin/env node
'use strict';
// ============================================================================
// 把 dist/update/ 发布到更新源（阿里云 OSS，零依赖，V4 签名）
//
//   node tools/publish-update.js --setup   第一次：填 RAM 子账号的 AccessKey（存到 ~/.vpsc-release/oss.json）
//   node tools/publish-update.js           发布：先传安装包和程序包，核对后再传 latest.json，再匿名下载核对
//   node tools/publish-update.js --edition loop   发布回环版（dist/update-loop，更新源是 product/update.json 的 loopFeed）
//   --force   线上已经是同一版本时仍重发（不允许版本倒退或覆盖正在使用的同名不同内容包）
//
// 存储桶、地域从 product/update.json 的 feed 地址里取（https://<桶>.oss-<地域>.aliyuncs.com/latest.json）。
// 子账号只给 oss:PutObject 到这个桶就够（权限策略见 README 第 9 节）；不要用主账号 AccessKey。
// 已经在桶里、MD5 一样的文件不重传。
//
// 防坏发布：传新 latest.json 前先取线上那份暂存（~/.vpsc-release/stash/）；版本号不许倒退，正式源只发 1.2.3 这样的正式版；
// 传完匿名取回核对或包 md5 核对任一步没过，就把暂存的上一版写回线上再报错，不让线上停在坏清单上。
// ============================================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');
const { verCmp, verifyManifest, MANIFEST_MAX } = require('../local/update.js');

const ROOT = path.resolve(__dirname, '..');
const LOOP = process.argv[process.argv.indexOf('--edition') + 1] === 'loop' && process.argv.includes('--edition');
const FORCE = process.argv.includes('--force');
const UPD = path.join(ROOT, 'dist', LOOP ? 'update-loop' : 'update');
const CRED = process.env.VPSC_OSS_CRED || path.join(os.homedir(), '.vpsc-release', 'oss.json');

const die = (m) => { console.error('✗ ' + m); process.exit(1); };
const fail = (m) => { throw new Error(m); };
const feedCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8'));
const OFFICIAL = !(process.env.VPSC_UPDATE_FEED || '').trim(); // 环境变量改了更新源 = 自己的测试源
const feed = (process.env.VPSC_UPDATE_FEED || (LOOP ? feedCfg.loopFeed : feedCfg.feed) || '').trim();
const fm = /^https:\/\/([a-z0-9-]+)\.oss-([a-z0-9-]+)\.aliyuncs\.com\/(.*)latest\.json$/.exec(feed) || [];
const [, BUCKET, REGION, PREFIX] = fm;
const HOST = `${BUCKET}.oss-${REGION}.aliyuncs.com`;
const needFeed = () => { if (!fm.length) die(`product/update.json 的 ${LOOP ? 'loopFeed' : 'feed'} 不是 OSS 地址：${feed || '（空）'}`); };

async function setup() {
  needFeed();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const q = (s) => new Promise((ok) => rl.question(s, (a) => ok(a.trim())));
  console.log(`存储桶 ${BUCKET}（${REGION}）。填 RAM 子账号的 AccessKey（只给这个桶写权限的那个）：`);
  const id = await q('AccessKey ID: ');
  const secret = await q('AccessKey Secret: ');
  rl.close();
  if (!id || !secret) die('没填');
  fs.mkdirSync(path.dirname(CRED), { recursive: true });
  fs.writeFileSync(CRED, JSON.stringify({ accessKeyId: id, accessKeySecret: secret }, null, 2), { mode: 0o600 });
  console.log(`已保存到 ${CRED}（不在仓库里；电脑丢了就去 RAM 控制台禁用这个 AccessKey）`);
}

// ---------------------------------------------------------------- OSS V4 签名
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
// 桶和地域作参数：tools/publish-tool.js 往回环更新源传视频工具时也用这一份签名
const put = (cred, key, body, type, extra) => putTo({ bucket: BUCKET, region: REGION }, cred, key, body, type, extra);
async function putTo({ bucket, region }, cred, key, body, type, extra = {}) {
  const host = `${bucket}.oss-${region}.aliyuncs.com`;
  const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = now.slice(0, 8);
  const headers = {
    'content-md5': crypto.createHash('md5').update(body).digest('base64'),
    'content-type': type,
    'x-oss-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-oss-date': now,
    ...extra,
  };
  const signed = Object.keys(headers).filter((h) => h === 'content-md5' || h === 'content-type' || h.startsWith('x-oss-')).sort();
  const canon = ['PUT', '/' + bucket + '/' + key.split('/').map(enc).join('/'), '', signed.map((h) => `${h}:${String(headers[h]).trim()}\n`).join(''), '', 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${day}/${region}/oss/aliyun_v4_request`;
  const sts = ['OSS4-HMAC-SHA256', now, scope, crypto.createHash('sha256').update(canon).digest('hex')].join('\n');
  const kk = hmac(hmac(hmac(hmac('aliyun_v4' + cred.accessKeySecret, day), region), 'oss'), 'aliyun_v4_request');
  headers.authorization = `OSS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope},Signature=${hmac(kk, sts).toString('hex')}`;
  const r = await fetch(`https://${host}/${key.split('/').map(enc).join('/')}`, { method: 'PUT', headers, body, signal: AbortSignal.timeout(10 * 60e3) });
  if (!r.ok) {
    const t = await r.text();
    const code = (/<Code>([^<]*)/.exec(t) || [])[1] || '';
    const msg = (/<Message>([^<]*)/.exec(t) || [])[1] || t.slice(0, 200);
    fail(`上传 ${key} 失败：HTTP ${r.status} ${code} ${msg}${code === 'AccessDenied' ? '\n  （子账号没有这个桶的 oss:PutObject 权限，或用错了 AccessKey）' : ''}`);
  }
}
const NO_PUBLIC = '匿名读不了存储桶：去 OSS 控制台「权限控制」先关「阻止公共访问」，再把读写权限改成「公共读」';
// 匿名查（桶是公共读）：返回 ETag 里的 MD5（简单上传的 ETag 就是 MD5 十六进制），不存在返回 ''
async function remoteMd5(key) {
  const r = await fetch(`https://${HOST}/${key}`, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
  if (r.status === 404) return '';
  if (r.status === 403) fail(NO_PUBLIC);
  if (!r.ok) fail(`查 ${key} 失败 HTTP ${r.status}`);
  return (r.headers.get('etag') || '').replace(/"/g, '').toLowerCase();
}
// 匿名取线上 latest.json（装了的程序就是这么取的）：不存在返回 null
async function fetchLatest() {
  const r = await fetch(feed + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) });
  if (r.status === 404) return null;
  if (r.status === 403) fail(NO_PUBLIC);
  if (!r.ok) fail(`取线上 latest.json 失败 HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------------------------------------------------------------- 发布前的版本关
const STRICT = /^\d+\.\d+\.\d+$/;
// 返回拦下的理由，放行返回 ''。local / remote 是清单对象，remote 为 null 表示线上还没有
function versionGuard(local, remote, { force = false, official = true } = {}) {
  const v = String(local.version || '');
  if (!STRICT.test(v)) {
    if (official) return `版本号 ${v || '（空）'} 不是 1.2.3 这样的正式版：正式更新源不发带后缀的测试版（装了的程序也只认正式版号）`;
    return '';
  }
  if (!remote) return '';
  const rv = String(remote.version || '');
  if (!STRICT.test(rv)) return force ? '' : `线上 latest.json 的版本号认不出（${rv || '（空）'}）：确认要覆盖就加 --force`;
  const c = verCmp(v, rv);
  if (c < 0) return `版本倒退：线上已是 ${rv}，要发的是 ${v}（不许降级，--force 也不放行；要撤回坏版本就发一个更高的版本号）`;
  if (c === 0 && !force) return `线上已经是 ${rv}：同一版本重发要加 --force`;
  // 装了的程序拒收签发时间比已见过的旧、或同一时刻不同签名的清单（local/update.js）
  if (Number.isSafeInteger(remote.issuedAt) && (!(local.issuedAt >= remote.issuedAt) || (local.issuedAt === remote.issuedAt && local.sigV2 !== remote.sigV2))) {
    return `签发时间不比线上新（线上 ${new Date(remote.issuedAt).toISOString()}）：装了的程序会拒收，重新打包`;
  }
  return '';
}

// ---------------------------------------------------------------- 发布流程（io 可替换，测试用假桶）
// io: { getLatest() → Buffer|null, md5(key) → hex|'', put(key, buf, type, extra), stash(buf, version) → 暂存路径 }
// files: [{ name, key, buf, md5 }]
async function release({ latestBuf, latestKey, files, io, force = false, official = true, log = console.log }) {
  const m = JSON.parse(latestBuf);
  const prev = await io.getLatest();
  let prevM = null;
  if (prev) {
    try { prevM = JSON.parse(prev); } catch { if (!force) fail('线上 latest.json 不是合法 JSON：确认要覆盖就加 --force'); }
  }
  const bad = versionGuard(m, prevM, { force, official });
  if (bad) fail(bad);
  // 回退只会恢复清单。所有旧清单正在引用的对象必须原样可用，先查完两种包再开始上传。
  for (const old of [prevM, prevM?.app]) {
    if (!old?.file) continue;
    const replacement = files.find(f => f.name === old.file);
    if (replacement && crypto.createHash('sha256').update(replacement.buf).digest('hex') !== old.sha256) {
      fail('线上清单仍在使用同名包 ' + old.file + '，内容不同会导致回退失败，请换版本号或文件名');
    }
  }
  const stashed = prev ? io.stash(prev, prevM && prevM.version) : '';
  log(prev ? `   线上原来是 ${(prevM && prevM.version) || '（认不出）'}，已暂存到 ${stashed}` : '   线上还没有 latest.json');

  for (const f of files) {
    if (await io.md5(f.key) === f.md5) { log(`   ${f.name} 已在桶里，跳过`); continue; }
    log(`   上传 ${f.name}（${(f.buf.length / 1048576).toFixed(1)} MB）…`);
    await io.put(f.key, f.buf, 'application/octet-stream');
  }
  // latest.json 换之前先核包：没过就停，线上清单还是旧的
  for (const f of files) {
    if (await io.md5(f.key) !== f.md5) fail(`桶里的 ${f.name} 和本地不一样（latest.json 还没换，线上不受影响）`);
  }
  // latest.json 最后传：老用户看到新版本时，要下的文件一定已经在了
  log('   上传 latest.json …');
  await io.put(latestKey, latestBuf, 'application/json', { 'cache-control': 'no-cache' });

  log('== 匿名核对（装了的程序就是这么取的）');
  try {
    const got = await io.getLatest();
    if (!got || !got.equals(latestBuf)) fail('从更新源取回的 latest.json 和本地不一样');
    for (const f of files) {
      if (await io.md5(f.key) !== f.md5) fail(`桶里的 ${f.name} 和本地不一样`);
    }
  } catch (e) {
    if (!prev) fail(`${e.message}；线上原来没有 latest.json，没有上一版可写回：去 OSS 控制台删掉 ${latestKey}`);
    try {
      await io.put(latestKey, prev, 'application/json', { 'cache-control': 'no-cache' });
      const back = await io.getLatest();
      if (!back || !back.equals(prev)) fail('写回后取回的内容不对');
    } catch (e2) {
      fail(`${e.message}；写回上一版也失败了（${e2.message}）：手动把 ${stashed} 传回 ${latestKey}`);
    }
    fail(`${e.message}；已把线上 latest.json 写回上一版 ${(prevM && prevM.version) || ''}（暂存在 ${stashed}）`);
  }
  return { version: m.version, previous: prevM && prevM.version };
}

function prepareRelease(latestBuf, { dir, edition, pubkey, prefix = '' }) {
  if (latestBuf.length > MANIFEST_MAX) fail('更新清单超过客户端大小限制');
  const m = verifyManifest(JSON.parse(latestBuf), { edition, pubkey });
  const files = [m, ...(m.app ? [m.app] : [])].map(({ file: name, size, sha256 }) => {
    const file = path.join(dir, name);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size !== size) fail(`${name} 文件类型或大小不对，重新打包`);
    const buf = fs.readFileSync(file);
    if (buf.length !== size || crypto.createHash('sha256').update(buf).digest('hex') !== sha256) {
      fail(`${name} 和 latest.json 里的大小或 sha256 对不上，重新打包`);
    }
    return { name, key: prefix + name, buf, md5: crypto.createHash('md5').update(buf).digest('hex') };
  });
  return { m, files };
}

async function publish() {
  needFeed();
  const latestPath = path.join(UPD, 'latest.json');
  if (!fs.existsSync(latestPath)) die(`${path.relative(ROOT, latestPath)} 不存在：先 node tools/build-product.js${LOOP ? ' --edition loop' : ''}`);
  if (fs.statSync(latestPath).size > MANIFEST_MAX) die('更新清单超过客户端大小限制');
  const latestBuf = fs.readFileSync(latestPath);
  const { m, files } = prepareRelease(latestBuf, { dir: UPD, edition: LOOP ? 'loop' : 'product', prefix: PREFIX,
    pubkey: fs.readFileSync(path.join(ROOT, 'product', 'update-pubkey.pem'), 'utf8') });
  // 打包时的更新源要和这里一致，否则装出去的程序查的是别的地址
  const built = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', LOOP ? 'loop-stage' : 'product-stage', 'app', 'update.json'), 'utf8')).feed;
  if (built !== feed) die(`dist 里的安装包是按更新源 ${built || '（空）'} 打的，和现在的 ${feed} 不一样，重新打包`);

  if (!fs.existsSync(CRED)) die(`还没配 AccessKey：先运行 node tools/publish-update.js --setup`);
  const cred = JSON.parse(fs.readFileSync(CRED, 'utf8'));
  console.log(`== 发布 ${m.version} 到 ${HOST}/${PREFIX}`);
  const stashDir = path.join(path.dirname(CRED), 'stash');
  const io = {
    getLatest: fetchLatest,
    md5: remoteMd5,
    put: (key, buf, type, extra) => put(cred, key, buf, type, extra),
    stash(buf, version) {
      fs.mkdirSync(stashDir, { recursive: true });
      const f = path.join(stashDir, `${LOOP ? 'loop' : 'product'}-latest-${String(version || 'unknown').replace(/[^\w.-]/g, '_')}-${Date.now()}.json`);
      fs.writeFileSync(f, buf);
      return f;
    },
  };
  await release({ latestBuf, latestKey: PREFIX + 'latest.json', files, io, force: FORCE, official: OFFICIAL });
  console.log(`✓ 已发布 ${m.version}：${feed}`);
  console.log('  旧版本的安装包 / 程序包可以在 OSS 控制台手动删（latest.json 不指向它们就没人下了）');
  if (LOOP && OFFICIAL) {
    // 手机 App 的界面跟着回环一起发（界面没变就不传）；没发上不影响已经发好的电脑版
    try {
      const mobile = require('./publish-mobile.js');
      await mobile.publishShell({ io: mobile.bucketIo(mobile.feedInfo(), () => cred), key: mobile.signer() });
    } catch (e) {
      console.log('! 手机界面没发上（电脑版已发好）：' + e.message + '\n  修好后单独跑 node tools/publish-mobile.js shell');
    }
  }
}

module.exports = { versionGuard, release, prepareRelease, putTo, CRED };
if (require.main === module) (process.argv.includes('--setup') ? setup() : publish()).catch((e) => die(e.message));
