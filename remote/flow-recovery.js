'use strict';
const { capsOf } = require('./executor-caps.js');
const classifyMod = require('./flow-classify.js');
const { DEACTIVATED_RE, PAY_RE, FREE_LIMIT_RE } = classifyMod;
const { usesGateway } = require('./flow-gateway.js');
const { hhmm } = require('./time.js');

const { privateOutput, sanitizeError } = require('./flow-private-output.js');
// 工作区、命令行参数等本机诊断沿用原文。供应商报文只用来决定动作，未归类的报错保留脱敏摘要（≤200 字）。
function publicDiagnostic(err, j, free, fromExecutor, redact) {
  if (j.out?.denied) return '有一步要人工确认，后台执行已停止';
  if (usesGateway(j) && /网关(?: key)? 预算已用完|网关预算已用完/.test(err)) return '网关预算已用完';
  if (!fromExecutor && !j.out?.err && !privateOutput(err) && !/HTTP[ /:]|upstream|["'](?:error|detail|message)["']\s*:|(?:response body|response headers)/i.test(err)) return err;
  const kind = classifyMod.classify(err, { executor: j.executor, free });
  const labels = { auth: '401 登录过期', infra: /timeout/i.test(err) ? '执行超时（timeout）' : '网络或执行超时', pay: '余额不足', free_limit: '免费额度用完（429）',
    codex_quota: DEACTIVATED_RE.test(err) ? 'deactivated_workspace' : 'usage_limit_exceeded',
    agy_quota: '反重力账号额度用完' + (classifyMod.resetsIn(err) ? `（约 ${hhmm(Date.now() + classifyMod.resetsIn(err))} 恢复）` : '') };
  if (labels[kind]) return labels[kind];
  return sanitizeError(err, redact) || '执行者报错';
}
// 只负责一轮内的决策和续做。可用账号、模型、隔离进程及冷却表由本次执行所在的机器提供。
function recovery({ picker, picking, accounts, accOf, chooseAccount, pickOn, cooling, coolSet, log, event,
  cutSegment, noteUnclassified, retryGateway, resumePrompt, redactError, node = false, now = Date.now }) {
  function resetAt(err, defMs) {
    const m = String(err).match(/try again at (.+?)\.?\s*$/im);
    if (m) { const t = Date.parse(m[1].replace(/(\d+)(st|nd|rd|th)\b/, '$1')); if (t > now() && t - now() < 8 * 86400e3) return t; }
    return now() + defMs;
  }
  const CONT = '\n\n【接着做】上一位执行者做到一半因额度用完停了，工作区里已经有它的部分改动（用 git status / git diff 看）。'
    + '先核对哪些已经做完、做对了，没做完的补完，再按上面的要求自测。不要从头重写已经做好的部分。';
  // OpenCode 换一个免费模型接着做（跳过冷却中的），有会话就续会话
  async function toFree(j, why, tag, reason) {
    const alt = await picker.freeAlt(j, (id) => !!cooling('model:' + id)).catch(() => null);
    if (!alt) return null;
    const was = j.model || '默认模型';
    j.tried = [...(j.tried || []), j.model].filter(Boolean); j.model = alt.model; j.effort = alt.effort;
    cutSegment?.(j, reason);
    j.pick = { ...(j.pick || {}), why: ((j.pick && j.pick.why) || '') + `；${was} ${tag}，改用免费模型 ${alt.model}` };
    j.curPrompt = j.sid ? `刚才模型接口${tag}中断了，已换模型。请接着把任务做完` + (j.mode === 'write' ? '，并按要求自测。' : '，给出完整回复。') : j.curPrompt;
    log(j, `${was} ${tag}（${why}），换免费模型 ${alt.model} 接着做`);
    await event?.(j, `OpenCode：${j.title} ${was} ${tag}，已换免费模型接着做`);
    return alt;
  }
  async function quotaSwitch(j, err, canSwitch = true) {
    const kind = picking && classifyMod.classify(err, j);
    if (kind && classifyMod.ACCT_QUOTA[kind] === j.executor) {
      const was = accOf(j) || 'default', agy = kind === 'agy_quota', name = capsOf(j.executor).name || j.executor;
      const deactivated = !agy && DEACTIVATED_RE.test(err);
      const reason = deactivated ? '空间停用' : '额度用完';
      // 反重力报错自带「Resets in 2h30m18s」，按它冷却；没写就按 5 小时
      const inMs = agy ? classifyMod.resetsIn(err) : 0;
      let until = deactivated ? now() + 24 * 3600e3 : agy ? now() + (inMs > 0 && inMs < 8 * 86400e3 ? inMs : 5 * 3600e3) : resetAt(err, 5 * 3600e3);
      // 恢复时间以额度接口查到的真实重置为准（只会提前）：
      // - 「out of credits」报错不带时间，默认 5 小时常比真实窗口晚很多（11-28 project1 实际 45 分钟后重置，却冷却到半夜）；
      // - 「try again at 4:08 AM」是沙箱里 Codex 按 UTC 打印的，按 VPS 本地时区解析会晚 8 小时（11-28 default 冷却到 04:08，
      //   额度接口显示 12:08 北京时间就重置）。查不到或看不出哪个窗口用光，照旧用报错时间 / 5 小时。
      if (!deactivated && !agy && accounts) {
        const w = await accounts.windows(j, was).catch(() => ({}));
        const resets = [[w.five, 5], [w.week, 10]].filter(([x, low]) => x && x.left <= low && x.reset > now()).map(([x]) => x.reset);
        if (resets.length) until = Math.min(until, Math.max(...resets));
      }
      await coolSet(j.executor + ':' + was, until, reason);
      if (!canSwitch) return false;
      const when = hhmm(until);
      if (j.account && j.account !== 'auto') { log(j, `${name} 账号 ${was} ${reason}（约 ${when} 恢复）；这单指定了账号，不换`); return false; }
      if (!pickOn(j.executor)) { log(j, `${name} 账号 ${was} ${reason}（约 ${when} 恢复）；自动挑号已关，不换`); return false; }
      j.accTried = [...new Set([...(j.accTried || []), was])];
      await accounts?.finish(j, 'exhausted'); // 用光的这段先记在单子上，跑完一起学
      const r = await chooseAccount(j, true, true);
      if (!r.slot) { log(j, `${name} 账号 ${was} ${reason}（约 ${when} 恢复），其余账号也放不下，停下`); return false; }
      j.sid = ''; j.curPrompt = resumePrompt(j, CONT);
      log(j, `${name} 账号 ${was} ${reason}（约 ${when} 恢复），换账号 ${j.useAcc} 接着做`);
      await event?.(j, `${name}：${j.title} 账号 ${was} ${reason}，已换 ${j.useAcc} 接着做`);
      return true;
    }
    if (!capsOf(j.executor).gateway) return false;
    const why = '接口额度限制';
    // 付费接口没钱（DeepSeek 余额不足）：记冷却 6 小时（充值不会自己好，到点再试），换免费模型
    if (PAY_RE.test(err) && !picker.isFree('opencode', j.model)) {
      await coolSet('model:' + (j.model || 'default'), now() + 6 * 3600e3, '余额不足');
      if (!canSwitch) return false;
      if (picker.isSensitive(j.cwd)) { log(j, `${j.model || '默认模型'} 余额不足；敏感目录不用免费模型，停下`); return false; }
      if (j.pick?.auto === false) { log(j, `${j.model || '默认模型'} 余额不足；这单指定了模型，不换免费模型，停下（充值后重试）`); return false; }
      if (await toFree(j, why, '余额不足', 'pay')) return true;
      log(j, `${j.model || '默认模型'} 余额不足，也没有可用的免费模型，停下`); return false;
    }
    // 免费模型（含 FreeLLMAPI）被限流 / 额度用完：记冷却 30 分钟，换下一个免费模型
    if (picker.isFree('opencode', j.model) && (FREE_LIMIT_RE.test(err) || PAY_RE.test(err))) {
      await coolSet('model:' + j.model, now() + 30 * 60e3, '免费额度用完');
      if (!canSwitch) return false;
      if (await toFree(j, why, '免费额度用完 / 限流', 'free-limit')) return true;
      log(j, `${j.model} 免费额度用完 / 限流，其余免费模型也都在冷却，停下`); return false;
    }
    return false;
  }
  // 跑一轮执行者；额度 / 余额用完就换了接着跑（最多换 4 次），模型下线换同档备用。没换成就照原样：抛出的抛出，没抛的留给后面判
  async function runSafe(j, execute) {
    const report = (err, thrown) => node ? err : publicDiagnostic(err, j, picker?.isFree(j.executor, j.model), thrown?.executorError, redactError ? text => redactError(j, text) : undefined);
    for (let hop = 0; ; hop++) {
      let thrown = null;
      try { await execute(); } catch (e) { thrown = e; }
      if (node && thrown?.nodeLimit) throw thrown;
      if (j.stopReason === 'handoff') throw Error('交棒收手');
      if (j.cancelled) throw thrown || new Error('已取消');
      if (j.budgetStop) throw new Error(j.budgetStop);
      const err = thrown ? thrown.message || '执行者失败' : (j.out && j.out.err) || '';
      if (!err) return;
      if (usesGateway(j)) {
        if (hop < 4 && await retryGateway?.(j)) continue;
        throw Error(report(err, thrown));
      }
      if ((hop < 4 || node) && await quotaSwitch(j, err, hop < 4).catch(() => { log(j, '换账号 / 模型时出错'); return false; })) continue;
      if (thrown && hop < 4 && j.model) {
        const alt = await picker.fallback(j, err, node).catch(() => null);
        if (alt) {
          const was = j.model;
          j.tried = [...(j.tried || []), was]; j.model = alt.model; j.effort = alt.effort;
          if (!node) j.sid = '';
          cutSegment?.(j, 'unavailable');
          j.pick = { ...(j.pick || {}), why: ((j.pick && j.pick.why) || '') + `；原定 ${was} 用不了，改用 ${alt.model}` };
          log(j, `原定模型 ${was} 用不了，换同档备用 ${alt.model}`);
          continue;
        }
      }
      const message = report(err, thrown);
      if (j.out?.err && !node) j.out.err = message;
      noteUnclassified(j, message, hop);
      if (thrown) throw message === err ? thrown : Error(message);
      return;
    }
  }
  async function beforeStart(j) {
    if (!capsOf(j.executor).gateway || usesGateway(j) || picker.isSensitive(j.cwd)) return;
    const c = cooling('model:' + (j.model || 'default'));
    if (c && !await toFree(j, '冷却到 ' + hhmm(c.until), '暂时用不了', 'cooling'))
      log(j, (j.model || '默认模型') + ' 在冷却，但没有别的免费模型，照原样试');
  }
  return { beforeStart, quotaSwitch, runSafe };
}
// 台账 #96：执行者异常退出（退出码非 0、却留了回复所以没当场判失败），而最后的补丁和开工时一模一样
// （返工 / 重试带入的补丁原样没动，或没带补丁也一个文件没改）——这是空跑，不能进「等批准」把旧补丁再批一遍。
function idleRun(code, snapshot, carry) {
  if (!code || !snapshot) return '';
  const same = carry ? snapshot.sha256 === carry.sha256 : !snapshot.files?.length;
  return same ? `执行者异常退出（退出码 ${code}），${carry ? '补丁和带入的上一轮一字不差' : '一个文件也没改'}，按空跑算失败，没进等批准` : '';
}
module.exports = { recovery, idleRun };
