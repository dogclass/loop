'use strict';
// 回环窗口专用。文件夹只按本机登记的编号查找，查询参数中没有根目录。
// 路径和文件描述符和 Code 文件预览用相同的校验，视频按范围读，不把整个文件装进内存。
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const childProcess = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const platform = require('../remote/platform/index.js');
const { safeRelPath } = require('../remote/code-view.js');
const { isPrivatePath } = require('../remote/actions.js');
const { VIDEO_EXT, naturalSort, recipeOf } = require('./media-recipes.js');
const { proxyPolicy } = require('./window-content.js');
const settings = require('./node-config.js');

const types = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv',
  '.ts': 'video/mp2t', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mxf': 'application/mxf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.aac': 'audio/aac', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif',
};
const fault = (status, message) => Object.assign(Error(message), { status });
const denied = () => fault(403, '只能打开已添加的文件夹里的普通文件');
const device = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]|conin\$|conout\$|clock\$) *(?:\.|$)/i;

function checkName(rel) {
  safeRelPath(rel, { platformName: 'win32' }); // 也拒绝反斜杠、盘符、备用数据流和短名
  if (/[\x00-\x1f]/.test(rel) || rel.split('/').some(s => device.test(s) || /^\.(config|gemini)$/i.test(s)) || isPrivatePath(rel)) throw denied();
}

// 登记时保存的已经是真实目录。根本身被换成链接也不能随着它走。
// 同时拒绝中间目录的链接和 Windows 联接，以免列表、播放和系统打开走到不同地方。
function checked(root, rel, directory = false) {
  checkName(rel);
  let file = root;
  for (const part of rel.split('/')) {
    file = path.join(file, part);
    if (fs.lstatSync(file).isSymbolicLink()) throw denied();
  }
  const real = fs.realpathSync.native(file);
  if (path.relative(file, real) || !real.startsWith(root + path.sep)) throw denied();
  const st = fs.lstatSync(real);
  if (directory ? !st.isDirectory() : !st.isFile()) throw denied();
  return { file: real, st };
}

function openChecked({ file, st }) {
  const fd = platform.openNoFollow(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || st.ino !== opened.ino || st.dev !== opened.dev ||
        fs.realpathSync.native(file) !== file || process.platform === 'linux' && platform.fdPath(fd) !== file) throw denied();
    return { fd, opened };
  } catch (e) { fs.closeSync(fd); throw e; }
}

function openMedia(root, rel) {
  if (typeof rel !== 'string') throw denied();
  const type = types[path.extname(rel).toLowerCase()];
  if (!type) throw fault(415, '这里只能看视频、声音和图片');
  const info = checked(root, rel), { file } = info;
  const { fd, opened } = openChecked(info);
  try {
    // Code 项目常有同扩展名的源代码，只有带连续传输包同步字节的 .ts 才是视频。
    if (/\.ts$/i.test(rel)) {
      const buf = Buffer.alloc(409), n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (![188, 192, 204].some(step => {
        const i = step === 192 ? 4 : 0;
        return n > i + step * 2 && buf[i] === 71 && buf[i + step] === 71 && buf[i + step * 2] === 71;
      })) throw fault(415, '这个文件不是视频');
    }
    const tag = createHash('sha256').update([file, opened.dev, opened.ino, opened.size, opened.mtimeMs].join('\0')).digest('hex').slice(0, 24);
    return { file, fd, type, size: opened.size, tag };
  } catch (e) { fs.closeSync(fd); throw e; }
}

