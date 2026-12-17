'use strict';
// 晨报：每天北京时间 9 点发一条「VPS 晨报」（ev: Notify），本机弹通知、开了手机提醒的推飞书。
//   内容：过去 24 小时派单结果、等你处理的、各账号额度、冷却中的账号 / 模型、免费兜底服务、磁盘、快到期的事、夜间巡检（只写不正常的）。
//   只读现成的文件（flow/jobs.json、quota-now.json、flow/cooldown.json、flow/patrol.json、reminders.json），不调模型、不花额度。
//   到期提醒在 ~/.config/vpsc/reminders.json：[{ "date": "2027-02-07", "text": "fc 证书到期，1 月重签" }]，30 天内的列出来。
//   9 点服务没开着就在当天 12 点前补发；每天只发一次。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const { execFile } = require('child_process');

const TZ = 8 * 3600e3, HOUR = 3600e3;

module.exports = function brief({ CONF_DIR, HOME, ledger, rules, now: nowFn }) {
  const now = nowFn || Date.now;
  const STATE = path.join(CONF_DIR, 'brief-state.json');
  const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const bjDay = (t) => new Date(t + TZ).toISOString().slice(0, 10);
  const hm = (t) => new Date(t + TZ).toISOString().slice(11, 16);

  function jobsPart(t) {
    const jobs = rd(path.join(CONF_DIR, 'flow', 'jobs.json')) || [];
    const day = jobs.filter((j) => (j.endedAt || 0) > t - 24 * HOUR && !j.reviewOf);
    const c = (s) => day.filter((j) => s.includes(j.status)).length;
    const L = [];
    if (day.length) {
      L.push(`过去 24 小时 ${day.length} 单：完成 ${c(['done', 'applied'])}` + (c(['failed']) ? `、失败 ${c(['failed'])}` : '') + (c(['conflict']) ? `、冲突 ${c(['conflict'])}` : ''));
      const rvBad = day.filter((j) => j.review && j.review.verdict && j.review.verdict !== '通过').length;
      if (rvBad) L.push(`预审没过 ${rvBad} 单`);
    } else L.push('过去 24 小时没有单子跑完');
    const wait = jobs.filter((j) => j.status === 'awaiting').length, conf = jobs.filter((j) => j.status === 'conflict').length;
    const live = jobs.filter((j) => ['queued', 'preparing', 'running', 'verifying', 'settling'].includes(j.status));
    const idle = live.filter((j) => j.idle).length;
    if (wait || conf) L.push(`等你处理：${wait ? wait + ' 单等批准' : ''}${wait && conf ? '、' : ''}${conf ? conf + ' 单合并冲突' : ''}`);
    if (live.length) L.push(`在跑 / 排队 ${live.length} 单${idle ? `（其中闲时单 ${idle}）` : ''}`);
    return L;
  }
  function quotaPart(t) {
    const q = rd(path.join(CONF_DIR, 'quota-now.json'));
    const L = [];
    if (q && t - q.at < 30 * 60e3) {
      for (const [tool, name] of [['claude', 'Claude'], ['agy', '反重力']]) {
        const xs = Object.entries(q[tool] || {}).map(([s, v]) => `${s === 'default' ? '默认' : s} 剩 ${v.left}%`);
        if (xs.length) L.push(`${name}：${xs.join('、')}`);
      }
    }
    const cool = rd(path.join(CONF_DIR, 'flow', 'cooldown.json')) || {};
    const cs = Object.entries(cool).filter(([, c]) => c.until > t).map(([k, c]) => `${k.replace(/^model:/, '')} 到 ${hm(c.until)}`);
    if (cs.length) L.push('冷却中：' + cs.slice(0, 5).join('、'));
    return L;
  }
  async function freePart() {
    let key = '';
    try { key = fs.readFileSync(path.join(HOME, '.config', 'opencode', 'freellm.key'), 'utf8').trim(); } catch { return []; } // 没装免费兜底就不报
    try {
      const r = await fetch('http://127.0.0.1:3001/v1/models', { headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(8e3) });
      if (!r.ok) return [`免费兜底服务返回 HTTP ${r.status}`];
      const j = await r.json();
      const fh = rd(path.join(CONF_DIR, 'flow', 'free-health.json'));
      const fhs = fh && Array.isArray(fh.results) && fh.results.length && now() - fh.at < 36 * HOUR ? `，今早体检 ${fh.results.filter((x) => x.ok).length}/${fh.results.length} 个能用` : '';
      return [`免费兜底服务正常（${Array.isArray(j.data) ? j.data.length : '?'} 个模型${fhs}）`];
    } catch { return ['免费兜底服务连不上（systemctl --user status freellmapi 看看）']; }
  }
  function diskPart() {
    return new Promise((res) => execFile('df', ['-Pk', HOME], { windowsHide: true, timeout: 5e3 }, (e, out) => {
      if (e) return res([]);
      const f = String(out).trim().split('\n').pop().split(/\s+/);
      const free = Number(f[3]) / 1048576, pct = parseInt(f[4], 10);
      res(pct >= 80 || free < 10 ? [`磁盘只剩 ${free.toFixed(1)} GB（已用 ${pct}%），该清理了`] : [`磁盘剩 ${free.toFixed(0)} GB`]);
    }));
  }
  function remindPart(t) {
    const list = rd(path.join(CONF_DIR, 'reminders.json'));
    if (!Array.isArray(list)) return [];
    const today = Date.parse(bjDay(t) + 'T00:00:00+08:00');
    const xs = list.map((x) => ({ ...x, d: Math.round((Date.parse(String(x.date) + 'T00:00:00+08:00') - today) / 864e5) }))
      .filter((x) => Number.isFinite(x.d) && x.d >= 0 && x.d <= 30).sort((a, b) => a.d - b.d);
    return xs.length ? ['快到期：' + xs.map((x) => `${String(x.text).slice(0, 40)}（${x.d === 0 ? '今天' : x.d + ' 天后'}）`).join('、')] : [];
  }

  // 机制心跳（flow-beat.js）：有不正常的写进晨报
  const beats = require('./flow-beat.js')({ CONF_DIR });
  function beatPart() {
    beats.reload();
    const list = beats.judge({ feishuConfigured: fs.existsSync(path.join(CONF_DIR, 'feishu-app.json')) }).filter((p) => p.id !== 'brief');
    return list.length ? [`机制心跳 ${list.length} 项不正常：` + list.map((p) => p.name).join('、')] : [];
  }
  // 夜间巡检（flow-patrol.js 写 flow/patrol.json）：只写不正常的
  const patrolMod = require('./flow-patrol.js');
  function patrolPart(t) {
    const short = (p) => (String(p).startsWith(HOME + '/') ? '~/' + path.relative(HOME, p) : p);
    const s = patrolMod.summary(rd(path.join(CONF_DIR, 'flow', 'patrol.json')), t, short);
    return s ? [s] : [];
  }
  async function compose() {
    const t = now();
    const savings = [];
    if (ledger) {
      const { autoOpt, periods } = await ledger.report(t);
      if (autoOpt.ledger) {
        const groups = periods[0].groups, total = groups.find(g => g.key === 'total');
        const line = g => `${g.accepted}/${g.decided} 单接受，${g.priced ? '$' + g.cost.toFixed(2) + '（已计价 ' + g.priced + ' 条）' : '费用未知'}`;
        const names = { router: '便宜模型判难度', cascade: '级联', rework: '常见坑提示', idleAuto: '闲时自动派', learn: '按结果自学升降档' };
        savings.push('省额度效果（近 7 天）：' + (total ? [line(total), ...groups.filter(g => g.key.startsWith('opt/') && g.key !== 'opt/none').map(g => (names[g.key.slice(4)] || g.key.slice(4)) + ' ' + line(g))].join('，') : '暂无记录'));
        if (periods[0].rework?.length) savings.push('近 7 天返工最多的 5 类活：' + periods[0].rework.map(g =>
          `${g.cls}（${g.n} 次），最常见：${g.reasons[0][0]}（${g.reasons[0][1]} 次）`).join('；'));
      }
    }
    const reminders = [];
    if (rules) {
      const groups = rules.candidates();
      if (groups.length) reminders.push('有规则候选，请主控看过后起草：' + groups.map(g => g.repo).join('、'));
      for (const r of rules.list().rules) if (r.status === 'active' && r.stats.after >= 2)
        reminders.push(`「${r.title}」生效后复发了 ${r.stats.after} 次`);
    }
    const parts = [...jobsPart(t), ...reminders, ...savings, ...quotaPart(t), ...(await freePart()), ...(await diskPart()), ...remindPart(t), ...patrolPart(t), ...beatPart()];
    return parts.join('；');
  }
  async function tick() {
    const t = now(), h = new Date(t + TZ).getUTCHours(), day = bjDay(t);
    if (h < 9 || h >= 12) return false;
    const st = rd(STATE) || {};
    if (st.sent === day) return false;
    st.sent = day;
    writeJson(STATE, st);
    const msg = await compose();
    beats.beat('brief', true, msg.slice(0, 80));
    const rec = { t, ev: 'Notify', title: 'VPS 晨报', sess: '', cwd: '', msg: msg.slice(0, 2400), slot: '' };
    fs.appendFile(path.join(CONF_DIR, 'events.jsonl'), JSON.stringify(rec) + '\n', () => {});
    return msg;
  }
  function start() {
    setInterval(() => { tick().catch(() => {}); }, 5 * 60e3).unref();
    setTimeout(() => { tick().catch(() => {}); }, 120e3).unref();
  }
  return { start, tick, compose };
};
