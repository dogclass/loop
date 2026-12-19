'use strict';
const fs = require('node:fs');
const path = require('node:path');
const platform = require('./platform/index.js');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const { privateOutput } = require('./flow-private-output.js');

const TEXT_MAX = 1 << 20, IMAGE_MAX = 5 << 20;
const fault = (status, message) => Object.assign(Error(message), { status });
const busy = () => fault(409, '正在写入');
const large = () => fault(413, '文件太大，不预览');
const secret = () => fault(403, '文件含私密字段，不预览');
const missing = () => fault(404, '文件不存在');
const badPatch = why => fault(409, '补丁无法应用：' + why);
const objectId = s => typeof s === 'string' && /^[0-9a-f]{4,64}$/i.test(s);
const live = j => ['preparing', 'running', 'verifying', 'settling'].includes(j.status);
const sourceOf = j => live(j) ? 'live' : j.status === 'applied' || j.appliedAt ? 'disk' : 'patch';

function relative(name) {
  // Git 路径一律以 / 分段。也拒绝 Windows 盘符、设备名和备用数据流。
  if (typeof name !== 'string' || !name || name.includes('\0') || /[\\:]/.test(name) ||
      name.split('/').some(p => !p || p === '.' || p === '..' || /^\.git$/i.test(p) ||
        process.platform === 'win32' && (/[ .]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))))
    throw fault(400, '文件路径无效');
  return name;
}
function request(j, name, since, work) {
  relative(name);
  const entry = j.files?.find(f => f.path === name);
  if (!entry || entry.st === 'D') throw j.status === 'settling' ? busy() : missing();
  if (entry.from) relative(entry.from);
  // 合并后人工微调过的文件（2e ③ I4）：不再读合并时那次提交，改读项目里的现状
  // work：要开始微调了，读项目里的现状（只限能微调的文本文件），版本号才对得上
  const edited = sourceOf(j) === 'disk' && (Array.isArray(j.edits) && j.edits.some(e => e.path === name) || work === true && editable(name));
  return { path: name, entry, source: sourceOf(j), since, base: j.base, commit: edited ? '' : j.commit, ...(edited && { edited: true }), ...(j.status === 'settling' && { settling: true }) };
}

// 只匹配 Git 自己的文件头，不能按末尾文件名猜：空格、中文八进制转义和重命名都可能出现。
function gitName(value, quoteHigh) {
  const bytes = Buffer.from(value);
  let escaped = '', quoted = false;
  for (const c of bytes) {
    const code = ({ 7:'a', 8:'b', 9:'t', 10:'n', 11:'v', 12:'f', 13:'r', 34:'"', 92:'\\' })[c];
    if (code || c < 32 || c === 127 || quoteHigh && c >= 128) {
      escaped += '\\' + (code || c.toString(8).padStart(3, '0')); quoted = true;
    } else escaped += String.fromCharCode(c);
  }
  return quoted ? '"' + escaped + '"' : escaped;
}
function patchHeaders(entry) {
  return [true, false].map(q => 'diff --git ' + gitName('a/' + (entry.from || entry.path), q) + ' ' + gitName('b/' + entry.path, q));
}
// 只放行和公开文本清单唯一对应的文件头。重命名两端都要查，二进制文件只保留统计。
function selectPatch(files, visible) {
  const fileList = [], headers = new Map();
  for (const f of files) {
    if (!f?.path) continue;
    const show = visible(f.path) && (!f.from || visible(f.from));
    if (show) fileList.push(f);
    for (const h of new Set(patchHeaders(f))) {
      const key = Buffer.from(h, 'latin1').toString();
      headers.set(key, !headers.has(key) && show && !f.bin);
    }
  }
  return { fileList, headers };
}
function patchBlock(bytes, entry) {
  const lines = bytes.toString('latin1').split(/^(?=diff --git )/m);
  const headers = patchHeaders(entry);
  const matches = lines.filter(block => headers.includes(block.split('\n', 1)[0]));
  if (matches.length !== 1) throw badPatch('找不到唯一的文件块');
  return matches[0];
}
function applyHunks(base, block) {
  // 保留每行原有的 LF / CRLF，缺少末尾换行的标记只作用于它紧跟的那一行。
  const original = base.match(/[^\n]*\n|[^\n]+$/g) || [];
  const lines = block.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const out = [];
  let cursor = 0, i = lines.findIndex(l => l.startsWith('@@'));
  if (i < 0) {
    if (lines.some(line => line.startsWith('--- ') || line.startsWith('+++ '))) throw badPatch('文件块缺少行差异');
    return base; // 纯改名、权限改动和新增空文件
  }
  while (i < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/.exec(lines[i++]);
    if (!header) throw badPatch('块头无效');
    const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1);
    const start = Number(header[1]) - Number(oldCount > 0);
    if (start < cursor || start > original.length) throw badPatch('旧行号越界');
    while (cursor < start) out.push(original[cursor++]);
    if (out.length !== Number(header[3]) - Number(newCount > 0)) throw badPatch('新行号不符');
    let removed = 0, added = 0;
    while (i < lines.length && !lines[i].startsWith('@@')) {
      const line = lines[i++], op = line[0];
      if (![' ', '+', '-'].includes(op)) throw badPatch('块内行格式无效');
      let value = line.slice(1);
      if (lines[i] === '\\ No newline at end of file') i++; else value += '\n';
      if (op !== '+') {
        if (original[cursor++] !== value) throw badPatch('第 ' + cursor + ' 行与基线不符');
        removed++;
      }
      if (op !== '-') { out.push(value); added++; }
    }
    if (removed !== oldCount || added !== newCount) throw badPatch('块行数不符');
  }
  return out.join('') + original.slice(cursor).join('');
}

