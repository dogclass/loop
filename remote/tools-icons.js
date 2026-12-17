'use strict';

// 目录图标缓存：出品方的 GitHub 头像由控制面每天刷新时取一份存下来，界面从控制面拿，不用每台机器各自连 GitHub。
// 只走头像 CDN（不占 GitHub API 额度，也不碰文本模型）；没变的头像每天只是一次条件请求（回 304）。
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('./jsonfile.js');

const iconsName = 'tools-catalog-icons.json';
const LOGIN = /^[a-z\d][a-z\d-]{0,38}$/;
const MAX_BYTES = 49152,
  MAX_ICONS = 5000;
const TYPES = {
  'image/png': b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': b => b.subarray(0, 4).toString('latin1') === 'GIF8',
  'image/webp': b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
};
const sniff = buf => Object.keys(TYPES).find(type => buf.length >= 12 && TYPES[type](buf)) || '';
const sha = value => createHash('sha256').update(value).digest('hex');

function owners(items) {
  const out = new Set();
  for (const e of items || []) {
    const login = String(e?.repo || '').replace(/^https?:\/\/github\.com\//i, '').split('/')[0].toLowerCase();
    if (LOGIN.test(login)) out.add(login);
  }
  return [...out].sort();
}
// 只留认得的：名字合法、是位图（不收 SVG）、内容确实是 base64 且不超大小。读文件、收上游、给界面都过这一道。
function cleanIcons(icons) {
  const out = {};
  if (!icons || typeof icons !== 'object' || Array.isArray(icons)) return out;
  for (const login of Object.keys(icons).sort().slice(0, MAX_ICONS)) {
    const x = icons[login];
    if (!LOGIN.test(login) || !x || !Object.hasOwn(TYPES, x.type) || typeof x.data !== 'string') continue;
    if (x.data.length > Math.ceil(MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(x.data)) continue;
    if (sniff(Buffer.from(x.data, 'base64')) !== x.type) continue;
    out[login] = { type: x.type, data: x.data };
  }
  return out;
}
const versionOf = icons => Object.keys(icons).length ? sha(JSON.stringify(Object.keys(icons).sort().map(k => [k, icons[k].type, sha(icons[k].data)]))).slice(0, 16) : '';

async function refreshIcons({ dir, items, fetchFn = globalThis.fetch, timeout = 8000, budgetMs = 240000, clock = Date.now }) {
  const file = path.join(dir, iconsName),
    old = readJson(file, {}).icons || {},
    headers = { 'User-Agent': 'tools-catalog-refresh' };
  const call = (url, opts) => fetchFn(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  let blocked = false;
  async function resolve(login) {
    if (blocked) throw Error('GitHub 限流');
    const r = await call('https://github.com/' + login + '.png?size=72', { redirect: 'manual', headers });
    if (r.status === 429 || r.status === 403) blocked = true;
    const to = r.status >= 301 && r.status <= 308 ? new URL(r.headers.get('location') || '', 'https://github.com/') : null;
    if (!to || to.protocol !== 'https:' || to.hostname !== 'avatars.githubusercontent.com') throw Error('没拿到头像地址');
    return to.href;
  }
  async function load(url, etag) {
    const r = await call(url, { redirect: 'error', headers: { ...headers, ...(etag && { 'If-None-Match': etag }) } });
    if (r.status === 304) return { same: true };
    if (r.status !== 200) return null;
    if (Number(r.headers.get('content-length')) > MAX_BYTES) throw Error('头像太大');
    const buf = Buffer.from(await r.arrayBuffer()),
      type = sniff(buf);
    if (buf.length > MAX_BYTES || !type) throw Error('头像不是认得的图片');
    return { url, etag: r.headers.get('etag') || '', type, data: buf.toString('base64') };
  }
  async function one(login, had) {
    // 先拿存着的地址做条件请求；没有或失效了再经 github.com 找一次
    let got = had?.url ? await load(had.url, had.etag).catch(() => null) : null;
    if (got?.same) return had;
    if (!got) got = await load(await resolve(login), '');
    if (!got || got.same) throw Error('头像取不到');
    return got;
  }
  const want = owners(items),
    queue = [...want],
    icons = {},
    deadline = clock() + budgetMs;
  let failed = 0;
  await Promise.all([0, 1].map(async () => {
    for (let login; (login = queue.shift());) {
      const had = old[login] && cleanIcons({ [login]: old[login] })[login] ? old[login] : null;
      try {
        if (clock() > deadline) throw Error('超时');
        icons[login] = await one(login, had);
      } catch {
        failed++;
        if (had) icons[login] = had;
      }
    }
  }));
  const sorted = Object.fromEntries(Object.keys(icons).sort().map(k => [k, icons[k]]));
  if (JSON.stringify(sorted) !== JSON.stringify(old)) writeJson(file, { version: versionOf(cleanIcons(sorted)), icons: sorted });
  return { total: want.length, have: Object.keys(sorted).length, failed };
}
// 没接上游的本机控制面没有每天的目录刷新：自己每天取一次存在本机，界面就不用每次都连 GitHub。
// 一个都没取到（多半是没网）不记日期，下个小时再试。
async function refreshIconsDaily({ dir, items, fetchFn, now = Date.now }) {
  const file = path.join(dir, iconsName);
  if (now() - (Number(readJson(file, {}).checkedAt) || 0) < 20 * 3600000) return null;
  const res = await refreshIcons({ dir, items, fetchFn });
  if (res.have) writeJson(file, { ...readJson(file, {}), checkedAt: now() });
  return res;
}
module.exports = { iconsName, owners, cleanIcons, versionOf, refreshIcons, refreshIconsDaily };
