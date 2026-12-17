'use strict';
// 「需要你处理」里的两种轻卡（2e ① B1，验收标准 docs/acceptance/loop-2e-edit-needs.md）：
//   step   外部步骤：要你在外面（某个网页 / 后台）做一步，不挡着控制面；「我做完了」或「忽略」
//   notice 告知：只是让你知道，「知道了」
// 主控（MCP steps）和控制台窗口建卡；系统来源带 key（比如 lessons-full:<仓库>），同 key 开着的只更新不新开。
// 关掉的卡 24 小时内能重开，过了就从文件里清掉。存 <DIR>/steps.json（0600）：{ list: [...] }
const fs = require('fs');
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const { redactStyle } = require('./flow-private-output.js');

const OPEN_MAX = 20, REOPEN_MS = 864e5, TITLE_MAX = 60, TEXT_MAX = 300, URL_MAX = 500, KEY_MAX = 600;
const fault = (status, message) => Object.assign(Error(message), { status });
const chars = s => [...String(s)].length;

// 外链只认 https，不许带用户名密码（防「https://真域名@假域名」这类障眼法）
function safeUrl(raw) {
  if (raw == null || raw === '') return '';
  const s = String(raw).trim();
  if (s.length > URL_MAX) throw fault(400, '外链最多 ' + URL_MAX + ' 字');
  let u;
  try { u = new URL(s); } catch { throw fault(400, '外链不是有效网址'); }
  if (u.protocol !== 'https:') throw fault(400, '外链只认 https://');
  if (u.username || u.password) throw fault(400, '外链不能带用户名密码');
  return u.href;
}

module.exports = function steps({ DIR, now = Date.now }) {
  const FILE = path.join(DIR, 'steps.json');
  let db = { list: [] };
  try { const v = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (v && Array.isArray(v.list)) db = v; } catch { /* 没有或坏了：从空开始 */ }
  const save = () => { if (!writeJson(FILE, db)) throw fault(500, '卡片没存上'); };
  const newId = () => 's' + now().toString(36) + Math.random().toString(36).slice(2, 6);
  const isOpen = x => !x.closedAt;
  function sweep() {
    const cut = now() - REOPEN_MS, before = db.list.length;
    db.list = db.list.filter(x => isOpen(x) || x.closedAt >= cut);
    return before !== db.list.length;
  }

  // 建卡：{ kind, title, text, url, key }，by = 主控 / 窗口 / 系统
  function add(b, by = '窗口') {
    const kind = b.kind === 'notice' ? 'notice' : b.kind === 'step' ? 'step' : null;
    if (!kind) throw fault(400, '卡片只有 step（外部步骤）和 notice（告知）两种');
    const title = redactStyle(String(b.title || '').trim()), text = redactStyle(String(b.text || '').trim());
    if (!title || chars(title) > TITLE_MAX) throw fault(400, '标题要填，最多 ' + TITLE_MAX + ' 字');
    if (chars(text) > TEXT_MAX) throw fault(400, '说明最多 ' + TEXT_MAX + ' 字');
    const url = safeUrl(b.url), key = b.key ? String(b.key).slice(0, KEY_MAX) : '';
    sweep();
    const same = key && db.list.find(x => isOpen(x) && x.key === key);
    if (same) {
      Object.assign(same, { kind, title, text, url, at: now(), by: String(by).slice(0, 40) });
      save();
      return { ...same, updated: true };
    }
    if (db.list.filter(isOpen).length >= OPEN_MAX) throw fault(409, '开着的卡已经有 ' + OPEN_MAX + ' 张了，先处理几张');
    const row = { id: newId(), kind, title, text, ...(url && { url }), ...(key && { key }), at: now(), by: String(by).slice(0, 40) };
    db.list.push(row); save();
    return row;
  }
  // done 我做完了 / ack 忽略或知道了 / reopen 24 小时内重开
  function act(id, action) {
    sweep();
    const x = db.list.find(r => r.id === String(id || ''));
    if (!x) throw fault(404, '没有这张卡（可能已经超过 24 小时清掉了）');
    if (action === 'done' || action === 'ack') {
      if (!isOpen(x)) return x;
      x.closedAt = now(); x.closed = action; save(); return x;
    }
    if (action === 'reopen') {
      if (isOpen(x)) return x;
      if (now() - x.closedAt > REOPEN_MS) throw fault(409, '关掉超过 24 小时了，不能重开');
      if (db.list.filter(isOpen).length >= OPEN_MAX) throw fault(409, '开着的卡已经有 ' + OPEN_MAX + ' 张了，先处理几张');
      delete x.closedAt; delete x.closed; x.at = now(); save(); return x;
    }
    throw fault(400, '只能 done / ack / reopen');
  }
  function list() { if (sweep()) { try { save(); } catch { /* 下次再清 */ } } return db.list.map(x => ({ ...x })); }
  // 「需要你处理」里的样子；why 放说明
  const needs = () => list().filter(isOpen).map(x => ({ kind: x.kind, id: x.id, title: x.title, why: x.text, ...(x.url && { url: x.url }), at: x.at }));
  // 最近关掉的（24 小时内），给「最近忽略」
  const recent = () => list().filter(x => !isOpen(x)).map(x => ({ kind: x.kind, id: x.id, title: x.title, closed: x.closed, ackAt: x.closedAt }));
  return { add, act, list, needs, recent };
};
module.exports.safeUrl = safeUrl;
module.exports.OPEN_MAX = OPEN_MAX;
module.exports.REOPEN_MS = REOPEN_MS;
