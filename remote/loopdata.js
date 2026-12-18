'use strict';
// 只在派单方运行。既不存单号，也不从旧账本补录。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const platform = require('./platform/index.js');
const { logLines } = require('./jsonfile.js');
const { bj, ymd } = require('./time.js');
const { executorIds } = require('./executor-caps.js');
const { category, LEVELS } = require('./flow-size.js');
const { envFail, passed, lessonAsked, ROOT_CAUSES } = require('./flow-verify.js');

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;
const SOURCES = ['manual', 'signal', 'schedule', 'phone', 'feishu'];
const RESULTS = ['pass', 'fail', 'rejected', 'cancelled'];
const FINISHED = { done: 'pass', applied: 'pass', failed: 'fail', conflict: 'fail', rejected: 'rejected', cancelled: 'cancelled' };
// 信号 kind 可由外部任意填写，模型也可以是用户自定义的别名。只保留已知类型、模型系列和版本词。
const SIGNALS = ['event', 'error', 'alert', 'crash', 'feedback', 'mail', 'cloud', 'risk', 'risk:dl-big', 'errstats:spike',
  'patrol:fail', 'patrol:timeout', 'patrol:missing', 'patrol:error', 'patrol:login', 'patrol:quota'];
const MODEL = /^(?:gpt|o[134]|claude|opus|sonnet|haiku|gemini|grok|deepseek|glm|kimi|qwen)(?:-(?:[vk]?\d{1,2}(?:\.\d{1,2})?o?|20\d{6}|codex|astra|sol|luna|mini|nano|pro|vision|opus|sonnet|haiku|fable|neon|carbon|flash|code|coder|fast|chat|reasoner|free|low|medium|high|xhigh|max)){0,6}(?:\[1m\])?$/;
const PROVIDER = /^(?:vpsc\/)?(?:openai|anthropic|google|opencode|deepseek|zhipuai|glm|moonshotai-cn|qwen|freellm)\//;
const count = n => Number.isSafeInteger(n) && n >= 0;
const seconds = ms => Math.max(0, Math.round(ms / 1000));
function modelId(s) {
  if (typeof s !== 'string' || s.length > 100) return 'unknown';
  return /^vpsc\/group\/(?:light|mid|heavy)$/.test(s) || MODEL.test(s.replace(PROVIDER, '')) ? s : 'unknown';
}
function parseRootCause(answer) {
  if (typeof answer !== 'string') return 'unknown';
  const lines = [...answer.matchAll(/^[ \t>*-]*根因类别(?:\*\*)?[：:](.*)$/gm)];
  const word = lines.at(-1)?.[1].trim().replace(/^\*\*|\*\*$/g, '').trim();
  return ROOT_CAUSES.includes(word) ? word : 'unknown';
}
function rootCause(j, previous) {
  if (j.triage === 'env' || envFail(j.verifyResult) || j.redResults?.some(envFail)) return 'env';
  if (j.verifyResult?.code !== 0 || passed(j) !== true) return 'unknown';
  const retried = j.lastFailedVerify !== undefined || j.rounds?.some(r => lessonAsked(r.verify));
  const continued = previous && j.verify && previous.verify === j.verify && lessonAsked(previous.verifyResult);
  return retried || continued ? parseRootCause(j.answer) : 'unknown';
}
function sourceOf(j, ticket) {
  if (ticket?.signal || ticket?.source === 'signal') return 'signal';
  if (j.via === '手机' || j.entry === 'phone') return 'phone';
  if (ticket?.source === 'feishu' || j.entry === 'feishu' || j.from === 'feishu') return 'feishu';
  if (['page', 'master'].includes(ticket?.source)) return 'manual';
  return j.entry === 'schedule' || ['auto', 'schedule'].includes(j.from) ? 'schedule' : 'manual';
}

// 写入和导出都重建对象。账本的 cls 第四段是项目名，不能直接复制；数值也不接受字符串或嵌套对象。
function whitelist(r) {
  if (r?.v !== 1 || !count(r.t) || typeof r.repo !== 'string' || !/^[0-9a-f]{12}$/.test(r.repo) ||
      !SOURCES.includes(r.source) || !RESULTS.includes(r.result) || ![r.reworks, r.secs, r.execSecs].every(count)) return null;
  const row = { v: 1, t: r.t, repo: r.repo, source: r.source,
    ...(r.source === 'signal' && SIGNALS.includes(r.signalKind) && { signalKind: r.signalKind }),
    cls: typeof r.cls === 'string' && /^(read|write)\|(job|review|chat)\|(查|改|写|重构|审查|方案)$/.test(r.cls) ? r.cls : 'unknown',
    level: LEVELS.includes(r.level) || r.level === 'vision' ? r.level : 'unknown',
    executor: executorIds.includes(r.executor) ? r.executor : 'unknown', model: modelId(r.model),
    rootCause: ROOT_CAUSES.includes(r.rootCause) ? r.rootCause : 'unknown',
    result: r.result, reworks: r.reworks, secs: r.secs, execSecs: r.execSecs };
  for (const k of ['userSecs', 'tokIn', 'tokOut']) if (count(r[k])) row[k] = r[k];
  if (Number.isFinite(r.cost) && r.cost >= 0 && ['USD', 'CNY'].includes(r.currency)) {
    row.cost = r.cost; row.currency = r.currency;
  }
  return row;
}

