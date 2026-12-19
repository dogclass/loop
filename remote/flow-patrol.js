'use strict';
// 夜间巡检（十包⑦，验收标准 docs/acceptance/ten-packages.md「⑦」）：
//   每晚北京时间 2–7 点闲时，把工作流里保存过验收命令的目录挨个在临时副本里跑一遍验收，再看登录失效、额度快见底；
//   结果存 flow/patrol.json（只有这里写），晨报只写不正常的，验收没过的进「需要你处理」。巡检只读，不自动修。
//   让路：有正经活就停下这一项，5 分钟后再试；单项限时，超时记一笔接着查；每查完一项存盘，重启接着查不重跑。
//
// 这里只放判断和调度顺序；副本、沙箱、杀进程由 flow.js 注入的 check() 做，测试里换成假的。
const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { writeJson, readJson } = require('./jsonfile.js');

const MIN = 60e3, H = 60 * MIN, TZ = 8 * H;
const WIN = [2, 7]; // 北京时间 [开始, 结束) 点
const MAX_DIRS = 20, YIELD_MS = 5 * MIN, LOW_QUOTA = 10;
const SIGNAL_MAX_RETRIES = 3, SIGNAL_BACKOFF_BASE = 60e3;
const BAD = new Set(['fail', 'timeout', 'missing', 'error']);

const bjHour = (t) => new Date(t + TZ).getUTCHours();
const bjDay = (t) => new Date(t + TZ).toISOString().slice(0, 10);
const inWindow = (t) => bjHour(t) >= WIN[0] && bjHour(t) < WIN[1];

// 一项的结果：check() 给 { code, out, timedOut, error }
function classify(r, mins) {
  if (r.offline) return { st: 'offline', why: '节点离线，本次跳过' };
  if (r.error) return { st: 'error', why: String(r.error).split('\n')[0].slice(0, 160) };
  if (r.timedOut) return { st: 'timeout', why: `超过 ${mins} 分钟没跑完` };
  if (r.code === 0) return { st: 'ok', why: '' };
  const tail = String(r.out || '').trim().split('\n').filter(Boolean).pop() || '';
  return { st: 'fail', code: r.code, why: tail.slice(-160) };
}

// 状态里只看「最近这一晚」：开始于 30 小时内
const fresh = (st, now) => Boolean(st && st.day && now - (st.startedAt || 0) < 30 * H);

function itemText(x, short) {
  const name = short(x.cwd);
  if (x.st === 'fail') return `${name} 验收没过（退出码 ${x.code}）`;
  if (x.st === 'timeout') return `${name} 验收${x.why}`;
  if (x.st === 'missing') return `${name} 目录没了`;
  return `${name} 没查成：${x.why}`;
}

// 晨报那一段：只写不正常的，全正常给空串
function summary(st, now, short = (p) => p) {
  if (!fresh(st, now)) return '';
  const xs = Object.values(st.items || {}).filter((x) => BAD.has(x.st)).map((x) => itemText(x, short));
  for (const item of Object.values(st.items || {})) if (item.st === 'offline') xs.push(short(item.cwd) + ' 节点离线，本次跳过');
  if (st.skipped) xs.push(`让路没查完 ${st.skipped} 个`);
  for (const l of st.logins || []) xs.push(`${l.name} 登录失效`);
  for (const q of st.quota || []) xs.push(`${q.name} 额度只剩 ${q.left}%`);
  return xs.length ? '夜间巡检：' + xs.join('、') : '';
}

// 「需要你处理」的条目
function needs(st, now, short = (p) => p) {
  if (!fresh(st, now)) return [];
  return Object.values(st.items || {}).filter((x) => BAD.has(x.st) && !x.ack)
    .map((x) => ({ kind: 'patrol', id: x.cwd, title: '夜间巡检：' + itemText(x, short), why: x.why || '', at: x.at }));
}

// quota-now.json → 剩 ≤ 10% 的账号（数据超过 6 小时不算，免得拿旧数报警）
function lowQuota(q, now) {
  if (!q || !(now - (q.at || 0) < 6 * H)) return [];
  const out = [];
  for (const [tool, name] of [['claude', 'Claude'], ['agy', '反重力']]) {
    for (const [slot, v] of Object.entries(q[tool] || {})) {
      if (v && Number.isFinite(v.left) && v.left <= LOW_QUOTA) out.push({ name: `${name}${slot === 'default' ? '' : ' · ' + slot}`, left: v.left });
    }
  }
  return out;
}