// 浏览器的单段、从某字节起、末尾若干字节。空区间、越界起点、多段和坏格式都回 416。
function rangeOf(value, size) {
  if (value === undefined) return { start: 0, end: size - 1 };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!m || !size || !m[1] && !m[2]) return null;
  const a = Number(m[1]), b = Number(m[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  const start = m[1] ? a : Math.max(0, size - b);
  const end = m[1] && m[2] ? Math.min(size - 1, b) : size - 1;
  return start <= end ? { start, end } : null;
}

async function streamMedia(req, res, media) {
  const { fd, file, type, size, tag } = media;
  let stream;
  try {
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': proxyPolicy, 'Cross-Origin-Resource-Policy': 'same-origin', ETag: '"' + tag + '"' };
    const range = req.headers.range, bounds = rangeOf(range, size);
    if (!bounds) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
      return res.end();
    }
    const { start, end } = bounds;
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
    if (!size || req.method === 'HEAD') return res.end();
    stream = fs.createReadStream(file, { fd, start, end });
    await pipeline(stream, res); // 拖动或关窗时销毁旧流，归还描述符
  } finally { if (!stream) fs.closeSync(fd); }
}

// Git 清单不含原片和已忽略的「输出」。在登记目录里逐层找，跳过链接、私密目录和预览副本。
async function listFiles(root) {
  const videos = [], subtitles = [], dirs = [''];
  let scanned = 0, newest = -1, recent = '', newestSrc = -1, recentSource = '', truncated = false;
  outer: for (const dir of dirs) {
    let entries;
    try { entries = await fs.promises.readdir(dir ? checked(root, dir, true).file : root, { withFileTypes: true }); }
    catch (e) { if (!dir) throw e; continue; }
    for (const e of entries) {
      if (++scanned > 30000 || videos.length + subtitles.length >= 3000) { truncated = true; break outer; }
      if (e.isSymbolicLink() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = dir ? dir + '/' + e.name : e.name;
      if (rel.length > 260) continue;
      try {
        checkName(rel);
        if (e.isDirectory()) { if (!isPrivatePath(rel + '/x')) dirs.push(rel); continue; }
        if (!e.isFile()) continue;
        if (/\.(srt|ass)$/i.test(rel)) { checked(root, rel); subtitles.push(rel); continue; }
        if (!VIDEO_EXT.test(rel)) continue;
        if (/\.ts$/i.test(rel)) fs.closeSync(openMedia(root, rel).fd);
        const { st } = checked(root, rel);
        videos.push(rel);
        if (st.mtimeMs > newest) { recent = rel; newest = st.mtimeMs; }
        // 最近的原片另记一份：最近的成品正是同一个模板做的时，模板面板改选它（N2 ⑦ 走查：别把上次的成品再降噪一遍）
        if (!rel.startsWith('输出/') && st.mtimeMs > newestSrc) { recentSource = rel; newestSrc = st.mtimeMs; }
      } catch { /* 扫描期间文件可能移走，非法路径也不列出 */ }
    }
  }
  return { videos: naturalSort(videos), subtitles: naturalSort(subtitles), recent, recentSource, truncated };
}

function checkJob(job) {
  if (typeof job !== 'string' || !/^[\w-]{1,80}$/.test(job)) throw fault(400, '单号无效');
}
function outputDir(root, job) {
  checkJob(job);
  return checked(root, '输出/' + job, true).file;
}

// 开跑确认后从本机记录补读原片，兼容旧详情。
// 只取本机已保存的这一单，文件名固定，不向窗口暴露其他任务、提示词或日志。
async function mediaRow(dir, project, job) {
  checkJob(job);
  const { fd } = openChecked(checked(dir, 'flow/jobs.json'));
  try {
    const text = await new Promise((resolve, reject) => fs.readFile(fd, 'utf8', (err, s) => err ? reject(err) : resolve(s)));
    return JSON.parse(text).find(j => j.id === job && j.project === project && j.node === 'local-pc');
  } finally { fs.closeSync(fd); }
}
async function jobMedia(dir, project, job) {
  const row = await mediaRow(dir, project, job);
  if (!row) return {};
  if (!recipeOf(row.recipe?.id)) return { id: job, project };
  const { id, files } = row.recipe, run = row.recipeRun;
  const recipe = { id, files: files.filter(f => {
    try { checkName(f); return VIDEO_EXT.test(f); } catch { return false; }
  }), ...(row.recipe.extra && { asked: true }) }; // 补了要求只给个记号，原话不给窗口（N2 ⑦ 走查：卡片据此不说「配方没做成」）
  const notes = Array.isArray(run?.notes) ? run.notes.filter(n => typeof n === 'string') : [];
  const recipeRun = run?.id === id && (run.handoff ? { id, handoff: true } : { id, notes });
  return { id: job, project, recipe, ...(recipeRun && { recipeRun }) };
}

function openDesktop(file) {
  const bin = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
    : process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(bin, [file], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', () => reject(fault(400, '电脑上没能打开，请检查默认播放器或文件夹')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// 只把核对过的两个普通文件句柄交给视频工具。输入只允许读句柄，不能按素材里的播放列表再开别的文件或网址。
function transcode(bin, input, output, signal, pipe = false) {
  return new Promise((resolve, reject) => {
    const args = ['-nostdin', '-v', 'error', '-protocol_whitelist', pipe ? 'pipe' : 'fd', '-threads', '2', '-i', pipe ? 'pipe:0' : 'fd:',
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale='min(854,iw)':'min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '2', '-preset', 'veryfast', '-crf', '28', '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'];
    const child = childProcess.spawn(bin, args, { windowsHide: true, stdio: [input, output, 'pipe'], timeout: 10 * 60000, signal });
    let error, info = '';
    child.stderr?.on('data', b => { if (info.length < 2000) info += b; });
    child.once('error', e => { error = e; });
    child.once('close', code => {
      if (error || signal.aborted) return reject(error || signal.reason);
      if (code === 0) return resolve();
      // 旧版工具没有可定位的 fd 输入。仍然只读同一份已打开的文件，不退回按路径打开。
      if (!pipe && /Protocol not found/i.test(info)) return resolve(transcode(bin, input, output, signal, true));
      reject(Error('没能生成预览'));
    });
  });
}

async function preview(dir, root, job, media, signal) {
  const out = outputDir(root, job), base = '输出/' + job + '/.preview';
  const tool = require('./media-tools.js').find({ dataDir: dir });
  if (!tool || !path.isAbsolute(tool.ffmpeg)) return {};
  try { fs.mkdirSync(path.join(out, '.preview')); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const folder = checked(root, base, true).file;
  const rel = base + '/' + media.tag + '.mp4', target = path.join(folder, media.tag + '.mp4');
  if (fs.lstatSync(target, { throwIfNoEntry: false })) return checked(root, rel).st.size ? { path: rel } : {};
  const part = randomUUID() + '.part', temp = path.join(folder, part);
  const fd = platform.openNoFollow(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
  const samePart = () => {
    const st = checked(root, base + '/' + part).st;
    return st.dev === created.dev && st.ino === created.ino;
  };
  const created = fs.fstatSync(fd);
  try {
    try {
      if (!samePart()) throw denied();
      await transcode(tool.ffmpeg, media.fd, fd, signal);
      if (!fs.fstatSync(fd).size) return {};
    } finally { fs.closeSync(fd); }
    if (!samePart()) throw denied();
    fs.renameSync(temp, target);
    return { path: rel };
  } finally {
    try { if (samePart()) fs.unlinkSync(temp); } catch { /* 成功后临时文件已改名，恢复原样也会删掉整层 */ }
  }
}

const noShotSpace = () => fault(413, '磁盘空间不足，请清理一些文件或换一个小一点的视频');
async function shotLimit(tmp, root) {
  try {
    const [a, b] = await Promise.all([tmp, root].map(dir => fs.promises.statfs(dir)));
    const free = Math.min(a.bavail * a.bsize, b.bavail * b.bsize);
    // 检测过的临时文件要留到输出副本写完，同一个盘得能同时放下两份。
    if (Number.isSafeInteger(free) && free >= 0)
      return { bytes: Math.floor(free / (fs.statSync(tmp).dev === fs.statSync(root).dev ? 2 : 1)), error: noShotSpace };
  } catch { /* 有些网络盘查不到剩余空间，仍限制单次上传大小。 */ }
  return { bytes: 2 * 1024 ** 3, error: () => fault(413, '查不到磁盘剩余空间，请换一个不超过 2 GB 的视频') };
}

// 补片来自电脑窗口里实际选中的文件流。先在私有临时目录检测，不接受可在电脑上任意读取的路径。
// 检测成功后才在原单的输出目录排他创建副本，重拼只拿到副本名，不会用到原文件。
async function saveShot(req, dir, rootOf, q, useShot) {
  const project = q.get('project'), job = q.get('job'), num = Number(q.get('num'));
  const file = '补片-' + randomUUID().replace(/-/g, '') + '.' + q.get('ext');
  if (!useShot || req.headers['content-type'] !== 'application/octet-stream') throw fault(415, '请在电脑上选一个视频文件');
  if (!require('../remote/node-proto.js').shotFile(file) || !Number.isSafeInteger(num) || num < 1)
    throw fault(400, '请核对镜头和视频格式');
  const root = rootOf(project);
  const row = await mediaRow(dir, project, job);
  const shot = row?.shots?.[num - 1];
  const failedWithShots = row?.status === 'failed' && !row.files?.length && row.recipeRun?.id === 'concat' && row.recipeRun.issues?.length;
  if (!shot || !shot.reason && !shot.file || row.concat?.accepted || row.concat?.dismissed || row.outputsDropped || row.reverted ||
      row.recipe?.id !== 'concat' || !failedWithShots && !['done', 'applied'].includes(row.status)) throw fault(409, '镜头已经变了，请刷新后再选');
  const tool = require('./media-tools.js').find({ dataDir: dir });
  if (!tool || !path.isAbsolute(tool.ffprobe)) throw fault(400, '找不到视频工具，请在电脑上准备好后再试');
  const tmp = require('node:os').tmpdir(), limit = await shotLimit(tmp, root);
  if (Number(req.headers['content-length']) > limit.bytes) throw limit.error();
  const temp = await fs.promises.mkdtemp(path.join(tmp, 'loop-shot-'));
  try {
    const source = path.join(temp, file);
    await pipeline(async function* () {
      let received = 0;
      // 分块上传可能没有长度。超限时保留连接，让窗口能收到具体原因。
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > limit.bytes) { req.resume(); throw limit.error(); }
        yield chunk;
      }
    }, fs.createWriteStream(source, { flags: 'wx', mode: 0o600 }));
    let info;
    try { ({ info } = await require('./media-run.js').probe(tool.ffprobe, source, { videoFile: true })); }
    catch (e) { throw fault(400, e.aiOk === false ? '找不到视频工具' : '读不出这个视频，请换一个文件'); }
    if (!info.video || !(Number.isFinite(info.duration) && info.duration > 0))
      throw fault(400, '这个文件没有画面或读不出时长，请换一个视频');
    if (rootOf(project) !== root) throw denied();
    await require('./node-hybrid.js').ensureOut(root, job);
    const dest = path.join(outputDir(root, job), file), rel = '输出/' + job + '/' + file;
    const fd = platform.openNoFollow(dest, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
    const created = fs.fstatSync(fd);
    const same = () => {
      const st = checked(root, rel).st;
      return st.ino === created.ino && st.dev === created.dev;
    };
    let sent = false;
    try {
      try {
        if (!same()) throw denied();
        await pipeline(fs.createReadStream(source), fs.createWriteStream(dest, { fd, autoClose: false }));
      } finally { fs.closeSync(fd); }
      if (!same() || rootOf(project) !== root) throw denied();
      sent = true;
      return await useShot({ action: 'shot-file', id: job, project, num, file });
    } catch (e) {
      // 回执在路上断开时副本可能已经在使用，留在该单内。明确拒绝的只清理刚才自己创建的文件。
      if (!sent || e.status >= 400 && e.status < 500) {
        try { if (same()) fs.unlinkSync(dest); } catch { /* 目录已变，不能再按路径删 */ }
      }
      throw e;
    }
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

function projectMedia({ dir, json, readBody, open = openDesktop, useShot }) {
  let revision, projects;
  // Windows 逐次读登记表要启动权限检查。只缓存文件夹，换表或移除后下一次 Range 立即重新核对。
  function rootOf(id) {
    const rev = settings.revision(dir);
    if (!rev || !settings.nameOK(id)) throw denied();
    if (rev !== revision) {
      projects = new Map(settings.read(dir).projects.map(p => [p.id, p.path]));
      revision = rev;
    }
    const root = projects.get(id);
    if (!root || !path.isAbsolute(root) || path.relative(root, fs.realpathSync.native(root)) || !fs.lstatSync(root).isDirectory()) throw denied();
    return root;
  }
  const pending = new Map();
  // 同一份预览只转一次。最后一个观看者切换或关闭后，停掉转码、释放文件。
  async function sharedPreview(res, root, job, media) {
    const key = root + '/' + job + '/' + media.tag;
    let task = pending.get(key);
    if (!task) {
      if (pending.size >= 2 || res.destroyed) return {};
      task = { users: 0, cancel: new AbortController() };
      task.done = preview(dir, root, job, media, task.cancel.signal).finally(() => pending.delete(key));
      pending.set(key, task);
    } else {
      fs.closeSync(media.fd);
      media.fd = null;
    }
    task.users++;
    const leave = () => { if (!--task.users) task.cancel.abort(); };
    res.once('close', leave);
    try { return await task.done; }
    finally { res.off('close', leave); }
  }
  return async (req, res, url) => {
    const q = url.searchParams, route = url.pathname, method = req.method;
    try {
      if (route === '/api/media/shot' && method === 'POST')
        return json(res, 200, await saveShot(req, dir, rootOf, q, useShot));
      if (route === '/api/media/file' && ['GET', 'HEAD'].includes(method)) {
        return await streamMedia(req, res, openMedia(rootOf(q.get('project')), q.get('path')));
      }
      if (route === '/api/media/files' && method === 'GET') return json(res, 200, await listFiles(rootOf(q.get('project'))));
      if (route === '/api/media/job' && method === 'GET') {
        const project = q.get('project');
        rootOf(project);
        return json(res, 200, await jobMedia(dir, project, q.get('job')));
      }
      if (method !== 'POST' || !['/api/media/open', '/api/media/preview'].includes(route)) throw fault(405, '不支持这个操作');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw fault(415, '请在回环窗口操作');
      const b = await readBody(req, 8192), root = rootOf(b?.project);
      if (route === '/api/media/open' && b.path === undefined) {
        await open(outputDir(root, b.job));
        return json(res, 200, { ok: true });
      }
      const media = openMedia(root, b.path);
      try {
        if (route === '/api/media/open') { await open(media.file); return json(res, 200, { ok: true }); }
        if (!VIDEO_EXT.test(b.path) || b.path.split('/').includes('.preview')) throw fault(415, '只能为视频生成预览');
        checkJob(b.job);
        const r = await sharedPreview(res, root, b.job, media);
        if (!res.destroyed) return json(res, 200, r);
      } finally { if (media.fd !== null) fs.closeSync(media.fd); }
    } catch (e) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (e.status) return json(res, e.status, { error: e.message });
      if (route === '/api/media/shot' && ['ENOSPC', 'EDQUOT'].includes(e.code))
        return json(res, 413, { error: noShotSpace().message });
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return json(res, 404, { error: '找不到文件，可能已移走或恢复原样' });
      return json(res, 400, { error: '没能打开文件，请检查文件夹和访问权限' });
    }
  };
}

module.exports = { projectMedia };
