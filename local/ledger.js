'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { ymd } = require('../remote/time.js');
const { claudeCost } = require('../remote/ai.js');
const { writeJson } = require('../remote/jsonfile.js');

function projectDir(project, home) {
  return path.join(home, '.claude', 'projects', path.resolve(project).replace(/[^a-zA-Z0-9]/g, '-'));
}
// 只取计量字段。Claude 会按内容块重复写同一条回复，以消息的最后一份 usage 为准。
async function collect({ dir, stateDir, now = Date.now() }) {
  let files;
  try { files = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch (e) { if (e.code !== 'ENOENT') throw e; files = []; }
  const messages = new Map(), firstDay = ymd(now - 183 * 864e5);
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
    const stream = fs.createReadStream(path.join(dir, f.name), { encoding: 'utf8' });
    try {
      for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
        let r; try { r = JSON.parse(line); } catch { continue; }
        const m = r?.message, u = m?.usage, t = Date.parse(r?.timestamp);
        if (r?.type !== 'assistant' || !u || m.model === '<synthetic>' || !Number.isFinite(t) || t > now) continue;
        const day = ymd(t);
        if (day < firstDay) continue;
        const num = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
        const cw = num(u.cache_creation_input_tokens), cw1 = num(u.cache_creation?.ephemeral_1h_input_tokens);
        const row = { in: num(u.input_tokens), out: num(u.output_tokens), cached: num(u.cache_read_input_tokens), cacheWrite: cw };
        const cost = claudeCost({ ...row, model: m.model, cr: row.cached, cw1, cw5: Math.max(0, cw - cw1) });
        const id = m.id || r.uuid || Symbol();
        if (!(messages.get(id)?.t > t)) messages.set(id, { ...row, cost, day, t });
      }
    } finally { stream.destroy(); }
  }
  const days = new Map();
  for (const r of messages.values()) {
    if (!days.has(r.day)) days.set(r.day, { day: r.day, n: 0, in: 0, out: 0, cached: 0, cacheWrite: 0, cost: 0, priced: 0 });
    const day = days.get(r.day);
    day.n++;
    for (const k of ['in', 'out', 'cached', 'cacheWrite']) day[k] += r[k];
    if (r.cost !== null) { day.cost += r.cost; day.priced++; }
  }
  const result = { days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)) };
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (!writeJson(path.join(stateDir, 'ledger-local.json'), result)) throw Error('本机用量汇总未保存');
  return result;
}
module.exports = { collect, projectDir };
