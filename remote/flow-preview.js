'use strict';
// 派单框预览：派出去之前先看会用哪个模型、同类单大概花多少钱多少时间。
// 只读：不调分档小模型、不动学习档位、不写账本、不建单。

const MIN_SAMPLES = 3;

// 分位数（线性插值），xs 已排序
function quantile(xs, q) {
  if (!xs.length) return null;
  const pos = (xs.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}
const sorted = (xs) => xs.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0).sort((a, b) => a - b);

// rows：账本 history(cls) 的记录；只算同模型、已结束的单。样本不足返回 { n, why }
function estimate(rows, model) {
  const same = (rows || []).filter((r) => r && r.kind !== 'chat' && r.model === model && r.endedAt);
  if (same.length < MIN_SAMPLES) return { n: same.length, why: `同类单不足 ${MIN_SAMPLES} 张，暂不估` };
  const secs = sorted(same.map((r) => r.secs)), cost = sorted(same.map((r) => r.cost));
  const out = { n: same.length };
  if (secs.length >= MIN_SAMPLES) out.mins = [quantile(secs, 0.25) / 60, quantile(secs, 0.75) / 60].map((m) => Math.max(1, Math.round(m)));
  if (cost.length >= MIN_SAMPLES) out.cost = [quantile(cost, 0.25), quantile(cost, 0.75)].map((c) => Math.round(c * 1e4) / 1e4); // 留到 0.0001，小额单别抹成 0
  return out;
}

// picker：flow-model；history：账本 history(cls, t)
module.exports = function preview({ picker, history, now = Date.now }) {
  return async function run(b, opt = {}) {
    const body = { executor: String(b.executor || ''), model: b.model ? String(b.model) : '', effort: b.effort ? String(b.effort) : '',
      level: b.level ? String(b.level) : '', prompt: String(b.prompt || '').slice(0, 20000), mode: b.mode === 'write' ? 'write' : 'read', cwd: String(b.cwd || ''), ...(b.long && { long: true }) };
    const pk = await picker.pick(body, { role: 'job', preview: true, ...opt });
    const out = { model: pk.model || '', effort: pk.effort || '', level: pk.level || '', auto: Boolean(pk.auto), why: pk.why || '' };
    if (!pk.auto || !pk.model || !pk.cls) return out;
    let rows = null;
    try { rows = await history(pk.cls, now()); } catch { rows = null; }
    out.estimate = rows ? estimate(rows, pk.model) : { n: 0, why: '账本读不到，暂不估' };
    return out;
  };
};
Object.assign(module.exports, { estimate, quantile, MIN_SAMPLES });
