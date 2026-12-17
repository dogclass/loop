'use strict';
// 项目地图（N1 ①）：用户加进来的是 demo1 这种大文件夹（里面套着几个项目、几十 GB 视频）时，
// 扫一遍认出有哪些子项目、各是什么（代码 / 视频 / 文档 / 普通文件夹）、多大、README 一句话，
// 每个子项目登记成挂在大文件夹下面的「子项目」（node.json 里带 parent）。派单时 VPS 按这张地图
// 自动认路，合入、撤销、红线、验收都按子项目原样走，不用改协议。
// 之后增量更新：子项目目录的修改时间没变、不到一天的直接沿用上次结果，不每次全扫。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const HEAVY = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', '.gradle', '.idea', '.vs', 'target', 'dist', 'build']);
const SKIP = /^(?:\..*|\$RECYCLE\.BIN|System Volume Information|输出)$/i;
const MEDIA = /\.(?:mp4|mov|mkv|avi|wmv|flv|webm|m4v|mts|m2ts|mxf|ts|wav|mp3|aac|flac|m4a|aiff?|ogg|opus|braw|r3d|prproj|aep|drp|veg)$/i;
const DOCS = /\.(?:md|markdown|txt|docx?|pdf|xlsx?|pptx?|wps|et|dps|odt|rtf|csv)$/i;
const CODE = /\.(?:js|mjs|cjs|ts|tsx|jsx|vue|svelte|py|rs|go|java|kt|cs|cpp|cc|c|h|hpp|rb|php|swift|dart|lua|sh|ps1|bat|html|css|scss)$/i;
const MARKERS = ['package.json', 'Cargo.toml', 'pyproject.toml', 'requirements.txt', 'go.mod', 'pom.xml', 'build.gradle', 'CMakeLists.txt', 'Makefile', 'composer.json', 'Gemfile'];
const KINDS = ['code', 'video', 'docs', 'folder'];
const KIND_TEXT = { code: '代码', video: '视频', docs: '文档', folder: '文件夹' };
// 和 node-work 自动存底的上限一致：超了就不能整个存底，得分到子项目
const SNAP_FILES = 20000, SNAP_BYTES = 2 * 1024 ** 3;
const DESCRIBE_CAP = 50000; // 一个子项目最多数这么多个文件，超了按已数到的估
const MAX_DEPTH = 3, MAX_PLACES = 60;
const DAY = 864e5;

async function entries(dir) {
  try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
}
const exists = p => fs.existsSync(p);