const extensions = { '.png':'png', '.jpg':'jpeg', '.jpeg':'jpeg', '.gif':'gif', '.webp':'webp' };
function imageType(b) {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'png';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpeg';
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
}
async function inspect(stream, req, sensitive) {
  const hash = crypto.createHash('sha256'), chunks = [];
  let size = 0, head = Buffer.alloc(0), nul = false;
  for await (const b of stream) {
    hash.update(b); size += b.length; nul ||= b.includes(0);
    if (head.length < 12) head = Buffer.concat([head, b.subarray(0, 12 - head.length)]);
    if (size <= IMAGE_MAX) chunks.push(b);
  }
  const ext = path.extname(req.path).toLowerCase(), sig = imageType(head), expected = extensions[ext];
  const kind = sig && sig === expected ? 'image' : sig || expected || nul || req.entry.bin ? 'binary' : 'text';
  if (kind === 'image' && size > IMAGE_MAX || kind === 'text' && size > TEXT_MAX) throw large();
  const sha256 = hash.digest('hex');
  const result = { path: req.path, kind, mime: 'application/octet-stream', size, sha256, source: req.source, at: Date.now() };
  if (kind === 'text') {
    try { result.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
    catch { throw busy(); }
    if (privateOutput(result.text) || sensitive(result.text)) throw secret();
    result.mime = ({ '.md':'text/markdown', '.markdown':'text/markdown', '.htm':'text/html', '.html':'text/html', '.svg':'image/svg+xml' })[ext] || 'text/plain';
  } else if (kind === 'image') {
    result.mime = 'image/' + sig;
    result.base64 = Buffer.concat(chunks).toString('base64');
  }
  if (req.since === sha256) return { path: req.path, sha256, same: true };
  if (req.source === 'disk' && !req.commit) result.drift = true;
  if (req.edited) result.edited = true;
  return result;
}
async function workingFile(root, req, sensitive) {
  if (!root) throw req.settling ? busy() : missing();
  const file = path.resolve(root, relative(req.path));
  try {
    const physical = await fs.promises.realpath(file);
    const rel = path.relative(root, physical);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw fault(403, '路径超出项目目录');
    const before = await fs.promises.lstat(physical);
    if (!before.isFile()) throw missing();
    // 严格档（主控 job_file 用）：硬链接的文件、经链接目录才到得了的文件一律不读。窗口预览不带这个标记，行为不变。
    if (req.strict && (before.nlink !== 1 ||
        path.relative(path.resolve(await fs.promises.realpath(root), relative(req.path)), physical) !== '')) throw missing();
    const fd = platform.openNoFollow(physical, fs.constants.O_RDONLY);
    try {
      const same = stat => stat?.isFile() && stat.ino === before.ino && stat.dev === before.dev && stat.size === before.size && stat.ctimeMs === before.ctimeMs;
      const opened = process.platform === 'linux' && platform.fdPath(fd);
      if (opened && opened !== physical || !same(fs.fstatSync(fd)) || await fs.promises.realpath(file) !== physical) throw busy();
      let count = 0;
      const stream = fs.createReadStream(physical, { fd, autoClose: false, end: before.size });
      const counted = async function* () { for await (const b of stream) { count += b.length; yield b; } };
      const result = await inspect(counted(), req, sensitive);
      if (count !== before.size || !same(fs.fstatSync(fd)) || !same(await fs.promises.stat(file).catch(() => null))) throw busy();
      if (req.strict) result.strict = true;
      return result;
    } finally { fs.closeSync(fd); }
  } catch (e) {
    if (['ENOENT','ENOTDIR'].includes(e.code)) throw req.settling ? busy() : missing();
    if (['EBUSY','EAGAIN','ELOOP'].includes(e.code)) throw busy();
    throw e;
  }
}
function gitOptions(root, { env, bin = 'git' }) {
  return { bin, opts: { cwd: root, windowsHide: true, timeout: 20000,
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } } };
}
async function binarySize(block) {
  const header = /^GIT binary patch\n(literal|delta) (\d+)\n/m.exec(block);
  if (!header) return null;
  if (header[1] === 'literal') return Number(header[2]);
  // delta N 的 N 是指令长度。Git base85 的压缩数据开头有两个变长整数，第二个才是改后大小。
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';
  function* compressed() {
    let start = header.index + header[0].length;
    while (start < block.length) {
      const end = block.indexOf('\n', start);
      if (end <= start) break;
      const row = block.slice(start, end); start = end + 1;
      const code = row.charCodeAt(0), length = code >= 97 ? code - 70 : code - 64;
      if (length < 1 || length > 52 || row.length !== 1 + 5 * Math.ceil(length / 4)) throw badPatch('二进制块长度无效');
      const bytes = Buffer.alloc(Math.ceil(length / 4) * 4);
      for (let i = 1, off = 0; i < row.length; i += 5, off += 4) {
        let n = 0;
        for (const char of row.slice(i, i + 5)) {
          const digit = alphabet.indexOf(char);
          if (digit < 0) throw badPatch('二进制块编码无效');
          n = n * 85 + digit;
        }
        bytes.writeUInt32BE(n, off);
      }
      yield bytes.subarray(0, length);
    }
  }
  const input = require('node:stream').Readable.from(compressed());
  const inflate = require('node:zlib').createInflate();
  input.on('error', err => inflate.destroy(err));
  let n = 0, shift = 1, first = true;
  try {
    for await (const chunk of input.pipe(inflate)) for (const byte of chunk) {
      n += (byte & 127) * shift;
      if (!Number.isSafeInteger(n)) throw badPatch('二进制文件长度无效');
      if (byte < 128) {
        if (!first) return n;
        first = false; n = 0; shift = 1;
      } else shift *= 128;
    }
  } catch { throw badPatch('无法读取二进制改后长度'); }
  finally { input.destroy(); inflate.destroy(); }
  throw badPatch('二进制块不完整');
}
async function read(req, { root, work, archive, block, sensitive = () => false, bin, env = process.env }) {
  relative(req.path);
  if (req.entry?.path !== req.path || req.entry.st === 'D') throw missing();
  // 每单的凭据过滤器只活在执行进程里。收尾只保留拒绝预览的文件名和内容摘要。
  if (archive && req.source !== 'live') {
    let denied;
    try { denied = JSON.parse(await fs.promises.readFile(path.join(archive, 'private-files.json'), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw secret(); }
    const match = denied?.find(row => row.path === req.path);
    if (match) {
      if (req.source === 'patch' || req.commit) throw secret();
      const check = sensitive;
      sensitive = text => check(text) || crypto.createHash('sha256').update(text).digest('hex') === match.sha256;
    }
  }
  if (req.source === 'live' || req.source === 'disk' && !req.commit)
    return workingFile(req.source === 'live' ? work : root, req, sensitive);
  const useArchive = req.source === 'patch' && archive && fs.existsSync(archive);
  if (!useArchive && !root) throw missing();
  const git = gitOptions(useArchive ? archive : root, { bin, env });
  const raw = async args => (await exec(git.bin, args, { windowsHide: true, ...git.opts, encoding: 'buffer', maxBuffer: 64 << 20 })).stdout;
  async function blob(args) {
    const proc = spawn(git.bin, args, { windowsHide: true, ...git.opts, stdio: ['ignore','pipe','ignore'] });
    const done = new Promise((resolve, reject) => {
      proc.once('error', reject); proc.once('close', code => code === 0 ? resolve() : reject(missing()));
    });
    const [result] = await Promise.all([inspect(proc.stdout, req, sensitive), done]);
    return result;
  }
  if (req.source === 'disk') {
    if (!objectId(req.commit)) throw fault(400, '提交号无效');
    const ref = req.commit + ':' + req.path;
    if (String(await raw(['cat-file','-t',ref]).catch(() => '')) !== 'blob\n') throw missing();
    return blob(['show','--no-ext-diff','--no-textconv',ref]);
  }
  if (req.source !== 'patch' || typeof block !== 'string') throw badPatch('缺少文件块');
  const index = /^index ([a-f0-9]+)\.\.([a-f0-9]+)\b/m.exec(block);
  const binary = /^GIT binary patch$|^Binary files /m.test(block);
  if (binary) {
    if (index && objectId(index[2])) {
      try { return await blob(['cat-file','blob',index[2]]); } catch (e) { if (e.status !== 404) throw e; }
    }
    return { path: req.path, kind: 'binary', mime: 'application/octet-stream', size: await binarySize(block),
      sha256: null, source: 'patch', at: Date.now() };
  }
  let base = Buffer.alloc(0);
  if (req.entry.st !== 'A') {
    const name = relative(req.entry.from || req.path);
    try {
      if (!objectId(req.base)) throw Error();
      base = await raw(['show','--no-ext-diff','--no-textconv', req.base + ':' + name]);
    } catch (e) {
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw large();
      // 旧单的副本已清扫，项目对象库有补丁指明的旧 blob 时仍可精确还原。
      if (!index || !objectId(index[1])) throw badPatch('缺少原始基线');
      try { base = await raw(['cat-file','blob',index[1]]); } catch (e) {
        if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw large();
        throw badPatch('缺少原始基线');
      }
    }
  }
  const bytes = Buffer.from(applyHunks(base.toString('latin1'), block), 'latin1');
  if (index) {
    const algo = index[2].length === 64 ? 'sha256' : 'sha1';
    const id = crypto.createHash(algo).update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (!id.startsWith(index[2])) throw badPatch('改后内容与补丁指纹不符');
  }
  return inspect([bytes], req, sensitive);
}
// 副本的 base 是临时仓库自己提交的，可能含派单前未提交的文件。只封存查这个补丁所需的
// commit、祖先树、旧文本及新二进制 blob；其余项目内容和执行者的 Git 配置不会进入预览库。
async function archiveBase(dir, meta, base, tree, files, { bin = 'git', env = process.env, sensitive, rounds = [] } = {}) {
  const { opts } = gitOptions(meta, { env, bin });
  const refs = new Set([base, base + '^{tree}']), denied = [], deniedKeys = new Set();
  const sources = [...(tree ? [{ tree, files: files || [] }] : []), ...rounds.filter(r => r?.tree && Array.isArray(r.files))];
  for (const src of sources) for (const entry of src.files) {
    if (entry.st === 'D') continue;
    if (sensitive && !entry.bin) {
      let bytes;
      try {
        ({ stdout: bytes } = await exec(bin, ['--git-dir=' + meta, 'cat-file', 'blob', src.tree + ':' + entry.path],
          { windowsHide: true, ...opts, encoding: 'buffer', maxBuffer: TEXT_MAX }));
      } catch (e) { if (e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e; }
      if (bytes && sensitive(bytes.toString('utf8'))) {
        const hash = crypto.createHash('sha256').update(bytes).digest('hex'), key = entry.path + '\0' + hash;
        if (!deniedKeys.has(key)) { deniedKeys.add(key); denied.push({ path: entry.path, sha256: hash }); }
        continue;
      }
    }
    if (entry.bin) refs.add(src.tree + ':' + entry.path);
    if (entry.st === 'A') continue;
    let name = entry.from || entry.path;
    refs.add(base + ':' + name);
    while (name.includes('/')) {
      name = name.slice(0, name.lastIndexOf('/'));
      refs.add(base + ':' + name);
    }
  }
  const names = [...refs], ids = new Set();
  for (let i = 0; i < names.length; i += 16) {
    const { stdout } = await exec(bin, ['--git-dir=' + meta, 'rev-parse', ...names.slice(i,i + 16)], { ...opts, windowsHide: true });
    for (const id of stdout.trim().split('\n')) {
      if (!objectId(id)) throw badPatch('无法固定基线对象');
      ids.add(id);
    }
  }
  await fs.promises.mkdir(dir, { mode: 0o700, recursive: true });
  await exec(bin, ['init', '--bare', '--quiet', '--template=', '--object-format=' + (base.length === 64 ? 'sha256' : 'sha1'), dir], { ...opts, windowsHide: true });
  await fs.promises.writeFile(path.join(dir,'private-files.json'), JSON.stringify(denied), { mode: 0o600 }); // guard:ok 本单预览库只记录命中路径和摘要
  const child = spawn(bin, ['--git-dir=' + meta, 'pack-objects', path.join(dir,'objects','pack','pack')],
    { windowsHide: true, ...opts, stdio: ['pipe','ignore','ignore'] });
  await new Promise((resolve, reject) => {
    child.on('error', reject); child.stdin.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(badPatch('保存基线失败')));
    child.stdin.end([...ids].join('\n') + '\n');
  });
}

// ---- 就地微调（2e ③ I4，验收标准 docs/acceptance/loop-2e-edit-needs.md）：已合并单里这单改过的安全文本文件 ----
const EDIT_EXT = /\.(md|markdown|txt|srt|json)$/i;
const editable = name => typeof name === 'string' && EDIT_EXT.test(name);
// 单独的代理项（半个 emoji）编码出去会变成乱码：拒
const wellFormed = s => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
// 加 / 减行数：按行多重集合对一下，够「+a −b」用，不做真正的 diff
function lineDelta(before, after) {
  const count = new Map();
  for (const l of before.split('\n')) count.set(l, (count.get(l) || 0) + 1);
  let add = 0;
  for (const l of after.split('\n')) { const n = count.get(l) || 0; if (n) count.set(l, n - 1); else add++; }
  let del = 0; for (const n of count.values()) del += n;
  return { add, del };
}
// root：项目目录；req：{ path, entry }（entry 是这单改动清单里那一项）；sha：界面打开时的 sha256，对不上 409
async function writeText(root, req, { text, sha, sensitive = () => false }) {
  relative(req.path);
  if (!root) throw missing();
  if (!req.entry || req.entry.path !== req.path || req.entry.st === 'D') throw missing();
  if (!editable(req.path)) throw fault(400, '这种文件不能在这里改（只支持 .md / .markdown / .txt / .srt / .json）');
  if (typeof text !== 'string' || typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha)) throw fault(400, '内容或版本号无效');
  if (text.includes('\0') || !wellFormed(text)) throw fault(400, '内容不是正常文本');
  if (/\.json$/i.test(req.path)) { try { JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw fault(400, 'JSON 格式不对：' + e.message.slice(0, 120)); } }
  if (privateOutput(text) || sensitive(text)) throw fault(403, '内容含私密字段，不保存');
  const file = path.resolve(root, req.path);
  let physical;
  try { physical = await fs.promises.realpath(file); }
  catch (e) { throw ['ENOENT', 'ENOTDIR'].includes(e.code) ? missing() : e; }
  const rel = path.relative(root, physical);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw fault(403, '路径超出项目目录');
  const before = await fs.promises.lstat(physical);
  if (!before.isFile() || physical !== file && (await fs.promises.lstat(file)).isSymbolicLink()) throw fault(403, '只能改普通文件');
  // 读现状核对版本：不跟随链接打开，读的过程中被换掉算正在写入
  const fd = platform.openNoFollow(physical, fs.constants.O_RDONLY);
  let old;
  try {
    if (before.size > TEXT_MAX) throw large();
    old = Buffer.alloc(before.size);
    let off = 0;
    while (off < before.size) { const n = fs.readSync(fd, old, off, before.size - off, off); if (!n) break; off += n; }
    if (off !== before.size) throw busy();
  } finally { fs.closeSync(fd); }
  if (crypto.createHash('sha256').update(old).digest('hex') !== sha) throw fault(409, '文件在你打开后又变了，刷新看最新的再改');
  const oldText = old.toString('utf8');
  // 文本框会把换行统一成 \n：原文件是 CRLF 的照原样写回；原来有 BOM、新内容没带的补上
  if (oldText.includes('\r\n') && !text.includes('\r')) text = text.replace(/\n/g, '\r\n');
  if (oldText.startsWith('﻿') && !text.startsWith('﻿')) text = '﻿' + text;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > TEXT_MAX) throw large();
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const delta = lineDelta(oldText.replace(/\r\n/g, '\n'), text.replace(/\r\n/g, '\n'));
  if (sha256 === sha) return { path: req.path, sha256, before: sha, size: bytes.length, add: 0, del: 0, same: true };
  // 同目录临时文件 + 改名换上：中途失败原文件不动，临时文件删掉
  const tmp = path.join(path.dirname(physical), '.' + path.basename(physical) + '.vpsc-edit-' + crypto.randomBytes(4).toString('hex'));
  try {
    await fs.promises.writeFile(tmp, bytes, { flag: 'wx', mode: before.mode & 0o777 }); // guard:ok 就地微调：先写同目录临时文件再改名
    if (process.platform !== 'win32') await fs.promises.chmod(tmp, before.mode & 0o777);
    const now = await fs.promises.lstat(physical);
    if (!now.isFile() || now.ino !== before.ino || now.size !== before.size || now.mtimeMs !== before.mtimeMs) throw busy();
    platform.rename(tmp, physical);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    if (e.status) throw e;
    throw fault(500, '没写进去：' + (e.code || '写文件失败') + '，原文件没动');
  }
  return { path: req.path, sha256, before: sha, size: bytes.length, ...delta };
}

