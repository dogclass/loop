'use strict';
// 回环版首页：在共用的 index.html 上换品牌名、挂回环样式和脚本。本机服务（server.js）和 README 截图工具（tools/readme-shots.js）共用，
// 两边拿到的页面一模一样。omitted = 本版不带的文件（features.js excluded）
const SCRIPTS = ['loop-shell', 'loop-ux', 'loop-templates', 'loop-media', 'loop-shots', 'loop-task', 'loop-find', 'loop-code', 'loop-composer', 'qr', 'loop-pages', 'loop-search', 'loop-sched', 'loop-tools', 'loop-phone', 'loop-github', 'loop-keys', 'loop-notify', 'loop-policy', 'pet/pet-core', 'pet/pet-zip', 'pet/pet'];

function loopIndex(html, { title, omitted = new Set() }) {
  // 窗口和执行端共用模板选项。只带展示和选择要用的字段，不把处理命令放进页面。
  const templates = require('./media-recipes.js').RECIPES.map(({ id, title, desc, files, options }) => ({ id, title, desc, files, options }));
  const data = '<script type="application/json" id="lp-video-templates">' + JSON.stringify(templates).replace(/</g, '\\u003c') + '</script>\n';
  return String(html).replaceAll('VPS 控制台', title)
    .replace('<html lang="zh-CN">', '<html lang="zh-CN" data-loop="1">')
    // 标签页图标用回环自己的（12-16 定稿图标；icon.svg 是控制台的，还被 tools/make-icon.js 拿去做 exe 图标，不动它）
    .replace('<link rel="icon" href="icon.svg" type="image/svg+xml">', '<link rel="icon" href="loop/loop-icon.svg" type="image/svg+xml">')
    .replace('<link rel="stylesheet" href="style.css">', '$&\n<link rel="stylesheet" href="loop/loop.css">\n<link rel="stylesheet" href="loop/loop-video.css">\n<link rel="stylesheet" href="loop/loop-phone.css">')
    .replace('<body>', '<body class="lp-starting"><div id="lp-boot"><h1>回环</h1><p role="status" id="lp-boot-status">正在连接这台电脑上的回环…</p><button type="button" class="btn" id="lp-boot-retry" hidden>重新连接</button></div>')
    .replace(/<script src="([^"]+)"><\/script>/g, (tag, file) => (omitted.has('local/public/' + file) ? '' : tag))
    .replace('</body>', () => data + SCRIPTS.filter((s) => !omitted.has(`local/public/loop/${s}.js`)).map((s) => `<script src="loop/${s}.js"></script>\n`).join('') + '</body>');
}

// 清单只从本机窗口生成的首页提取，手机只能按内容指纹取。新增脚本 / 样式不需要再维护一份手机列表。
function phoneUI(features) {
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const { excluded, loopBrand } = require('../remote/features.js');
  const root = path.join(__dirname, 'public');
  // 语音只给电脑窗口用（录音交本机识别），萌宠只在电脑窗口出现，手机页都不带
  const html = loopIndex(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { title: loopBrand.title, omitted: new Set(excluded({ ...features, voice: false, loopPet: false })) });
  const files = new Map(), manifest = [];
  const names = new Set(['index.html']);
  for (const [, file] of html.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)="([^"]+)"/g)) {
    if (!/^(?:loop\/)?[\w-]+\.(?:js|css|svg)$/.test(file)) throw Error('界面文件名不对');
    names.add(file);
  }
  for (const file of names) {
    let bytes = file === 'index.html' ? Buffer.from(html) : fs.readFileSync(path.join(root, file));
    if (file === 'loop/loop.css') bytes = Buffer.from(bytes.toString().replace(/@import\s+url\(["']fonts\/fonts\.css["']\);/, '')
      .replace('"Loop Serif", Georgia, serif', 'system-ui, sans-serif'));
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    manifest.push({ path: file, sha256, size: bytes.length });
    files.set(sha256, bytes);
  }
  return { manifest, file: hash => files.get(hash) };
}

module.exports = { loopIndex, LOOP_SCRIPTS: SCRIPTS, phoneUI };
