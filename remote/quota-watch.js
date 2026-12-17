'use strict';
// 额度盯梢：总调度（主控 Claude、反重力）自己的额度只提醒、不自动切换 —— 换账号由用户自己点。
//   每 5 分钟看一遍所有已登录的 Claude 账号、反重力账号，每个额度窗口分四档：
//     ok → soon（照最近半小时的速度，45 分钟内会用完）→ warn（5 小时 80% / 周 90%）→ out（100%）
//   同一个窗口（按重置时间区分）档位往上走才提醒，同档不重复；用完过的恢复了再提醒一次「可以接着审查」。
//   提醒里顺带列出还有余量、能切过去的账号。
//   提醒写进 events.jsonl（ev: Notify，标题「额度提醒」）：本机控制台弹 Windows 通知，VPS 推飞书（手机提醒里勾「VPS 提醒」）。
//   每轮把各账号现状写进 quota-now.json：flow-hook.js 读它，额度紧的时候在主控 Claude 的消息里附一行「你的额度」。
//   只读：Claude 用量走 agent 里现成的只读查询（不刷新 token），反重力走 ai.js 的额度查询，都有自己的缓存和最小间隔。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const bjt = require('./time.js'); // 北京时间格式化（VPS 系统时区不一定是北京）

const TICK = 5 * 60e3;
const FIRST = 90e3; // agent 刚起来先别查，等它稳了
const WARN = 80, WEEK_WARN = 90;
const SOON_MS = 45 * 60e3;        // 预计 45 分钟内用完 → soon
const RATE_SPAN = 30 * 60e3;      // 用最近 30 分钟的样本算速度
const RANK = { ok: 0, soon: 1, warn: 2, out: 3 };