// 认出子项目：有 .git、有项目标记文件、或直接放着文件的目录算一个子项目；只装着目录的（「宣传视频/第3集」的外层）往下再找，最多三层。
async function findPlaces(root) {
  const places = [];
  async function walk(dir, depth) {
    for (const e of await entries(dir)) {
      if (places.length >= MAX_PLACES) return;
      if (!e.isDirectory() || HEAVY.has(e.name) || SKIP.test(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (exists(path.join(abs, '.git'))) { places.push({ abs, git: true }); continue; }
      const list = await entries(abs);
      const hasFiles = list.some(x => x.isFile()), dirs = list.filter(x => x.isDirectory() && !HEAVY.has(x.name) && !SKIP.test(x.name));
      if (hasFiles || !dirs.length || depth + 1 >= MAX_DEPTH) { if (list.length) places.push({ abs, git: false }); continue; }
      await walk(abs, depth + 1);
    }
  }
  await walk(root, 0);
  return places;
}

function readmeLine(abs) {
  for (const name of ['README.md', 'readme.md', 'README.txt', 'README', '说明.txt', '说明.md']) {
    let text; try { text = fs.readFileSync(path.join(abs, name), 'utf8').slice(0, 8000); } catch { continue; }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/^[#>*\-\s]+/, '').replace(/[`*_[\]]|\(http[^)]*\)/g, '').trim();
      if (line.length >= 4 && !/^!\[|^<|^=+$|^-+$/.test(line)) return line.slice(0, 80);
    }
  }
  return '';
}

// 统计一个子项目：文件数、大小、音视频占多少，据此定类型
async function describe(abs, git) {
  let files = 0, bytes = 0, mediaBytes = 0, mediaFiles = 0, docs = 0, code = 0, capped = false, marker = false;
  const top = await entries(abs);
  marker = top.some(e => e.isFile() && (MARKERS.includes(e.name) || /\.(?:sln|csproj)$/i.test(e.name)));
  async function walk(dir) {
    for (const e of await entries(dir)) {
      if (files >= DESCRIBE_CAP) { capped = true; return; }
      if (e.isDirectory()) { if (!HEAVY.has(e.name) && e.name !== '.git') await walk(path.join(dir, e.name)); continue; }
      if (!e.isFile()) continue;
      let size = 0; try { size = (await fsp.stat(path.join(dir, e.name))).size; } catch { continue; }
      files++; bytes += size;
      if (MEDIA.test(e.name)) { mediaFiles++; mediaBytes += size; } else if (DOCS.test(e.name)) docs++; else if (CODE.test(e.name)) code++;
    }
  }
  await walk(abs);
  let kind = 'folder';
  if (mediaFiles && (mediaBytes >= bytes * 0.5 || mediaBytes >= 200 * 1024 ** 2)) kind = 'video';
  else if (git || marker || code >= 3 && code >= docs) kind = 'code';
  else if (docs && docs >= files * 0.5) kind = 'docs';
  const gb = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1024 ** 2)) + ' MB';
  const summary = readmeLine(abs) || (kind === 'video' ? `${mediaFiles} 个音视频，${gb(mediaBytes)}` : `${files}${capped ? '+' : ''} 个文件，${gb(bytes)}`);
  return { kind, files, bytes, mediaBytes, capped, summary };
}

function cachePath(dir, id) { return path.join(dir, 'project-map', id + '.json'); }
function readCache(dir, id) {
  try { return JSON.parse(fs.readFileSync(cachePath(dir, id), 'utf8')); } catch { return null; }
}
function stamp(abs) {
  try {
    const head = path.join(abs, '.git', 'HEAD');
    return fs.statSync(abs).mtimeMs + '/' + (exists(head) ? fs.statSync(head).mtimeMs : 0);
  } catch { return ''; }
}

// 建 / 增量更新一张地图。返回 null 表示这不是需要分子项目的大文件夹（本身就是 Git 项目，或小到能整个存底）。
async function build(root, { dir, id, now = Date.now(), force = false } = {}) {
  if (exists(path.join(root, '.git'))) return null;
  const old = !force && dir && id ? readCache(dir, id) : null;
  const reuse = new Map((old?.root === root ? old.places : []).map(p => [p.rel, p]));
  const found = await findPlaces(root);
  const places = [];
  for (const { abs, git } of found) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const mark = stamp(abs), prev = reuse.get(rel);
    if (prev && prev.stamp === mark && prev.git === git && now - (prev.at || 0) < DAY) { places.push(prev); continue; }
    places.push({ rel, git, stamp: mark, at: now, ...await describe(abs, git) });
  }
  const files = places.reduce((n, p) => n + p.files, 0), bytes = places.reduce((n, p) => n + p.bytes, 0);
  const big = files > SNAP_FILES || bytes > SNAP_BYTES || places.some(p => p.capped);
  if (!places.length || !places.some(p => p.git) && !big) return null;
  const map = { v: 1, root, at: now, places };
  if (dir && id) {
    fs.mkdirSync(path.dirname(cachePath(dir, id)), { recursive: true });
    require('../remote/jsonfile.js').writeJson(cachePath(dir, id), map);
  }
  return map;
}

// 子项目编号：父编号 + 名字里的英文数字 + 路径短哈希，稳定、不超 40 字符、符合节点编号规则
function childId(parentId, rel) {
  const ascii = path.basename(rel).replace(/[^\w-]/g, '').slice(0, 12);
  const hash = crypto.createHash('sha1').update(rel).digest('hex').slice(0, 4);
  return parentId.slice(0, 22) + '.' + (ascii ? ascii + '-' : '') + hash;
}

// 把地图同步进项目清单：这个大文件夹下原有的子项目按路径对上沿用编号，新出现的加上，消失的去掉。
function syncChildren(projects, parent, map) {
  const others = projects.filter(p => p.parent !== parent.id);
  if (!map) return others;
  const old = new Map(projects.filter(p => p.parent === parent.id).map(p => [p.path.toLowerCase(), p]));
  const taken = new Set(others.map(p => p.id));
  const children = map.places.map(place => {
    const abs = path.join(parent.path, ...place.rel.split('/'));
    const prev = old.get(abs.toLowerCase());
    let id = prev?.id || childId(parent.id, place.rel);
    for (let n = 2; taken.has(id); n++) id = childId(parent.id, place.rel + '#' + n);
    taken.add(id);
    return { id, label: place.rel, path: abs, parent: parent.id, kind: place.kind, summary: place.summary.slice(0, 200),
      verify: prev?.verify || [], copyIgnored: prev?.copyIgnored || [], copyUntracked: prev?.copyUntracked ?? true,
      copyDeps: prev?.copyDeps || 'auto', executors: prev?.executors || parent.executors };
  });
  const at = others.indexOf(parent);
  return [...others.slice(0, at + 1), ...children, ...others.slice(at + 1)];
}

const sameChildren = (a, b) => JSON.stringify(a.map(p => [p.id, p.label, p.path, p.parent, p.kind, p.summary])) ===
  JSON.stringify(b.map(p => [p.id, p.label, p.path, p.parent, p.kind, p.summary]));

module.exports = { build, findPlaces, describe, syncChildren, sameChildren, childId, readCache, KINDS, KIND_TEXT, MEDIA, SNAP_FILES, SNAP_BYTES };
