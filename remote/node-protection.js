'use strict';
const fs = require('fs');
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const { createHash } = require('crypto');
const proto = require('./node-proto.js');
const { classify, DEACTIVATED_RE, ACCT_QUOTA } = require('./flow-classify.js');
const makePicker = require('./flow-model.js');
const { recovery } = require('./flow-recovery.js');
const { privateOutput, sanitizeError } = require('./flow-private-output.js');

const systemClock = { now: Date.now, awake: () => Number(process.hrtime.bigint() / 1000000n), set: setTimeout, clear: clearTimeout };
const usageFile = (dir, id) => path.join(dir, 'run-' + createHash('sha256').update(id).digest('hex') + '.json');
function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw Error('节点跑单保护记录无法读取'); }
}
function store(file, value) {
  if (!writeJson(file, value)) throw Error('节点跑单保护记录无法保存');
}
// 硬停时控制面可能离线。只保存已经过输出检查的终态回执，重新领单也需核对签名字段及项目。
const stoppedFile = (dir, id) => usageFile(dir, id) + '.stopped';
function rememberResult(dir, spec, project, result) {
  store(stoppedFile(dir, spec.id), { hash: proto.specHash(spec), root: project.path, result });
}
function rememberStop(dir, spec, project, result) {
  if (result.status === 'failed' && (result.failure?.kind === 'budget' ||
      result.failure?.kind === 'infra' && /^连续 \d+ 分钟没有输出/.test(result.error))) {
    rememberResult(dir, spec, project, result);
  }
}
function stoppedResult(dir, spec, project) {
  const saved = load(stoppedFile(dir, spec.id), null);
  if (!saved || saved.hash !== proto.specHash(spec) || saved.root !== project.path) return;
  const r = proto.checkResult(saved.result);
  if (r.id !== spec.id || r.attempt > spec.attempt) throw Error('节点终态回执无效');
  return { ...r, attempt: spec.attempt, ...(spec.gateway && { gatewayUsageAttempt: r.attempt }) };
}
function acknowledged(dir, id) {
  for (const file of [usageFile(dir, id), stoppedFile(dir, id)]) fs.rmSync(file, { force: true });
}
// 每次领取同一 id 都从本机检查点续算。分诊新 id 由控制面传上一单的终值。
// 只在执行阶段走钟。令牌在解析 usage 的当下同步落盘；空闲也按秒保存已用时间。
function meter(dir, spec, clock, emit, state, parent) {
  const file = usageFile(dir, spec.id), b = spec.budget;
  const saved = load(file, b.base || { ms: 0, tokens: 0, warned: false });
  if (!saved || ![saved.ms, saved.tokens].every(n => Number.isSafeInteger(n) && n >= 0) || typeof saved.warned !== 'boolean')
    throw Error('节点跑单保护记录无效');
  const usage = { ms: saved.ms, tokens: saved.tokens, warned: saved.warned };
  if (saved.tok) {
    const tok = saved.tok;
    if (!Object.entries(tok).every(([k, n]) => ['in','out','cached'].includes(k) && Number.isSafeInteger(n) && n >= 0) ||
        (tok.in || 0) + (tok.out || 0) > saved.tokens) throw Error('节点跑单保护记录无效');
    state.tok = { ...tok };
  }
  const tokenCount = () => (state.tok?.in || 0) + (state.tok?.out || 0);
  const prior = saved.tokens - tokenCount();
  const ctrl = new AbortController(), cancel = () => ctrl.abort();
  const awake = clock.awake || clock.now;
  let at = awake(), outputAt, reason, timer;
  parent?.addEventListener('abort', cancel, { once: true });
  if (parent?.aborted) cancel();
  function checkpoint() {
    try { store(file, { ...usage, tok: state.tok }); } catch { reason = '节点跑单保护记录无法保存'; }
  }
  function tick() {
    clock.clear(timer);
    if (at === undefined) return;
    if (reason) {
      // 终止信号发出后，管道中还可能有尚未解析的 usage。
      if (usage.tokens !== prior + tokenCount()) {
        usage.tokens = prior + tokenCount();
        checkpoint();
      }
      return;
    }
    const now = awake();
    usage.ms += Math.max(0, now - at); at = now;
    usage.tokens = prior + tokenCount();
    const idle = spec.timeouts.idleMs;
    if (usage.ms >= b.hardMs || b.tok && usage.tokens >= b.tok) reason = '到预算';
    else if (idle && outputAt !== undefined && now - outputAt >= idle)
      reason = '连续 ' + Math.round(idle / 60000) + ' 分钟没有输出，按卡住超时结束';
    else if (!usage.warned && usage.ms >= b.warnMs) {
      usage.warned = true; emit({ kind: 'budget', usedMs: usage.ms });
    }
    checkpoint();
    if (reason) { cancel(); return; }
    const wait = Math.min(1000, b.hardMs - usage.ms, usage.warned ? Infinity : b.warnMs - usage.ms,
      idle && outputAt !== undefined ? idle - (now - outputAt) : Infinity);
    timer = clock.set(tick, wait);
  }
  function resume() { if (at === undefined) at = awake(); tick(); }
  function pause() { tick(); clock.clear(timer); at = undefined; }
  function close() { pause(); parent?.removeEventListener('abort', cancel); }
  async function run(execute) {
    outputAt = awake();
    try {
      resume();
      if (!ctrl.signal.aborted) await execute(ctrl.signal, () => { outputAt = awake(); }, tick);
    } finally {
      tick(); outputAt = undefined;
      if (reason) throw Error(reason);
      if (parent?.aborted) throw Error('已取消');
    }
  }
  tick();
  return { run, usage, pause, resume, close, signal: ctrl.signal, get reason() { return reason; } };
}
const safeModel = id => typeof id === 'string' && /^[\w./:=-]{1,200}$/.test(id) && !id.startsWith('vpsc/') && !privateOutput(id);
const texts = { auth: '执行者登录过期', pay: '余额不足，没有可用的备用模型', free_limit: '免费额度用完，没有可用的备用模型',
  codex_quota: 'Codex 额度用完，没有可换的已登录账号', agy_quota: '反重力额度用完，没有可换的已登录账号', infra: '网络或执行超时', executor: '执行者失败', budget: '到预算' };

