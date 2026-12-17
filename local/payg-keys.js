'use strict';
// 回环「按量 API / 自带 Key」（N3 C 单 · 借鉴书 O2）：没有订阅、只有一个 DeepSeek / Kimi / 智谱 / 自定义 OpenAI 兼容 Key 的人，
// 在 AI 账号页直接填 Key，派单走本机节点的按量 API 转发（remote/gateway.js）+ OpenCode 的 vpsc/<家>/<模型>。
// 存法沿用转发那一套，不另起炉灶：
//   - Key 单独一个私有文件 <节点目录>/gateway/key-<家>.key（platform.privateWrite，只本人可读；转发子进程用 readGatewaySecret 读）；
//   - gateway.json 只写 keyFile 文件名、地址、模型和分组（parseConfig 的格式，见 docs/gateway-example-3.json）；
//   - 页面只拿到「有没有」和尾号四位（同 local/voice-cloud.js）；Key 不进返回值、报错、日志；
//   - 连通测试用转发同一个探测（remote/gateway.js probe：GET {地址}/models，只看状态码，不读回包）。
// 只动自己管的几家（loopKey: true），用户手写在 gateway.json 里的其他上游、分组、套餐原样保留。
const fs = require('fs');
const path = require('path');
const { cleanBase } = require('./voice-cloud.js');

