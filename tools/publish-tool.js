#!/usr/bin/env node
'use strict';
// 把视频工具（ffmpeg + ffprobe）传到回环的更新源，给新手电脑第一次处理视频时自动下载（N2 ②，见 local/media-tools.js）。
//   node tools/publish-tool.js ffmpeg --from <放着 ffmpeg.exe 和 ffprobe.exe 的文件夹> --version 9.0.2 \
//        --license GPL-3.0 --source <这个构建的源码地址> [--platform win32-x64] [--dry]
// 做的事：两个文件各自 gzip → 算解开后的大小和 sha256 → 用更新签名私钥签清单（和在线更新同一把）→
//   先传文件、最后传清单（清单在，文件一定在）。--dry 只写到 dist/tools/，不上传。
//   node tools/publish-tool.js git --from <官方 MinGit-<版本>-64-bit.zip> --version 2.56.1.2 \
//        --license GPL-2.0 --source <git-for-windows 发布页> [--dry]
//   Git 是官方压缩包整包传（N2 ⑦，见 local/git-tool.js）。
// 用哪个构建、许可证、源码在哪：见 docs/video-tool.md（GPL 构建要能给出对应源码）。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { signedText, verifyToolManifest } = require('../local/media-tools.js');
const { putTo, CRED } = require('./publish-update.js');

const ROOT = path.resolve(__dirname, '..');
const arg = (k, d = '') => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const die = (m) => { console.error('✗ ' + m); process.exit(1); };

async function main() {
  const tool = process.argv[2];
  if (!['ffmpeg', 'git'].includes(tool)) die('只支持 ffmpeg 和 git：node tools/publish-tool.js ffmpeg|git --from <文件夹或压缩包> --version <版本> --license <许可证> --source <源码地址>');
  const from = arg('from'), version = arg('version'), license = arg('license'), source = arg('source');
  const platform = arg('platform', 'win32-x64'), dry = process.argv.includes('--dry');
  if (!from || !version || !license || !source) die('缺参数：--from --version --license --source 都要填');
  if (!/^[\w.-]{1,40}$/.test(version)) die('版本号只能有字母、数字、点、横线');
  const exe = platform.startsWith('win32') ? '.exe' : '';

  const feed = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8')).loopFeed || '';
  const fm = /^https:\/\/([a-z0-9-]+)\.oss-([a-z0-9-]+)\.aliyuncs\.com\/(.*)latest\.json$/.exec(feed);
  if (!fm) die('product/update.json 的 loopFeed 不是 OSS 地址：' + (feed || '（空）'));
  const [, bucket, region, prefix] = fm;

  const keyFile = process.env.VPSC_SIGN_KEY || path.join(os.homedir(), '.vpsc-release', 'update_ed25519.pem');
  if (!fs.existsSync(keyFile)) die('找不到更新签名私钥 ' + keyFile + '（和打包用的是同一把，从备份恢复）');
  const signKey = crypto.createPrivateKey(fs.readFileSync(keyFile));
  const pubkey = fs.readFileSync(path.join(ROOT, 'product', 'update-pubkey.pem'), 'utf8');

  const files = [], blobs = [];
  const pack = (src, name) => {
    const body = fs.readFileSync(src);
    const gz = zlib.gzipSync(body, { level: 9 });
    const rel = `${tool}-${version}/${name}.gz`;
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    files.push({ name, gz: rel, sha256, size: body.length, gzSize: gz.length });
    blobs.push([rel, gz]);
    console.log(`  ${name}  ${(body.length / 1024 ** 2).toFixed(1)} MB → gzip ${(gz.length / 1024 ** 2).toFixed(1)} MB  sha256 ${sha256}`);
  };
  if (tool === 'git') {
    // 官方 MinGit 整包（三百多个文件）原样传，sha256 应和 git-for-windows 发布页写的一致；节点用 Windows 自带 tar.exe 解开
    if (!/\.zip$/i.test(from) || !fs.statSync(from, { throwIfNoEntry: false })?.isFile()) die('--from 要给官方 MinGit 压缩包（.zip）');
    pack(from, 'MinGit.zip');
  } else {
    // 共享库构建（-shared）：两个 exe 很小、共用一套 dll，下载量比两个静态 exe 小一半左右；dll 一起传，放同一个文件夹
    for (const n of ['ffmpeg', 'ffprobe']) if (!fs.existsSync(path.join(from, n + exe))) die('没找到 ' + path.join(from, n + exe));
    const dlls = exe ? fs.readdirSync(from).filter(f => /^[\w.-]+\.dll$/i.test(f)) : [];
    for (const name of [...['ffmpeg', 'ffprobe'].map(n => n + exe), ...dlls]) pack(path.join(from, name), name);
  }
  const m = { v: 1, tool, platform, version, license, source, files };
  m.sig = crypto.sign(null, Buffer.from(signedText(m)), signKey).toString('base64');
  // 用随包的公钥验一遍，私钥和公钥不是一对就别传
  verifyToolManifest(m, pubkey, { tool, platform });
  const mKey = `tools/${tool}-${platform}.json`;
  const mBuf = Buffer.from(JSON.stringify(m, null, 2) + '\n');

  if (dry) {
    const out = path.join(ROOT, 'dist', 'tools');
    for (const [rel, gz] of blobs) { fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true }); fs.writeFileSync(path.join(out, rel), gz); } // guard:ok 发布产物，不是状态文件
    fs.writeFileSync(path.join(out, path.basename(mKey)), mBuf); // guard:ok 发布产物，不是状态文件
    console.log('✓ 试跑：写到了 ' + path.relative(ROOT, out));
    return;
  }
  if (!fs.existsSync(CRED)) die('还没配 AccessKey：先运行 node tools/publish-update.js --setup');
  const cred = JSON.parse(fs.readFileSync(CRED, 'utf8'));
  const oss = { bucket, region };
  for (const [rel, gz] of blobs) { console.log('  上传 ' + prefix + 'tools/' + rel); await putTo(oss, cred, prefix + 'tools/' + rel, gz, 'application/gzip'); }
  await putTo(oss, cred, prefix + mKey, mBuf, 'application/json', { 'cache-control': 'no-cache' });
  console.log(`✓ 已发布 ${tool} ${version}（${platform}）：${new URL(mKey, feed).href}`);
}

main().catch((e) => die(e.message));
