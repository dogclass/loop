'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('../jsonfile.js');
const { iconsName, owners, cleanIcons, versionOf, refreshIcons, refreshIconsDaily } = require('../tools-icons.js');
const { directory, seed, liveName } = require('../tools-directory.js');

const temp = t => {
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'vpsc-icons-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const png = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, n)]);
const b64 = n => png(n).toString('base64');
// 假的 GitHub：github.com/<名字>.png 跳到头像 CDN，CDN 认 ETag
function github(avatars, calls = []) {
  return async (url, opts = {}) => {
    const u = new URL(url);
    calls.push(u.hostname + u.pathname + (opts.headers?.['If-None-Match'] ? ' 条件' : ''));
    assert.ok(opts.signal, '每次请求都带超时');
    if (u.hostname === 'github.com') {
      const a = avatars[u.pathname.slice(1).replace(/\.png$/, '')];
      if (!a) return new Response('', { status: 404 });
      return new Response(null, { status: 302, headers: { location: a.to || 'https://avatars.githubusercontent.com/u/' + a.id + '?s=72&v=4' } });
    }
    assert.equal(u.hostname, 'avatars.githubusercontent.com');
    assert.equal(opts.redirect, 'error');
    const a = Object.values(avatars).find(x => '/u/' + x.id === u.pathname);
    if (!a || a.gone) return new Response('', { status: 404 });
    if (opts.headers?.['If-None-Match'] === a.etag) return new Response(null, { status: 304 });
    return new Response(a.body, { status: 200, headers: { etag: a.etag, 'content-type': a.type || 'image/png' } });
  };
}

test('出品方名单：只认 GitHub 仓库的拥有者，去重、转小写', () => {
  assert.deepEqual(owners([{ repo: 'Microsoft/playwright-mcp' }, { repo: 'https://github.com/microsoft/x' }, { repo: 'upstash/context7' },
    { repo: '../etc/passwd' }, { repo: 'a_b/c' }, { repo: '' }, {}, null]), ['microsoft', 'upstash']);
});

test('头像刷新：首次取回存盘，第二天没变只发条件请求，换了头像才更新，下架的出品方清掉', async t => {
  const dir = temp(t),
    calls = [];
  const avatars = { microsoft: { id: 1, etag: '"a"', body: png(1) }, upstash: { id: 2, etag: '"b"', body: png(2) } };
  const items = [{ repo: 'microsoft/playwright-mcp' }, { repo: 'Upstash/context7' }, { repo: 'microsoft/other' }];
  const fetchFn = github(avatars, calls);
  assert.deepEqual(await refreshIcons({ dir, items, fetchFn }), { total: 2, have: 2, failed: 0 });
  assert.equal(calls.length, 4, '首次：每个出品方找一次地址 + 取一次图');
  const first = readJson(path.join(dir, iconsName));
  assert.equal(first.icons.microsoft.data, b64(1));
  assert.equal(first.icons.microsoft.type, 'image/png');
  assert.equal(first.version, versionOf(cleanIcons(first.icons)));
  const stamp = fs.statSync(path.join(dir, iconsName)).mtimeMs;

  calls.length = 0;
  await refreshIcons({ dir, items, fetchFn });
  assert.deepEqual(calls.sort(), ['avatars.githubusercontent.com/u/1 条件', 'avatars.githubusercontent.com/u/2 条件'], '没变：只有条件请求，不再找地址');
  assert.equal(fs.statSync(path.join(dir, iconsName)).mtimeMs, stamp, '没变就不重写文件');

  avatars.upstash = { id: 2, etag: '"c"', body: png(3) };
  await refreshIcons({ dir, items: items.slice(1), fetchFn });
  const next = readJson(path.join(dir, iconsName));
  assert.equal(next.icons.upstash.data, b64(3));
  assert.notEqual(next.version, first.version);

  await refreshIcons({ dir, items: [{ repo: 'upstash/context7' }], fetchFn });
  assert.deepEqual(Object.keys(readJson(path.join(dir, iconsName)).icons), ['upstash']);
});

test('头像刷新：不是位图、太大、跳到别的域名都不收；取不到时留着旧的', async t => {
  const dir = temp(t);
  const avatars = {
    good: { id: 1, etag: '"a"', body: png(1) },
    svg: { id: 2, etag: '"s"', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), type: 'image/svg+xml' },
    fake: { id: 3, etag: '"f"', body: Buffer.from('<html>not an image at all</html>'), type: 'image/png' },
    big: { id: 4, etag: '"g"', body: Buffer.concat([png(1), Buffer.alloc(60000)]) },
    away: { id: 5, etag: '"w"', body: png(5), to: 'https://evil.example/u/5' },
    plain: { id: 6, etag: '"p"', body: png(6), to: 'http://avatars.githubusercontent.com/u/6' }
  };
  const items = Object.keys(avatars).map(o => ({ repo: o + '/x' })).concat({ repo: 'missing/x' });
  const res = await refreshIcons({ dir, items, fetchFn: github(avatars) });
  assert.deepEqual(res, { total: 7, have: 1, failed: 6 });
  assert.deepEqual(Object.keys(readJson(path.join(dir, iconsName)).icons), ['good']);
  // 之后 GitHub 连不上：旧头像留着
  const down = await refreshIcons({ dir, items, fetchFn: async () => { throw Error('离线'); } });
  assert.equal(down.have, 1);
  assert.equal(readJson(path.join(dir, iconsName)).icons.good.data, b64(1));
  // 存着的地址失效（404）：重新找一次地址
  avatars.good = { id: 9, etag: '"n"', body: png(9) };
  await refreshIcons({ dir, items: [{ repo: 'good/x' }], fetchFn: github(avatars) });
  assert.equal(readJson(path.join(dir, iconsName)).icons.good.data, b64(9));
  // 被限流：后面的不再去找地址
  const hits = [];
  await refreshIcons({ dir: temp(t), items: [{ repo: 'a/x' }, { repo: 'b/x' }, { repo: 'c/x' }, { repo: 'd/x' }, { repo: 'e/x' }],
    fetchFn: async url => { hits.push(url); return new Response('', { status: 429 }); } });
  assert.ok(hits.length <= 2, '限流后最多是两路并发各撞一次，实际 ' + hits.length);
});

