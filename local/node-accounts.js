'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const proto = require('../remote/node-proto.js');
const { quotaWindows, windowOf } = require('../remote/flow-acct-cost.js');
const platform = require('../remote/platform/index.js');

async function inventory(tool, dir, defaultLogin, owner = os.homedir(), { proxyForSlot } = {}) {
  const ai = require('../remote/ai.js')({ HOME: owner, CONF_DIR: dir, NAME_RE: /^[\w-]{1,40}$/, loop: true });
  let slots, current = 'default', ambientCodex = false;
  if (tool === 'agy') {
    platform.importAgyDefault(owner, dir);
    const profiles = path.join(owner, '.agy-homes');
    const names = fs.lstatSync(profiles, { throwIfNoEntry: false })?.isDirectory()
      ? fs.readdirSync(profiles, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) : [];
    slots = ['default', ...names].filter(s => proto.safeSlot(s) && platform.agyLoggedIn(owner, s));
  } else if (tool === 'codex') {
    slots = require('./win-box/job-home.js').codexSlots(owner);
    if (defaultLogin && process.env.CODEX_HOME) {
      const match = slots.find(slot => !path.relative(proto.accountHome(owner, tool, slot), process.env.CODEX_HOME));
      if (match) current = match;
      else {
        // 环境指定了别处的默认登录。已有 .codex 的额度不能冒充这份登录的额度。
        ambientCodex = true;
        slots = slots.filter(slot => slot !== 'default');
      }
    }
  } else {
    slots = fs.readdirSync(owner, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.startsWith('.claude-')).map(d => d.name.slice(8));
    if (defaultLogin || fs.lstatSync(proto.accountHome(owner, tool, 'default'), { throwIfNoEntry: false })?.isDirectory())
      slots.unshift('default');
  }
  const rows = [];
  for (const slot of [...new Set(slots.filter(proto.safeSlot))].slice(0, 64)) {
    const implicit = tool === 'claude' && slot === 'default' && defaultLogin;
    let q;
    try {
      if (tool !== 'claude') q = await ai.quota(tool, slot);
      else {
        const profile = implicit ? path.join(dir, 'claude-node') : proto.accountHome(owner, tool, slot);
        const fd = platform.openNoFollow(path.join(profile, '.credentials.json'), fs.constants.O_RDONLY);
        let login;
        try { login = JSON.parse(fs.readFileSync(fd)).claudeAiOauth; } finally { fs.closeSync(fd); }
        const slotProxy = typeof proxyForSlot === 'function' ? proxyForSlot(slot) : '';
        if (login?.accessToken) q = await require('../remote/claude-quota.js')(login.accessToken, Date.now(), { configDir: profile, ...(slotProxy && { proxy: slotProxy }) }); // guard:ok 本机节点查本机自己登录的号
        else if (!implicit) continue;
      }
    } catch { if (!implicit && tool === 'claude') continue; }
    const { five, week } = quotaWindows(q?.data);
    const groups = tool === 'agy' && Array.isArray(q?.data?.groups) && Object.fromEntries(q.data.groups
      .filter(g => typeof g.name === 'string' && ai.groupForModel(g.name) === g.name)
      .map(g => [g.name, windowOf(g, 5)]));
    rows.push({ slot, ...(groups && { groups }), current: slot === current, ...(implicit && { implicit }), ...(five && { five }), ...(week && { week }), ...(q?.at && { at: q.at }) });
  }
  if (defaultLogin && (ambientCodex || !rows.some(r => r.current))) rows.unshift({ slot: 'default', implicit: true, current: true });
  return rows.slice(0, 64);
}
// 探测结果还会写入本机状态文件。只复制账号标签、标记与有效的额度数字。
function publicWindow(w) {
  if (w && Number.isFinite(w.left) && w.left >= 0 && w.left <= 100 && Number.isSafeInteger(w.length) && w.length > 0 &&
      Number.isSafeInteger(w.reset) && w.reset >= 0) return { left: w.left, length: w.length, reset: w.reset };
}
function publicAccounts(accounts, sensitive) {
  if (!Array.isArray(accounts)) return;
  return accounts.filter(a => proto.safeSlot(a?.slot) && !sensitive(a.slot)).slice(0, 64).map(a => {
    const row = { slot: a.slot };
    for (const key of ['current', 'implicit']) if (a[key] === true) row[key] = true;
    if (Number.isSafeInteger(a.at) && a.at >= 0) row.at = a.at;
    for (const key of ['five', 'week']) {
      const w = publicWindow(a[key]);
      if (w) row[key] = w;
    }
    for (const [name, value] of Object.entries(a.groups || {})) {
      const w = publicWindow(value);
      if (w && require('../remote/ai.js').groupForModel(name) === name) (row.groups ||= {})[name] = w;
    }
    return row;
  });
}
module.exports = { inventory, publicAccounts };
