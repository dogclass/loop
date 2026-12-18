'use strict';
// 重考只在派单端协调。一批串行派单，下一张必须等上一张结算和止损检查结束。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { bj, TZ } = require('./time.js');
const { monthKey } = require('./flow-month.js');
const { readJson, writeJson } = require('./jsonfile.js');
const platform = require('./platform/index.js');
const room = require('./exam-room.js');
const budget = require('./exam-budget.js');
const { advice, target, validModel } = require('./exam-advice.js');

const DEFAULTS = { on: false, weekday: 0, time: '03:00' };
const DAY = 864e5, CHECK = 30000;
const smokeTrio = list => list.length === 3 && new Set(list.map(q => q.level)).size === 3;
const reasonOf = e => e?.name === 'AbortError' ? '已关闭重考' : String(e?.message || '重考异常').slice(0, 240);
function settings(input = {}) {
  const { on, weekday, time } = input;
  if (typeof on !== 'boolean' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6 ||
      typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('重考日期或时间不对');
  return { on, weekday, time };
}
function lastWeekly({ weekday, time }, now) {
  const [h, m] = time.split(':').map(Number);
  const today = bj(now);
  const at = today.setUTCHours(h, m, 0, 0) - TZ - (today.getUTCDay() - weekday + 7) % 7 * DAY;
  return at <= now ? at : at - 7 * DAY;
}
function indexOf(catalog, book) {
  const index = {};
  for (const { executor, models } of catalog) for (const id of models) index['model/' + executor + '/' + id] = [];
  for (const [id, row] of Object.entries(book.prices)) index['price/' + id] = [row[0], row[1], row[2] ?? row[0]];
  for (const [id, row] of Object.entries(book.gateway || {})) index['gateway/' + id] = row;
  return index;
}
function changes(before, next) {
  if (!before) return '';
  for (const [k, row] of Object.entries(next)) {
    if (!Object.hasOwn(before, k)) return '发现新模型';
    if (row.some((v, i) => v < before[k][i])) return '模型降价';
  }
  return '';
}
function quotaReason(r) {
  if (!r?.slot || !r.fit) return r?.reason || '没有额度合适的账号（未满足 fit）';
  if (!Number.isFinite(r.week)) return '查不到周剩余额度';
  if (r.week < 40) return '周剩余 ' + r.week + '%，不足 40%';
  return '';
}
// 只记录明确的路由标识，不保存地址、凭据或整份网关元数据。
function observations(j) {
  const providers = Object.entries(j.gateway?.providers || {}).filter(([, p]) => p?.requests > 0);
  const configured = /^vpsc\/(?!group\/)([\w.-]+)\//.exec(j.model)?.[1];
  const route = j.gateway?.route || j.route || j.gateway?.provider ||
    (providers.length === 1 ? providers[0][0] : !providers.length && !j.gateway?.switches && configured);
  const fields = {};
  if (typeof route === 'string' && /^[\w.-][\w./-]{0,79}$/.test(route)) fields.route = route;
  if (typeof j.effort === 'string' && /^[\w-]{1,32}$/.test(j.effort)) fields.effort = j.effort;
  return fields;
}
function append(file, row) {
  const fd = platform.privateAppendFd(file);
  try {
    const size = fs.fstatSync(fd).size, last = Buffer.alloc(1);
    if (size) {
      const read = platform.openNoFollow(file, fs.constants.O_RDONLY);
      try {
        if (fs.readSync(read, last, 0, 1, size - 1) !== 1) throw Error('成绩日志尾部读取失败');
      } finally { fs.closeSync(read); }
    }
    // 进程崩溃留下半行时，新成绩必须仍是一条独立的记录。
    fs.appendFileSync(fd, (size && last[0] !== 10 ? '\n' : '') + JSON.stringify(row) + '\n');
  } finally { fs.closeSync(fd); }
}
function exam(opts) {
  const { CONF_DIR, getCfg, saveCfg, dispatch, cancel, quota, now = Date.now, delay = pause } = opts;
  const dir = path.join(CONF_DIR, 'exam'), statePath = path.join(dir, 'state.json');
  const repo = path.resolve(opts.repo || process.env.VPSC_EXAM_REPO || path.join(__dirname, '..'));
  const advise = advice({ dir, getCfg, saveCfg, now });
  const state = readJson(statePath, {}) || {};
  const readRates = opts.rates || (() => budget.rates(CONF_DIR, opts.gatewayDir));
  const canGrade = opts.canGrade || room.canGrade;
  const policy = () => settings({ ...DEFAULTS, ...getCfg().exam });
  let active, checking, recovering;
  function save() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!writeJson(statePath, state)) throw Error('重考记录保存失败');
  }
  const runDir = id => path.join(dir, 'runs', id);
  const removeRun = id => fs.promises.rm(runDir(id), { recursive: true, force: true, maxRetries: 3 });
  async function interrupted() {
    // 服务重启后先收回临时项目和考场。没有接续止损监视器的旧单永不重派。
    const last = state.pending;
    if (!last) return;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(last.id)) throw Error('上次重考批号无效');
    const paid = await opts.recover?.(last.id);
    // 上次取样之后可能还报过 token。Flow 在服务启动时会把中断单标为失败，不会再走正常结算。
    if (paid?.length) {
      const book = readRates();
      state.charges ||= {};
      for (const j of paid) {
        const saved = state.charges[j.id];
        if (saved?.settled) continue;
        const rate = budget.price(book, j.executor, j.model);
        const meter = await bill(j.id, book).catch(() => null);
        const earlier = meter?.earlier || 0;
        const previous = saved?.total ?? saved?.cost ?? 0;
        const cost = Math.max(budget.estimate(j, rate, book.exchange) || 0, earlier + (meter?.activeCost || 0), previous);
        last.spent += cost - previous;
        if (cost) state.charges[j.id] = { cost: cost - earlier, month: monthKey(j.endedAt || now()), settled: true };
      }
    }
    await removeRun(last.id);
    state.last = { ...last, ended: now(), reason: '服务重启，上一批重考已中断' };
    delete state.last.progress;
    delete state.pending;
    save();
  }
  const recover = () => recovering ||= interrupted().finally(() => { recovering = null; });
  async function questions(report, signal) {
    const select = q => report.mode !== 'smoke' || q.smoke === true;
    if (opts.questions) return (await opts.questions(report, signal)).filter(select);
    if (readJson(path.join(repo, 'package.json'))?.name !== 'vps-console') throw Error('未找到 vps-console 考卷仓库，请检查 VPSC_EXAM_REPO');
    const shipped = path.join(__dirname, '../tools/exam');
    const source = fs.existsSync(path.join(shipped, 'questions.json')) ? shipped : path.join(repo, 'tools', 'exam');
    const list = room.questions(source, select), accepted = [];
    if (report.mode === 'smoke' && !smokeTrio(list)) throw Error('快筛须轻、中、重各标记一题');
    const cache = path.join(dir, 'screen');
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    for (const q of list) {
      signal.throwIfAborted();
      try { accepted.push(await room.screen(repo, q, { cache, signal, progress: note => { report.progress = note; } })); }
      catch (e) { signal.throwIfAborted(); report.skipped[q.commit] = reasonOf(e); }
    }
    if (report.mode === 'full' && (accepted.length < 8 || new Set(accepted.map(q => q.level)).size < 3))
      report.reason = '改前改后各三遍验证通过的考题须至少 8 道并覆盖三档';
    return accepted;
  }
  async function catalog() {
    const rows = await opts.catalog();
    return rows.map(r => ({ executor: r.executor, paid: r.paid === true, defaults: r.defaults || {},
      models: [...new Set(r.models.filter(validModel))] })).filter(r => r.models.length);
  }
  async function view() {
    const cfg = policy(), list = state.catalog || [];
    const last = active?.report || state.last;
    return { ...cfg, running: Boolean(active), last: last && structuredClone(last),
      unavailable: process.platform === 'win32' ? room.CANNOT_GRADE : '',
      ...(!active && cfg.on ? await advise.review(list) : { advice: null, alerts: [] }), rollback: advise.rollback() };
  }
  async function bill(active, book) {
    const month = monthKey(now());
    state.charges ||= {};
    for (const [id, row] of Object.entries(state.charges)) if (row.month !== month) delete state.charges[id];
    const args = { dir: CONF_DIR, gw: opts.gatewayDir, book, charges: state.charges, now: now(), active,
      readUsage: opts.readUsage, freeProviders: getCfg().autoModel?.freeProviders };
    return (opts.monthly || budget.monthly)(args);
  }

  // 一次检查把运行中的估价同已记下的最高值合并。无论验收成功与否，已发生的按量费用都不撤销。
  async function watch(j, entry, rate, report, signal) {
    let last = now(), paid = 0, stopped = '', limit = '', cancelledAt;
    const ended = () => j.endedAt != null || ['failed', 'done', 'rejected', 'conflict'].includes(j.status);
    const check = async final => {
      if (!rate) return;
      const book = readRates();
      let meter;
      try { meter = await bill(j.id, book); }
      catch { stopped ||= '无法核对按量花费，停止重考'; }
      const current = budget.price(book, entry.executor, entry.model);
      if (!current) stopped ||= '运行期间价目缺失，停止重考';
      const cost = budget.estimate(j, current || rate, book.exchange);
      const earlier = meter?.earlier || 0;
      const high = Math.max(paid, cost || 0, earlier + (meter?.activeCost || 0));
      report.spent += high - paid;
      paid = high;
      if (paid > 0) {
        state.charges[j.id] = { cost: paid - earlier, month: monthKey(now()), settled: final, ...(earlier && { total: paid }) };
        save();
      }
      if (meter) report.month = meter.total + paid - earlier;
      limit ||= budget.limit(report.spent, report.month);
      if (meter?.unknown) stopped ||= '本月有未计价的按量请求，停止重考';
      if (cost === null && !paid && (final || j.status === 'running')) stopped ||= '执行者未报用量，停止重考';
    };
    for (;;) {
      const final = ended();
      if (j.status === 'awaiting-start') report.progress = entry.name + '，请在本机窗口允许开跑';
      else report.progress = entry.name;
      if (final || now() - last >= CHECK) {
        try { await check(final); } catch { stopped ||= '无法核对按量花费，停止重考'; }
        last = now();
        // 读取月账期间可能刚好交卷或被取消，不能按读取前的状态取消或判分。
        if (!final && ended()) continue;
      }
      if (signal.aborted) stopped ||= '已关闭重考';
      if (j.cancelled || j.cancelRequested || j.status === 'cancelled') stopped ||= '重考单已取消';
      if (j.model !== entry.model) stopped ||= '模型已变更，停止重考';
      if ((stopped || limit) && !final && cancelledAt == null) {
        cancelledAt = now();
        if (!j.cancelRequested && !j.cancelled && j.status !== 'cancelled') await cancel(j);
      }
      if (final || cancelledAt != null && now() - cancelledAt > 60000) break;
      await delay(500);
    }
    // 最后一次核价才达上限，已经完成的答卷仍可判。主动取消的单即使迟到交卷也丢弃。
    return { cost: rate ? paid : null, reason: limit || stopped, gradeable: !stopped && cancelledAt == null,
      monthFull: Boolean(limit && !budget.limit(report.spent, 0)) };
  }

  async function runOne(q, entry, batchDir, report, signal) {
    const { executor, model, paid } = entry;
    let rate, account, amount;
    if (paid) {
      const book = readRates();
      rate = budget.price(book, executor, model);
      if (!rate) { report.skipped[executor + '/' + model] = '找不到按量价目'; return; }
      const meter = await bill(undefined, book);
      report.month = meter.total;
      const stop = budget.limit(report.spent, meter.total);
      if (stop || meter.unknown) {
        report.skipped[executor] = stop || '本月有未计价的按量请求';
        return;
      }
      amount = Math.min(budget.BATCH - report.spent, budget.MONTH - meter.total);
    } else {
      let r;
      try { r = await quota({ executor, model, level: q.level }); }
      catch { r = { reason: '查询订阅额度失败' }; }
      const skip = quotaReason(r);
      if (skip) { report.skipped[executor] = skip; return; }
      account = r.slot;
    }
    signal.throwIfAborted();
    const arena = await (opts.makeRoom || room.makeRoom)({ repo, batch: batchDir, question: q, executor });
    let j;
    try {
      signal.throwIfAborted();
      const start = now();
      try {
        j = await dispatch({ arena, executor, model, account, amount, level: q.level, prompt: q.prompt,
          verify: room.VERIFY, batch: report.id, signal });
      } catch (e) {
        if (!e.examSkip) throw e;
        report.skipped[executor] = e.examSkip;
        return;
      }
      report.dispatched++;
      const { cost, reason, gradeable, monthFull } = await watch(j, entry, rate, report, signal);
      if (monthFull) report.skipped[executor] = reason;
      else if (reason) report.reason = reason;
      if (!gradeable) return;
      if (j.examSkip) { report.skipped[executor] = j.examSkip; return; }
      if (j.status !== 'done') {
        report.skipped[entry.name] = '派单未完成，不判分';
        return;
      }
      signal.throwIfAborted();
      let score;
      try {
        const patch = await opts.patch(j);
        score = await (opts.grade || room.grade)(arena, q, patch);
      } catch (e) {
        report.skipped[entry.name] = '无法判分：' + reasonOf(e);
        return;
      }
      signal.throwIfAborted();
      append(path.join(dir, 'results.jsonl'), { t: now(), batch: report.id, job: j.id, executor, model,
        commit: q.commit, level: q.level, key: q.key, ...score, ...observations(j), cost,
        ms: Math.max(0, (j.endedAt || now()) - (j.startedAt || start)) });
      report.graded++;
    } finally {
      try { if (j) await opts.cleanup?.(j); } finally { await arena.dispose(); }
    }
  }
  async function run(report, signal, preloaded) {
    if (!await canGrade()) { report.reason = room.CANNOT_GRADE; return; }
    const list = await questions(report, signal);
    report.questions = list.length;
    if (report.mode === 'smoke' && !smokeTrio(list))
      report.reason = '快筛须轻、中、重各一题通过改前改后各三遍验证';
    if (report.reason || !list.length) { report.reason ||= '没有通过改前改后各三遍验证的考题'; return; }
    const entries = preloaded || await catalog();
    state.catalog = entries;
    state.index = { ...state.index, ...indexOf(entries, readRates()) };
    if (!entries.length) { report.reason = '没有可用的执行者或模型'; return; }
    const batchDir = runDir(report.id);
    state.pending = report;
    save();
    fs.mkdirSync(batchDir, { recursive: true, mode: 0o700 });
    try {
      for (const q of list) for (const entry of entries) {
        const { executor, models, defaults } = entry;
        const { from } = target(getCfg().autoModel || {}, executor, q.level, defaults);
        const order = [...models].sort((a, b) => Number(b === from) - Number(a === from));
        for (const model of order) {
          signal.throwIfAborted();
          if (report.reason) return;
          if (report.skipped[executor]) break;
          if (report.skipped[executor + '/' + model]) continue;
          const name = [q.commit, executor, model].join('/');
          report.progress = name;
          await runOne(q, { ...entry, name, model }, batchDir, report, signal);
        }
      }
    } finally {
      report.reason ||= budget.limit(report.spent, report.month);
      await removeRun(report.id);
      delete state.pending;
    }
  }
  function start(options = {}, preloaded) {
    if (!policy().on) throw Error('请先打开重考');
    if (active) throw Error('已有一批正在重考');
    const { mode = 'full' } = options;
    if (mode !== 'full' && mode !== 'smoke') throw Error('不支持的重考模式');
    const trigger = typeof options === 'string' ? options : mode === 'smoke' ? '手动快筛（3 题）' : '手动重考';
    const report = { id: randomUUID(), reason: '', trigger, mode, started: now(), spent: 0, dispatched: 0, graded: 0, skipped: {} };
    const controller = new AbortController();
    const task = active = { controller, report };
    task.done = recover().then(() => run(report, controller.signal, preloaded)).catch(e => { report.reason = reasonOf(e); }).finally(() => {
      delete report.progress;
      report.ended = now();
      state.last = report;
      active = null;
      try { save(); } catch { report.reason ||= '重考记录保存失败'; }
    });
    return report.id;
  }
  function configure(values) {
    const cfg = settings(values), old = policy();
    const reset = !old.on || old.weekday !== cfg.weekday || old.time !== cfg.time;
    saveCfg({ exam: { ...getCfg().exam, ...cfg, ...(reset && { since: now() }) } });
    if (!cfg.on) active?.controller.abort();
    if (!old.on || !cfg.on) { delete state.index; save(); }
  }
  async function inspect() {
    if (!active && state.pending) await recover();
    if (active || !policy().on) return;
    const list = await catalog();
    if (active || !policy().on) return;
    const next = indexOf(list, readRates()), slot = lastWeekly(policy(), now());
    const reason = changes(state.index, next);
    const due = slot > (state.weekly || 0) && slot >= (getCfg().exam.since || 0);
    // 短暂离线不算下架后又出新模型。降价基准随涨价同步更新。
    const merged = { ...state.index, ...next };
    if (due || JSON.stringify(merged) !== JSON.stringify(state.index) || JSON.stringify(list) !== JSON.stringify(state.catalog)) {
      state.catalog = list;
      state.index = merged;
      if (due) state.weekly = slot;
      save();
    }
    if (due || reason) start(due ? '每周重考' : reason, list);
  }
  function tick() {
    return checking ||= inspect().finally(() => { checking = null; });
  }
  async function act({ id, values }) {
    if (id === 'save') {
      const opening = !policy().on && values?.on;
      configure(values);
      if (opening) await tick(); // 首次保存即建立基准，下一次轮询就能发现降价。
    }
    else if (id === 'run') start({ mode: values?.mode });
    else {
      if (active) throw Error('请等这批重考结束再处理建议');
      const fresh = id === 'agree' ? await catalog() : state.catalog || [];
      const previous = id === 'undo' ? null : await advise.propose(fresh);
      if (active || id !== 'undo' && !policy().on) throw Error('重考状态已变化，请刷新');
      advise.decide(id, values?.id, previous, fresh);
    }
    return view();
  }
  return { start, view, act, tick, wait: () => active?.done, stop: () => active?.controller.abort() };
}
module.exports = { exam, settings, lastWeekly, changes, indexOf, quotaReason, CHECK };
