'use strict';
// 回环萌宠动作包（验收 docs/acceptance/loop-pet-1.md P1 第 3 项）：
//   GET  /api/pet/packs   内置包（local/public/loop/pet/packs/）+ 用户导入的包，每个文件给出图片地址
//   GET  /api/pet/file    导入包里的一张图（?id=&name=）
//   POST /api/pet/import  导入一个包：{ manifest, files: [{ name, data: base64 }], replace? }
//   POST /api/pet/remove  删掉一个导入的包：{ id }
// 导入的包存 <数据>/control/pets/<id>/（回环里 server.js 传进来的 dir）。只收 manifest 和图片（按文件头核对是真图片），
// 单包上限 20 MB；文件名必须是清洗过的，目录用 realpath 核对落在 pets 目录里（防符号链接 / 目录联接把读写引到外面）。
// 只给本机窗口：server.js 先拒本机调用令牌，手机分级表里登记成 pc。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./public/loop/pet/pet-core.js');

const BUILTIN = path.join(__dirname, 'public', 'loop', 'pet', 'packs');
const MIME = { webp: 'image/webp', png: 'image/png', apng: 'image/apng', gif: 'image/gif', svg: 'image/svg+xml' };
const BODY_MAX = Math.ceil(core.LIMITS.packBytes / 3) * 4 + 256 * 1024; // 20 MB 图片的 base64 + manifest
const MAX_PACKS = 50;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function realImage(ext, b) {
  if (ext === 'png' || ext === 'apng') return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === 'gif') return b.length > 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'));
  if (ext === 'webp') return b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}
const extOf = (n) => n.slice(n.lastIndexOf('.') + 1);