// 每段至多八位，摘要不会被误识别为手机号或身份证。
const digest = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 48).match(/.{8}/g).join('_');
function patrolSignals(st, publicText = () => true) {
  const items = [];
  function add(fingerprint, kind, title, metrics) {
    items.push({ id: digest(st.signalRun + ':' + fingerprint), at: st.endedAt, source: 'patrol', kind: 'patrol:' + kind,
      fingerprint, severity: 'warn', title, summary: title, metrics, audience: 'tech', needsRaw: false, labels: ['夜间巡检'],
      refs: [{ label: '夜间巡检结果', how: '查看工作流巡检结果（GET /flow/patrol）' }] });
  }
  for (const x of Object.values(st.items)) if (BAD.has(x.st)) {
    const state = { fail: '验收失败', timeout: '验收超时', missing: '目录缺失', error: '巡检查验失败' }[x.st];
    const directory = x.cwd.length + x.st.length + 8 <= 128 && publicText(x.cwd) ? x.cwd : digest(x.cwd);
    add('patrol:' + directory + ':' + x.st, x.st, path.basename(directory).slice(0, 80) + ' · ' + state,
      Number.isFinite(x.code) ? { exitCode: x.code } : {});
  }
  for (const [kind, rows] of [['login', st.logins], ['quota', st.quota]]) for (const row of rows) {
    // 账号名可能就是邮箱。用稳定摘要区分账号，原名只留在巡检结果页。
    const account = digest(row.name).slice(0, 16);
    add('patrol:' + account + ':' + kind, kind, '巡检账号 ' + account.slice(-4) + (kind === 'login' ? ' 登录过期' : ' 额度不足'),
      kind === 'quota' ? { remainingPercent: row.left } : {});
  }
  return items;
}

