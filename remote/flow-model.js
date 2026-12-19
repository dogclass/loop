'use strict';
const os = require('os');
const { capsOf } = require('./executor-caps.js');
// 自动选模型：派单没指定模型（或填 auto）时，按难度 / 只读还是改文件 / 做还是审查 / 是不是重做来挑。
//   档位：light 轻 / mid 中 / heavy 重（另有 vision 看图，只在有这类模型时用）
//   各家的模型按它自带的说明自动归档（「快且便宜」「日常首选」「最强」「擅长看图」），标着旧版 / 上一代的不进自动档、只当备用；
//   用户可以在控制台给某一档指定模型（cfg.autoModel.tiers）。
//   「重档 + 审查固定」（cfg.autoModel.top[家] = { model, effort }，12-11 用户定 Codex 用 gpt-6.3-astra + persistent）：
//   真实档位是重档（含升到重档、跳过级联先降一档）或审查单，就用这个模型和强度，不受 CAP 封顶；
//   列表里没有它（额度没了 / 下线 / 这台机器看不到）就退到重档下一个模型用 max，原因写进 why。指定了模型或强度的单不管。
//   敏感目录（cfg.autoModel.sensitive，默认空表，在设置页「敏感目录」里配）不用免费模型：代码不发给来源不明的免费服务。
//   其余目录免费模型默认只垫在付费后面兜底（付费没钱 / 用不了 / 没有付费的）；cfg.autoModel.autoFree = true 改回轻中档免费在前。
//   重做只在「能力不够」（被审查退回、验收没过、被你拒绝）时升档：先加推理强度，加到 high 还不行再换上一档模型，最多到 xhigh。
//   指定的模型用不了（下线 / 改名 / 报不存在）时换同档的备用模型。
const { LEVELS: LV, category } = require('./flow-size.js');
const { usesGateway } = require('./flow-gateway.js');
const { privateOutput } = require('./flow-private-output.js');
const LV_NAME = { light: '轻', mid: '中', heavy: '重', vision: '看图' };
const TIERS = [...LV, 'vision'];
const EFF = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']; // persistent：gpt-6.3-astra 起才有（Codex 0.177.3）
const LV_EFF = { light: 'low', mid: 'medium', heavy: 'high', vision: 'medium' };
const CAP = 'xhigh'; // 自动最多升到这里：max / ultra / persistent 太烧额度，要用就自己指定
const SENSITIVE_DEF = [];
const MANUAL_ONLY_DEF = ['deepseek/deepseek-v4-pro'];
const MODEL_ERR = /model[^\n]{0,60}(not found|not exist|does not exist|unavailable|not available|not supported|unsupported|invalid|unknown|deprecated|no longer)|unknown model|no such model|模型[^\n]{0,20}(不存在|不可用|不支持|下线)/i;
const VISION_RE = /\.(png|jpe?g|webp|gif)\b|截图|screenshot|界面走查|看图|对照图/i;

const PAID_PROVIDER = /^(?:zhipuai|moonshotai-cn)\//;
function isFreeModel(tool, id, providers) {
  if (PAID_PROVIDER.test(id)) return false; // 两家国内按量接口始终按付费计
  const prefixes = Array.isArray(providers) ? providers : ['freellm/'];
  return tool === 'opencode' && (/-free$/.test(String(id || '')) || prefixes.some(p => p && String(id || '').startsWith(p)));
}

const cleanLines = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const safeModelId = (id) => typeof id === 'string' && /^[\w./:=-]{1,200}$/.test(id) && !id.startsWith('vpsc/') && !privateOutput(id);

// 反重力的模型名自带强度（gemini-4-neon-high），再传 --effort 会报冲突；去掉后缀就能配 --effort（12-01 实测），所以按基础名合并
const AGY_EFFORT = /-(low|medium|high|xhigh|max)$/;
function agyModels(rows) {
  const out = new Map();
  for (const [id, name] of rows.map((l) => l.split('\t')).filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0]))) {
    const eff = AGY_EFFORT.exec(id), base = id.replace(AGY_EFFORT, '');
    if (!out.has(base)) out.set(base, { id: base, name: eff ? name.replace(/\s*\([^)]*\)\s*$/, '') : name, desc: '', efforts: eff ? [] : ['low', 'medium', 'high', 'xhigh', 'max'] });
    if (eff) out.get(base).efforts.push(eff[1]);
  }
  return [...out.values()];
}

