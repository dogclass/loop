'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile), read = promisify(fs.read);
const { privateOutput, redactStyle, styleWhere } = require('./flow-private-output.js');
const limit = 300000;

function checkScope(scope, sha) {
  if (!['job', 'commit', 'work', 'round', 'upto'].includes(scope)) throw Error('查看范围无效');
  if ((scope === 'commit' || sha != null) && (typeof sha !== 'string' || !/^[a-f\d]{7,40}$/i.test(sha))) throw Error('提交号需要 7–40 位十六进制');
}
function preview(full) {
  const patch = full.slice(0, limit);
  return { patch, previewCut: patch.length < full.length || patch.split('\n', 3001).length > 3000 };
}
// 这两种项目设置会在下一次从真目录启动 Code 时生效。也识别账号目录和 Windows 写法。
const CODE_SETTINGS = /(?:^|[\\/])(?:\.claude[^\\/]*[\\/]settings[^\\/]*\.json|\.mcp\.json)[ .]*$/i;
const SETTINGS_RISK = '改了项目的 Claude 设置或 MCP 配置';
const LINK_RISK = '补丁里有符号链接';

// Git 新增、改类型、改链接目标时的文件头不同。纯重命名可能根本不写 mode，另查 --raw 清单。
function mergeBlock(files = [], patch = '') {
  if (Buffer.isBuffer(patch)) patch = patch.toString();
  if (files.some(f => String(f.mode) === '120000') ||
      /(?:^|\n)(?:new (?:file )?mode|index [a-f0-9]+\.\.[a-f0-9]+) 120000\r?(?:\n|$)/.test(patch)) return LINK_RISK;
  if (files.some(f => CODE_SETTINGS.test(f.path) || f.from && CODE_SETTINGS.test(f.from))) return SETTINGS_RISK;
  // 老单和节点回执再对照实际合入的字节。只认 Git 文件头，不能把正文里的示例误判成配置。
  for (const m of patch.matchAll(/(?:^|\n)(?:diff --git |(?:rename|copy) (?:from|to) )([^\n]+)/g)) {
    if (CODE_SETTINGS.test(m[1].replace(/"?\r?$/, ''))) return SETTINGS_RISK;
  }
  return '';
}

// --raw --numstat -z -p 一次读取工作区。两份 NUL 分隔的清单之后是空字段和完整补丁。
function fileList(header, forMerge = false) {
  const rows = header.toString().split('\0'), files = new Map(), blobs = [];
  let i = 0;
  while (rows[i]?.startsWith(':')) {
    const [, mode, before, after, status] = rows[i++].split(' '), st = status[0];
    const from = 'RC'.includes(st) ? rows[i++] : '';
    const name = rows[i++];
    // 纯改名的补丁没有 mode 行，合入清单必须保留目标是链接这一事实。
    files.set(name, { file: { st, path: name, ...(from && { from }), ...(forMerge && mode === '120000' && { mode }) }, before, after });
  }
  const result = [];
  while (rows[i]) {
    const [, a, d, name] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rows[i++]);
    if (!name) i++;
    const { file, before, after } = files.get(name || rows[i++]);
    if (a === '-') blobs.push({ file, before, after });
    result.push({ ...file, add: +a || 0, del: +d || 0, bin: a === '-' });
  }
  return { fileList: result, blobs };
}
// 工作区补丁可能远大于预览额度。先按 Git 文件头筛选，再截断，避免前面一份大私密文件挤掉公开内容。
function patchWriter(headers, write) {
  const marker = Buffer.from('\ndiff --git ');
  let pending = Buffer.alloc(0), show = null;
  return bytes => {
    if (!bytes) { if (show) write(pending); return; }
    const data = pending.length ? Buffer.concat([pending, bytes]) : bytes;
    let start = 0;
    while (start < data.length) {
      if (show === null) {
        const end = data.indexOf(10, start);
        if (end < 0 && data.length - start <= limit) break; // 文件头跨块
        show = end >= 0 && headers.get(data.toString('utf8', start, end));
      }
      const next = data.indexOf(marker, start);
      // 最后几个字节可能是跨块的分隔串，下一块一起判断。
      const stop = next < 0 ? Math.max(start, data.length - marker.length + 1) : next + 1;
      if (show) write(data.subarray(start, stop));
      start = stop;
      if (next < 0) break;
      show = null;
    }
    pending = data.subarray(start);
  };
}
async function patchPreview(bin, args, opts, visible) {
  const child = spawn(bin, args, { windowsHide: true, ...opts, stdio: ['ignore','pipe','ignore'] });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(Error('无法读取 Git 差异')));
  });
  const hash = crypto.createHash('sha256'), chunks = [], headers = [];
  let remaining = limit * 4 + 4, files, lastNul = false, filter;
  const write = bytes => {
    if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
    remaining -= bytes.length;
  };
  await Promise.all([done, (async () => {
    for await (let bytes of child.stdout) {
      if (!files) {
        const splitDelimiter = lastNul && bytes[0] === 0;
        const boundary = bytes.indexOf('\0\0');
        if (!splitDelimiter && boundary < 0) {
          headers.push(bytes); lastNul = bytes.at(-1) === 0; continue;
        }
        if (!splitDelimiter) headers.push(bytes.subarray(0, boundary));
        files = fileList(Buffer.concat(headers));
        if (visible) {
          const selected = require('./flow-file.js').selectPatch(files.fileList, visible);
          files.fileList = selected.fileList;
          filter = patchWriter(selected.headers, write);
        }
        bytes = bytes.subarray(splitDelimiter ? 1 : boundary + 2);
      }
      hash.update(bytes);
      if (remaining > 0) (filter || write)(bytes);
    }
    filter?.();
  })()]);
  const result = preview(Buffer.concat(chunks).toString('utf8'));
  return { ...result, ...(files || { fileList: [], blobs: [] }), sha256: hash.digest('hex') };
}
// binary patch 的字节经压缩编码；只扫预览字符串会漏掉原始 blob 中的凭据。
async function checkBinary(blobs, root, bin, flags, opts, sensitive) {
  const ids = new Set();
  async function scan(stream) {
    let tail = Buffer.alloc(0);
    for await (const chunk of stream) {
      const bytes = Buffer.concat([tail, chunk]);
      if (privateOutput(bytes) || sensitive(bytes.toString()) || sensitive(bytes.toString('utf16le'))) throw Error('项目差异含私密字段');
      tail = bytes.subarray(-4096);
    }
  }
  for (const { file, before, after } of blobs) {
    for (const id of [before, after]) if (!/^0+$/.test(id)) ids.add(id);
    if (!/^0+$/.test(after) || file.st === 'D') continue;
    // 只有 diff 报告的已跟踪工作区后像没有对象号。拒绝跟随链接。
    const name = path.resolve(root, file.path);
    if (!name.startsWith(root + path.sep) || await fs.promises.realpath(name) !== name) throw Error('无法核对二进制文件');
    const st = await fs.promises.lstat(name);
    if (!st.isFile()) throw Error('无法核对二进制文件');
    const handle = await fs.promises.open(name, 'r');
    try {
      const opened = await handle.stat();
      if (opened.dev !== st.dev || opened.ino !== st.ino) throw Error('二进制文件已变化');
      await scan(handle.createReadStream({ autoClose: false }));
    } finally { await handle.close(); }
  }
  for (const id of ids) {
    const child = spawn(bin, [...flags, 'cat-file', 'blob', id], { windowsHide: true, ...opts, stdio: ['ignore','pipe','ignore'] });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(Error('无法核对二进制文件')));
    });
    try { await Promise.all([done, scan(child.stdout)]); }
    finally { if (child.exitCode === null) child.kill(); }
  }
}
async function readView(root, scope, sha, { bin = 'git', env = process.env, redact = redactStyle, sensitive = () => false, visible } = {}) {
  checkScope(scope, sha);
  if (['job', 'round', 'upto'].includes(scope)) throw Error('本单请读取任务补丁');
  if (!root || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw Error('项目目录不存在');
  const flags = ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false', '-c', 'log.showSignature=false'];
  const opts = { cwd: root, windowsHide: true, timeout: 20000, env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } };
  const run = async args => (await exec(bin, [...flags, ...args], { windowsHide: true, ...opts, maxBuffer: 32 << 20 })).stdout;
  const top = await run(['rev-parse', '--show-toplevel']).catch(() => '');
  if (!top || fs.realpathSync(root) !== fs.realpathSync(path.resolve(top.trimEnd()))) throw Error('项目目录不是 Git 仓库顶层');
  const head = await run(['rev-parse', '--verify', 'HEAD']).then(s => s.trim(), () => '');
  let rev = head;
  if (scope === 'commit') {
    try { rev = (await run(['rev-parse', '--verify', sha + '^{commit}'])).trim(); }
    catch { throw Error('该仓库找不到这个提交'); }
  } else if (!head) {
    const format = (await run(['rev-parse', '--show-object-format'])).trim();
    rev = crypto.createHash(format).update('tree 0\0').digest('hex');
  }
  const diff = scope === 'commit' ? ['show', '--format=', '--root', '--diff-merges=first-parent'] : ['diff'];
  diff.push('--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '-M');
  const refs = [...(rev ? [rev] : []), '--'];
  try {
    const [result, log, untracked] = await Promise.all([
      patchPreview(bin, [...flags, ...diff, '--raw', '--no-abbrev', '--numstat', '-z', '-p', '--binary', '--src-prefix=a/', '--dst-prefix=b/', ...refs], opts, visible),
      head ? run(['log', '-30', '-z', '--format=%H%x00%s%x00%at%x00%an', head, '--']) : '',
      scope === 'work' ? run(['ls-files', '--others', '--exclude-standard', '-z']) : '',
    ]);
    const { blobs, ...view } = result;
    const shown = visible && new Set(view.fileList.map(f => f.path));
    await checkBinary(shown ? blobs.filter(b => shown.has(b.file.path)) : blobs, fs.realpathSync(root), bin, flags, opts, sensitive);
    if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(view.patch) || visible && sensitive(view.patch)) throw Error('项目差异含私密字段');
    const fields = log.split('\0'), commits = [];
    for (let i = 0; fields[i]; i += 4) commits.push({ sha: fields[i], subject: redact(fields[i+1]), at: Number(fields[i+2])*1000, author: redact(fields[i+3]) });
    for (const f of view.fileList) { f.path = redact(f.path); if (f.from) f.from = redact(f.from); }
    return { scope, ...view, patch: redact(view.patch), commits,
      ...(scope === 'work' && { untracked: untracked.split('\0').filter(p => p && (!visible || visible(p))).slice(0, 200).map(redact) }) };
  } catch (e) { throw Error(e.message === '项目差异含私密字段' ? e.message : '无法读取项目差异'); }
}