// o：FILE 状态文件；dirs() → [{ cwd, verify }]；busy() → 有没有正经活；check({ cwd, verify, limitMs, shouldStop }) → { code, out, timedOut, error, yielded }；
//    logins() → [{ name }]；quota() → [{ name, left }]（都可以是 async）；beatProblems() → [{ name }]；beat(id, ok, note)；mins() → 单项限时分钟
function make(o) {
  const now = o.now || Date.now;
  const exists = o.exists || ((p) => fs.existsSync(p));
  const mins = () => Math.max(1, Math.min(30, Number(o.mins && o.mins()) || 10));
  let st = readJson(o.FILE, null);
  let running = false;
  const save = () => writeJson(o.FILE, st, 2);
  const todo = () => (o.dirs() || []).slice(0, MAX_DIRS).filter((d) => !(st.items || {})[d.cwd]);

  async function finish(t) {
    const signal = o.signal;
    if (!st.signalRun) {
      st.endedAt = t; st.skipped = todo().length;
      try { st.logins = o.logins ? await o.logins() : []; } catch { st.logins = []; }
      try { st.quota = o.quota ? await o.quota() : []; } catch { st.quota = []; } // 额度查不到不报
      try { st.beats = (o.beatProblems ? o.beatProblems() : []).map((p) => p.name); } catch { st.beats = []; }
      if (signal) st.signalRun = crypto.randomUUID();
    }
    if (st.signalRun && signal) {
      // 先保存本轮结果。中途退出后仍可用相同事件 id 将余下的单送完。
      if (!save()) throw Error('巡检结果保存失败');
      const day = bjDay(t);
      if (st.signalRetryDay && st.signalRetryDay !== day) {
        st.signalRetryDay = day;
        st.signalRetries = 0;
        delete st.signalNextAt;
      }
      try {
        for (const item of patrolSignals(st, o.publicSignalText)) await signal(item);
        delete st.signalNextAt;
        delete st.signalFailed;
        delete st.signalError;
      } catch (e) {
        if (st.signalRetryDay !== day) { st.signalRetryDay = day; st.signalRetries = 0; }
        st.signalRetries = (st.signalRetries || 0) + 1;
        const maxRetries = Math.max(1, Number(o.signalMaxRetries) || SIGNAL_MAX_RETRIES);
        if (st.signalRetries >= maxRetries) {
          st.signalFailed = true;
          st.signalError = String(e.message || e).slice(0, 160);
          delete st.signalNextAt;
          st.done = true;
          save();
          o.beat && o.beat('patrol-signal', false, `巡检交单连续失败 ${st.signalRetries} 次，已放弃本轮交单：${st.signalError}`);
          return;
        }
        st.signalNextAt = t + SIGNAL_BACKOFF_BASE * (2 ** (st.signalRetries - 1));
        save();
        throw e;
      }
    }
    const left = st.skipped;
    st.done = true; save();
    const items = Object.values(st.items || {});
    // 一项都没查成（整晚都在让路）不记拍：连着两晚这样，心跳报「两天没跑」
    if (items.length || !(o.dirs() || []).length) {
      const bad = items.filter((x) => BAD.has(x.st)).length;
      o.beat && o.beat('patrol', true, `查了 ${items.length} 个，不正常 ${bad} 个` + (left ? `，让路没查完 ${left} 个` : ''));
    }
  }

  // 每分钟调一次；force = 控制台手动触发（不看时间窗，仍然让路）
  async function tick(force) {
    if (!force && o.enabled && !o.enabled()) return null;
    if (running) return { running: true };
    const t = now(), day = bjDay(t);
    if (!force && st?.signalRun && !st.done) {
      if (st.signalRetryDay && st.signalRetryDay !== day) {
        st.signalRetryDay = day;
        st.signalRetries = 0;
        delete st.signalNextAt;
      }
      if ((st.signalNextAt || 0) > t) return null;
      running = true;
      try { await finish(t); return st; } finally { running = false; }
    }
    if (force) {
      if (!st || st.done || st.day !== day || st.signalRun) st = { day, startedAt: t, items: {} };
      st.force = true; st.yieldUntil = 0; save(); // 今晚这轮还没完就接着它查，查过的不重跑
    }
    if (!st || (st.day !== day && !(st.force && !st.done))) { // 手动触发的那轮跨了零点也接着查完
      if (!inWindow(t)) return null;
      st = { day, startedAt: t, items: {} };
      save();
    }
    if (st.done) return null;

    running = true;
    try {
      if (!st.force && !inWindow(t)) { if (bjHour(t) >= WIN[1]) await finish(t); return null; }
      if ((st.yieldUntil || 0) > t) return null;
      let yielded = false;
      for (const d of todo()) {
        const shouldStop = () => o.busy(d.cwd);
        if (shouldStop()) { yielded = true; continue; }
        if (!st.force && !inWindow(now())) return null;
        const t0 = now();
        let item;
        if (!exists(d.cwd)) item = { st: 'missing', why: '目录不存在' };
        else {
          let r;
          try { r = await o.check({ cwd: d.cwd, verify: d.verify, limitMs: mins() * MIN, shouldStop }); } catch (e) { r = { error: e.message }; }
          if (r.yielded) { yielded = true; continue; }
          item = classify(r, mins());
        }
        st.items[d.cwd] = { cwd: d.cwd, verify: d.verify, ...item, secs: Math.round((now() - t0) / 1000), at: now() };
        save();
      }
      if (yielded) { st.yieldUntil = now() + YIELD_MS; save(); return { yielded: true }; }
      await finish(now());
      return st;
    } finally { running = false; }
  }

  function ack(cwd) {
    const x = st && st.items && st.items[cwd];
    if (!x) throw new Error('没有这一项');
    x.ack = true; x.ackAt = now(); save();
  }
  // 24 小时内重开（2e ① B1）
  function unack(cwd, within) {
    const x = st && st.items && st.items[cwd];
    if (!x || !x.ack || !x.ackAt || now() - x.ackAt > within) throw new Error('只能重开 24 小时内点过「知道了」的');
    x.ack = false; delete x.ackAt; save();
  }
  return { tick, ack, unack, state: () => st, running: () => running };
}

// 24 小时内点过「知道了」的（2e ① B1：「最近忽略」里能重开）
function acked(st, now, within, short = (p) => p) {
  if (!fresh(st, now)) return [];
  return Object.values(st.items || {}).filter((x) => BAD.has(x.st) && x.ack && x.ackAt && now - x.ackAt <= within)
    .map((x) => ({ kind: 'patrol', id: x.cwd, title: '夜间巡检：' + itemText(x, short), ackAt: x.ackAt }));
}

module.exports = { make, classify, summary, needs, acked, lowQuota, inWindow, bjDay, WIN, MAX_DIRS, YIELD_MS, SIGNAL_MAX_RETRIES, SIGNAL_BACKOFF_BASE };