// VPS 与节点共用的模型列表解析。
function parseModels(tool, raw) {
  if (tool === 'codex') {
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return ((j && j.models) || []).filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string').map((m) => ({
      id: m.slug, name: m.display_name || m.slug, desc: m.description || '',
      efforts: (m.supported_reasoning_levels || []).map((x) => x.effort || x).filter((x) => typeof x === 'string'),
      def: m.default_reasoning_level || '',
    }));
  }
  if (tool === 'opencode') {
    return cleanLines(raw).filter((l) => /^[\w.-]+\/[\w.:-]+$/.test(l)).map((id) => ({
      id, name: id.split('/')[1], desc: id.startsWith('opencode/') ? 'OpenCode 自带' + (/free/.test(id) ? '（免费）' : '') : id.split('/')[0], efforts: [],
    }));
  }
  if (tool === 'cursor') {
    return cleanLines(raw).map((l) => l.match(/^([\w.\-[\]=,:]+)\s+[-–—]\s+(.+)$/) || l.match(/^([\w.\-[\]=,:]+)$/)).filter(Boolean).map((m) => ({
      id: m[1], name: m[1], desc: (m[2] || '').replace(/\(current\)|\(default\)/i, '').trim(), efforts: [],
    }));
  }
  if (tool === 'grok') {
    return cleanLines(raw).map((l) => l.match(/^([a-z][\w.:-]{2,60})(?:\s{2,}|\t)?(.*)$/i)).filter((m) => m && /\d|grok/i.test(m[1])).map((m) => ({
      id: m[1], name: m[1], desc: m[2] || '', efforts: ['low', 'medium', 'high'],
    }));
  }
  if (tool === 'agy') return agyModels(cleanLines(raw));
  return [];
}

// 共用的模型能力归类：既支持 VPS 的原始 desc，也支持节点上报的能力标记（tier / old / free）。
function classifyModel(tool, m, { manualOnly = MANUAL_ONLY_DEF, freeProviders } = {}) {
  const id = String((m && m.id) || ''), d = String((m && m.desc) || '');
  if (!id || manualOnly.includes(id)) return null;
  if (tool === 'opencode') {
    if (isFreeModel(tool, id, freeProviders)) return { lv: 'light', old: false, free: true };
    if (id.startsWith('opencode/')) return null; // OpenCode 自带的不明来源模型（非免费标注），不自动用
    if (/pro|max|large|reasoner|ultra/i.test(id)) return { lv: 'heavy', old: false };
    return { lv: 'mid', old: false };
  }
  if (m && typeof m.tier === 'string' && TIERS.includes(m.tier)) {
    return { lv: m.tier, old: Boolean(m.old), ...(m.free ? { free: true } : {}) };
  }
  if (tool === 'codex') {
    const old = /legacy|previous generation/i.test(d);
    if (/visual|computer use/i.test(d)) return { lv: 'vision', old };
    if (/most capable|complex/i.test(d)) return { lv: 'heavy', old };
    if (/fast and affordable|easier|simpler|lightweight/i.test(d)) return { lv: 'light', old };
    if (/go-to|everyday|balanced|coding/i.test(d)) return { lv: 'mid', old };
    return null;
  }
  if (tool === 'agy' && /orchestrator/i.test(id)) return null; // 反重力的多代理编排模型，不自动用
  // Cursor / Grok / 反重力：按名字粗分。要整个词对上才算：只看有没有这几个字母的话，gemini 里的 mini 会把 Gemini 全系都算成轻量档
  if (/(?<![a-z])(?:mini|fast|flash|lite|haiku|nano)(?![a-z])/i.test(id)) return { lv: 'light', old: false };
  if (/(?<![a-z])(?:opus|max|pro|ultra|heavy)(?![a-z])/i.test(id)) return { lv: 'heavy', old: false };
  return { lv: 'mid', old: false };
}

