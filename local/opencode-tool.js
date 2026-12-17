'use strict';
// OpenCode 第一次用到时自动下载（N3 C 单追加，只做本机回环 Windows x64）：只有按量 API Key 的新手不用先装 Node.js。
//   和语音模型同一套下载器（voice-packs.js packs）：锁版本、每个文件大小 + SHA-256 写死，不管从哪下都核对；
//   .part 留着断点续传；官方 GitHub 发行页连不上、停住或太慢时换国内 npm 镜像（npmmirror，再兜底 npm 官方）。
//   放在哪、怎么认：opencode-bin.js。不改系统 PATH：执行者按绝对路径调用（node-config.js 在用户自己没装时才指到这里）。
//   执行机（VPS / Linux 节点 / 远程 Windows 执行机）不走这里，照旧用各自装好的 OpenCode。
// 版本：2.4.3。桌面版 OpenCode 2.4.3 带的命令行也是这一版，回环一直用它跑；12-16 用假 OpenAI 服务实测
//   「OpenCode → 本机转发（节点网关 + 本单别名）→ 假模型」整轮跑通（全新配置目录、PATH 里没有 Node.js）。
//   1.19.6（opencode-ai 最后一版）没有 --standalone，Windows 上执行者一定带它（node-executor.js argsFor），实测打印用法退出。
// 来源（2026-12-16 核对）：
//   GitHub  anomalyco/opencode 发行页 v2.4.3 opencode-windows-x64.zip，GitHub 给的 digest 与下面 sha256 一致；包里只有 opencode.exe
//   npm     @opencode/cli-windows-x64@2.4.3（同一团队发布，integrity sha512 已核对），包里 package/bin/opencode.exe，与 zip 里的逐字节相同
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { inside } = require('../remote/platform/paths.js');
const { packs, unpackInThread } = require('./voice-packs.js');
const bin = require('./opencode-bin.js');

const { VERSION, ID } = bin;
const NPM = ['https://registry.npmmirror.com/', 'https://registry.npmjs.org/'];
const RELEASE = `https://github.com/anomalyco/opencode/releases/download/v${VERSION}/opencode-windows-x64.zip`;
const NPM_TGZ = `@opencode/cli-windows-x64/-/cli-windows-x64-${VERSION}.tgz`;
const SOURCES = {
  'win32-x64': {
    label: 'OpenCode', version: VERSION,
    parts: [{ file: `opencode-windows-x64-${VERSION}.zip`, urls: [RELEASE], size: 132301057, sha256: '4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d', kind: 'zip', into: 'bin' }],
    mirror: [{ file: `opencode-cli-windows-x64-${VERSION}.tgz`, urls: NPM.map((r) => r + NPM_TGZ), size: 132362154, sha256: '88bc0a2e42db85f8a4c10efc89220426929f1d5d553d9624d633a3099682c3bd', kind: 'tgz', keep: ['bin/opencode.exe'] }],
  },
};
const PLATFORM = `${process.platform}-${process.arch}`;
const catalog = (plat = PLATFORM, src = SOURCES) => ({ [ID]: src[plat] || null });
const SIZE_MB = Math.round(SOURCES['win32-x64'].parts[0].size / 1024 ** 2);

// zip 用 Windows 自带的 tar.exe（bsdtar）解，和 git-tool.js 解 MinGit 一样；tgz 交回语音的解包线程（会去掉 package/ 一级、只留 keep）
const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 300000 }, (e) => (e ? reject(e) : resolve()));
});
const systemTar = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
function unpacker({ untarZip = run, tar = systemTar(), threads = unpackInThread } = {}) {
  return async (job) => {
    if (job.kind !== 'zip') return threads(job);
    await fs.promises.mkdir(job.out, { recursive: true });
    await untarZip(tar, ['-xf', job.src, '-C', job.out, 'opencode.exe']); // 只取这一个文件名，包里别的路径一概不解
    const exe = path.join(job.out, 'opencode.exe');
    if (!fs.statSync(exe, { throwIfNoEntry: false })?.isFile() || !inside(exe, job.out)) throw new Error('包里没有 opencode.exe');
    return 1;
  };
}

// 下载失败的提示：说清原因，给手动下载的办法（文件放到哪）
const hint = (msg, dir) => `${msg}。可以点「重试」接着下（已下的部分留着）；也可以自己下载 ${RELEASE}（约 ${SIZE_MB} MB），` +
  `解开后把 opencode.exe 放到 ${path.dirname(bin.exePath(dir))}（没有这个文件夹就新建），回来点「重新检测」`;

// 一个节点目录一个下载器（本机回环服务里）。下好后调 onReady（node-console 写 node-check，节点重新检测执行者）
function tool(dir, { fetchImpl = fetch, unpack = unpacker(), log = () => {}, net, plat = PLATFORM, sources = SOURCES, onReady = () => {} } = {}) {
  const cat = catalog(plat, sources);
  const P = packs({ root: bin.toolsRoot(dir), fetchImpl, cat, unpack, log, net });
  function view() {
    const v = P.view()[ID];
    const ready = Boolean(bin.find(dir));
    const state = ready ? 'ready' : v.state === 'ready' ? 'error' : v.state; // 有 .ok 却认不出（被挪走 / 链接到别处）不算好
    return { version: VERSION, supported: v.state !== 'unsupported', state, size: v.size || 0, got: ready ? v.size : Math.min(v.got || 0, v.size || 0),
      err: state === 'error' ? hint(v.err || '装好的文件认不出', dir) : '', manual: { url: RELEASE, dir: path.dirname(bin.exePath(dir)) } };
  }
  function start() {
    if (!cat[ID]) throw new Error('这台电脑的系统不在自动下载范围里，请自己装 OpenCode');
    if (bin.find(dir)) return view();
    P.download([ID]).then(() => { if (bin.find(dir)) onReady(); }, () => { /* 状态里有 */ });
    return view();
  }
  return { view, start, cancel: () => P.cancel(), idle: () => P.idle(), busy: () => P.busy() };
}

module.exports = { VERSION, ID, SOURCES, SIZE_MB, RELEASE, catalog, tool, unpacker };
