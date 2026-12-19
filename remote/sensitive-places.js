'use strict';
// 写到敏感位置的改动进合并风险表（审计 A1-17(2a)）：控制台配置目录、~/.ssh、浏览器配置目录。
// 只给风险表用：不自动合并、MCP 批不了、手机回电脑，签名窗口核对后照样能批。差异视图的私密范围（isPrivatePath）不变。
// 路径由跑这单的那台机器各自解析（VPS 控制面、执行机、本机 Windows），软链 / 目录联接解开后再比一次。
const os = require('os');
const path = require('path');
const { canonical } = require('./platform/paths.js');
const { loopBrand } = require('./features.js');

const PLACE_RISK = '改动写到了敏感位置（控制台配置目录、~/.ssh 或浏览器配置目录）';
const LABELS = { conf: '控制台配置目录', ssh: '~/.ssh', browser: '浏览器配置目录' };
const seg = s => '(?:^|/)' + s + '(?:/|$)';
// 只看斜杠写法的绝对路径；Windows 按大小写不敏感比。
const PATTERNS = [
  ['ssh', new RegExp(seg('\\.ssh'), 'i')],
  ['conf', new RegExp(seg('\\.config/vpsc') + '|' + seg('\\.vpsc-node') + '|' + seg('appdata/roaming/(?:vpsconsole|' + loopBrand.data.toLowerCase() + ')'), 'i')],
  ['browser', new RegExp([
    seg('\\.config/(?:google-chrome[^/]*|chromium|microsoft-edge[^/]*|bravesoftware|vivaldi|opera[^/]*)'), seg('\\.mozilla'), seg('snap/(?:firefox|chromium)'),
    seg('library/application support/(?:google/chrome[^/]*|microsoft edge[^/]*|bravesoftware|firefox|chromium)'),
    seg('appdata/local/(?:google/chrome[^/]*|microsoft/edge[^/]*|bravesoftware|chromium|vivaldi)'), seg('appdata/roaming/(?:mozilla/firefox|opera software)'),
  ].join('|'), 'i')],
];
const slash = p => String(p).replace(/\\/g, '/');

function kindOf(abs) {
  const s = slash(abs);
  return PATTERNS.find(([, re]) => re.test(s))?.[0] || '';
}
// 控制面只拿到执行机报的路径字面时用这个兜底（老节点不报真实路径时也能挡住常见位置）。
function lexicalHits(root, files, platformName = process.platform) {
  const p = platformName === 'win32' ? path.win32 : path.posix;
  const out = [];
  for (const rel of names(files)) {
    const kind = root ? kindOf(p.resolve(root, rel)) : '';
    if (kind) out.push({ path: rel, kind });
  }
  return out;
}
const names = files => [...new Set((files || []).flatMap(f => [f.from, f.path].filter(Boolean)))];

// 本机真实位置：常见目录 + 调用方给的配置目录（VPSC_CONF_DIR、节点状态目录等）解开链接后的样子。
function localPlaces({ confDirs = [], home = os.homedir() } = {}) {
  const real = p => { try { return canonical(p); } catch { return path.resolve(p); } };
  // 盖住整个主目录的不算配置目录（测试和自定义部署常把两者设成同一处），这时只靠上面的常见位置识别。
  const conf = confDirs.filter(dir => dir && !within(real(home), real(dir)) && !within(path.resolve(home), path.resolve(dir)));
  const dirs = [...conf.map(dir => ['conf', dir]), ['ssh', path.join(home, '.ssh')]];
  return dirs.flatMap(([kind, dir]) => [...new Set([path.resolve(dir), real(dir)])].map(d => ({ kind, dir: d })));
}
const within = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
};
// 在跑这单的机器上按真实路径核对：字面路径、解开软链 / 目录联接后的路径各比一次。
function hits(root, files, places = localPlaces()) {
  if (!root) return [];
  const out = [];
  let realRoot = '';
  try { realRoot = canonical(root); } catch { realRoot = path.resolve(root); }
  for (const rel of names(files)) {
    const abs = path.resolve(root, rel), cands = [abs, path.resolve(realRoot, rel)];
    try { cands.push(canonical(abs)); } catch { /* 坏链接：字面路径照比 */ }
    let kind = '';
    for (const c of cands) {
      kind = kindOf(c) || places.find(x => within(c, x.dir))?.kind || '';
      if (kind) break;
    }
    if (kind) out.push({ path: rel, kind });
  }
  return out;
}
function riskText(list) {
  if (!list?.length) return '';
  const seen = new Set(), rows = [];
  for (const h of list) if (!seen.has(h.path)) { seen.add(h.path); rows.push(h.path + '（' + (LABELS[h.kind] || LABELS.conf) + '）'); }
  return PLACE_RISK + '：' + rows.slice(0, 3).join('、') + (rows.length > 3 ? ' 等 ' + rows.length + ' 个' : '');
}

module.exports = { PLACE_RISK, KINDS: Object.keys(LABELS), kindOf, lexicalHits, localPlaces, hits, riskText };