function sanitizeModelCaps(caps, allowedIds) {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return {};
  const allow = Array.isArray(allowedIds) ? new Set(allowedIds) : null;
  const out = {};
  for (const [id, raw] of Object.entries(caps)) {
    if (!safeModelId(id) || (allow && !allow.has(id)) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const cap = {};
    if (typeof raw.tier === 'string' && TIERS.includes(raw.tier)) cap.tier = raw.tier;
    if (raw.old === true) cap.old = true;
    if (raw.free === true) cap.free = true;
    if (Array.isArray(raw.efforts)) {
      const efforts = [...new Set(raw.efforts.filter((e) => typeof e === 'string' && EFF.includes(e)))];
      if (efforts.length) cap.efforts = efforts;
    }
    if (Object.keys(cap).length) out[id] = cap;
  }
  return out;
}

// 节点上报前只保留模型 ID 和能力标记（不报原始 desc 或 key）。
function summarizeModels(tool, list, opt = {}) {
  const models = [], rawCaps = {};
  const seen = new Set();
  for (const m of list || []) {
    const id = m && typeof m === 'object' ? m.id : m;
    if (!safeModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
    const c = classifyModel(tool, typeof m === 'object' ? m : { id }, { ...opt, manualOnly: [] });
    const efforts = Array.isArray(m?.efforts) ? [...new Set(m.efforts.filter((e) => EFF.includes(e)))] : [];
    const cap = { ...(c && { tier: c.lv }), ...(c?.old && { old: true }), ...(c?.free && { free: true }), ...(efforts.length && { efforts }) };
    if (Object.keys(cap).length) rawCaps[id] = cap;
  }
  return { models, modelCaps: sanitizeModelCaps(rawCaps, models) };
}

function expandModels(models, modelCaps) {
  const caps = sanitizeModelCaps(modelCaps, models);
  return (Array.isArray(models) ? models : []).filter(safeModelId).map((id) => {
    const c = caps[id] || {};
    return {
      id, name: id, desc: '', efforts: c.efforts || [],
      ...(c.tier && { tier: c.tier }), ...(c.old && { old: true }), ...(c.free && { free: true }),
    };
  });
}

function normPathForSensitive(raw, homeDir, plat) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const home = String(homeDir || os.homedir() || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (s === '~' || /^~[\\/]/.test(s)) s = home + s.slice(1);
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, (m, off) => off === 0 && m.length === 2 ? '//' : '/');
  if (s.length > 1 && !/^[a-zA-Z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return plat === 'win32' ? s.toLowerCase() : s;
}

function matchSensitiveRule(targetRaw, ruleRaw, { homeDir, platformName = process.platform } = {}) {
  if (!ruleRaw || typeof ruleRaw !== 'string') return false;
  const rTrim = ruleRaw.trim();
  if (!rTrim) return false;
  const tRaw = String(targetRaw || '').trim();
  if (!tRaw) return false;
  const winLike = platformName === 'win32' || /^[a-zA-Z]:[\\/]/.test(tRaw) || /^[a-zA-Z]:[\\/]/.test(rTrim) || (homeDir && /^[a-zA-Z]:[\\/]/.test(homeDir));
  const effPlat = winLike ? 'win32' : platformName;
  const target = normPathForSensitive(tRaw, homeDir, effPlat);
  const rule = normPathForSensitive(rTrim, homeDir, effPlat);
  if (!target || !rule) return false;
  const targetSegs = target.split('/').filter(Boolean);
  if (!rule.includes('/')) {
    return targetSegs.includes(rule);
  }
  const ruleAbs = rule.startsWith('/') || /^[a-z]:\//i.test(rule);
  if (ruleAbs) {
    if (rule === '/' || /^[a-z]:\/$/i.test(rule)) return target.startsWith(rule);
    return target === rule || target.startsWith(rule + '/');
  }
  const ruleSegs = rule.split('/').filter(Boolean);
  if (!ruleSegs.length || ruleSegs.length > targetSegs.length) return false;
  for (let i = 0; i <= targetSegs.length - ruleSegs.length; i++) {
    let ok = true;
    for (let j = 0; j < ruleSegs.length; j++) if (targetSegs[i + j] !== ruleSegs[j]) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}

module.exports = function makePicker({ models, getCfg, getStats, size, learn, gatewayRoutes, resolveNodePath, homeDir, platformName = process.platform }) {
  const conf = () => { const c = getCfg(); return c.autoModel || {}; };
  const sensitiveList = () => { const s = conf().sensitive; return Array.isArray(s) ? s : SENSITIVE_DEF; };
  function isSensitive(cwd, opts = {}) {
    const plat = opts.platform || platformName;
    const home = opts.homeDir !== undefined ? opts.homeDir : homeDir;
    const rules = sensitiveList();
    if (!rules.length) return false;
    return rules.some((p) => matchSensitiveRule(cwd, p, { homeDir: home, platformName: plat }));
  }
  function resolveSensitive(cwd, opts = {}) {
    const raw = String(cwd || '');
    const m = /^node:([^/\\]+)\/(.+)$/.exec(raw.replace(/\\/g, '/'));
    if (!m) {
      if (raw.startsWith('node:') && sensitiveList().length) return true;
      return isSensitive(raw, opts);
    }
    if (isSensitive(raw, opts)) return true;
    const rules = sensitiveList();
    if (!rules.length) return false;
    if (typeof resolveNodePath !== 'function') return true;
    let resolved;
    try { resolved = resolveNodePath(m[1], m[2]); } catch { return true; }
    if (!resolved) return true;
    const realPath = typeof resolved === 'string' ? resolved : resolved.path;
    const nodePlat = typeof resolved === 'object' && resolved.platform ? resolved.platform : opts.platform;
    if (!realPath) return true;
    return isSensitive(realPath, { ...opts, platform: nodePlat });
  }
  // 免费模型：OpenCode 自带的 *-free，加上自建的免费网关（默认 freellm/，即 FreeLLMAPI 这类把各家免费额度合成一个接口的服务）
  const freeProviders = () => { const p = conf().freeProviders; return Array.isArray(p) ? p.filter(prefix => !PAID_PROVIDER.test(prefix)) : ['freellm/']; };
  const isFree = (tool, id) => isFreeModel(tool, id, freeProviders());
  // 12-03 用户定：自动挑模型默认付费在前（DeepSeek Flash），免费的只排在后面兜底——付费没钱 / 用不了 / 一个付费的都没有时才用。
  // 依据：BD-25/26 没指定模型被自动挑成 flint-40b-free，免费模型质量没考过。autoFree: true 恢复「轻中档免费在前」
  const autoFree = () => conf().autoFree === true;
  // 只在指定时用的模型：不进自动档位（派单写了 model 或 tiers 里明确指定照样用）。
  // 12-03 试考 + 账单：DeepSeek V4 Pro 和 V4.1 Flash 质量打平，Pro 贵约 7 倍、慢几倍
  const manualOnly = () => { const m = conf().manualOnly; return Array.isArray(m) ? m : ['deepseek/deepseek-v4-pro']; };
  const topOf = (tool) => { const t = (conf().top || {})[tool]; return t && typeof t.model === 'string' && t.model ? { model: t.model, effort: EFF.includes(t.effort) ? t.effort : '', long: t.long === 'off' ? 'off' : EFF.includes(t.long) ? t.long : '' } : null; };
  // 长任务强度：派单勾「长任务」、或固定的模型用平常强度没过时换它（12-11 用户定：平常 max，适合持续的才持续）。
  // top.long 没配就是 persistent，'off' = 不换；模型没有这一档就照旧
  const LONG_DEFAULT = 'persistent';
  const longEffOf = (t) => (t && t.long === 'off' ? '' : (t && t.long) || LONG_DEFAULT);
  const TOP_FALLBACK_EFF = 'max';

  // 一个模型归哪一档；old = 旧版 / 上一代（只当备用）；null = 认不出，不进自动档
  function cat(tool, m) {
    return classifyModel(tool, m, { manualOnly: manualOnly(), freeProviders: freeProviders() });
  }

  // 这家现在每一档用哪个、备用有哪些
  const routesFor = (tool, cwd) => capsOf(tool).gateway && gatewayRoutes ? gatewayRoutes(resolveSensitive(cwd)) : null;
  const groupModel = lv => ({ id: 'vpsc/group/' + lv, gateway: true });
  // 存入选模型表的具体网关模型不在 CLI 目录里，只认当前目录策略允许的路由。
  const namedRoute = (id, routes) => typeof id === 'string' && id.startsWith('vpsc/') && !id.startsWith('vpsc/group/') &&
    routes?.has(id.slice(5)) ? { id, gateway: true } : null;
  async function tiers(tool, cwd, routes = routesFor(tool, cwd), catalog) {
    const src = catalog ? { list: catalog } : await models(tool).catch(() => ({ list: [] }));
    const list = (src && src.list) || [];
    const sens = resolveSensitive(cwd);
    const T = { light: [], mid: [], heavy: [], vision: [] }, old = { light: [], mid: [], heavy: [], vision: [] };
    for (const m of list) {
      const c = cat(tool, m); if (!c) continue;
      if (sens && c.free) continue;
      (c.old ? old : T)[c.lv].push(m);
    }
    if (tool === 'opencode') {
      // 免费的里优先已知的大厂系。默认轻中档付费在前、免费垫后兜底；开 autoFree 时免费的同时当轻档和中档首选。敏感目录没有免费的
      const rank = (m) => (/-free$/.test(m.id) ? 0 : 2) + (/deepseek|qwen|kimi|glm/i.test(m.id) ? 0 : 1);
      const free = T.light.slice().sort((a, b) => rank(a) - rank(b)), paid = T.mid.slice();
      if (autoFree() && free.length) { T.light = free; T.mid = [...free, ...T.mid]; } else { T.light = [...paid, ...free]; T.mid = [...paid, ...free]; }
      // 重活没有付费重档时先用付费中档，免费的只当备用（不再从「免费在前」的中档借）
      if (!T.heavy.length) T.heavy = [...paid, ...free];
    }
    // 某档空着就借相邻的档（轻缺用中、重缺用中、中缺用重再用轻）
    const fill = (lv, from) => { if (!T[lv].length) for (const f of from) if (T[f].length) { T[lv] = T[f].slice(); break; } };
    fill('mid', ['heavy', 'light']); fill('light', ['mid']); fill('heavy', ['mid']);
    for (const lv of [...LV, 'vision']) T[lv] = [...T[lv], ...old[lv]];
    // 用户指定的档位优先（得在列表里；敏感目录不接受免费的）
    const ov = (conf().tiers || {})[tool] || {};
    for (const lv of LV) {
      const m = namedRoute(ov[lv], routes) || ov[lv] && list.find((x) => x.id === ov[lv]);
      if (m && !(sens && isFree(tool, m.id))) T[lv] = [m, ...T[lv].filter((x) => x.id !== m.id)];
    }
    if (routes) {
      for (const lv of LV) if (routes.has('group/' + lv) && !T[lv].some(m => m.id === ov[lv])) {
        T[lv].unshift(groupModel(lv));
      }
    }
    return { T, list, sens, error: src.error || '' };
  }

  const effIdx = (e) => EFF.indexOf(e);
  // 想要 want 档强度；模型不分强度就不填；不支持就取它支持的里不超过 want 的最高一档
  function fitEff(m, want) {
    const es = (m && m.efforts) || [];
    if (!es.length || !want) return '';
    if (es.includes(want)) return want;
    const ok = es.filter((e) => effIdx(e) >= 0 && effIdx(e) <= effIdx(want)).sort((a, b) => effIdx(b) - effIdx(a));
    return ok[0] || es[0];
  }
  const bumpEff = (e, by) => EFF[Math.min(effIdx(CAP), Math.max(0, effIdx(e) + by))];

  async function guessLevel(b, role, canRoute) {
    const cls = category({ ...b, role });
    if (LV.includes(b.level)) return { level: b.level, cls };
    if (canRoute && size && getCfg().autoOpt?.router !== false) {
      const routed = await size({ ...b, role });
      if (routed) return { ...routed, routed: true };
    }
    const n = String(b.prompt || '').length;
    const level = role === 'review' ? 'mid' : b.mode !== 'write' ? (n < 600 ? 'light' : 'mid') : (n > 3000 ? 'heavy' : 'mid');
    return { level, cls };
  }

  // b：派单参数；parent：重做时的上一单（cap=能力不够才传，用来升档）
  // 长任务（派单时勾的，审查单不算）：挑完再把强度换成长任务强度；模型没有这一档就照旧并写原因
  async function pick(b, opt = {}) {
    const box = {}, r = await pickRaw(b, opt, box);
    if (!b.long || (opt.role || 'job') === 'review' || b.effort || !r || !r.model || r.long) return r;
    const le = longEffOf(topOf(b.executor)); if (!le) return r;
    const m = (box.list || []).find((x) => x.id === r.model);
    if (m && (m.efforts || []).includes(le)) return { ...r, effort: le, long: true, why: `${r.why}，长任务用 ${le}` };
    return { ...r, why: `${r.why}，长任务但 ${m ? m.name || m.id : r.model} 没有 ${le} 档，按原强度` };
  }
  async function pickRaw(b, opt = {}, box = {}) {
    const tool = b.executor, role = opt.role || 'job';
    const explicit = b.model && b.model !== 'auto';
    const sens = resolveSensitive(b.cwd), routes = Object.hasOwn(opt, 'routes') ? opt.routes : opt.legacy ? null : routesFor(tool, b.cwd);
    const upgrade = !b.level && opt.cap && opt.parent?.pick?.auto && opt.parent.model;
    // 网关能确定模型时，不为列旧模型启动另一个带登录文件的执行者。
    let gatewayOnly = explicit ? usesGateway(b) : routes?.size && !upgrade;
    let { T, list } = gatewayOnly ? { list: [], T: Object.fromEntries(LV.map(lv =>
      [lv, routes?.has('group/' + lv) && !conf().tiers?.[tool]?.[lv] ? [groupModel(lv)] : []])) } : await tiers(tool, b.cwd, routes, opt.catalog);
    box.list = list;
    async function fillMissing(lv) {
      if (gatewayOnly && !T[lv]?.length) {
        T = (await tiers(tool, b.cwd, routes, opt.catalog)).T;
        gatewayOnly = false;
      }
    }
    // preview：派单框预览用，不调分档小模型（花钱）、不动学习档位
    const guess = await guessLevel(b, role, !explicit && !upgrade && !opt.preview);
    const { level, cls } = guess;
    if (explicit && sens && isFree(tool, b.model)) throw new Error(`${b.cwd} 是敏感目录，不用免费模型（${b.model}）：换付费模型，或去掉敏感目录设置`);
    const roleUp = role === 'review' ? 1 : 0;
    const why = [];
    if (explicit) {
      const m = list.find((x) => x.id === b.model);
      let effort = b.effort || '';
      if (!effort && m) { effort = fitEff(m, bumpEff(LV_EFF[level], roleUp)); if (effort) why.push(`强度按${LV_NAME[level]}档${roleUp ? '审查' : ''}补成 ${effort}`); }
      const prior = opt.resend;
      const rank = id => LV.indexOf(cat(tool, list.find(x => x.id === id) || { id })?.lv);
      const stronger = prior && prior.model !== b.model && rank(prior.model) >= 0 && rank(b.model) > rank(prior.model);
      return { cls, model: b.model, effort, auto: false, level, ...(stronger ? { stronger: true } : {}), why: ['指定模型', ...why].join('，') };
    }
    const P = opt.parent;
    // 重档 + 审查固定：exclude 是不能再用的模型（升档时的上一单）
    const top = !explicit && !b.effort ? topOf(tool) : null;
    function topPick(exclude) {
      const tm = namedRoute(top.model, routes) || list.find((x) => x.id === top.model);
      if (tm && tm.id !== exclude && !(sens && isFree(tool, tm.id))) return { model: tm.id, effort: top.effort ? fitEff(tm, top.effort) : '', top: true, why: `固定用 ${tm.name || tm.id}${top.effort ? ' ' + fitEff(tm, top.effort) : ''}` };
      const fm = (T.heavy || []).find((x) => x.id !== top.model && x.id !== exclude && !x.gateway && !(sens && isFree(tool, x.id)));
      if (!fm) return null;
      return { model: fm.id, effort: fitEff(fm, TOP_FALLBACK_EFF), top: true, why: `固定的 ${top.model} 现在用不了，退到 ${fm.name || fm.id} 用 ${fitEff(fm, TOP_FALLBACK_EFF) || '默认强度'}` };
    }
    // 固定的模型用平常强度还是没过（被退回 / 验收没过 / 跑满被截停）：同一模型换长任务强度，按单限时。
    // 派单时定了难度也换（这不是换档，只是让它做久一点）
    if (opt.cap && P && P.pick && P.pick.top && P.model && !explicit && !b.effort && !gatewayOnly) {
      const cm = list.find((x) => x.id === P.model), le = longEffOf(topOf(tool));
      if (le && cm && (cm.efforts || []).includes(le) && P.effort !== le) return { cls, model: cm.id, effort: le, auto: true, level: P.pick.level || 'heavy', top: true, long: true, why: `上一单${opt.cap}，同一模型换 ${le}（长任务模式，按单限时）` };
    }
    if (upgrade) {
      // 升档：先加强度（到 high），再换上一档的模型
      const cur = list.find((x) => x.id === P.model);
      const curLv = LV.includes(P.pick.level) ? P.pick.level : 'mid'; // 看图档按中档算
      const e = P.effort || '';
      if (cur && (cur.efforts || []).length && effIdx(e) >= 0 && effIdx(e) < effIdx('high')) {
        const ne = fitEff(cur, bumpEff(e, 1));
        if (ne && ne !== e) return { cls, model: cur.id, effort: ne, auto: true, level: curLv, why: `上一单${opt.cap}，同一模型强度 ${e} → ${ne}` };
      }
      // 往上找第一个换得了模型的档（OpenCode 轻档和中档可能是同一个免费模型）。
      // 上一单是付费模型时免费的不算升档：12-03 试单 Flash 被审查退回，「升到中档」落到垫底的 *-free，返工慢了三倍
      const downgrade = (m) => isFree(tool, m.id) && !isFree(tool, P.model);
      let nextLv = '', nm = null;
      for (const lv of LV.slice(LV.indexOf(curLv) + 1)) { const x = T[lv].find((m) => m.id !== P.model && !downgrade(m)); if (x) { nextLv = lv; nm = x; break; } }
      if (nm && nextLv === 'heavy' && top && !gatewayOnly) {
        const t = topPick(P.model);
        if (t) return { cls, ...t, auto: true, level: 'heavy', why: `上一单${opt.cap}，升到重档，${t.why}` };
      }
      if (nm) return { cls, model: nm.id, effort: fitEff(nm, 'high'), auto: true, level: nextLv, why: `上一单${opt.cap}，升到${LV_NAME[nextLv]}档` };
      if (cur && (cur.efforts || []).length && effIdx(e) < effIdx(CAP)) {
        const ne = fitEff(cur, bumpEff(e || 'high', 1));
        if (ne && ne !== e) return { cls, model: cur.id, effort: ne, auto: true, level: 'heavy', why: `上一单${opt.cap}，已是最强档，强度 ${e || '默认'} → ${ne}` };
      }
      return { cls, model: P.model, effort: e, auto: true, level: curLv, why: `上一单${opt.cap}，已经到自动能选的最高档（要更强请指定模型）` };
    }
    const levelWhy = `${LV_NAME[level]}档${LV.includes(b.level) ? '（派单时定的）' : guess.routed ? `（${guess.why}）` : `（${b.mode === 'write' ? '可改文件' : '只读'}${role === 'review' ? '审查' : ''}，按需求长短判）`}`;
    const records = new Map();
    async function candidate(lv) {
      if (gatewayOnly) await fillMissing(lv);
      if (T[lv][0]?.gateway) return T[lv][0];
      if (!records.has(lv)) records.set(lv, await byRecord(tool, lv, T[lv]).catch(() => null));
      return records.get(lv)?.m || T[lv][0];
    }
    const learned = learn && !opt.preview && !b.level && getCfg().autoOpt?.learn !== false
      ? await learn({ cls, level, modelAt: async lv => (await candidate(lv))?.id, prompt: b.prompt, sensitive: sens, redo: opt.redo }) : null;
    const target = learned?.level || level;
    if (gatewayOnly) await fillMissing(target);
    let lv = target;
    if (learned) why.push(learned.why);
    const longJob = Boolean(b.long) && role !== 'review';
    if (top && (target === 'heavy' || role === 'review' || longJob)) {
      // 有网关组时，用户也可以同意切回 CLI 的固定模型。只有明确指定了它才补查目录。
      if (gatewayOnly && !top.model.startsWith('vpsc/')) list = box.list = (await tiers(tool, b.cwd, routes, opt.catalog)).list;
      const t = topPick('');
      if (t) {
        why.unshift(levelWhy);
        why.push((role === 'review' && target !== 'heavy' ? '审查单' : longJob && target !== 'heavy' ? '长任务' : '重档') + t.why);
        if (sens) why.push('敏感目录，不用免费模型');
        return { ...guess, model: t.model, effort: t.effort, auto: true, level: target, top: true, ...(learned ? { learned } : {}), why: why.join('，') };
      }
    }
    const cascade = opt.cascade && !b.level && !sens && role === 'job' && b.mode === 'write'
      && !['审查', '方案'].includes(cls.split('|')[2]) && getCfg().autoOpt?.cascade !== false && T[target].length;
    if (cascade) {
      lv = LV[Math.max(0, LV.indexOf(target) - 1)];
      why.push(`级联先用${LV_NAME[lv]}档`);
    } else if (!b.level && tool === 'codex' && role === 'job' && VISION_RE.test(String(b.prompt || '')) && T.vision.length && lv !== 'heavy') { lv = 'vision'; why.push('需求里有截图 / 看图'); }
    const m = await candidate(lv);
    if (!m) return { ...guess, model: '', effort: b.effort || '', auto: true, why: levelWhy + '，没取到模型列表，用这家的默认模型' };
    const alt = records.get(lv);
    if (alt) why.push(alt.why);
    const effort = b.effort || fitEff(m, bumpEff(LV_EFF[lv], roleUp));
    why.unshift(levelWhy);
    if (roleUp) why.push('审查强度提高一级');
    if (sens) why.push('敏感目录，不用免费模型');
    return { ...guess, model: m.id, effort, auto: true, level: lv, ...(learned && lv !== 'vision' ? { learned } : {}), ...(cascade ? { cascadeTarget: target } : {}), why: why.join('，') };
  }

  // 模型用不了：同档里换下一个没试过的
  // 按成绩换模型（保守）：首选模型这档近 30 天 ≥5 单、不好的（失败 / 冲突 / 返工 / 预审没过）≥50%，
  // 而后面某个候选样本不够（<5 单，给它机会）或明显好（低 20 个点以上）才换；数据不够就不动。
  async function byRecord(tool, lv, cands) {
    if (!getStats || cands.length < 2) return null;
    const S = await getStats();
    const rec = (m) => S.get(`${tool}|${m.id}|${lv}`) || { n: 0, bad: 0 };
    const r0 = rec(cands[0]);
    if (r0.n < 5 || r0.bad / r0.n < 0.5) return null;
    const p0 = r0.bad / r0.n;
    for (const c of cands.slice(1, 4)) {
      if (!autoFree() && isFree(tool, c.id) && !isFree(tool, cands[0].id)) continue; // 按成绩换也不从付费换成免费
      const r = rec(c);
      if (r.n < 5 || r.bad / r.n <= p0 - 0.2) return { m: c, why: `近 30 天 ${cands[0].id} 在这档 ${r0.n} 单里 ${r0.bad} 单不顺（失败 / 返工 / 预审没过），改用 ${c.id}${r.n ? `（${r.n} 单 ${r.bad} 单不顺）` : '（样本还少，给它试试）'}` };
    }
    return null;
  }
  async function fallback(j, err, sameTier = false) {
    if (!MODEL_ERR.test(String(err || ''))) return null;
    const { T } = await tiers(j.executor, j.cwd, null);
    const lv = (j.pick && j.pick.level) || 'mid';
    const tried = new Set([...(j.tried || []), j.model]);
    const order = [...(T[lv] || []), ...LV.flatMap((x) => T[x])];
    const tier = m => cat(j.executor, m)?.lv;
    const wanted = tier({ id: j.model }) || lv;
    const m = order.find(x => !tried.has(x.id) && (!sameTier || tier(x) === wanted));
    if (!m) return null;
    const want = j.pick && j.pick.top ? TOP_FALLBACK_EFF : j.effort; // 固定单（persistent 这类）换到别的模型用 max
    return { model: m.id, effort: want ? fitEff(m, want) : fitEff(m, LV_EFF[lv] || 'medium') };
  }

  // 付费接口没钱了（如 DeepSeek 余额不足）时换免费模型接着做；敏感目录不换（代码不发给免费服务），返回 null
  // skip(id) → true 的跳过（冷却中的）。FreeLLMAPI 的 auto 自己会在各平台间轮换，排在 OpenCode 自带的 *-free 后面
  // 派单指定了模型的也不换（12-02 试考：指定 DeepSeek 的单被悄悄换成免费模型），同 Codex「指定了账号就不换」
  async function freeAlt(j, skip) {
    if (j.executor !== 'opencode' || resolveSensitive(j.cwd) || j.pick?.auto === false) return null;
    const src = await models(j.executor).catch(() => ({ list: [] }));
    const tried = new Set([...(j.tried || []), j.model]);
    const rank = (m) => (/-free$/.test(m.id) ? 0 : 2) + (/deepseek|qwen|kimi|glm|\/auto:smart$/i.test(m.id) ? 0 : 1);
    const m = ((src && src.list) || []).filter((x) => isFree(j.executor, x.id) && !tried.has(x.id) && !(skip && skip(x.id))).sort((a, b) => rank(a) - rank(b))[0];
    return m ? { model: m.id, effort: '' } : null;
  }

  // 给 Claude / 页面看的档位表
  async function table(tool, cwd, routes, catalog) {
    if (routes === undefined) routes = routesFor(tool, cwd);
    const { T, error, sens, list } = await tiers(tool, cwd, routes, catalog);
    const row = (lv) => (T[lv][0] ? { model: T[lv][0].id, name: T[lv][0].name || T[lv][0].id, effort: fitEff(T[lv][0], LV_EFF[lv]), efforts: T[lv][0].efforts || [], alts: T[lv].slice(1, 4).map((x) => x.id) } : null);
    const t = topOf(tool), tm = t && (namedRoute(t.model, routes) || list.find((x) => x.id === t.model));
    const le = longEffOf(t);
    const top = t ? { model: t.model, name: tm ? tm.name || tm.id : t.model, effort: tm && t.effort ? fitEff(tm, t.effort) : t.effort, missing: !tm, long: tm && le && (tm.efforts || []).includes(le) ? le : '' } : null;
    return { light: row('light'), mid: row('mid'), heavy: row('heavy'), vision: row('vision'), top, sensitive: sens, error };
  }

  return { pick, fallback, freeAlt, isFree, autoFree, freeProviders, table, tiers, routesFor, isSensitive, resolveSensitive, sensitiveList, LV, LV_NAME, SENSITIVE_DEF };
};
module.exports.normPathForSensitive = normPathForSensitive;
module.exports.matchSensitiveRule = matchSensitiveRule;
module.exports.isFreeModel = isFreeModel;
module.exports.MODEL_ERR = MODEL_ERR;
module.exports.AGY_EFFORT = AGY_EFFORT;
module.exports.agyModels = agyModels;
module.exports.parseModels = parseModels;
module.exports.classifyModel = classifyModel;
module.exports.summarizeModels = summarizeModels;
module.exports.sanitizeModelCaps = sanitizeModelCaps;
module.exports.expandModels = expandModels;
module.exports.EFF = EFF;
module.exports.TIERS = TIERS;
