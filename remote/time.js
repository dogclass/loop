'use strict';
// 北京时间格式化：服务端所有给人看的时间都从这里出。
// VPS 的系统时区不一定是北京（买来多半是 UTC），toTimeString / toLocaleString / getHours 都跟着系统时区走，
// 日志、重试、冷却时间就会差 8 小时（台账 #43）。北京没有夏令时，固定 +8。
// 守卫规则 local-time（tools/guard.js）不许 remote/ 里再直接用那几个。

const TZ = 8 * 3600e3;
const pad = (n) => String(n).padStart(2, '0');

// 把时间戳 / 字符串 / Date 挪到北京时间，之后只许用 getUTC* 读；认不出返回 null
function bj(t) {
  if (t == null || t === '' || typeof t === 'boolean') return null; // Number(null) 是 0，会显示成 1970 年
  const ms = t instanceof Date ? t.getTime() : typeof t === 'string' && !/^\d+$/.test(t) ? Date.parse(t) : Number(t);
  return Number.isFinite(ms) ? new Date(ms + TZ) : null;
}
const iso = (t) => { const d = bj(t); return d ? d.toISOString() : ''; };

const hhmm = (t) => iso(t).slice(11, 16); // 14:05
const hms = (t) => iso(t).slice(11, 19); // 14:05:09
const md = (t) => iso(t).slice(5, 10); // 11-28
const mdhm = (t) => { const s = iso(t); return s && `${s.slice(5, 10)} ${s.slice(11, 16)}`; }; // 11-28 14:05
const ymd = (t) => iso(t).slice(0, 10); // 2026-11-28
// 文件名用的紧凑时间：stamp(t) → 20261128-140509；stamp(t, '-', '_', false) → 2026-11-28_1405
function stamp(t, dateSep = '', mid = '-', secs = true) {
  const d = bj(t); if (!d) return '';
  const date = [d.getUTCFullYear(), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())].join(dateSep);
  return date + mid + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + (secs ? pad(d.getUTCSeconds()) : '');
}
const hour = (t = Date.now()) => { const d = bj(t); return d ? d.getUTCHours() : NaN; }; // 北京时间几点（0–23）

module.exports = { TZ, bj, hhmm, hms, md, mdhm, ymd, stamp, hour };
