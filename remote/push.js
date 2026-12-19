'use strict';
// 手机提醒：把 events.jsonl 里的事件推到飞书（或企业微信）群机器人。
// 在 VPS 上跑，所以电脑关着也能收到。只推勾选的种类；一轮来好几条就合成一条；每分钟最多 10 条。
// 配置存 ~/.config/vpsc/push.json（0600）；读接口只回打码后的地址，密钥不回。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { writeJson } = require('./jsonfile.js');

const KINDS = {
  Flow: ['AI 工作流', '派单等批准 / 失败 / 完成 / 冲突、定时任务停用', true],
  Chat: ['主控 Claude 回复', '工作流页对话里 Claude 回完一轮', true],
  Notification: ['Claude 等确认', '终端里的 Claude 在等你批准操作', true],
  Stop: ['Claude 做完一轮', '终端里的 Claude 每说完一轮都会有，比较多', false],
  Notify: ['VPS 提醒', 'vpsc-notify 命令发的（渲染完成等）', true],
};
const HOOK_RE = /^https:\/\/(open\.feishu\.cn|open\.larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]{8,}$|^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[\w-]{8,}$/;
const TICK = 5e3, PER_MIN = 10;

module.exports = function push({ CONF_DIR, events }) {
  const FILE = path.join(CONF_DIR, 'push.json');
  let cfg = { on: false, url: '', secret: '', kinds: {} };
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch { /* 没配过 */ }
  const kindOn = (k) => (cfg.kinds[k] === undefined ? KINDS[k] && KINDS[k][2] : Boolean(cfg.kinds[k]));
  const last = { at: 0, ok: null, err: '' };
  let since = null, sent = [];

  async function saveCfg() {
    await fsp.mkdir(CONF_DIR, { recursive: true });
    if (!writeJson(FILE, cfg)) throw new Error('手机提醒设置保存失败');
  }
  const mask = (u) => (u ? u.replace(/(hook\/|key=)([\w-]{4})[\w-]*([\w-]{4})$/, '$1$2…$3') : '');
  const title = (e) => (e.ev === 'Notify' ? e.title || 'VPS 提醒' : (KINDS[e.ev] || [e.ev])[0]);
  const line = (e) => {
    // 存量 Chat 消息可能带会话标题、回复或错误正文，转群时不读取这些字段。
    if (e.ev === 'Chat') return `${title(e)}：本轮已结束，请到控制台查看`;
    if (e.ev === 'Flow' || e.ev === 'Notify') return `${title(e)}：${e.msg || ''}`;
    return `${title(e)}：${e.sess ? '终端 ' + e.sess : '工作台'}${e.cwd ? ' · ' + String(e.cwd).replace(/^\/home\/[^/]+/, '~') : ''}`;
  };

  async function send(text) {
    const feishu = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\//.test(cfg.url);
    let body;
    if (feishu) {
      body = { msg_type: 'text', content: { text } };
      if (cfg.secret) {
        const ts = Math.floor(Date.now() / 1000);
        body.timestamp = String(ts);
        body.sign = crypto.createHmac('sha256', `${ts}\n${cfg.secret}`).update('').digest('base64');
      }
    } else body = { msgtype: 'text', text: { content: text } };
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 10e3);
    try {
      const r = await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: ac.signal });
      const j = await r.json().catch(() => null);
      const codes = (feishu ? [j?.code, j?.StatusCode] : [j?.errcode]).filter(x => x !== undefined);
      if (!r.ok || !codes.length || codes.some(x => x !== 0)) {
        const why = j?.msg || j?.StatusMessage || j?.errmsg || '没有有效的成功回执';
        throw new Error(`HTTP ${r.status} · ${String(why).slice(0, 100)}`);
      }
      Object.assign(last, { at: Date.now(), ok: true, err: '' });
    } catch (e) {
      Object.assign(last, { at: Date.now(), ok: false, err: e.name === 'AbortError' ? '超时' : e.message });
      throw e;
    } finally { clearTimeout(t); }
  }

  async function tick() {
    if (!cfg.on || !cfg.url) { since = null; return; }
    try {
      if (since == null) { since = (await events(9e15)).now; return; } // 刚打开：之前的旧事件不推
      const r = await events(since);
      if (!r.list.length) return;
      since = Math.max(since, ...r.list.map((e) => e.t));
      const L = r.list.filter((e) => kindOn(e.ev));
      if (!L.length) return;
      const now = Date.now(); sent = sent.filter((t) => now - t < 60e3);
      if (sent.length >= PER_MIN) return; // 太多了：这一轮丢掉，页面上还能看到
      sent.push(now);
      const text = L.length === 1 ? `【VPS】${line(L[0])}` : `【VPS】${L.length} 条提醒\n` + L.slice(-8).map((e) => '· ' + line(e)).join('\n') + (L.length > 8 ? `\n…还有 ${L.length - 8} 条` : '');
      await send(text);
    } catch { /* 记在 last 里，页面上显示 */ }
  }
  setInterval(tick, TICK).unref();

  function state() {
    return { on: cfg.on, url: mask(cfg.url), hasUrl: Boolean(cfg.url), hasSecret: Boolean(cfg.secret), kinds: Object.fromEntries(Object.entries(KINDS).map(([k, [name, desc]]) => [k, { name, desc, on: kindOn(k) }])), last };
  }
  async function handle(p, M, q, body) {
    try {
      if (M === 'GET') return [200, state()];
      const b = await body();
      if (b.action === 'set') {
        if (b.url !== undefined) {
          const u = String(b.url || '').trim();
          if (u && !HOOK_RE.test(u)) throw new Error('地址不对：要飞书群机器人的 Webhook 地址（https://open.feishu.cn/open-apis/bot/v2/hook/…），或企业微信群机器人地址');
          cfg.url = u; if (!u) cfg.on = false;
        }
        if (b.secret !== undefined) cfg.secret = String(b.secret || '').trim().slice(0, 200);
        if (b.kinds && typeof b.kinds === 'object') for (const k of Object.keys(KINDS)) if (typeof b.kinds[k] === 'boolean') cfg.kinds[k] = b.kinds[k];
        if (typeof b.on === 'boolean') { if (b.on && !cfg.url) throw new Error('先填机器人地址'); cfg.on = b.on; since = null; }
        await saveCfg();
        return [200, state()];
      }
      if (b.action === 'test') {
        if (!cfg.url) throw new Error('先填机器人地址');
        await send('【VPS】测试提醒：收到这条说明手机提醒通了。');
        return [200, state()];
      }
      throw new Error('不认识的操作');
    } catch (e) { return [400, { error: e.message }]; }
  }
  return { handle };
};