function createPet({ dir, json, readBody, builtinDir = BUILTIN }) {
  const fail = (status, msg) => Object.assign(new Error(msg), { status });
  function base() { fs.mkdirSync(dir, { recursive: true }); return fs.realpathSync(dir); }
  // 目录要真的在 pets 目录里面（带分隔符比前缀），不是指到外面的链接
  function inside(root, p) {
    let real;
    try { real = fs.realpathSync(p); } catch { return null; } // 不存在就当没有
    return real.startsWith(root + path.sep) ? real : null;
  }
  function readPack(root, id, svg) {
    if (!ID_RE.test(id)) return null;
    const d = inside(root, path.join(root, id));
    if (!d || !fs.statSync(d).isDirectory()) return null;
    try {
      const files = fs.readdirSync(d).filter((f) => f !== 'manifest.json');
      const m = core.validateManifest(JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8')), { files, svg });
      if (m.id !== id) return null;
      return m;
    } catch { return null; } // 坏包不列出来，也不影响别的包
  }
  function list() {
    // 内置包：packs/ 下每个目录一套，一个角色可以有几套；按角色排，每个角色的默认那套排前面
    const broot = fs.realpathSync(builtinDir);
    const order = (m) => core.MODELS.indexOf(m.model) * 2 + (core.DEFAULT_PACK[m.model][0] === m.id ? 0 : 1);
    const builtin = fs.readdirSync(broot).filter((n) => !n.startsWith('.')).sort().map((id) => {
      const m = readPack(broot, id, true);
      return m && { ...m, builtin: true, urls: Object.fromEntries(core.packFiles(m).map((f) => [f, `loop/pet/packs/${id}/${encodeURIComponent(f)}`])) };
    }).filter(Boolean).sort((a, b) => order(a) - order(b));
    const root = base();
    const packs = fs.readdirSync(root).filter((n) => !n.startsWith('.')).sort().map((id) => {
      const m = readPack(root, id, false);
      return m && { ...m, builtin: false, urls: Object.fromEntries(core.packFiles(m).map((f) => [f, `/api/pet/file?id=${id}&name=${encodeURIComponent(f)}`])) };
    }).filter(Boolean);
    return { builtin, packs, limits: { packBytes: core.LIMITS.packBytes, files: core.LIMITS.files } };
  }

  function importPack(b) {
    if (!b || typeof b !== 'object' || !Array.isArray(b.files)) throw fail(400, '导入内容不对：要有 manifest 和 files');
    if (!b.files.length || b.files.length > core.LIMITS.files) throw fail(400, `一个动作包放 1 到 ${core.LIMITS.files} 张图`);
    const bufs = new Map();
    let total = 0;
    for (const f of b.files) {
      const name = f && typeof f.name === 'string' ? f.name : '';
      if (!name || core.cleanName(name) !== name) throw fail(400, '文件名不合规：' + String(name).slice(0, 60));
      if (bufs.has(name)) throw fail(400, '文件名重复：' + name);
      if (typeof f.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data)) throw fail(400, name + ' 的内容不是 base64');
      const buf = Buffer.from(f.data, 'base64');
      if ((total += buf.length) > core.LIMITS.packBytes) throw fail(413, '动作包超过 20 MB，不收');
      if (!realImage(extOf(name), buf)) throw fail(400, name + ' 不是真的 ' + extOf(name) + ' 图片');
      bufs.set(name, buf);
    }
    let m;
    try { m = core.validateManifest(b.manifest, { files: [...bufs.keys()] }); } catch (e) { throw fail(400, e.message); }
    const root = base();
    const target = path.join(root, m.id);
    if (path.dirname(target) !== root) throw fail(400, '动作包 id 不对');
    const exists = fs.existsSync(target);
    if (exists && !b.replace) throw fail(409, `已经有 id 为 ${m.id} 的动作包，要覆盖请勾选「替换同名的包」`);
    if (exists && !inside(root, target)) throw fail(403, '这个动作包的目录不在回环数据目录里，不动它');
    if (!exists && fs.readdirSync(root).filter((n) => !n.startsWith('.')).length >= MAX_PACKS) throw fail(400, `最多导入 ${MAX_PACKS} 个动作包，先删掉几个`);
    // 先写进 pets 下的暂存目录，写完整个改名过去；中途出错不留半个包
    const stage = fs.mkdtempSync(path.join(root, '.tmp-'));
    try {
      if (!inside(root, stage)) throw fail(403, '暂存目录不在回环数据目录里');
      for (const f of core.packFiles(m)) fs.writeFileSync(path.join(stage, f), bufs.get(f), { flag: 'wx' }); // guard:ok 写进暂存目录，整包改名后才生效
      fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(m, null, 2) + '\n', { flag: 'wx' }); // guard:ok 同上
      if (exists) {
        const old = path.join(root, '.old-' + crypto.randomBytes(6).toString('hex'));
        fs.renameSync(target, old);
        try { fs.renameSync(stage, target); } catch (e) { fs.renameSync(old, target); throw e; }
        fs.rmSync(old, { recursive: true, force: true });
      } else fs.renameSync(stage, target);
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    return { ...m, builtin: false, urls: Object.fromEntries(core.packFiles(m).map((f) => [f, `/api/pet/file?id=${m.id}&name=${encodeURIComponent(f)}`])) };
  }

  function remove(id) {
    if (!ID_RE.test(String(id || ''))) throw fail(400, '动作包 id 不对');
    const root = base(), d = inside(root, path.join(root, id));
    if (!d) throw fail(404, '没有这个动作包');
    fs.rmSync(d, { recursive: true, force: true });
  }

  function sendFile(res, q) {
    const id = q.get('id') || '', name = q.get('name') || '';
    if (!ID_RE.test(id) || !name || core.cleanName(name) !== name) throw fail(400, '图片地址不对');
    const root = base(), d = inside(root, path.join(root, id));
    const f = d && inside(d, path.join(d, name));
    if (!f || !fs.statSync(f).isFile()) throw fail(404, '没有这张图');
    const buf = fs.readFileSync(f);
    if (buf.length > core.LIMITS.packBytes) throw fail(413, '图片太大');
    res.writeHead(200, { 'content-type': MIME[extOf(name)], 'content-length': buf.length, 'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'private, max-age=300' });
    res.end(buf);
  }

  return async function handle(req, res, u) {
    const p = u.pathname;
    try {
      if (p === '/api/pet/packs' && req.method === 'GET') return json(res, 200, list());
      if (p === '/api/pet/file' && req.method === 'GET') return sendFile(res, u.searchParams);
      if (p === '/api/pet/import' && req.method === 'POST' || p === '/api/pet/remove' && req.method === 'POST') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: '萌宠接口要窗口发的 JSON 请求' });
        const limit = p === '/api/pet/import' ? BODY_MAX : 4096;
        if (Number(req.headers['content-length']) > limit) return json(res, 413, { error: '动作包超过 20 MB，不收' });
        let body;
        try { body = await readBody(req, limit); } catch (e) { return json(res, /too large/.test(e.message) ? 413 : 400, { error: /too large/.test(e.message) ? '动作包超过 20 MB，不收' : '请求内容不是合法的 JSON' }); }
        if (p === '/api/pet/remove') { remove(body.id); return json(res, 200, { ok: true }); }
        return json(res, 200, { ok: true, pack: importPack(body) });
      }
      if (['/api/pet/packs', '/api/pet/file', '/api/pet/import', '/api/pet/remove'].includes(p)) return json(res, 405, { error: '请求方法不对' });
      return json(res, 404, { error: '没有这个功能' });
    } catch (e) {
      return json(res, e.status || 500, { error: e.status ? e.message : '萌宠动作包操作失败：' + e.message });
    }
  };
}

module.exports = { createPet, BODY_MAX, realImage };