function failureMessage(kind, text, summary) {
  const limitSuffix = typeof text === 'string' && text.endsWith('（已换 4 次）') ? '（已换 4 次）' : '';
  if (kind === 'executor' && typeof summary === 'string' && summary.trim() && summary.length <= 200) {
    const clean = sanitizeError(summary);
    if (clean) return clean + limitSuffix;
  }
  if (typeof text === 'string' && (Object.values(texts).some(s => text === s || text === s + '（已换 4 次）') ||
    /^(?:连续 \d+ 分钟没有输出，按卡住超时结束|原定模型不可用，没有可用的同档备用模型(?:（已换 4 次）)?)$/.test(text))) return text;
  return texts[kind] || texts.executor;
}
function nodeRecovery({ spec, dir, cwd, state, models, modelCaps, slots, emit, now, errorSummary = false, redact }) {
  const file = path.join(dir, 'node-cooldown.json');
  const table = () => load(file, {});
  const cooling = key => { const row = table()[key]; return row?.until > now() && row; };
  const coolSet = (key, until, why) => {
    const rows = Object.fromEntries(Object.entries(table()).filter(([, row]) => row.until > now()));
    rows[key] = { until, why }; store(file, rows);
  };
  const catalog = makePicker.expandModels(models, modelCaps);
  const picker = makePicker({ getCfg: () => ({ autoModel: { sensitive: spec.switching.sensitive ? [cwd] : [] } }),
    models: async () => ({ list: catalog.filter(m => safeModel(m.id) && !cooling('model:' + m.id)) }) });
  const options = spec.switching;
  state.cwd = cwd;
  state.pick = { auto: options.model, level: options.level };
  Object.assign(state, { model: spec.model, account: spec.account, effort: spec.effort, mode: spec.mode, useAcc: spec.accountSlot });
  let limitReached = false;
  const local = recovery({ picker, node: true, picking: true, accOf: j => j.useAcc || 'default',
    pickOn: () => options.account,
    chooseAccount: async j => {
      const slot = slots().find(s => !j.accTried.includes(s) && !cooling(j.executor + ':' + s));
      if (slot) j.useAcc = slot;
      return { slot };
    },
    cooling, coolSet, now, log: (_, text) => { if (!privateOutput(text)) emit({ kind: 'log', text }); },
    noteUnclassified: (_, err, hops) => { limitReached = hops >= 4; },
    resumePrompt: (j, cont) => j.roundPrompt + (j.mode === 'write' ? cont : '') });
  function failed(err) {
    let kind = classify(err, { executor: spec.executor, free: picker.isFree(spec.executor, state.model) }) || 'executor';
    if (/到预算|网关.*预算已用完/.test(err)) kind = 'budget';
    if (spec.gateway && kind !== 'budget' && kind !== 'infra') kind = 'executor';
    const failure = { kind };
    if (kind === 'codex_quota' || kind === 'agy_quota' || kind === 'free_limit' || kind === 'pay') {
      const acct = ACCT_QUOTA[kind]; // 按账号算额度的（Codex / 反重力）：键是 执行者:账号
      const deactivated = kind === 'codex_quota' && DEACTIVATED_RE.test(err);
      if (deactivated) failure.deactivated = true;
      const key = acct ? acct + ':' + (state.useAcc || 'default') : 'model:' + (state.model || 'default');
      const candidates = acct ? slots().map(s => acct + ':' + s) : models.filter(safeModel).map(s => 'model:' + s);
      const rows = table();
      const times = [key, ...candidates].map(k => rows[k]?.until).filter(t => t > now());
      if (times.length) failure.until = Math.min(...times);
    }
    const isModelErr = makePicker.MODEL_ERR.test(err);
    const isIdleTimeout = /^连续 \d+ 分钟没有输出，按卡住超时结束$/.test(err);
    if (errorSummary && kind === 'executor' && !isModelErr && !isIdleTimeout) {
      const summary = sanitizeError(err, redact);
      if (summary && !privateOutput(summary)) failure.summary = summary;
    }
    const error = (isModelErr ? '原定模型不可用，没有可用的同档备用模型' :
      isIdleTimeout ? err : texts[kind]) + (limitReached ? '（已换 4 次）' : '');
    return { error, failure };
  }
  async function beforeStart(j) {
    if (Object.values(ACCT_QUOTA).includes(j.executor) && options.account && cooling(j.executor + ':' + (j.useAcc || 'default'))) {
      const slot = slots().find(s => !cooling(j.executor + ':' + s));
      if (slot) j.useAcc = slot;
    }
    await local.beforeStart(j);
  }
  return { beforeStart, runSafe: local.runSafe, failed };
}
module.exports = { rememberResult, meter, nodeRecovery, systemClock, usageFile, safeModel, failureMessage, rememberStop, stoppedResult, acknowledged };