// git(args, input?) 在本单可信元数据上运行。调用方为建树命令指定独立索引。
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const secretRound = '含当单凭据原文';
const roundLimit = 20 << 20;
const nulList = bytes => bytes.toString().split('\0').filter(Boolean);
// Git 会把距离 hunk 很远的函数名（甚至文档首行）复制到 @@ 后面。
// 这段标题不参与 git apply。只去掉命中原文的可选标题，补丁有效字节继续整份核对。
function patchBytes(bytes, exact) {
  if (!exact(bytes)) return bytes;
  const text = bytes.toString('latin1').replace(/^(@@ -[0-9,]+ \+[0-9,]+ @@)( [^\n]*)$/gm,
    (line, range, heading) => exact(Buffer.from(heading, 'latin1')) ? range : line);
  const safe = Buffer.from(text, 'latin1');
  if (exact(safe)) throw Error(secretRound);
  return safe;
}
async function stageTree(git, work, base, excludes, exact, normalizeEol, notice) {
  await git(['read-tree', base]);
  const tracked = nulList(await git(['ls-files', '-z']));
  const known = new Set(tracked);
  const deps = require('./sandbox.js').DEP_DIRS.filter(d => !tracked.some(f => f === d || f.startsWith(d + '/')));
  const paths = ['--', '.', ...excludes, ...deps.map(d => ':(top,exclude,literal)' + d)];
  const changed = nulList(await git(['ls-files', '--modified', '--others', '--exclude-standard', '-z', ...paths]));
  // 在调用 git add 写 blob 前检查新增 / 修改文件，链接只检查链接文字。
  for (const name of new Set(changed)) {
    if (exact(name)) throw Error(secretRound);
    const file = path.join(work, name);
    if (!name || name.endsWith('/') || !path.resolve(file).startsWith(path.resolve(work) + path.sep)) throw Error('副本含嵌套仓库或路径无效');
    const st = await fs.promises.lstat(file).catch(e => { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; });
    if (!st) continue;
    if (await fs.promises.realpath(path.dirname(file)) !== path.dirname(file)) throw Error('副本路径已变化');
    if (st.isSymbolicLink()) {
      if (exact(await fs.promises.readlink(file))) throw Error(secretRound);
    } else if (st.isFile()) {
      const platform = require('./platform/index.js');
      const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
      try {
        const opened = fs.fstatSync(fd);
        if (platform.fdPath(fd) && platform.fdPath(fd) !== file) throw Error('副本路径已变化');
        if (opened.ino !== st.ino || opened.dev !== st.dev) throw Error('副本路径已变化');
        let tail = Buffer.alloc(0);
        const buffer = Buffer.allocUnsafe(65536);
        for (;;) {
          const { bytesRead } = await read(fd, buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          const bytes = Buffer.concat([tail, buffer.subarray(0, bytesRead)]);
          if (exact(bytes)) {
            // 基线已有、且未进入任何文本差异行的值由整文件预览单独拦截。
            if (!known.has(name)) throw Object.assign(Error(secretRound), { where: exact(name) ? '（文件名已打码）' : name });
            const diff = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv'];
            const stat = await git([...diff, '--numstat', base, '--', name]);
            if (stat.toString().startsWith('-\t-\t')) throw Error(secretRound);
            patchBytes(await git([...diff, base, '--', name]), exact);
            break;
          }
          tail = bytes.subarray(-65536);
        }
      } finally { fs.closeSync(fd); }
    } else if (!st.isDirectory()) throw Error('副本含特殊文件');
  }
  const names = [...new Set(changed)];
  if (normalizeEol && names.length) {
    await git(['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(names.join('\0') + '\0'));
  } else for (let i = 0; i < names.length; i += 64) {
    await git(['--literal-pathspecs', 'add', '-A', '--', ...names.slice(i, i + 64)]);
  }
  if (normalizeEol) {
    const stat = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=M', '--numstat', '-z'];
    const names = out => nulList(out).map(row => row.slice(row.indexOf('\t', row.indexOf('\t') + 1) + 1));
    const modified = names(await git([...stat, base]));
    if (modified.length) {
      const substantive = new Set(names(await git([...stat, '--ignore-cr-at-eol', base])));
      const eol = modified.filter(name => !substantive.has(name));
      if (eol.length) {
        await git(['--literal-pathspecs', 'reset', '-q', base, '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(eol.join('\0') + '\0'));
        for (const name of eol) notice(name);
      }
    }
  }
  return (await git(['write-tree'])).toString().trim();
}
const diffTrees = ['diff', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
async function treeFiles(git, base, tree) {
  const header = await git([...diffTrees, '--raw', '--no-abbrev', '--numstat', '-z', base, tree, '--']);
  return fileList(header, true);
}
async function treePatch(git, base, tree, exact) {
  const { fileList: files, blobs } = await treeFiles(git, base, tree);
  for (const { before, after } of blobs) for (const id of [before, after]) {
    if (!/^0+$/.test(id) && exact(await git(['cat-file', 'blob', id]))) throw Error(secretRound);
  }
  const bytes = patchBytes(await git([...diffTrees, '--binary', base, tree, '--']), exact);
  if (exact(JSON.stringify(files))) throw Error(secretRound);
  return { files, bytes, sha256: hash(bytes) };
}
async function checkpoint(rounds, n, at, base, git, stage, answer) {
  const prev = rounds.at(-1);
  const row = { n, at, files: [], add: 0, del: 0, verify: null, answer };
  try {
    row.tree = await stage();
    row.files = (await treeFiles(git, base, row.tree)).fileList;
    row.add = row.files.reduce((sum, f) => sum + f.add, 0);
    row.del = row.files.reduce((sum, f) => sum + f.del, 0);
    const parent = [...rounds].reverse().find(r => r.commit)?.commit || base;
    row.commit = (await git(['-c', 'user.name=vpsc-flow', '-c', 'user.email=flow@vpsc.local', 'commit-tree', row.tree, '-p', parent, '-m', 'round ' + n])).toString().trim();
    await git(['update-ref', 'refs/vpsc/rounds/' + n, row.commit, '']);
    row.previous = prev ? prev.tree : base;
  } catch (e) {
    if (e.message !== secretRound) throw e;
    row.dropped = secretRound; delete row.tree;
  }
  rounds.push(row);
  if (rounds.length > 5) rounds.shift();
  return row;
}
function verified(row, result, redact, raw = result) {
  if (!row || !result) return;
  row.verify = { code: result.code, ...(raw.timedOut && { timedOut: true }) };
  if (result.code) row.verifyOut = redact(raw.out || result.out || '').split(/\r?\n/).slice(0,20).join('\n');
}
function dropRound(row, reason) {
  return { n: row.n, at: row.at, files: [], add: 0, del: 0, verify: row.verify || null, dropped: reason };
}
function boundRounds(rows) {
  let size = rows.reduce((s, r) => s + Buffer.byteLength(r.patch || '', 'base64') + Buffer.byteLength(r.delta || '', 'base64'), 0);
  for (const row of rows) {
    if (size <= roundLimit) break;
    if (row.dropped) continue;
    size -= Buffer.byteLength(row.patch || '', 'base64') + Buffer.byteLength(row.delta || '', 'base64');
    delete row.patch; delete row.delta;
    if (row.final) row.deltaDropped = '太大';
    else row.dropped = '太大';
  }
  return rows;
}
function roundStyle(bytes, files) {
  const style = styleWhere(bytes.toString());
  if (files.some(f => privateOutput(f.path) || f.from && privateOutput(f.from))) style.push('文件名已打码');
  return style.slice(0, 20);
}
function dropReason(e) {
  if (e.message === secretRound) return secretRound;
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || e.message === '执行输出超过上限') return '太大';
  throw e;
}
async function packRounds(rounds, base, final, git, exact, checks) {
  const rows = [];
  for (const src of rounds) {
    const { tree, commit, previous, ...r } = src;
    if (src.dropped) { rows.push(dropRound(r, src.dropped)); continue; }
    try {
      const last = src === rounds.at(-1) && final?.tree === tree;
      const total = last ? final : await treePatch(git, base, tree, exact);
      let delta;
      try { delta = previous === base ? total : previous && await treePatch(git, previous, tree, exact); }
      catch (e) { r.deltaDropped = dropReason(e); }
      r.sha256 = total.sha256; r.size = total.bytes.length;
      if (last) r.final = true; else r.patch = total.bytes.toString('base64');
      if (delta) {
        r.delta = delta.bytes.toString('base64'); r.deltaSha256 = delta.sha256;
        r.deltaFiles = delta.files;
      } else r.deltaDropped ||= secretRound;
      if (checks) r.redChecks = await checks(tree, r.files, r.answer);
      r.answer = (r.answer || '').slice(-1500);
      const style = roundStyle(total.bytes, total.files);
      if (style.length) r.styleHits = style.slice(0,20);
      if (exact(JSON.stringify({ ...r, patch: undefined, delta: undefined }))) throw Error(secretRound);
      rows.push(r);
    } catch (e) {
      rows.push(dropRound(r, dropReason(e)));
    }
  }
  return boundRounds(rows);
}
const jobRefs = 'refs/vpsc/jobs/';
async function pinCommit(git, id, commit, log) {
  try { await git(['update-ref', '--no-deref', jobRefs + id, commit, '']); }
  catch { log('隐藏引用 ' + jobRefs + id + ' 已存在或无法新建，已跳过'); }
}
async function pruneRefs(git, keep) {
  const refs = (await git(['for-each-ref', '--format=%(refname) %(objectname)', jobRefs])).toString().trim().split('\n');
  for (const row of refs) {
    const [ref, oid] = row.split(' ');
    // 整单撤销 <单号>-undo；按文件撤销 <单号>-undo-<12 位摘要>（②）
    if (ref.startsWith(jobRefs) && !keep(ref.slice(jobRefs.length).replace(/-undo(?:-[0-9a-f]{12})?$/, '')))
      await git(['update-ref', '--no-deref', '-d', ref, oid]);
  }
}
module.exports = { CODE_SETTINGS, SETTINGS_RISK, LINK_RISK, mergeBlock, checkScope, preview, readView, fileList, roundStyle, stageTree, treePatch, checkpoint, packRounds, boundRounds, dropRound, verified, pinCommit, pruneRefs, secretRound };
