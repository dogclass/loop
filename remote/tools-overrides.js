'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./jsonfile.js');

const { levels, params } = require('./tools-policy.js');
const filename = 'tools-catalog-overrides.json';
function cleanReason(value) {
  if (typeof value !== 'string' || Array.from(value).length > params.overrideReasonChars) return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}
function validOverride(row) {
  return row?.by === 'owner' && !!row.reason && row.reason === cleanReason(row.reason) &&
    Number.isSafeInteger(row.at) && row.at >= 0 && Object.keys(row).every(key => ['by', 'reason', 'at'].includes(key));
}
function readOverrides(dir, items) {
  // 缺项也可能是文件损坏。只有签名恢复动作可以移除快照中已生效的下架决定。
  const map = new Map(items.filter(e => validOverride(e.override)).map(e => [e.id, e.override]));
  const saved = readJson(path.join(dir, filename));
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [id, row] of Object.entries(saved)) if (validOverride(row)) map.set(id, row);
  }
  return map;
}
function baseItems(snapshot) {
  return snapshot.items.map(e => {
    if (!e.override) return e;
    const { override, ...base } = e;
    return { ...base, ...snapshot.judgments?.[e.id] };
  });
}
function applyOverrides(snapshot, overrides) {
  const judgments = Object.create(null);
  const items = baseItems(snapshot).map(e => {
    const override = overrides.get(e.id);
    if (!override) return e;
    judgments[e.id] = { status: e.status, reason: e.reason || '', level: e.level || '', rules: e.rules || [] };
    return { ...e, override, status: 'delisted', level: levels[e.malicious?.length ? 'A-MAL' : 'A-OWNER'],
      reason: override.reason, rules: [...new Set([...(e.rules || []), 'A-OWNER'])] };
  });
  return { ...snapshot, items, judgments };
}
function save(file, value) {
  if (!writeJson(file, value)) throw Error('目录写入失败 ' + path.basename(file));
}
function saveHistory(folder, changes) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  let n = changes.at;
  while (fs.existsSync(path.join(folder, n + '.json'))) n++;
  save(path.join(folder, n + '.json'), changes);
}

// 脚本命中的人工确认：维护者在控制台窗口逐处签「已看」。按仓库 + 文件 + 文件内容指纹（git blob）+ 模式记，
// 文件内容一变指纹就变，旧记录自然不再生效；记录只在这份覆盖文件里，不改种子。
const reviewsFilename = 'tools-catalog-reviews.json';
const reviewKey = (repo, file, blob, pattern) => [String(repo || '').toLowerCase(), file, blob, pattern].join('|');
function validReview(row) {
  return row?.by === 'owner' && Number.isSafeInteger(row.at) && row.at >= 0 && Object.keys(row).every(key => ['by', 'at'].includes(key));
}
function readReviews(dir) {
  const saved = dir && readJson(path.join(dir, reviewsFilename));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return new Map();
  return new Map(Object.entries(saved).filter(([key, row]) => key.split('|').length === 4 && validReview(row)));
}
function addReview(dir, key, at) {
  const map = readReviews(dir);
  if (!map.has(key)) map.set(key, { by: 'owner', at });
  save(path.join(dir, reviewsFilename), Object.fromEntries(map));
  return map;
}

module.exports = { filename, cleanReason, validOverride, readOverrides, baseItems, applyOverrides, save, saveHistory, reviewsFilename, reviewKey, readReviews, addReview };
