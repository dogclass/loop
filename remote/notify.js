'use strict';
// ============================================================================
// 完成通知（VPS 这一侧）：
//   setup(on)  在每个 Claude 账号的 settings.json 里加 / 去掉 Stop、Notification 钩子（notify-hook.js）
//   events(t)  读 ~/.config/vpsc/events.jsonl 里 t 之后的事件，本机控制台每几秒来取一次
// 只动我们自己那一条钩子（命令里带 notify-hook.js 的），用户自己配的钩子原样保留。
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

module.exports = function notify({ HOME, CONF_DIR, listSlotNames, slotPaths }) {
  const EVENTS = path.join(CONF_DIR, 'events.jsonl');
  const { setup, status } = require('./hooks.js')({ script: path.join(HOME, 'vps-console', 'notify-hook.js'), evs: ['Stop', 'Notification'], listSlotNames, slotPaths });

  // 事件文件超过 256 KB 时只留最后 200 行
  async function events(since, forCards = false) {
    let txt;
    try { txt = await fsp.readFile(EVENTS, 'utf8'); } catch { return { list: [], now: Date.now() }; }
    const lines = txt.split('\n').filter(Boolean);
    if (!forCards && txt.length > 256e3) {
      const keep = lines.slice(-200).join('\n') + '\n';
      await fsp.writeFile(EVENTS + '.tmp', keep, { mode: 0o600 }).then(() => fsp.rename(EVENTS + '.tmp', EVENTS)).catch(() => {});
    }
    const list = [];
    for (const l of (forCards ? lines : lines.slice(-200))) {
      try { const e = JSON.parse(l); if (e.t > since) list.push(e); } catch { /* 半行 */ }
    }
    return { list: forCards ? list : list.slice(-50), now: Date.now() };
  }
  return { setup, status, events };
};