module.exports = function loopData({ CONF_DIR, getCfg, now = Date.now, price, context }) {
  const dir = path.join(CONF_DIR, 'loopdata'), saltFile = path.join(dir, 'salt');
  const enabled = () => getCfg().loopData === true;
  // 同一单结算后可能再次批准、交接、修改账本。重启后也不补记已结束的单，不给任务或记录另加标识。
  const closed = new WeakSet();
  function restore(jobs) {
    for (const j of jobs) if (j.endedAt && Object.hasOwn(FINISHED, j.status)) closed.add(j);
  }
  let salt, warning = '';
  function exists() {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw Error('闭环数据目录无效');
    return Boolean(st);
  }
  function files() {
    return exists() ? fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && MONTH.test(e.name)).map(e => e.name).sort() : [];
  }
  function prune(t = now()) {
    const d = bj(t), oldest = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1)).toISOString().slice(0, 7);
    for (const file of files()) if (file.slice(0, 7) < oldest) fs.unlinkSync(path.join(dir, file));
  }
  function maintain() {
    try { prune(); } catch { warning = '过期闭环数据未能清理，请检查目录权限。'; }
  }
  function regular(file) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error('闭环数据文件无效');
    return st;
  }
  function repoHash(j) {
    if (!salt) {
      platform.privateDir(dir);
      if (!regular(saltFile)) {
        try { platform.privateWrite(saltFile, crypto.randomBytes(32).toString('hex'), { exclusive: true }); }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      const key = platform.privateRead(saltFile);
      if (!/^[a-f0-9]{64}$/.test(key)) throw Error('本机盐无效');
      salt = Buffer.from(key, 'hex');
    }
    return crypto.createHmac('sha256', salt).update(j.root || j.cwd || '').digest('hex').slice(0, 12);
  }
  function append(file, row) {
    // 上次意外中断留下半行时，从新行开始，避免连带丢掉这次记录。
    const st = regular(file);
    let newline = '';
    if (st?.size) {
      const fd = platform.openNoFollow(file, fs.constants.O_RDONLY), last = Buffer.alloc(1);
      try { fs.readSync(fd, last, 0, 1, st.size - 1); }
      finally { fs.closeSync(fd); }
      if (last[0] !== 10) newline = '\n';
    }
    const fd = platform.privateAppendFd(file);
    try { fs.appendFileSync(fd, newline + JSON.stringify(row) + '\n'); }
    finally { fs.closeSync(fd); }
  }
  function job(j) {
    if (j.exam || j.reverted || closed.has(j) || !Object.hasOwn(FINISHED, j.status)) return;
    closed.add(j);
    if (!enabled()) return;
    try {
      const outcome = FINISHED[j.status];
      const result = outcome === 'pass' && passed(j) === false ? 'fail' : outcome;
      const t = now(), { previous, ticket } = context?.(j) || {};
      const action = typeof j.pick?.cls === 'string' ? j.pick.cls.split('|', 3)[2] : undefined;
      const end = j.endedAt || t, seen = j.seenAt, amount = j.gateway?.amount;
      prune(t);
      const row = whitelist({ v: 1, t, repo: repoHash(j), source: sourceOf(j, ticket), signalKind: ticket?.signal?.kind,
        cls: category({ mode: j.mode, role: j.role }, action).split('|', 3).join('|'),
        level: j.pick?.level || j.level, executor: j.executor, model: j.model, rootCause: rootCause(j, previous), result,
        reworks: Math.max(0, (j.round || 1) - 1) + Number(j.ledgerStep === 'rework'),
        secs: seconds(end - (j.startedAt || end) - (j.verifyBaseMs || 0)), execSecs: seconds(j.execMs || 0),
        userSecs: seen ? seconds((j.decidedAt || j.appliedAt || t) - Math.max(seen, j.waitAt || end)) : undefined,
        tokIn: j.tok?.in, tokOut: j.tok?.out, cost: amount ?? j.ledgerCost ?? price?.(j), currency: amount != null ? 'CNY' : 'USD' });
      if (!row) throw Error('闭环记录无效');
      append(path.join(dir, ymd(t).slice(0, 7) + '.jsonl'), row);
      warning = '';
    } catch { warning = '闭环数据未能记录，请检查磁盘空间和目录权限。'; }
  }
  async function exportRows() {
    prune();
    const rows = [];
    for (const file of files()) {
      const log = path.join(dir, file);
      regular(log);
      for await (const line of logLines(log)) {
        if (line === '') continue;
        let row;
        try { row = whitelist(JSON.parse(line)); } catch { /* 跳过损坏的行 */ }
        if (row) rows.push(row);
        else warning = '导出时已跳过损坏的闭环记录。';
      }
    }
    return rows;
  }
  function clear() {
    for (const file of files()) fs.unlinkSync(path.join(dir, file));
    if (fs.lstatSync(saltFile, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(saltFile);
    salt = undefined;
    warning = '';
  }
  maintain();
  return { job, restore, exportRows, clear, maintain, enabled, status: () => ({ enabled: enabled(), warning }) };
};

function uploadLoopData() { return { ok: false, why: 'notYet' }; }
Object.assign(module.exports, { parseRootCause, uploadLoopData });
