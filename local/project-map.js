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
// 和 node-work 自动存底的上限一致：超了就不能整个存底，得分到子项目。
// 按「排除之后」算（依赖目录 SNAP_SKIP、认出工程类型后的引擎缓存 engineExcludes 都不算）：30 万个、10 GB（存底不卡对话 J2）
const SNAP_FILES = 300000, SNAP_BYTES = 10 * 1024 ** 3;
const DESCRIBE_CAP = 50000; // 一个子项目最多数这么多个文件，超了按已数到的估
const MAX_DEPTH = 3, MAX_PLACES = 60;
const DAY = 864e5;
// 回环自动存底不收的依赖、缓存目录（node-work 存底前数文件、写 exclude 都用这一份）
const SNAP_SKIP = ['node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', '.gradle', '.idea', '.vs'];
const WALK_CAP = 200000, YIELD_EVERY = 500;
// 首次存底建到一半的仓库放在 <文件夹>/.loop-building/.git（local/snap-build.js），建完才改名成 .git：遍历一律跳过
const BUILDING = '.loop-building';

async function entries(dir) {
  try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
}
const exists = p => fs.existsSync(p);
const has = p => fsp.access(p).then(() => true, () => false);
const breathe = () => new Promise(resolve => setImmediate(resolve));

// 按工程类型排除可重建的目录（存底不卡对话 J2）：只在认出标志文件时才排，不猜。
// 这些目录引擎 / 编译器会自己重建，不进存底、不能恢复。
const ENGINES = [
  { kind: 'Unity', test: (dir) => exists(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt')), dirs: ['Library', 'Temp', 'Obj', 'Logs', 'UserSettings'] },
  { kind: 'Unreal', test: (dir, names) => names.some(n => /\.uproject$/i.test(n)), dirs: ['Intermediate', 'Saved', 'DerivedDataCache', 'Binaries'] },
  { kind: 'Godot', test: (dir, names) => names.includes('project.godot'), dirs: ['.godot', '.import'] },
  { kind: 'Rust', test: (dir, names) => names.includes('Cargo.toml'), dirs: ['target'] },
  { kind: '.NET', test: (dir, names) => names.some(n => /\.(?:csproj|sln)$/i.test(n)), dirs: ['bin', 'obj'] },
];
const ENGINE_PEEK = 64; // 文件夹本身不是工程时，往下看一层的子目录最多这么多个
const foldCase = process.platform === 'win32' || process.platform === 'darwin';
const relKey = rel => foldCase ? rel.toLowerCase() : rel;
/**
 * 认出的工程类型要排除的目录：相对 root 的路径（/ 分隔，不带结尾的 /），如 ['Library', 'Temp', …] 或 ['游戏/Library', …]。
 * 先看 root 本身；root 不是工程，再看下一层的子目录（一个文件夹里放着几个工程的常见情况），不再往深处找。
 * 只返回规则，不管目录现在在不在（Library 常常是打开编辑器后才生成的）。
 */
function engineExcludes(root) {
  const out = [];
  const look = (dir, prefix) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    const names = list.map(e => e.name);
    let hit = false;
    for (const e of ENGINES) if (e.test(dir, names)) { hit = true; for (const d of e.dirs) out.push(prefix + d); }
    return { hit, list };
  };
  const top = look(root, '');
  if (top && !top.hit) {
    const kids = top.list.filter(e => e.isDirectory() && !HEAVY.has(e.name) && !SKIP.test(e.name)).slice(0, ENGINE_PEEK);
    for (const e of kids) look(path.join(root, e.name), e.name + '/');
  }
  return [...new Set(out)];
}

/**
 * 一趟遍历出全部结论（存底不卡对话 A）：同一次开聊里「项目地图的统计」「视频文件夹不进存底的大文件」「存底前数文件」只走一遍。
 * 异步分批读（fsp.opendir），每 500 项让一次事件循环，不卡服务；signal 中止立刻抛出；过了 deadline 停下，timedOut=true；
 * 总共看过 cap 项也停下，full=true。三份结论各按原来的规矩算，互不影响：
 *   describe：跳过 HEAVY 和 .git，最多数 DESCRIBE_CAP 个文件（capped）；
 *   scan：跳过 SNAP_SKIP 和 engineExcludes 认出的引擎缓存；套着 .git 的目录记进 nested、不往里数；超了存底上限（over）不再数，浅两层还接着找套着的项目；
 *   big（{ test(name,size), skipDirs:Set, outDir }）：跳过 big.skipDirs、引擎缓存和根目录下的 big.outDir，test 为真的记相对路径（/ 分隔）。
 * 首次存底建到一半的 .loop-building 三份都不看。
 * decide(统计) 在 describe 数满时调用：返回 'big' / 'scan' 表示后面只还要哪一份，另一份不再算（视频文件夹不用数存底上限，反之不用列大文件）。
 */
async function walkFolder(root, { signal, deadline = Infinity, cap = WALK_CAP, describe = true, scan = false, big = null, decide = null } = {}) {
  const D = 1, S = 2, B = 4;
  let active = (describe ? D : 0) | (scan ? S : 0) | (big ? B : 0);
  const r = { seen: 0, timedOut: false, full: false, files: 0, bytes: 0, mediaFiles: 0, mediaBytes: 0, docs: 0, code: 0, capped: false,
    scan: { files: 0, bytes: 0, over: false, nested: [] }, big: [] };
  let since = 0;
  const done = () => r.timedOut || r.full || !active;
  const engine = scan || big ? new Set(engineExcludes(root).map(relKey)) : new Set();
  async function walk(dir, depth, mask) {
    let handle;
    try { handle = await fsp.opendir(dir, { bufferSize: 128 }); } catch { signal?.throwIfAborted(); return; }
    try {
      for await (const e of handle) {
        signal?.throwIfAborted();
        if (++since >= YIELD_EVERY) { since = 0; await breathe(); signal?.throwIfAborted(); }
        if (done()) return;
        if (Date.now() >= deadline) { r.timedOut = true; return; }
        if (++r.seen > cap) { r.full = true; return; }
        mask &= active;
        if (mask & S && r.scan.over && depth >= 2) mask &= ~S;
        if (!mask) return;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === BUILDING) continue;
          let m = mask;
          if (HEAVY.has(e.name) || e.name === '.git') m &= ~D;
          if (engine.size && depth <= 1 && engine.has(relKey(path.relative(root, abs).split(path.sep).join('/')))) m &= ~(S | B);
          if (SNAP_SKIP.includes(e.name)) m &= ~S;
          if (big && (big.skipDirs.has(e.name) || dir === root && e.name === big.outDir)) m &= ~B;
          if (m & S && await has(path.join(abs, '.git'))) { r.scan.nested.push(abs); m &= ~S; }
          if (m) await walk(abs, depth + 1, m);
          continue;
        }
        if (!e.isFile()) continue;
        const countS = mask & S && !r.scan.over;
        if (!(mask & (D | B)) && !countS) continue;
        let size = null; try { size = (await fsp.stat(abs)).size; } catch { /* 读不到的跳过 */ }
        if (countS) {
          r.scan.files++; r.scan.bytes += size || 0;
          if (r.scan.files > SNAP_FILES || r.scan.bytes > SNAP_BYTES) r.scan.over = true;
        }
        if (size === null) continue;
        if (mask & B && big.test(e.name, size)) r.big.push(path.relative(root, abs).split(path.sep).join('/'));
        if (mask & D) {
          r.files++; r.bytes += size;
          if (MEDIA.test(e.name)) { r.mediaFiles++; r.mediaBytes += size; } else if (DOCS.test(e.name)) r.docs++; else if (CODE.test(e.name)) r.code++;
          if (r.files >= DESCRIBE_CAP) {
            r.capped = true; active &= ~D;
            const want = decide?.(r);
            if (want === 'big') active &= ~S; else if (want === 'scan') active &= ~B;
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      /* 读到一半出错（目录被删、没权限）：这个目录就数到这里 */
    }
  }
  signal?.throwIfAborted();
  await walk(root, 0, active);
  return r;
}

// 按统计定类型：音视频为主是视频；有 .git、项目标记或代码文件多是代码；文档过半是文档；其余是普通文件夹
function kindOf(w, git = false, marker = false) {
  if (w.mediaFiles && (w.mediaBytes >= w.bytes * 0.5 || w.mediaBytes >= 200 * 1024 ** 2)) return 'video';
  if (git || marker || w.code >= 3 && w.code >= w.docs) return 'code';
  if (w.docs && w.docs >= w.files * 0.5) return 'docs';
  return 'folder';
}

// 认出子项目：有 .git、有项目标记文件、或直接放着文件的目录算一个子项目；只装着目录的（「宣传视频/第3集」的外层）往下再找，最多三层。
async function findPlaces(root, { signal } = {}) {
  const places = [];
  const engine = new Set(engineExcludes(root).map(relKey)); // 引擎缓存目录（Library、Intermediate…）不算子项目
  async function walk(dir, depth) {
    for (const e of await entries(dir)) {
      signal?.throwIfAborted();
      if (places.length >= MAX_PLACES) return;
      if (!e.isDirectory() || HEAVY.has(e.name) || SKIP.test(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (engine.size && engine.has(relKey(path.relative(root, abs).split(path.sep).join('/')))) continue;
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

// 统计一个子项目：文件数、大小、音视频占多少，据此定类型。收 signal（中止就抛出）和 deadline（到点按已数到的估，capped）
async function describe(abs, git, { signal, deadline } = {}) {
  const top = await entries(abs);
  const marker = top.some(e => e.isFile() && (MARKERS.includes(e.name) || /\.(?:sln|csproj)$/i.test(e.name)));
  const w = await module.exports.walkFolder(abs, { signal, deadline });
  const { files, bytes, mediaFiles, mediaBytes } = w, capped = w.capped || w.timedOut || w.full;
  const kind = kindOf(w, git, marker);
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
async function build(root, { dir, id, now = Date.now(), force = false, signal } = {}) {
  if (exists(path.join(root, '.git'))) return null;
  // 文件夹本身就是一个认得出的工程（Unity / Unreal / Godot / Rust / .NET）：整个存底，不拆子项目（Assets、Library 不是子项目）
  if (engineExcludes(root).some(rel => !rel.includes('/'))) return null;
  const old =!force && dir && id ? readCache(dir, id) : null;
  const reuse = new Map((old?.root === root ? old.places : []).map(p => [p.rel, p]));
  const found = await findPlaces(root, { signal });
  const places = [];
  for (const { abs, git } of found) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const mark = stamp(abs), prev = reuse.get(rel);
    if (prev && prev.stamp === mark && prev.git === git && now - (prev.at || 0) < DAY) { places.push(prev); continue; }
    places.push({ rel, git, stamp: mark, at: now, ...await describe(abs, git, { signal }) });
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

module.exports = { build, findPlaces, describe, walkFolder, kindOf, syncChildren, sameChildren, childId, readCache, KINDS, KIND_TEXT, MEDIA, SNAP_FILES, SNAP_BYTES, SNAP_SKIP, engineExcludes, BUILDING };