// 地址、模型出处：docs/acceptance/gateway-3-delivery.md 第 43–45 行（DeepSeek 首次调用 / 模型与价格、Kimi 快速开始、智谱模型页）。
// 智谱这里是按量的通用地址 /api/paas/v4（官方 OpenAI 兼容说明 https://docs.bigmodel.cn/cn/guide/develop/openai/introduction），不是 Coding 套餐的 /api/coding/paas/v4。价目（元 / 百万 token）抄 docs/gateway-example-3.json，只用来在用量页估钱。
const PRESETS = {
  deepseek: { name: 'DeepSeek', baseURL: 'https://api.deepseek.com', light: 'deepseek-flash', mid: 'deepseek-flash', heavy: 'deepseek-v4-pro',
    doc: 'https://api-docs.deepseek.com/',
    prices: { 'deepseek-flash': { input: 1, cacheRead: 0.02, output: 4 }, 'deepseek-v4-pro': { input: 4.5, cacheRead: 0.15, output: 13.5 } } },
  kimi: { name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', light: 'kimi-k3.1-pro', mid: 'kimi-k3.1-pro', heavy: 'kimi-k3.1-pro',
    doc: 'https://platform.kimi.com/docs/get-api-key',
    prices: { 'kimi-k3.1-pro': { input: 13, cacheRead: 1.3, cacheWrite: 13, output: 68 } } },
  zhipu: { name: '智谱 GLM', baseURL: 'https://open.bigmodel.cn/api/paas/v4', light: 'glm-5.3-flash', mid: 'glm-5.4', heavy: 'glm-5.4',
    doc: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction' },
  custom: { name: '自定义（OpenAI 兼容）' },
};
const IDS = Object.keys(PRESETS);
const LEVELS = ['light', 'mid', 'heavy'];
// 转发读 Key 时不收空白、引号和括号（remote/gateway.js providerCredential），这里先挡住，免得存进去才发现用不了
const KEY_RE = /^[\x21-\x7e]{16,400}$/;
const KEY_BAD = /[{}"\[\]]/;
const MODEL_RE = /^[\w.:=-][\w./:=-]{0,99}$/;
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function cleanKey(v) {
  const k = String(v ?? '').trim();
  if (!k) throw bad('请填 API Key');
  if (!KEY_RE.test(k) || KEY_BAD.test(k)) throw bad('Key 格式不对：要 16 位以上，只含英文字母、数字和符号，不要带空格或引号');
  return k;
}
function cleanModel(v) {
  const s = String(v ?? '').trim();
  if (!MODEL_RE.test(s)) throw bad('模型名不对：只填服务商文档里的模型 ID，例如 gpt-4o-mini');
  return s;
}
function cleanName(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim();
  return [...s].slice(0, 20).join('');
}
// 校验表单（不碰磁盘）：返回要写进配置的上游条目（不含 Key）和整理好的 Key
function validate(b) {
  const id = b && b.provider;
  if (!IDS.includes(id)) throw bad('不认识的服务商');
  const key = cleanKey(b.key);
  if (id !== 'custom') {
    const p = PRESETS[id];
    return { key, entry: { id, kind: 'openai', baseURL: p.baseURL, models: [...new Set(LEVELS.map(l => p[l]))], loopKey: true, levels: { light: p.light, mid: p.mid, heavy: p.heavy },
      ...(p.prices && { prices: p.prices }) } };
  }
  let baseURL;
  try { baseURL = cleanBase(b.baseURL); } catch (e) { throw bad(e.message === '接口地址要用 https://' ? '接口地址要用 https://（本机自建服务可以用 http://127.0.0.1）' : e.message); }
  const model = cleanModel(b.model);
  const label = cleanName(b.name);
  return { key, entry: { id, kind: 'openai', baseURL, models: [model], loopKey: true, levels: { light: model, mid: model, heavy: model }, ...(label && { label }) } };
}

// 测试结果翻成大白话。status 来自 probe：502 = 连不上（含超时）
function verdict(status) {
  if (status >= 200 && status < 300) return { ok: true, code: 'ok', text: '连通了，Key 可用' };
  if (status === 401 || status === 403) return { ok: false, code: 'auth', text: 'Key 不对或还没开通（服务商回 ' + status + '）' };
  if (status === 402) return { ok: false, code: 'balance', text: '余额不足，先去服务商那里充值' };
  if (status === 404 || status === 405) return { ok: true, code: 'nolist', text: '地址通了；这家不支持列模型，Key 要派单时才能确认' };
  if (status === 429) return { ok: true, code: 'rate', text: '地址通了，服务商说请求太多，稍后再测' };
  if (status === 502 || !status) return { ok: false, code: 'unreachable', text: '连不上服务商：检查网络或接口地址' };
  return { ok: false, code: 'http', text: '服务商回了 HTTP ' + status + '，稍后再测' };
}

function paygKeys(dir, { platform = require('../remote/platform/index.js'), probe = require('../remote/gateway.js').probe,
  privateText = require('../remote/gateway.js').privateText } = {}) {
  const gdir = platform.nodeGatewayDir(dir), file = path.join(gdir, 'gateway.json');
  const keyName = id => 'key-' + id + '.key';
  const keyPath = id => path.join(gdir, keyName(id));
  const tests = new Map(); // 家 → 上次测试结果（只在这个进程里，不落盘）
  let busy = false;

  function readRaw() {
    if (!fs.existsSync(file)) return null;
    let raw;
    try { raw = JSON.parse(privateText(file, 20 << 20)); } catch { throw Object.assign(new Error('按量 API 的配置文件读不了：请到「设置 → 高级 → 按量 API」检查，或删掉节点目录里的 gateway\\gateway.json 再填'), { status: 500 }); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Object.assign(new Error('按量 API 的配置文件格式不对'), { status: 500 });
    return raw;
  }
  function readKey(id) {
    try { return String(platform.readGatewaySecret ? platform.readGatewaySecret(keyPath(id)) : platform.privateRead(keyPath(id))).trim(); }
    catch { return ''; }
  }
  // 分组只重排自己管的几家：先去掉它们的旧引用，再按 DeepSeek、智谱、Kimi、自定义的顺序接在用户手写的后面
  function regroup(raw) {
    raw.groups = raw.groups && typeof raw.groups === 'object' && !Array.isArray(raw.groups) ? raw.groups : {};
    // 刚删掉的那家也要清引用，所以按「这几个编号、且不是用户手写的」认，不按现存条目认
    const hand = new Set(raw.providers.filter(p => p && !p.loopKey).map(p => p.id));
    const mine = new Set(IDS.filter(id => !hand.has(id)));
    const order = ['deepseek', 'zhipu', 'kimi', 'custom'];
    const ours = raw.providers.filter(p => p && p.loopKey).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    for (const lv of LEVELS) {
      const kept = (Array.isArray(raw.groups[lv]) ? raw.groups[lv] : []).filter(r => typeof r === 'string' && !mine.has(r.split('/')[0]));
      raw.groups[lv] = [...kept, ...ours.map(p => p.id + '/' + ((p.levels && p.levels[lv]) || p.models[0]))];
    }
  }
  function save(raw) {
    platform.privateDir(gdir);
    regroup(raw);
    const onlyOurs = !raw.providers.length && Object.keys(raw).every(k => ['providers', 'groups'].includes(k));
    if (onlyOurs) { fs.rmSync(file, { force: true }); return; } // 一家都没了：删掉配置，转发回到「没配置」，不报错
    platform.privateWrite(file, JSON.stringify(raw, null, 2) + '\n');
  }

  function view() {
    let raw = null, readErr = '';
    try { raw = readRaw(); } catch (e) { readErr = e.message; }
    const list = Array.isArray(raw?.providers) ? raw.providers : [];
    const providers = IDS.map(id => {
      const p = list.find(x => x && x.id === id && x.loopKey);
      const k = p ? readKey(id) : '';
      const other = !p && list.some(x => x && x.id === id); // 用户手写的同名上游：不归这里管
      return { id, name: (p && p.label) || PRESETS[id].name, preset: PRESETS[id].name, doc: PRESETS[id].doc || '', hasKey: Boolean(k), tail: k ? k.slice(-4) : '',
        ...(p && !k && { keyErr: '读不了 Key 文件，请重新填一次' }), ...(other && { handWritten: true }),
        ...(p && id === 'custom' && { baseURL: p.baseURL, model: p.models[0] }), ...(tests.has(id) && { test: tests.get(id) }) };
    });
    // 派单下拉用的模型：vpsc/<家>/<模型>，转发里各家都放进了三档分组
    const models = [], names = {};
    for (const p of list.filter(x => x && x.loopKey && Array.isArray(x.models))) {
      if (!providers.find(v => v.id === p.id)?.hasKey) continue;
      const nm = p.label || PRESETS[p.id]?.name || p.id;
      for (const lv of LEVELS) {
        const m = (p.levels && p.levels[lv]) || p.models[0], id = 'vpsc/' + p.id + '/' + m;
        if (models.includes(id)) continue;
        models.push(id); names[id] = `${nm} · ${m}`;
      }
    }
    return { providers, models, names, ...(readErr && { readErr }) };
  }

  async function test(id, key, baseURL) {
    let status;
    try { status = (await probe({ kind: 'openai', baseURL, secret: key })).status; } catch { status = 502; }
    const r = { ...verdict(status), at: Date.now() };
    tests.set(id, r);
    return r;
  }

  async function action(b) {
    const op = b && b.action;
    if (op === 'payg-keys') return view();
    if (busy) throw bad('上一步还在处理，等一两秒再点');
    busy = true;
    try {
      if (op === 'payg-key-save') {
        const { key, entry } = validate(b);
        // 先测：Key 明确不对（401 / 403）就不存，免得存进去派单才报错；连不上、不支持列模型的照存，卡片上写明
        const t = await test(entry.id, key, entry.baseURL);
        if (t.code === 'auth') { const e = bad(t.text + '，没有保存。请到服务商后台复制完整的 Key 再填'); e.test = t; throw e; }
        const raw = readRaw() || { providers: [], groups: {} };
        if (!Array.isArray(raw.providers)) raw.providers = [];
        if (raw.providers.some(p => p && p.id === entry.id && !p.loopKey)) throw bad(`按量 API 的配置里已经有手写的「${entry.id}」，请先在那边删掉再填`);
        platform.privateDir(gdir);
        platform.privateWrite(keyPath(entry.id), key);
        raw.providers = [...raw.providers.filter(p => !(p && p.id === entry.id)), { ...entry, keyFile: keyName(entry.id) }];
        save(raw);
        return { ...view(), saved: entry.id, test: t };
      }
      if (op === 'payg-key-test') {
        if (!IDS.includes(b.provider)) throw bad('不认识的服务商');
        const raw = readRaw(), p = raw?.providers?.find?.(x => x && x.id === b.provider && x.loopKey);
        const k = p && readKey(b.provider);
        if (!k) throw bad('这一家还没填 Key');
        const t = await test(b.provider, k, p.baseURL);
        return { ...view(), test: t };
      }
      if (op === 'payg-key-remove') {
        if (!IDS.includes(b.provider)) throw bad('不认识的服务商');
        const raw = readRaw();
        if (raw && Array.isArray(raw.providers)) {
          raw.providers = raw.providers.filter(p => !(p && p.id === b.provider && p.loopKey));
          save(raw);
        }
        fs.rmSync(keyPath(b.provider), { force: true });
        tests.delete(b.provider);
        return view();
      }
      throw bad('未知操作');
    } finally { busy = false; }
  }
  return { action, view, ops: ['payg-keys', 'payg-key-save', 'payg-key-test', 'payg-key-remove'] };
}

module.exports = { paygKeys, validate, verdict, PRESETS };