module.exports = function quotaWatch({ CONF_DIR, listSlotNames, slotInfo, usage, ai, record, now: nowFn }) {
  const now = nowFn || Date.now;
  const STATE = path.join(CONF_DIR, 'quota-watch.json');
  const NOW_FILE = path.join(CONF_DIR, 'quota-now.json');
  let st = {}; try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch { st = {}; }
  const saveSt = async () => { writeJson(STATE, st); };
  // 按北京时间显示（VPS 时区是美国太平洋时间，按本地时间显示 20:40 会变成 04:40，像是过期数据）
  const hhmm = (t) => bjt.mdhm(Number(t));
  const tms = (r) => (typeof r === 'number' ? (r < 1e12 ? r * 1000 : r) : Date.parse(r) || 0);
  // 额度窗口按「恢复时间取整到分钟」认：Claude 每次查询返回的恢复时间微秒都不一样（12:40:00.767679），
  // 拿原字符串比，每 5 分钟都当成新窗口，同一条提醒反复弹（11-28 晚上连弹 23 次）
  const winKey = (r) => { const ms = tms(r); return ms ? String(Math.round(ms / 60e3)) : String(r || ''); };

  function emit(msg) {
    const rec = { t: now(), ev: 'Notify', title: '额度提醒', sess: '', cwd: '', msg: msg.slice(0, 300), slot: '' };
    fs.appendFile(path.join(CONF_DIR, 'events.jsonl'), JSON.stringify(rec) + '\n', () => {});
  }

  // Claude 用量两种格式都认：新格式 limits[]，旧格式 five_hour / seven_day
  function claudeWins(u) {
    const d = u && u.data; if (!d) return [];
    if (Array.isArray(d.limits) && d.limits.length) {
      return d.limits.filter((l) => l.kind === 'session' || l.kind === 'weekly_all')
        .map((l) => ({ w: l.kind === 'session' ? '5h' : 'week', pct: Number(l.percent) || 0, resets: l.resets_at || '' }));
    }
    const out = [];
    if (d.five_hour) out.push({ w: '5h', pct: Number(d.five_hour.utilization) || 0, resets: d.five_hour.resets_at || '' });
    if (d.seven_day) out.push({ w: 'week', pct: Number(d.seven_day.utilization) || 0, resets: d.seven_day.resets_at || '' });
    return out;
  }
  function agyWins(q) {
    const d = q && q.data; if (!d || !d.five_hour) return [];
    return [{ w: '5h', pct: Number(d.five_hour.percent) || 0, resets: d.five_hour.resetsAt || '' }];
  }

  // 按最近 30 分钟的样本推算什么时候用完；样本不够、没在涨、恢复得比用完早 → 0（不预测）
  function eta(k, win, t) {
    const winId = winKey(win.resets);
    const s = st[k] || (st[k] = {});
    if (s.lvl && !s.max) { s.max = s.lvl; delete s.lvl; delete s.at; } // 第一版的状态格式
    if (s.win !== winId) { s.wasOut = s.wasOut || s.max === 'out'; s.win = winId; s.hist = []; s.max = 'ok'; }
    s.hist = (s.hist || []).filter(([ht]) => t - ht <= RATE_SPAN + TICK);
    s.hist.push([t, win.pct]);
    if (win.pct >= 100) return 0;
    const [t0, p0] = s.hist[0];
    if (t - t0 < 10 * 60e3 || win.pct <= p0) return 0;
    const at = t + ((100 - win.pct) / (win.pct - p0)) * (t - t0);
    const r = tms(win.resets);
    return r && at >= r ? 0 : Math.round(at);
  }

  // 一个账号一个窗口：判档、去重、出提醒文字（other = 还有余量的其他账号，提示能切过去）
  function judge(tool, name, slot, win, other, t = now()) {
    const k = `${tool}:${slot}:${win.w}`;
    const e = eta(k, win, t);
    const s = st[k];
    win.eta = e;
    const lvl = win.pct >= 100 ? 'out' : win.pct >= (win.w === 'week' ? WEEK_WARN : WARN) ? 'warn' : e && e - t <= SOON_MS ? 'soon' : 'ok';
    const label = win.w === '5h' ? '5 小时额度' : '本周额度';
    const who = `${name} 账号 ${slot === 'default' ? '默认' : slot}`;
    const back = win.resets ? `，约 ${hhmm(tms(win.resets))} 恢复` : '';
    const fast = e && lvl !== 'out' ? `；照最近的速度约 ${hhmm(e)} 用完` : '';
    const alt = other.length ? `。可切到：${other.slice(0, 3).map((o) => `${o.slot === 'default' ? '默认' : o.slot}（剩 ${o.left}%）`).join('、')}${tool === 'claude' ? '（工作流页对话顶上点「用 X 接着」，自动交接）' : ''}` : '。其他账号也没余量了';
    const prevMax = s.max || 'ok';
    let msg = '';
    if (lvl === 'ok' && (prevMax === 'out' || s.wasOut)) {
      msg = `${who} ${label}恢复了（现在用了 ${Math.round(win.pct)}%），可以接着审查`;
      s.max = 'ok'; s.wasOut = false;
    } else if (RANK[lvl] > RANK[prevMax]) {
      msg = lvl === 'out'
        ? `${who} ${label}用完了${back}${alt}。已派的单照跑，审查等恢复或切号后再做`
        : `${who} ${label}已用 ${Math.round(win.pct)}%${fast}${back}${alt}`;
      s.max = lvl; if (lvl !== 'out') s.wasOut = false;
      if (lvl === 'out' && record) { try { record({ kind: 'cool', key: `${tool}:${slot}`, why: label + '用完' }); } catch { /* 记不上无所谓 */ } }
    }
    return msg;
  }

  async function round() {
    const msgs = [];
    const t = now();
    const snap = { at: t, claude: {}, agy: {}, loggedIn: {} };
    const leftOf = (ws) => Math.max(0, Math.round(100 - Math.max(...ws.map((w) => w.pct))));
    async function one(tool, name, rows) {
      for (const r of rows) {
        const other = rows.filter((x) => x.slot !== r.slot && x.left > 20).sort((a, b) => b.left - a.left);
        for (const w of r.ws) { const m = judge(tool, name, r.slot, w, other, t); if (m) msgs.push(m); }
        snap[tool][r.slot] = { left: r.left, wins: r.ws.map((w) => ({ w: w.w, pct: Math.round(w.pct), resets: tms(w.resets) || null, eta: w.eta || null })), alt: other.slice(0, 3).map((o) => ({ slot: o.slot, left: o.left })) };
      }
    }
    // Claude
    try {
      const rows = [];
      const slots = await listSlotNames();
      snap.loggedIn.claude = [];
      for (const s of slots) {
        const i = await slotInfo(s).catch(() => null);
        if (!i || i.loggedIn) snap.loggedIn.claude.push(s); // 登录状态或额度查不到，不能断言所有号都紧。
        if (!i || !i.loggedIn) continue;
        const ws = claudeWins(await usage(s).catch(() => null));
        if (ws.length) rows.push({ slot: s, ws, left: leftOf(ws) });
      }
      await one('claude', 'Claude', rows);
    } catch { /* 这轮查不到就算了 */ }
    // 反重力
    try {
      const L = await ai.list('agy');
      snap.loggedIn.agy = L.accounts.filter(a => a.loggedIn).map(a => a.slot);
      if (L.installed) {
        const rows = [];
        for (const a of L.accounts.filter((x) => x.loggedIn)) {
          const ws = agyWins(await ai.quota('agy', a.slot).catch(() => null));
          if (ws.length) rows.push({ slot: a.slot, ws, left: leftOf(ws) });
        }
        await one('agy', '反重力', rows);
      }
    } catch { /* 同上 */ }
    for (const m of msgs) emit(m);
    await saveSt(); writeJson(NOW_FILE, snap);
    return msgs;
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setTimeout(function tick() { round().catch(() => {}).finally(() => { timer = setTimeout(tick, TICK); }); }, FIRST);
    if (timer.unref) timer.unref();
  }
  return { start, round, judge, claudeWins, agyWins, _state: () => st };
};
