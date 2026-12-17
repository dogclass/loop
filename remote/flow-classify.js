'use strict';
// 执行者报错分类：额度用完 / 余额不足 / 免费额度限流 / 登录过期。
// 这几条正则决定换号、续做、冷却、闲时单的全部行为：供应商改一句文案，换号续做就会悄悄失效（不报错，只是不再换）。
// 所以单独放一个文件，用 test/flow-classify.test.js 里的真实报错样本盯着；样本新增就往 test/fixtures/errors.json 里加。
// classify() 认不出的非零退出由 flow.js 记成 unclassified（进展里看得到、周报里有数），别让「不认识」静默当成普通失败。

// Codex：个人账号报 usage limit；团队空间（workspace）账号报 out of credits（11-28 实例：Your workspace is out of credits）
const DEACTIVATED_RE = /deactivated_workspace/i;
const CODEX_QUOTA_RE = /\b402\b|usage_limit_exceeded|hit your usage limit|usage limit reached|out of credits|workspace[^\n]{0,40}credits/i;
// 反重力（agy）：单个账号的额度用光（12-07 实例：error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m18s.）
const AGY_QUOTA_RE = /individual quota reached|quota reached[^\n]{0,120}resets in \d/i;
const ACCT_QUOTA_TEST = { codex: s => CODEX_QUOTA_RE.test(s) || DEACTIVATED_RE.test(s), agy: s => AGY_QUOTA_RE.test(s) };
// 报错里「Resets in 2h30m18s」→ 毫秒；没有就 0
function resetsIn(err) {
  const m = String(err || '').match(/resets in\s+((?:\d+\s*[dhms]\s*)+)/i);
  if (!m) return 0;
  let ms = 0;
  for (const [, n, u] of m[1].matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * { d: 86400e3, h: 3600e3, m: 60e3, s: 1e3 }[u.toLowerCase()];
  return ms;
}
// 付费接口没钱（DeepSeek Insufficient Balance / 402 等）
const PAY_RE = /insufficient[ _-]?balance|insufficient[ _-]?(credit|fund|quota)|payment required|HTTP 402|\b402\b|余额不足|欠费|账户余额|out of credits?|credit balance is too low|exceeded your current quota/i;
// 免费模型（含 FreeLLMAPI 网关）被限流 / 免费额度用完 / 网关里所有平台都不行。只对免费模型用（quota 这个词太宽）
const PLAN_LIMIT_RE = /额度(?:已)?用[完尽]|额度耗尽/;
const FREE_LIMIT_RE = /\b429\b|rate.?limit|too many requests|quota|exhausted|all (providers|models|keys|upstreams?)|no (available|healthy|usable) (models?|providers?|keys?)|cool(ing)?.?down/i;
// 登录过期 / 没登录
const AUTH_RE = /\b401\b|unauthori[sz]ed|not (logged|signed) in|log ?in again|sign in again|please (re-?)?(log ?in|sign ?in|authenticate)|run \/login|token (has )?expired|expired (token|session|credentials)|session (has )?expired|refresh[_ ]token|invalid[_ ]grant|authentication (failed|required|error)|re-?authenticate|invalid api key|api key (is )?(missing|invalid)/i;
// 网络 / 超时 / 模型下线这类基础设施问题（不算代码问题；模型下线由 flow-model 的备用模型接）
const INFRA_RE = /超时|timeout|timed out|ETIMEDOUT|ECONN|EAI_AGAIN|socket hang up|disconnect|network|网络|(HTTP|status|code)[ :]*5\d\d\b|\b5\d\d (Internal|Bad|Service|Gateway)|internal server error|bad gateway|service unavailable|overloaded|model (is )?(unavailable|not found|not supported)|does not exist|已取消|interrupted|中断/i;

// 对话里的主控 Claude：这个模型现在用不了（要额度 / 撞限额 / 没权限或不存在），换个模型可能就好。
// 前两种样本在 fixtures/errors.json 的 chatModel；撞限额那几种还没拿到原文样本，拿到了补进去。
const CHAT_QUOTA_RE = /usage credits|rate.?limit|usage limit|limit reached|hit your[^\n]{0,20}limit|quota[ _-](?:exceeded|exhausted|limit)|(?:insufficient|exceeded your current)[ _-]quota|too many requests|\b429\b|冷却|cool(?:ing)?.?down/i;
const CHAT_MODEL_RE = /usage credits|switch to another model|issue with the selected model|model[^\n]{0,60}(not available|not found|invalid|not exist)|rate.?limit|usage limit|limit reached|hit your[^\n]{0,20}limit|quota|overloaded|\b429\b/i;
// 验收命令输出里的环境类失败（连不上、DNS、限流、额度）：这种「挂了又过了」不记成代码教训。样本在 errors.json 的 verifyEnv / verifyCode。
// 只认报错码和固定格式，不认「额度」「限流」「超时」这类字眼：测试名里常有，认了会把真的代码失败漏掉。
const VERIFY_ENV_RE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|Could not resolve host|ssh: connect to host|Too Many Requests|\b(?:HTTP |status(?: code)? |E)429\b|rate_limit_error|rate limit exceeded|insufficient_quota|usage limit/i;

// 我们自己写的、意思已经说清的执行者报错（不是供应商文案）：归成 'executor'（执行者自己的问题，不换号、不换模型、不自动重试），
// 不再记成「没认出的报错」。'executor' 本来就是节点报失败的兜底类型，node-proto 认它，旧控制面也认。
// 反重力只读单命令被拦后收工（agy-progress.js DENIED_MSG）
const OWN_EXECUTOR_RE = /反重力要跑的命令被拦下后没有换办法接着做/;

// executor：codex / opencode / …；free：这单用的是不是免费模型
// 返回 'codex_quota' | 'agy_quota' | 'pay' | 'free_limit' | 'auth' | 'infra' | 'executor' | ''（认不出）
function classify(err, { executor = '', free = false, distinguishConfig = false } = {}) {
  const s = String(err || '');
  if (!s.trim()) return '';
  if (OWN_EXECUTOR_RE.test(s)) return 'executor';
  // 账号额度用完只认本家的报法（同一句给别家不算）：codex → codex_quota，agy → agy_quota
  if (Object.hasOwn(ACCT_QUOTA_TEST, executor) && ACCT_QUOTA_TEST[executor](s)) return executor + '_quota';
  if (PAY_RE.test(s)) return free ? 'free_limit' : 'pay';
  if (free && FREE_LIMIT_RE.test(s)) return 'free_limit';
  if (AUTH_RE.test(s)) return 'auth';
  // 看板用同一模型重开，模型名无效或不支持需要先改配置。flow 仍按原分类走备用模型。
  if (distinguishConfig && /model (is )?(not found|not supported)|does not exist/i.test(s)) return 'config';
  if (INFRA_RE.test(s)) return 'infra';
  return '';
}
// 按账号算额度、额度用完要换号的那几类（键：执行者:账号）
const ACCT_QUOTA = { codex_quota: 'codex', agy_quota: 'agy' };
module.exports = { PLAN_LIMIT_RE, DEACTIVATED_RE, CODEX_QUOTA_RE, AGY_QUOTA_RE, ACCT_QUOTA, resetsIn, PAY_RE, FREE_LIMIT_RE, AUTH_RE, INFRA_RE, CHAT_MODEL_RE, CHAT_QUOTA_RE, VERIFY_ENV_RE, OWN_EXECUTOR_RE, classify };
