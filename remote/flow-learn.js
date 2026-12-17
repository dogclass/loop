'use strict';
const fs = require('fs');
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const { LEVELS } = require('./flow-size.js');
const { label } = require('./flow-ledger.js');
const DAY = 864e5;
const valid = n => Number.isFinite(n) && n >= 0;
const finished = r => ['accepted', 'completed'].includes(r.result);
function hard(r) {
  return Boolean(r.struggled || r.reworks || r.redos || ['failed', 'rejected', 'continued', 'conflict'].includes(r.result));
}
function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const m = Math.floor(values.length / 2);
  return (values[m] + values[Math.floor((values.length - 1) / 2)]) / 2;
}
function metrics(r) {
  return [r.lines, valid(r.tok?.in) && valid(r.tok?.out) ? r.tok.in + r.tok.out : null, r.secs];
}
function protectedTask(cls, prompt) {
  return cls.split('|')[1] === 'review' || cls.split('|')[2] === '审查' || /审查|评审|审核|部署|发布|\b(review|deploy(?:ment)?|release|publish)\b/i.test(prompt);
}

module.exports = function learner({ DIR, history, enabled, beat, now = Date.now }) {
  const file = path.join(DIR, 'learn.json');
  function read() {
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(s.classes) || !valid(s.reset) || s.classes.length > 500 || s.classes.some(c =>
        !c || typeof c.cls !== 'string' || !valid(c.at) || c.target && (!LEVELS.includes(c.target) || !LEVELS.includes(c.base)))) throw Error();
      return s;
    } catch (e) {
      if (e.code === 'ENOENT') return { reset: 0, classes: [] };
      throw Error('学习文件读不出');
    }
  }
  function save(s, row) {
    if (row) s.classes = [...s.classes.filter(c => c.cls !== row.cls), row].slice(-500);
    if (!writeJson(file, s)) throw Error('学习文件保存失败');
  }
  function list() {
    try { return read().classes.filter(c => c.target).map(({ cls, base, target, reason, n, lockUntil }) => ({ cls, base, target, reason, n, lockUntil })); }
    catch { beat(false, '学习文件读不出'); return []; }
  }
  function reset(id) {
    if (id === 'all') save({ reset: now(), classes: [] });
    else {
      const s = read();
      if (!s.classes.some(c => c.cls === id)) throw Error('找不到这个学习类别');
      save(s, { cls: id, at: now(), reset: now() });
    }
    return list();
  }
  // 已经降档的前五单按 id 去重。后到的预审 / 打回也能修正同一单的结果。
  function observe(r) {
    if (!enabled() || !r.trial || !r.id || !(hard(r) || finished(r))) return;
    try {
      const s = read(), c = s.classes.find(c => c.cls === r.cls);
      if (!c || c.at !== r.trial || !c.trials) return;
      let trial = c.trials.find(x => x.id === r.id);
      if (trial && (!hard(r) || trial.bad)) return;
      if (!trial) {
        if (c.trials.length >= 5) return;
        trial = { id: r.id, bad: false }; c.trials.push(trial);
      }
      trial.bad = hard(r);
      if (c.trials.filter(x => x.bad).length >= 2) {
        c.target = c.prior; c.reason = '降档后前 5 单中已有 2 单吃力，回升并锁定 14 天';
        c.n = c.trials.length; c.at = now(); c.lockUntil = c.at + 14 * DAY;
        delete c.trials;
      }
      save(s, c);
    } catch { beat(false, '学习结果保存失败'); }
  }
  async function adjust({ cls, level, modelAt, prompt, sensitive, redo }) {
    if (!enabled() || !LEVELS.includes(level)) return null;
    try {
      const t = now(), model = await modelAt(level);
      if (!model || !cls || !label(cls) || !label(model)) return null;
      const noDown = sensitive || redo || protectedTask(cls, prompt);
      function effect(c) {
        if (!c || c.base !== level || c.model !== model || !c.target || c.target === level && !c.trials ||
            noDown && LEVELS.indexOf(c.target) < LEVELS.indexOf(level)) return null;
        return { level: c.target, why: c.reason, ...(c.target === level ? { monitorOnly: true } : {}), ...(c.trials ? { trial: c.at } : {}) };
      }
      let s = read(), c = s.classes.find(x => x.cls === cls);
      const cooling = c => c?.target && (t < c.at + 7 * DAY || t < c.lockUntil);
      if (cooling(c)) return effect(c);
      const rows = await history(cls, t);
      const models = rows?.length >= 8 ? Object.fromEntries(await Promise.all(LEVELS.map(async lv => [lv, await modelAt(lv)]))) : {};
      if (!rows || !enabled()) return null;
      // 读账本时窗口可能清空、别的派单可能先调了档。以最新的原子快照仲裁。
      s = read(); c = s.classes.find(x => x.cls === cls);
      if (cooling(c)) return effect(c);
      const prior = effect(c)?.level || level, ix = LEVELS.indexOf(prior);
      const samples = rows.filter(r => r.endedAt > Math.max(s.reset, c?.at || 0) && r.level === prior && r.model === models[prior] && (hard(r) || finished(r)));
      if (samples.length < 8) return effect(c);
      const bad = samples.filter(hard).length, n = samples.length;
      let target, reason;
      if (bad / n >= 0.4 && ix < 2) {
        target = LEVELS[ix + 1]; reason = n + ' 单中 ' + bad + ' 单吃力，升一档';
      } else if (!noDown && ix > 0 && bad / n <= 0.1) {
        const lower = rows.filter(r => r.level === LEVELS[ix - 1] && r.endedAt > Math.max(s.reset, c?.reset || 0) && (finished(r) || hard(r))).map(metrics);
        const med = [0, 1, 2].map(i => median(lower.map(m => m[i]).filter(valid)));
        const small = samples.filter(r => finished(r) && !hard(r) && metrics(r).every((v, i) => valid(v) && valid(med[i]) && v <= med[i])).length;
        if (small / n >= 0.6) { target = LEVELS[ix - 1]; reason = n + ' 单中 ' + small + ' 单一次通过且用量在低档中位数内，降一档'; }
      }
      if (!target || !models[target] || cls.split('|')[1] === 'chat' && models[prior] === models[target]) return effect(c);
      c = { cls, base: level, model, target, prior, at: t, reset: c?.reset || 0, reason, n, ...(LEVELS.indexOf(target) < ix ? { trials: [] } : {}) };
      save(s, c); beat(true, '已更新学习档位');
      return effect(c);
    } catch { beat(false, '学习数据不可用，沿用判档'); return null; }
  }
  return { adjust, observe, list, reset };
};
