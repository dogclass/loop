'use strict';
// 对外回复只取信号和合入单的几项证据。任务描述、评论、执行输出和补丁不参与起草。
const { redactStyle } = require('./flow-private-output.js');
const { readResponseJson } = require('./jsonfile.js');

const followup = '之前说修好了，其实还有问题，这次已经再修了。';
const localMail = s => s.source === 'mail' && s.kind === 'mail' && !s.feed;
const refCount = s => Number.isSafeInteger(s?.refs) ? s.refs : 0;
const shouldDraft = s => !!s && (refCount(s) > 0 || s.audience === 'person' || localMail(s));
const targets = s => s?.reply?.mode === 'followup' ? s.replied || 0 : Math.max(0, refCount(s) - (s?.replied || 0));
const problemId = id => String(id || '').replace(/\.\d+$/, '');

const contact = /@|1(?:[\s_-]?\d){10}|(?:https?|ftp|mailto|tel|file|data|javascript):|[/\\]{2}|\bwww\.|(?:[\w-]+\.)+[a-z]{2,}\b|rr_[\w-]{16,}/i;
const internal = /(?:\bBD[-_ ]?\d+|#\d+|单号|工单编号|[\\/]|[\w\u4e00-\u9fff-]+\.[a-z]\w*\b|\b(?:Dockerfile|Makefile|README|LICENSE)\b|(?:claude|codex|gpt|deepseek|gemini|haiku|sonnet|opus|qwen|模型名))/i;
const promise = /承诺|保证|预计|尽快|明天|后天|今晚|下周|下个月|稍后|马上|(?:\d+|[一二三四五六七八九十两半几]+)(?:分钟|小时|天|周|个月)(?:内|后)|[会将在].{0,12}(?:点钟?前|之前|完成|解决|修复|上线)/;
const plain = s => s.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '');
const identifiers = s => plain(s).match(/[a-z0-9_$]+(?:[.:-][a-z0-9_$]+)*/gi) || [];
function checkDraft(text, evidence, mode = 'fixed') {
  if (typeof text !== 'string') return '';
  const draft = text.trim(), s = plain(draft);
  if (!draft || [...draft].length > 200 || !/\p{Script=Han}/u.test(s) || !/修好|修复|已解决|已处理|已恢复|已更正|已改正|恢复正常|已正常/.test(s) ||
      contact.test(s) || internal.test(s) || promise.test(s) ||
      /[\x00-\x1f\x7f]|\[已打码\]|(?:没有|未能|未|没|尚未)(?:修好|修复|解决)/.test(s)) return '';
  if (mode === 'followup' && !s.includes(plain(followup.slice(0, -1)))) return '';
  const known = new Set(identifiers(evidence));
  if (identifiers(s).some(id => !known.has(id))) return '';
  for (const [, name] of s.matchAll(/`([^`]+)`/g)) if (!evidence.includes(name)) return '';
  return draft;
}

async function draftReply(t, job, { generateTextDetailed, publicSignalText, redactForText = redactStyle }) {
  const s = t.signal, mode = s.followup ? 'followup' : 'fixed';
  const clean = raw => {
    const v = redactForText(String(raw || ''), job).replace(/1(?:[ \t_-]?\d){10}/g, '[手机号]');
    return v && publicSignalText(v) ? v : '';
  };
  const title = clean(s.title || t.title);
  const evidence = {
    信号标题: title, 信号摘要: clean(s.summary),
    合入单标题: clean(job?.title), 提交说明: clean(job?.commitMsg), 已通过上线验证: s.watch?.state === 'gone' ? '是' : '否',
  };
  const input = (mode === 'followup' ? '这次是复发后的再次修复，正文要包含这句话「' + followup + '」。\n' : '') + JSON.stringify(evidence);
  let draft = '';
  try {
    const result = await generateTextDetailed?.('reply', input, {
      cwd: job?.cwd || t.cwd, jobObj: job, jobId: job?.id, ledgerAction: 'reply', timeout: 15000,
    });
    if (result?.text && publicSignalText(result.text) && redactForText(result.text, job) === result.text)
      draft = checkDraft(result.text, Object.values(evidence).join('\n'), mode);
  } catch { /* 模型、通道或核对异常均只出模板 */ }
  const subject = title && !contact.test(plain(title)) && !internal.test(plain(title)) ? title : '这个问题';
  const template = mode === 'followup' ? followup : '你反馈的『' + subject + '』已经修好并上线，谢谢反馈。';
  return { draft: draft || template, draftBy: draft ? 'model' : 'template', mode,
    sentAt: null, delivered: 0, failed: 0, pending: 0, error: '' };
}

// 只接受数量、时间和可公开的短错误。投递结果不可能指定草稿、收件人或回调地址。
function resultOf(r, publicSignalText) {
  const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 500;
  if (!r || !['fixed', 'followup'].includes(r.mode) || !(Number.isSafeInteger(r.sentAt) && r.sentAt >= 0 || r.sentAt === null) ||
      ![r.delivered, r.failed, r.pending ?? 0].every(count) || r.delivered + r.failed + (r.pending || 0) > 500) return null;
  const error = !r.error ? '' : typeof r.error === 'string' && r.error.length <= 120 && publicSignalText(r.error) ? r.error : '回复投递失败';
  return { mode: r.mode, sentAt: r.sentAt, delivered: r.delivered, failed: r.failed, pending: r.pending || 0, error };
}

// VPS 手配清单只向同一云端的固定接口提交，不能由清单内容决定目的地址。
function manualSender(address, token, request = fetch, timeout = 15000) {
  if (!address || !token.startsWith('lc1_')) return null;
  let url;
  try { url = new URL(address); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/v1/feed') return null;
  return async body => {
    const res = await request(new URL('/v1/problems/reply', url), {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(timeout), body: JSON.stringify(body),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Object.assign(Error('回环云端未接受回复，HTTP ' + Number(res.status)), { status: res.status });
    }
    return readResponseJson(res, 16 * 1024);
  };
}

module.exports = { shouldDraft, targets, problemId, draftReply, checkDraft, resultOf, manualSender };