test('读图标缓存：文件里混进不认得的内容一律丢掉；控制面路由带版本号时只回「没变」', async t => {
  const dir = temp(t),
    conf = path.join(dir, 'conf'),
    flowDir = path.join(conf, 'flow');
  fs.mkdirSync(flowDir, { recursive: true });
  writeJson(path.join(flowDir, iconsName), { version: 'x', icons: {
    microsoft: { type: 'image/png', data: b64(1), url: 'https://avatars.githubusercontent.com/u/1', etag: '"a"' },
    svg: { type: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    lying: { type: 'image/png', data: Buffer.from('<html>definitely not png</html>').toString('base64') },
    'Bad Name': { type: 'image/png', data: b64(1) },
    quote: { type: 'image/png', data: '"><script>alert(1)</script>' }
  } });
  const f = require('../flow.js')({ HOME: dir, CONF_DIR: conf }, { noTimers: true, toolsFetch: async () => { throw Error('离线'); } });
  const get = q => f.handle('/flow/tools/catalog/icons', 'GET', new URLSearchParams(q), () => ({}), 'console');
  const [code, body] = await get({});
  assert.equal(code, 200);
  assert.deepEqual(body.icons, { microsoft: { type: 'image/png', data: b64(1) } }, '只留合法的，地址和 ETag 不外发');
  assert.match(body.version, /^[a-f0-9]{16}$/);
  assert.deepEqual((await get({ v: body.version }))[1], { version: body.version, same: true });
  assert.ok((await get({ v: 'old' }))[1].icons.microsoft);
});

test('本机控制面：跟目录一起从上游拉图标，过一遍校验再存；上游是旧版或换了上游时不给图标（界面自己连 GitHub）', async t => {
  const dir = temp(t),
    upstream = 'https://vps.invalid';
  const items = seed.filter(e => e.kind !== 'set').slice(0, 3),
    updatedAt = '2026-12-09T00:00:00.000Z';
  let iconsReply = { version: 'v', icons: { microsoft: { type: 'image/png', data: b64(1) }, evil: { type: 'image/svg+xml', data: 'PHN2Zy8+' } } };
  const fetchFn = async url => {
    const u = new URL(url);
    assert.equal(u.origin, upstream);
    if (u.pathname === '/flow/tools/catalog') return Response.json({ updatedAt, total: items.length, items: u.searchParams.get('limit') === '0' ? [] : items });
    if (u.pathname === '/flow/tools/catalog/changes') return Response.json([]);
    if (u.pathname === '/flow/tools/catalog/icons') return iconsReply ? Response.json(iconsReply) : new Response('', { status: 404 });
    throw Error('意外的路径 ' + u.pathname);
  };
  let clock = Date.parse('2026-12-09T01:00:00Z');
  const store = directory({ dir, localControl: true, upstream, fetchFn, now: () => clock });
  await store.ready();
  assert.equal(store.current().items.length, 3);
  assert.deepEqual(store.icons().icons, { microsoft: { type: 'image/png', data: b64(1) } });
  assert.equal(readJson(path.join(dir, iconsName)).upstream, upstream);
  // 换了一台上游：旧上游的图标不再用
  assert.deepEqual(directory({ dir, localControl: true, upstream: 'https://other.invalid', fetchFn }).icons().icons, {});
  // 上游是旧版（没有图标接口）：目录照拉，图标留空
  const dir2 = temp(t);
  iconsReply = null;
  const old = directory({ dir: dir2, localControl: true, upstream, fetchFn, now: () => clock });
  await old.ready();
  assert.equal(old.current().items.length, 3);
  assert.deepEqual(old.icons(), { version: '', icons: {} });
  // 断开上游后：上游给的那份不再用
  assert.deepEqual(directory({ dir, localControl: true }).icons(), { version: '', icons: {} });
});

test('没接上游的本机控制面：自己每天取一次存在本机，20 小时内不重复取；没网不记日期', async t => {
  const dir = temp(t),
    calls = [];
  const avatars = { microsoft: { id: 1, etag: '"a"', body: png(1) } },
    items = [{ repo: 'microsoft/playwright-mcp' }];
  let clock = Date.parse('2026-12-09T01:00:00Z');
  const now = () => clock;
  // 没网：不记日期，下次还会试
  assert.equal((await refreshIconsDaily({ dir, items, now, fetchFn: async () => { throw Error('离线'); } })).have, 0);
  assert.equal(readJson(path.join(dir, iconsName), {}).checkedAt, undefined);
  assert.equal((await refreshIconsDaily({ dir, items, now, fetchFn: github(avatars, calls) })).have, 1);
  assert.deepEqual(directory({ dir, localControl: true }).icons().icons, { microsoft: { type: 'image/png', data: b64(1) } });
  calls.length = 0;
  clock += 3600000;
  assert.equal(await refreshIconsDaily({ dir, items, now, fetchFn: github(avatars, calls) }), null);
  assert.equal(calls.length, 0, '一小时后不重复取');
  clock += 20 * 3600000;
  await refreshIconsDaily({ dir, items, now, fetchFn: github(avatars, calls) });
  assert.deepEqual(calls, ['avatars.githubusercontent.com/u/1 条件'], '第二天只是一次条件请求');
  // 之后接上了上游：自己取的那份不当成上游的用
  assert.deepEqual(directory({ dir, localControl: true, upstream: 'https://vps.invalid', fetchFn: async () => { throw Error('离线'); } }).icons().icons, {});
});
