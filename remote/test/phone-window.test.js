'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/loop-window.js');

test('手机 api / vps 只用电脑通道，保留调用位置、正文、拒绝和吊销的错误码，电脑原路发 JSON', async () => {
  const calls = [], web = [];
  const h = fixture({
    location: { hostname: '127.0.0.1' },
    LoopPhone: { async request(url, options) {
      calls.push({ url, options });
      if (url.includes('/config')) throw Object.assign(Error('这一步要到电脑上做'), { code: 'pc_only' });
      if (url.includes('/state')) throw Object.assign(Error('请重新扫码'), { code: 'revoked' });
      return { ok: true };
    } },
    fetch: async (url, options) => { web.push({ url, options }); return { ok: true, json: () => ({ ok: true }) }; },
  });
  h.part('app.js', 'async function api(', '// 页面轮询');
  assert.equal((await h.run("api('/api/features')")).ok, true);
  await h.run("vps('/flow/action', { method: 'POST', body: { id: 'j1', action: 'cancel' } })");
  assert.equal(calls[1].url, '/api/vps/flow/action');
  assert.equal(calls[1].options.body.action, 'cancel');
  assert.ok(calls[1].options.body.via);
  await assert.rejects(h.run("vps('/flow/config')"), { code: 'pc_only', message: '这一步要到电脑上做' });
  await assert.rejects(h.run("api('/api/state')"), { code: 'revoked' });
  assert.equal(web.length, 0);
  delete h.ctx.LoopPhone;
  await h.run("vps('/flow/action', { method: 'POST', body: { id: 'j1', action: 'cancel' } })");
  assert.equal(web[0].url, calls[1].url);
  assert.equal(web[0].options.headers['content-type'], 'application/json');
  assert.equal(web[0].options.body, JSON.stringify(calls[1].options.body));
  for (const request of [undefined, '同名元素']) {
    h.ctx.LoopPhone = { request };
    assert.equal((await h.run("api('/api/features')")).ok, true);
  }
  assert.equal(web.length, 3, '同名对象没有请求函数时仍用电脑入口');
});

test('六处直接请求和媒体 src 都进手机入口，测速、远程声音、贴图、传文件和会话附件不会碰云端明文地址', async () => {
  const requests = [], media = [], leaks = [];
  const pc = Object.assign(Error('这一步要到电脑上做'), { code: 'pc_only' });
  const phone = {
    request() { assert.fail('二进制请求要用手机的 fetch'); },
    async fetch(url, opts) {
      requests.push({ url, opts });
      if (opts.method === 'HEAD') return new Response(null, { headers: { etag: '"one"' } });
      throw pc;
    },
    async mediaURL(src, type, opts) { media.push({ src, type, opts }); return 'blob:decrypted'; },
  };
  const h = fixture({
    LoopPhone: phone, autoQ: { at: 0 }, renderQNow() {}, performance, AbortController,
    fetch: async (...args) => { leaks.push(args); throw Error('不应直连'); },
    XMLHttpRequest: class { constructor() { leaks.push('xhr'); } },
    MediaSource: class {
      static isTypeSupported() { return true; }
      addEventListener(_, f) { f(); }
      addSourceBuffer() { return { addEventListener() {} }; }
    },
    Audio: class { addEventListener() {} pause() {} remove() {} },
    URL: { createObjectURL: () => 'blob:local', revokeObjectURL() {} },
    fmtBytes: String, ACTS: {}, Element: class {}, fmtDay: String, FL: { nodes: [] }, LPT: { page() {} },
  });
  h.add('dk-quality', { value: 'auto' });
  h.part('app.js', 'async function api(', '// 页面轮询');
  h.part('app.js', 'async function measureLink(', 'function desktopUrl(');
  await h.ctx.measureLink(true);
  h.part('app.js', 'const audio = {', "$('#dk-mode').addEventListener");
  await h.ctx.startAudio();
  h.part('app.js', 'async function sendImage(', 'const HIST_MAX');
  const file = { type: 'image/png', name: '私人图.png', size: 15 };
  await assert.rejects(h.ctx.sendImage(file, 'desk'), { code: 'pc_only' });
  h.ctx.S.fsPath = '秘密文件夹';
  h.add('fs-uploads', { prepend() {} });
  h.add('.st');
  h.ctx.document.createElement = tag => h.add(tag, { querySelector: () => ({}), load() {} });
  h.part('app.js', 'async function upload(file,', "$('#fs-file').addEventListener");
  await h.ctx.upload(file, false);
  const code = h.load('code', 'addImg');
  code.addImg(file, 'unfocused');
  const page = h.load('media', 'thumbnail, source');
  const thumb = page.thumbnail('项目', '图.png');
  await new Promise(resolve => setImmediate(resolve));
  const img = h.elements.get('img');
  assert.equal(img.src, 'blob:decrypted');
  img.onerror();
  await thumb;
  assert.ok(media[0].opts.signal.aborted);
  assert.equal(media[0].type, 'image');
  const el = {};
  page.source(el, '/api/media/file?project=private&path=source.mp4', 'video');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(el.src, 'blob:decrypted');
  assert.equal(media[1].type, 'video');
  assert.equal(requests.length, 6);
  assert.deepEqual(requests.map(r => r.url.split('?')[0]), [
    '/api/vps/speed', '/api/vps/audio', '/api/vps/clip/image', '/api/vps/fs/upload',
    '/api/vps/flow/code/attach', '/api/media/file',
  ]);
  for (const n of [2, 3, 4]) assert.equal(requests[n].opts.body, file);
  assert.equal(requests[5].opts.method, 'HEAD');
  assert.equal(requests[5].url, media[0].src);
  assert.deepEqual(leaks, []);
  delete h.ctx.LoopPhone;
  const local = {};
  page.source(local, media[1].src, 'video');
  assert.equal(local.src, media[1].src);
});
