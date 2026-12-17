'use strict';
// 总调度按活选模型（十包④）：对话里每轮开头决定这次用不用便宜模型。纯函数，flow-chat.js 调。
// 只有短对话的轻活才降档：提示缓存按模型分开，长对话里换模型要整段重读，反而更费。判断不了一律用强模型。
const { LEVELS } = require('./flow-size.js');
const CHEAP_DEF = 'claude-sonnet-5-5';
const SHORT_DEF = 50000; // 上下文 token；部署后按新对话的实测底数调（cfg.chatShort）

const ID = 'm[a-z0-9]{7,}';
const APPROVE = new RegExp(`^(请|帮我|麻烦)?(批准|拒绝)(掉|一下)?\\s*(任务|这单|单子|单)?\\s*${ID}(\\s*(和|、|,|，)?\\s*${ID})*\\s*(吧)?[。.!！]?$`, 'i');
const REVIEW = /审|合并|部署|发布|方案|计划|评估/;
const DECIDE = new RegExp(REVIEW.source + '|拍板|决策|批准|拒绝|通过');
const HEAVY = /派|写|改|修|实现|加个|加上|加一|做(?!完|好|到哪)|建|删|设|原因|为什么|分析|冲突|提交|重做|返工|对比|怎么(?!样了)|如何|然后|顺便|如果|要是|没问题|接手|@|```|\.(png|jpe?g|webp|gif)\b|截图/i;
const LIGHT = [
  ['查进展', /进展|进度|状态|跑完|做完|好了没|好了吗|怎么样了|到哪了|在跑|任务列表|(等|待)(我)?批准/],
  ['看晨报', /晨报/],
  ['问额度', /额度|余量|还剩多少/],
];

// → { light, why }
function classify(text, kind) {
  if (kind === 'jobs') return { light: true, why: '轻活：查进展' };
  const t = String(text || '').trim();
  if (t.length > 60) return { light: false, why: '不是短消息' };
  if (APPROVE.test(t)) return { light: true, why: '轻活：批准 / 拒绝指定的单' };
  if (REVIEW.test(t) || HEAVY.test(t)) return { light: false, why: '要拍板' };
  // 带「批准」又不是「批准 某单」或「等批准的有哪些」：要看情况判断，不给便宜模型
  if (/批准|拒绝|通过/.test(t.replace(/(等|待)(我)?批准/g, ''))) return { light: false, why: '要拍板' };
  const hit = LIGHT.find(([, re]) => re.test(t));
  return hit ? { light: true, why: '轻活：' + hit[0] } : { light: false, why: '判断不了' };
}

const rank = (m) => (/haiku/i.test(m) ? 1 : /sonnet/i.test(m) ? 2 : /opus/i.test(m) ? 3 : /fable|mythos/i.test(m) ? 4 : 0);
const ctxOf = (u) => (u ? ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((s, k) => s + (Number(u[k]) || 0), 0) : 0);

// o：{ text, kind, auto 总开关, fixed 本对话固定, isNew, ctx 上一轮上下文, pick 下拉框选的, seen 账号默认实际是哪个, cheap, short }
// → { cheap, model（降档时的模型名）, auto: 'cheap' | 'strong' | ''（'' = 本来就不参与自动）, why }
const no = (why, auto = 'strong') => ({ cheap: false, model: '', auto, why });
function fixedDecision(o) {
  if (LEVELS.includes(o.level)) {
    const why = '本轮指定了' + o.level + '档';
    return o.level === 'light' && !o.fixed ? { cheap: true, model: o.cheap || CHEAP_DEF, auto: '', why } : no(why, '');
  }
  if (o.auto === false) return no('自动选模型关着', '');
  if (o.fixed) return no('这个对话固定用强模型', '');
  // 选过的模型是强模型基准：轻活照样可降档，不想降就勾「固定用强模型」（o.fixed）
  const base = rank(o.pick || o.seen || '');
  if (base && rank(o.cheap || CHEAP_DEF) >= base) return no('选的模型本来就不贵', '');
  if (!o.isNew && !(o.ctx > 0 && o.ctx <= (o.short || SHORT_DEF))) return no(o.ctx > 0 ? `对话长了（上下文 ${Math.round(o.ctx / 1000)}k）` : '对话长了');
  return null;
}
function decide(o, sized) {
  const fixed = fixedDecision(o);
  if (fixed) return fixed;
  const c = sized ? { light: sized.level === 'light', why: sized.why } : classify(o.text, o.kind);
  return c.light ? { cheap: true, model: o.cheap || CHEAP_DEF, auto: 'cheap', why: c.why } : no(c.why);
}

module.exports = { CHEAP_DEF, SHORT_DEF, DECIDE, rank, classify, fixedDecision, decide, ctxOf };
