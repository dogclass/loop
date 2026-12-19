'use strict';
// ============================================================================
// 在每个 Claude 账号的 settings.json 里加 / 去掉我们自己的一组钩子。
// 只动命令里带 mark 的那几条（notify-hook.js、shadow-hook.js 各管各的），用户自己配的钩子原样保留。
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeText } = require('./jsonfile.js');

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function editSettings(file, fn) {
  let f = file;
  try { f = await fsp.realpath(file); } catch { /* 还不存在 */ }
  let j = {};
  try { j = JSON.parse(await fsp.readFile(f, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${file} 不是合法 JSON，没有改动：${e.message}`);
  }
  const before = JSON.stringify(j);
  fn(j);
  if (JSON.stringify(j) === before) return false;
  await fsp.mkdir(path.dirname(f), { recursive: true });
  if (!writeText(f, JSON.stringify(j, null, 2) + '\n')) throw new Error('钩子设置保存失败：' + file);
  return true;
}

// script：钩子脚本绝对路径；evs：事件名列表；timeout：秒
module.exports = function hookSet({ script, evs, timeout = 5, listSlotNames, slotPaths }) {
  const mark = path.basename(script);
  const command = (ev) => `${q(process.execPath)} ${q(script)} ${ev}`;
  const ours = (h) => h && typeof h.command === 'string' && h.command.includes(mark);
  function strip(j) {
    if (!j.hooks || typeof j.hooks !== 'object') return;
    for (const ev of Object.keys(j.hooks)) {
      if (!Array.isArray(j.hooks[ev])) continue;
      j.hooks[ev] = j.hooks[ev].map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !ours(h)) })).filter((g) => g.hooks.length);
      if (!j.hooks[ev].length) delete j.hooks[ev];
    }
    if (!Object.keys(j.hooks).length) delete j.hooks;
  }
  async function setup(on) {
    const out = [];
    for (const slot of await listSlotNames()) {
      const changed = await editSettings(path.join(slotPaths(slot).dir, 'settings.json'), (j) => {
        strip(j); // 先去掉旧的（node 路径可能变了），再按现在的加回去
        if (!on) return;
        j.hooks = j.hooks && typeof j.hooks === 'object' ? j.hooks : {};
        for (const ev of evs) {
          j.hooks[ev] = Array.isArray(j.hooks[ev]) ? j.hooks[ev] : [];
          j.hooks[ev].push({ hooks: [{ type: 'command', command: command(ev), timeout }] });
        }
      });
      out.push({ slot, changed });
    }
    return { ok: true, on, slots: out };
  }
  async function status() {
    const res = [];
    for (const slot of await listSlotNames()) {
      let j = {};
      try { j = JSON.parse(await fsp.readFile(path.join(slotPaths(slot).dir, 'settings.json'), 'utf8')); } catch { /* 没有 */ }
      const has = evs.every((ev) => Array.isArray(j.hooks && j.hooks[ev]) && j.hooks[ev].some((g) => (g.hooks || []).some((h) => ours(h) && h.command === command(ev))));
      res.push({ slot, on: has });
    }
    return { slots: res, all: res.every((x) => x.on) };
  }
  return { setup, status };
};