function liveList(files, sensitive) {
  if (!Array.isArray(files)) throw fault(400, '改动清单无效');
  return files.filter(f => {
    try { relative(f.path); if (f.from) relative(f.from); } catch { return false; }
    return !privateOutput(f.path) && !sensitive(f.path) && (!f.from || !privateOutput(f.from) && !sensitive(f.from));
  }).map(({ path, from, st }) => ({ path, ...(from && { from }), st }));
}

async function fromNode(req, value, sensitive) {
  if (value?.path !== req.path || value.source !== req.source) throw fault(400, '节点预览回执不符');
  if (value.kind === 'binary') {
    const unknown = value.sha256 === null && req.source === 'patch';
    if ((!Number.isSafeInteger(value.size) || value.size < 0) && !(unknown && value.size === null) ||
        !unknown && !/^[a-f0-9]{64}$/.test(value.sha256)) throw fault(400, '二进制预览回执无效');
    if (!unknown && req.since === value.sha256) return { path: req.path, sha256: value.sha256, same: true };
    return { path: req.path, kind: 'binary', mime: 'application/octet-stream', size: value.size, sha256: value.sha256,
      source: req.source, at: Date.now(), ...(req.source === 'disk' && !req.commit && { drift: true }), ...(req.edited && { edited: true }) };
  }
  let bytes;
  if (value.kind === 'text' && typeof value.text === 'string') bytes = Buffer.from(value.text);
  else if (value.kind === 'image' && typeof value.base64 === 'string') bytes = Buffer.from(value.base64, 'base64');
  else throw fault(400, '节点预览格式无效');
  const data = await inspect([bytes], { ...req, since: null }, sensitive);
  if (data.kind !== value.kind || data.sha256 !== value.sha256 || data.size !== value.size) throw fault(400, '节点预览指纹不符');
  return req.since === data.sha256 ? { path: req.path, sha256: data.sha256, same: true } : data;
}
function service({ dir, nodes, isRemote, localControl, env, changed, snapshotGit, readPatch, previewSensitive }) {
  const previewArchive = j => path.join(dir, j.id + '.preview');
  async function refreshPreviewList(j) {
    if (!live(j) || j.mode !== 'write' || localControl && !isRemote(j)) return;
    const attempt = j.nodeAttempt, work = j.wt, hash = j.sha256;
    try {
      let files;
      if (isRemote(j)) {
        if (!nodes().describe(j.node).fileCheck) return;
        files = await nodes().file(j, { source: 'live', list: true });
      } else {
        if (!work || !j.baseGit) return;
        files = await changed(async (...a) => (await snapshotGit(j, a)).stdout, j.base,
          (j.deps || []).map(d => ':(top,exclude,literal)' + d));
      }
      // 轮询可能跨过收尾或重试，不能用上一轮的清单盖掉已保存的补丁清单。
      if (live(j) && !j.sha256 && attempt === j.nodeAttempt && work === j.wt && hash === j.sha256)
        j.files = liveList(files, previewSensitive(j));
    } catch { /* 正在建副本或节点超时，任务详情仍可看日志，下一次轮询再取。 */ }
  }
  // strict：主控 job_file 读文件用。读工作文件时多查硬链接和链接目录；节点要回一个「已按严格档读」的标记，
  // 旧版节点不认识这个标记就不回，这里按读不到处理，不悄悄降级。
  async function previewFile(j, name, since, work, strict = false) {
    const req = request(j, name, since, work), sensitive = previewSensitive(j);
    const onDisk = req.source === 'live' || req.source === 'disk' && !req.commit;
    if (sensitive(name)) throw secret();
    let patch;
    if (req.source === 'patch') {
      try { patch = (await readPatch(j)).bytes; } catch { throw fault(409, '补丁无法应用：补丁缺失或指纹不符'); }
    }
    if (isRemote(j)) {
      const result = await nodes().file(j, { source: req.source, path: name, entry: req.entry, commit: req.edited ? j.commit : req.commit, ...(req.edited && { edited: true }),
        hash: j.sha256, ...(patch && { patch: patch.toString('base64') }), ...(strict && { strict: true }) });
      if (strict && onDisk && result?.strict !== true) throw fault(409, '节点版本太旧，请更新后再读');
      return fromNode(req, result, sensitive);
    }
    if (localControl) throw fault(403, '本机版请从节点查看文件');
    if (strict) req.strict = true;
    return read(req, { root: j.root, work: j.wt, archive: previewArchive(j),
      block: patch && patchBlock(patch, req.entry), sensitive, env });
  }

  // GET /flow/job 每秒被轮询（界面、MCP 查进度），节点单取清单要等节点往返最长 20 秒：
  // 这里只在后台起一次刷新，同一单同时只跑一份、两次之间至少隔 2 秒，详情接口不等它。
  const listing = new Map();
  function kickPreviewList(j, now = Date.now()) {
    if (!live(j) || j.mode !== 'write') { listing.delete(j.id); return; }
    const last = listing.get(j.id);
    if (last && (last.busy || now - last.at < 2000)) return;
    const row = { at: now, busy: true };
    listing.set(j.id, row);
    refreshPreviewList(j).finally(() => { row.busy = false; });
  }

  // 就地微调（2e ③ I4）：单子状态门槛在 flow.js 查，这里管文件这一层；节点单交给节点按它自己的合并记录再核一遍
  async function editFile(j, name, { text, sha, windowProof }) {
    const req = request(j, name, null);
    if (req.source !== 'disk') throw fault(409, '批准合并后才能微调');
    if (!editable(name)) throw fault(400, '这种文件不能在这里改（只支持 .md / .markdown / .txt / .srt / .json）');
    const sensitive = previewSensitive(j);
    if (sensitive(name)) throw secret();
    if (isRemote(j)) {
      if (typeof text !== 'string' || privateOutput(text) || sensitive(text)) throw fault(typeof text === 'string' ? 403 : 400, typeof text === 'string' ? '内容含私密字段，不保存' : '内容无效');
      if (Buffer.byteLength(text) > TEXT_MAX) throw large();
      const r = await nodes().fileEdit(j, { path: name, entry: req.entry, sha, text, windowProof, commit: j.commit || '', hash: j.sha256 });
      const hex = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
      if (r?.path !== name || !hex(r.sha256) || r.before !== sha || ![r.add, r.del, r.size].every(Number.isSafeInteger)) throw fault(400, '节点微调回执不符');
      return { path: name, sha256: r.sha256, before: r.before, size: r.size, add: r.add, del: r.del, ...(r.same && { same: true }) };
    }
    if (localControl) throw fault(403, '本机版请从节点改文件');
    return writeText(j.root, req, { text, sha, sensitive });
  }

  return { previewArchive, previewFile, refreshPreviewList, kickPreviewList, editFile };
}
module.exports = { service, live, liveList, sourceOf, request, relative, read, applyHunks, patchBlock, selectPatch, fault, secret, archiveBase, fromNode, writeText, editable, EDIT_EXT };
