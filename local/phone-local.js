'use strict';
// 进程内复用本机预览的目录、文件句柄、Range 和转码检查。绝不带着窗口凭据向本机任意路径发 HTTP。
const { Writable } = require('node:stream');
const { pcOnly, revoked } = require('./phone-access.js');
const { projectMedia } = require('./project-media.js');
const settings = require('./node-config.js');
const MAX_FILE = 8 << 20;

module.exports = function phoneLocal({ dir, version, features }) {
  // 电脑可能刚收回授权，节点的下一次报告还没到。每次取片都查登记表版本和原目录。
  let revision, projects;
  function allowed(id, expectedRoot, executor) {
    try {
      const rev = settings.revision(dir);
      if (!rev || !expectedRoot) return false;
      if (rev !== revision) {
        const conf = settings.read(dir);
        projects = new Map(conf.projects.filter(p => conf.enabled !== false && settings.trustedStart(conf, p))
          .map(p => [p.id, { path: p.path, executors: p.executors }]));
        revision = rev;
      }
      const p = projects.get(id);
      return p?.path === expectedRoot && (!executor || !p.executors || p.executors.includes(executor));
    } catch { return false; }
  }
  const media = projectMedia({
    dir,
    json(res, status, json) { res.reply = [status, json]; },
    readBody(req, limit) {
      if (Buffer.byteLength(JSON.stringify(req.body)) > limit) throw Object.assign(Error('内容太长了'), { status: 413 });
      return req.body;
    },
  });
  async function handle(path, method, q, body, { headers = {}, signal } = {}, root) {
    if (signal?.aborted) return revoked();
    if (method === 'GET') {
      if (path === '/api/hello') return [200, { app: 'vps-console', edition: 'loop', version }];
      if (path === '/api/features') return [200, { ...features, accounts: false, acctPick: false, quotaProbe: false, usageLocal: false,
        loopProviders: false, productUpdate: false, toolsSkills: false, cloudSignals: false, phoneRelay: false, voice: false, loopPet: false }];
      if (path === '/api/connection') return [200, { serverLabel: '这台电脑', tunnelError: '' }];
      if (path === '/api/state') return [200, { control: 'local', edition: 'loop', loggedIn: true, connectionRevision: 1,
        tunnel: { state: 'up', ready: true, hasError: false, hist: [] }, local: {}, route: {}, stream: {} }];
    }
    if (!path.startsWith('/api/media/') || path === '/api/media/open') return pcOnly();
    const project = body?.project || q.get('project');
    if (!allowed(project, root)) return pcOnly();
    const req = { method, body, headers: { 'content-type': 'application/json', ...(headers.range && { range: headers.range }) } };
    const chunks = [];
    const res = new Writable({ write(buf, _, next) { chunks.push(buf); next(); } });
    res.writeHead = (status, h) => {
      if (method !== 'HEAD' && h['Content-Length'] > MAX_FILE) throw Object.assign(Error('文件太大，请分段读取。'), { status: 413 });
      res.headersSent = true;
      const keep = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag'];
      res.reply = [status, null, Object.fromEntries(keep.filter(k => h[k] != null).map(k => [k.toLowerCase(), String(h[k])]))];
    };
    const abort = () => res.destroy();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await media(req, res, { pathname: path, searchParams: q });
      if (signal?.aborted) return revoked();
      if (!allowed(project, root)) return pcOnly();
      if (!res.reply) return [502, { error: '没能读取文件，请稍后再试。' }];
      if (res.headersSent) {
        const bytes = Buffer.concat(chunks);
        if (method !== 'HEAD' && bytes.length !== Number(res.reply[2]['content-length'])) return [502, { error: '文件没有传完整，请再试一次。' }];
        res.reply[1] = bytes;
      }
      return res.reply;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  return { allowed, handle };
};
