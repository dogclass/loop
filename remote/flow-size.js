'use strict';
const path = require('path');

const LEVELS = ['light', 'mid', 'heavy'];
const ACTIONS = ['查', '改', '写', '重构', '审查', '方案'];
const INSTRUCTION = '只判任务难度，不执行任务。只输出 JSON {"level":"light|mid|heavy","action":"查|改|写|重构|审查|方案","why":"一句简短理由"}。不要在理由里引用原文、路径或标识符。';
function category(b, action) {
  const role = b.role === 'review' ? 'review' : b.role === 'chat' ? 'chat' : 'job';
  if (!ACTIONS.includes(action)) {
    const s = b.prompt || '';
    action = role === 'review' || /审查|评审/.test(s) ? '审查' : /重构/.test(s) ? '重构' : /方案|规划/.test(s) ? '方案'
      : /新建|编写|新增/.test(s) ? '写' : b.mode === 'write' ? '改' : '查';
  }
  const project = path.basename(b.cwd || '').replace(/[^\p{L}\d_.-]/gu, '_').slice(0, 64);
  return [b.mode === 'write' ? 'write' : 'read', role, action, project || '_'].join('|');
}

// UTF-8 字节数是字节分词器 token 数的保守上界，指令、任务和消息封装共用预算。
function input(b) {
  const prefix = INSTRUCTION + '\n' + (b.mode === 'write' ? '可改文件' : '只读') + '，' + (b.role || 'job') + '：\n';
  const bytes = Buffer.from(prefix + b.prompt);
  let end = Math.min(bytes.length, 1400);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

// 12-03 用户定：先用付费 DeepSeek Flash（直连接口、关思考，约 1 秒），不行再 Haiku；两个都没有才用免费网关（敏感目录不用）。
// 依据：Haiku 走 `claude -p`，光启动就要几秒，11-29 起每单都超时、全部退回按长短判档。
// 付费端点失败只换下一个付费端点，请求发出过就不再落到免费网关。失败原因写进心跳，方便查是超时还是报错。
function makeSizer({ paid, hasPaid = () => false, haiku, free, hasHaiku, isSensitive, beat, record, timeout = 5000 }) {
  async function ask(backend, call, b) {
    const controller = new AbortController();
    const start = Date.now();
    let timer, usage, ok = false;
    try {
      const result = await Promise.race([
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Error('超时')); }, timeout); }),
        call(input(b), controller.signal, b),
      ]);
      let r;
      usage = result?.usage;
      try { r = JSON.parse(typeof result === 'string' ? result : result?.text); } catch { throw Error('回的不是 JSON'); }
      if (!LEVELS.includes(r?.level) || !ACTIONS.includes(r.action) || typeof r.why !== 'string' || !r.why.trim()) throw Error('回的格式不对');
      ok = true;
      return r;
    } finally {
      clearTimeout(timer);
      record?.(backend, Date.now() - start, usage, ok);
    }
  }
  return async function size(b) {
    const chain = [hasPaid(b) && paid && ['DeepSeek', paid], hasHaiku(b) && haiku && ['Haiku', haiku]].filter(Boolean);
    if (!chain.length && free && !isSensitive(b.cwd, b)) chain.push(['免费网关', free]);
    const errs = [];
    for (const [name, call] of chain) {
      try {
        const r = await ask(name, call, b);
        beat(true, '已判档（' + name + '）');
        return { level: r.level, cls: category(b, r.action), why: r.why.trim().split(/[\r\n]/)[0].slice(0, 100) };
      } catch (e) { errs.push(name + '：' + (String(e?.message || '').split(/[\r\n]/)[0].slice(0, 80) || '出错')); }
    }
    beat(false, '便宜模型判难度失败，沿用原判档' + (errs.length ? '（' + errs.join('；') + '）' : '（没有可用的判档模型）'));
    return null;
  };
}
module.exports = { LEVELS, category, makeSizer };
