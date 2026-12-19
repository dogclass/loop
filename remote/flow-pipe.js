'use strict';
// 轻量流程：几步竖着排，一步一步往下走。用的都是工作流已有的零件：
//   job     派单：按模板，或者直接带执行者设置（job 字段，任务说明用这次运行的「需求」）；流程里的改文件任务先不合并，等后面的审查 / 确认过了再合
//   review  换一个执行者只读审查上一单的改动；不通过就带着审查意见退回到某一步返工（最多 maxLoops 轮）
//   confirm 停下来等你点「继续」（「需要你处理」里会出现）
//   commit  把这次流程里合并了的改动按执行者写的中文提交信息提交
// 流程走完会把还没合并的改动合进目录。改动有风险（删文件、改配置、验收没过…）时照样停下来等你批准。
// 验收先行（12-03 用户定的默认队形）：job 步骤可以标 tests（这一环只写验收测试，不跑验收命令，等你过目批准），
//   后面的 job 用 lockFrom 指向它：开工前先把那几个测试文件提交，再当锁定的验收文件（不许改）派出去。
//   内置流程「验收先行」= Codex 写验收测试 → OpenCode（Flash）照测试做 → Codex 复查 → 提交。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const bjt = require('./time.js'); // 北京时间格式化（VPS 系统时区不一定是北京）

const TYPES = ['job', 'review', 'confirm', 'commit'];
const MAX_PIPES = 30, MAX_STEPS = 12, KEEP_RUNS = 40;
const LIVE = new Set(['running', 'waiting']);
const NO_REVIEWER = '没有别家执行者可以复查，作者不审自己，请你看过改动再批准';
const LOCK_MAX = 20; // 和 flow-verify lockPaths 的上限一致
// 内置流程：不存在 pipes.json 里，不能改也不能删；跑的时候必须给目录
const TESTS_NOTE = '这一步只写验收测试，不实现功能。\n'
  + '- 按上面的需求写自动化测试，当这次改动的验收标准；不要实现功能，不要改已有的代码和测试。\n'
  + '- 只用需求里写明的东西（文件、函数、命令、参数、输出）；需求没写清、不猜就测不了的地方别编，写进回答的「需求要补」。需求整体都不够写测试时就一个文件也别写，只回答要补什么。\n'
  + '- 测试放在仓库现有测试的位置，沿用现有测试框架和命名（例如 test/xxx.test.js）；每条测试的名字写清测的是需求哪一条。\n'
  + '- 功能还没做，这些新测试现在挂是对的；但不能让已有测试挂。\n'
  + '- 回答最后列出：新写的测试文件、各覆盖需求哪几条、需求要补的地方（没有就写「无」）。';
const IMPL_NOTE = '上一步按需求写好的验收测试已经提交并锁定：不许改、删或跳过它们，改代码让它们通过，原有测试也不能挂。\n'
  + '- 觉得测试和需求对不上时以需求为准，在回答里写明哪条、为什么，不要动测试。\n'
  + '- 只做需求要的，不顺手改别的。';
const REVIEW_FOCUS = '对照需求和锁定的验收测试查：有没有钻空子（为过测试写死结果、认出测试环境走特殊分支、绕开或跳过检查）；有没有超出需求的改动、改了不该改的文件；测试没覆盖到的需求有没有做错。';
const BUILTIN = [{ id: 'b-accept', name: '验收先行', maxLoops: 2, steps: [
  { type: 'job', tests: true, job: { executor: 'codex', mode: 'write', effort: 'high', needs_approval: true }, note: TESTS_NOTE },
  { type: 'job', lockFrom: 0, job: { executor: 'opencode', mode: 'write', needs_approval: true }, note: IMPL_NOTE },
  { type: 'review', executor: 'codex', focus: REVIEW_FOCUS, back: 1 },
  { type: 'commit' },
] }];

module.exports = function pipes(o) {
  const { DIR, EXEC, names = EXEC, TERMINAL, PATCH_MAX, TOO_LONG, risks, mcpApprove = () => true, readPatch, save, create, nodeFields = () => ({}), find, approve, reworkJob, commitJob, findTpl, cancelJob, event, onEnd, normJob, usable, lesson } = o;
  const PF = path.join(DIR, 'pipes.json'), RF = path.join(DIR, 'runs.json');
  let list = [], runs = [];
  try { list = JSON.parse(fs.readFileSync(PF, 'utf8')); } catch { list = []; }
  try { runs = JSON.parse(fs.readFileSync(RF, 'utf8')); } catch { runs = []; }
  // 活动流程可能等人确认很久。只裁剪已结束的记录，磁盘和内存用同一份。
  function retained(rows, limit) {
    let left = limit;
    return rows.slice().reverse().filter(r => LIVE.has(r.status) || left-- > 0).reverse();
  }
  runs = retained(runs, KEEP_RUNS);
  const pendingWrites = new Set();
  const writeError = f => Error((f === PF ? '流程定义' : '流程运行记录') + '保存失败，请检查磁盘空间和权限');
  // 用户操作先写候选值，成功才替换。后台推进已经发生的动作只能重试存盘，不能重做。
  function persist(f, next, background = false) {
    if (f === RF) next = retained(next, KEEP_RUNS);
    const durable = f === RF && next.some(r => r.dispatching);
    if (!writeJson(f, next, 1, { durable })) {
      const err = writeError(f);
      if (!background) throw err;
      if (!pendingWrites.has(f)) o.beat?.(false, err.message + '，暂停推进并重试');
      pendingWrites.add(f);
      return false;
    }
    if (f === RF) runs = next;
    else list = next;
    if (pendingWrites.delete(f) && !pendingWrites.size) o.beat?.(true, '流程状态已补存');
    return true;
  }
  function changeRun(r, change) {
    const next = { ...r };
    change(next);
    persist(RF, runs.map(x => x === r ? next : x));
    return next;
  }
  // 已经进入派单步骤却没记下单号，重启后拒绝自动再派一单。
  for (const r of runs) if (r.dispatching && LIVE.has(r.status)) {
    r.status = 'waiting';
    r.wait = { kind: 'confirm', manual: true, why: '派单期间服务中断，请核对已有任务。确认尚未派出才可继续，否则请终止流程', at: Date.now() };
    delete r.dispatching;
  }
  const exName = (id) => (names[id] ? names[id].name : id === 'auto' ? '自动（换一家）' : id);
  // 审查选「自动」：换一家来审（同一家容易犯同样的错、也容易放过同样的错），没有别家可用返回空，由调用方转人工（作者自己不审自己）
  const REVIEW_PREF = { codex: ['opencode', 'grok', 'cursor', 'agy', 'claude'], opencode: ['codex', 'grok', 'cursor', 'agy', 'claude'], cursor: ['codex', 'opencode', 'grok', 'agy', 'claude'],
    grok: ['codex', 'opencode', 'cursor', 'agy', 'claude'], agy: ['codex', 'opencode', 'grok', 'cursor', 'claude'], claude: ['codex', 'opencode', 'grok', 'cursor', 'agy'] };
  function reviewer(st, target, used = []) { // used：已经审过这一版的，终审要再换一家
    if (st.executor !== 'auto') return st.executor;
    const ok = usable ? usable(target) : Object.keys(EXEC);
    return (REVIEW_PREF[target.executor] || []).find((x) => ok.includes(x) && !used.includes(x)) || '';
  }
  // 审查提示词（流程里的审查步骤和写单做完后的自动预审共用）
  async function reviewPrompt(target, focus) {
    // 用核对过哈希的补丁（B1）；太长就不审半截（审查者只看到一半会给出靠不住的「通过」），抛错由调用方转人工
    const patch = (await readPatch(target)).bytes.toString('utf8');
    if (patch.length > PATCH_MAX) throw new Error(TOO_LONG);
    return '你是代码审查者，只读，不要改任何文件。另一位执行者按下面的任务做了改动，diff 附在后面'
      + (target.status === 'applied' ? '（已合进当前目录）' : '（还没合进当前目录，目录里是改之前的样子）') + '。\n\n'
      + '## 原任务\n' + target.prompt.slice(0, 4000) + '\n\n## 改动\n```diff\n' + patch + '\n```\n\n'
      + (focus ? '审查重点：' + focus + '\n\n' : '')
      + '只挑会导致出错、没完成任务、明显不安全的问题；风格偏好和可有可无的建议不算。'
      + '回复最后单独一行写「结论：通过」或「结论：不通过」；不通过时在前面逐条写出必须改的地方（文件:行 + 怎么改）。';
  }
  // 从审查回复里取结论：通过 / 不通过 / ''（没写清）
  // 只认最后一行、且全文只出现一次「结论：」（B1：防止改动内容里夹一句「结论：通过」骗过去）；允许外面包一层 **加粗**
  const verdictOf = (ans) => {
    const lines = String(ans || '').trim().split(/\r?\n/);
    const last = (lines[lines.length - 1] || '').trim().replace(/^\*+|\*+$/g, '').trim();
    const m = /^结论[：:][ \t]*(不通过|通过)$/.exec(last);
    return m && lines.filter((l) => /结论\s*[：:]/.test(l)).length === 1 ? m[1] : '';
  };
  const rlog = (r, s) => { r.log = ((r.log || '') + `[${bjt.hms(Date.now())}] ${s}\n`).slice(-8000); r.upd = Date.now(); };
  // 备注 / 审查重点：去首尾空白、连续空白合成一个空格；超过 30 字取前 29 字加省略号，空的不显示括号
  const bracket = (s) => {
    const v = String(s || '').replace(/\s+/g, ' ').trim();
    if (!v) return '';
    const chars = Array.from(v); // 按 Unicode 字符（码点）计数，不切开 emoji 等代理对
    return '（' + (chars.length > 30 ? chars.slice(0, 29).join('') + '…' : v) + '）';
  };
  const stepText = (st, i) => {
    if (st.type === 'job' && st.job && st.tests) return `${i + 1}. ${exName(st.job.executor)} 写验收测试（你过目）`;
    if (st.type === 'job' && st.job && st.lockFrom != null) return `${i + 1}. ${exName(st.job.executor)} 做（锁定第 ${st.lockFrom + 1} 步的测试）`;
    if (st.type === 'job' && st.job) return `${i + 1}. ${exName(st.job.executor)} ${st.job.mode === 'write' ? '做' : '分析'}${bracket(st.note)}`;
    if (st.type === 'job') { const t = findTpl(st.tpl); return `${i + 1}. 派单：${t ? t.name : '（模板没了）'}`; }
    if (st.type === 'review') return `${i + 1}. ${exName(st.executor)} 审查${bracket(st.focus)}`;
    if (st.type === 'confirm') return `${i + 1}. 等你确认`;
    return `${i + 1}. 提交到 git`;
  };

  // ------------------------------------------------ 流程定义
  function norm(b) {
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) throw new Error('给流程起个名字');
    const steps = (Array.isArray(b.steps) ? b.steps : []).slice(0, MAX_STEPS).map((s, i) => {
      if (!TYPES.includes(s.type)) throw new Error(`第 ${i + 1} 步类型不对`);
      if (s.type === 'job' && s.job && typeof s.job === 'object') {
        // 不用模板：只存执行者设置，任务说明到跑的时候用这次的「需求」
        // 老窗口没有传勾选状态，和旧的已保存线路一样处理，避免漏掉人工确认。
        const j = normJob({ ...s.job, prompt: '-', cwd: b.cwd || '~' }, true);
        delete j.prompt; delete j.cwd;
        const x = { type: 'job', job: j, note: String(s.note || '').slice(0, 2000) };
        if (s.tests === true) {
          if (j.mode !== 'write') throw new Error(`第 ${i + 1} 步：写验收测试要选「可改文件」`);
          // 写的是验收测试本身：在起点上挂是对的，不跑验收命令，改由你过目批准
          x.tests = true; j.verify = ''; j.needs_approval = true; delete j.lock;
        }
        if (s.lockFrom != null) x.lockFrom = Number(s.lockFrom);
        return x;
      }
      if (s.type === 'job') { if (!findTpl(String(s.tpl || ''))) throw new Error(`第 ${i + 1} 步：先选一个模板（没有就在派单表单里「存为模板」）`); return { type: 'job', tpl: findTpl(String(s.tpl)).id }; }
      if (s.type === 'review') {
        if (!EXEC[s.executor] && s.executor !== 'auto') throw new Error(`第 ${i + 1} 步：选一个审查的执行者`);
        const back = s.back === '' || s.back == null ? null : Number(s.back);
        return { type: 'review', executor: s.executor, focus: String(s.focus || '').slice(0, 500), back: Number.isInteger(back) ? back : null };
      }
      if (s.type === 'confirm') return { type: 'confirm', note: String(s.note || '').slice(0, 200) };
      return { type: 'commit' };
    });
    if (!steps.length) throw new Error('至少要有一步');
    if (!steps.some((s) => s.type === 'job')) throw new Error('至少要有一步「派单」');
    steps.forEach((s, i) => {
      if (s.type !== 'review') return;
      if (!steps.slice(0, i).some((x) => x.type === 'job')) throw new Error(`第 ${i + 1} 步：审查前面要先有一步派单`);
      if (s.back != null && (s.back >= i || !steps[s.back] || steps[s.back].type !== 'job')) throw new Error(`第 ${i + 1} 步：只能退回到它前面的某一步派单`);
    });
    steps.forEach((s, i) => {
      if (s.lockFrom == null) return;
      const src = steps[s.lockFrom];
      if (!Number.isInteger(s.lockFrom) || s.lockFrom >= i || !src || !src.tests) throw new Error(`第 ${i + 1} 步：只能锁定它前面「写验收测试」那一步的测试`);
      if (!s.job || s.tests || s.job.mode !== 'write') throw new Error(`第 ${i + 1} 步：锁定测试的这一步要是「可改文件」的做`);
      if (s.job.verify === '') throw new Error(`第 ${i + 1} 步：照测试做的这一步要跑验收命令`);
    });
    const taint = o.sourceOf(b);
    return { name, steps, ...(taint && { taint }), cwd: String(b.cwd || '').trim().slice(0, 300), maxLoops: Math.max(0, Math.min(3, Number.isInteger(b.maxLoops) ? b.maxLoops : 2)) };
  }
  // 内置流程用到时再生成（要等执行者表就绪）；生成不了（比如没有这家执行者）就不列
  let builtin = null;
  const builtins = () => (builtin ||= BUILTIN.flatMap((d) => { try { return [{ ...norm(d), id: d.id, builtin: true, runs: 0 }]; } catch { return []; } }));
  const all = () => [...list, ...builtins()];
  const findPipe = (k) => all().find((p) => p.id === k) || all().find((p) => p.name === k) || all().find((p) => k && p.name.includes(k));
  const needPrompt = (steps) => steps.some((s) => s.type === 'job' && s.job);
  const pipeBrief = (p) => ({ ...p, text: p.steps.map(stepText), needPrompt: needPrompt(p.steps), live: runs.some((r) => r.pipe === p.id && LIVE.has(r.status)) });
  const runBrief = (r) => ({ ...r, text: r.steps.map(stepText) });

  // ------------------------------------------------ 运行
  // 不用模板的派单：第一步直接用需求；后面的「做」告诉它前面的改动已经合进目录、在那基础上接着做
  function inlinePrompt(r, st) {
    const first = r.steps.findIndex((x) => x.type === 'job') === r.i;
    const note = st.note ? '\n\n## 这一步要做的\n' + st.note : '';
    if (first) return r.prompt + note;
    return `这是多环节线路「${r.name}」的第 ${r.i + 1} 步。前面几步的改动已经合进目录，先看一下现状，在它们的基础上接着做。\n\n## 需求\n` + r.prompt + note;
  }
  async function start(id, opt = {}) {
    // opt.def：按页面上画好的线路跑一次，不存成流程
    const p = opt.def ? { id: 'a' + Date.now().toString(36), ...opt.def, adhoc: true } : findPipe(String(id || ''));
    if (!p) throw new Error('没有这个流程：' + id);
    const prompt = String(opt.prompt || '').trim().slice(0, 20000);
    if (needPrompt(p.steps) && !prompt) throw new Error(`流程「${p.name}」里有不用模板的派单，要写这次的需求`);
    if (runs.some((r) => r.pipe === p.id && LIVE.has(r.status))) throw new Error(`流程「${p.name}」上一次还没走完`);
    const cwd = String(opt.cwd || p.cwd || '').trim();
    if (p.builtin && !cwd) throw new Error(`流程「${p.name}」要给目录（cwd）`);
    const steps = JSON.parse(JSON.stringify(p.steps));
    // 这次给的验收命令：填进没设验收的写单（写验收测试那一环除外），不改流程本身
    const verify = String(opt.verify || '').trim().slice(0, 500);
    if (verify) for (const s of steps) if (s.type === 'job' && s.job && s.job.mode === 'write' && !s.tests && s.job.verify === undefined) s.job.verify = verify;
    // 照测试做的那一环一定要有验收命令，不然锁定的测试没人跑；在派第一单之前就说，免得测试写完了才卡住
    for (const s of steps.filter(s => s.lockFrom != null && !s.job.verify)) {
      const target = s.job.node && s.job.project ? 'node:' + s.job.node + '/' + s.job.project : cwd;
      const registered = o.verifyFor?.(target);
      if (!registered) throw new Error(`流程「${p.name}」要有验收命令：这次给 verify（如 npm test），或先在控制台给这个目录保存验收命令`);
      if (target.startsWith('node:') || o.nodeOnly) s.job.verify = registered;
    }
    let stamp = Date.now();
    const ids = new Set(runs.map(x => x.id));
    while (ids.has('r' + stamp.toString(36))) stamp++;
    const r = { id: 'r' + stamp.toString(36), pipe: p.id, name: p.name, steps, cwd, maxLoops: p.maxLoops,
      prompt, ...(p.taint && { taint: p.taint }), adhoc: Boolean(p.adhoc), i: 0, status: 'running', cur: null, jobs: [], loops: 0, pending: null, lastWrite: null, redo: null, from: opt.from || 'page', sched: opt.sched || '', chat: opt.chat ? String(opt.chat).slice(0, 40) : '', via: opt.via ? String(opt.via).slice(0, 30) : '', startedAt: Date.now(), log: '' };
    rlog(r, `开始（${opt.from === 'schedule' ? '定时任务' : opt.from === 'claude' ? 'Claude 派的' : '手动'}）：` + r.steps.map((s, i) => stepText(s, i).replace(/^\d+\. /, '')).join(' → '));
    persist(RF, [...runs, r]);
    if (!p.adhoc) {
      p.runs = (p.runs || 0) + 1; p.lastAt = Date.now();
      if (!p.builtin) persist(PF, list, true); // 次数没存上也不能让用户以为没启动而再派一次
    }
    // 只建议期：人或 Claude 带需求开跑的流程，记一句队形建议（定时跑的不算）
    if (o.onStart && prompt && r.from !== 'schedule') { try { const s = await o.onStart(r, p); if (s) { r.sug = s.team; persist(RF, runs, true); } } catch { /* 建议出错不影响流程 */ } }
    kick();
    return r;
  }
  function markEnd(r, status, why) {
    r.status = status; r.endedAt = Date.now(); r.why = why || ''; r.cur = null;
    rlog(r, status === 'done' ? '流程走完' : status === 'stopped' ? '已终止' : '停下：' + why);
  }
  function notifyEnd(r) {
    const { status, why } = r;
    const tag = { done: '走完了', failed: '没走完：' + why, stopped: '已终止' }[status];
    event({ cwd: r.cwd, id: r.id }, `流程「${r.name}」${tag}`.slice(0, 200));
    if (onEnd) try { onEnd(r); } catch { /* 定时任务记账失败不影响 */ }
  }
  function end(r, status, why) { markEnd(r, status, why); notifyEnd(r); }
  const wait = (r, why, kind, job) => {
    // 从这一刻起算「等你」（流程里的单做完后可能还要先审查，不能按做完时间算）
    let x = null; try { x = kind === 'approve' && job ? find(job) : null; } catch { /* 单子不在了，不记 */ }
    if (x && !x.waitAt) x.waitAt = Date.now();
    r.status = 'waiting'; r.wait = { kind, job: job || '', why, at: Date.now() }; rlog(r, '等你：' + why); event({ cwd: r.cwd, id: r.id }, `流程「${r.name}」等你：${why}`.slice(0, 200)); };
  const next = (r) => { r.i++; r.cur = null; };
  function manualReview(r, target, why) {
    // 原因记在写文件的那一单上，从详情、MCP 或重启后继续都能看到。
    target.reviewRisk = why;
    save();
    next(r);
    wait(r, why, target.status === 'applied' ? 'confirm' : 'approve', target.id);
    r.wait.manual = true;
  }

  // 把流程里还没合并的改动合进目录；有风险就停下来等你批准。返回 true = 可以往下走
  async function mergePending(r) {
    if (!r.pending) return true;
    const j = find(r.pending);
    if (!j) { end(r, 'failed', '找不到待合并的任务，无法确认改动是否已获批准'); return false; }
    if (j.status === 'applied') { r.pending = null; return true; }
    if (j.status === 'applying') return false;
    if (j.status === 'rejected') { end(r, 'failed', `改动「${j.title}」被拒绝了`); return false; }
    if (j.status !== 'awaiting' && j.status !== 'conflict') { end(r, 'failed', '待合并的改动还没有获批，请核对任务状态'); return false; }
    const risk = risks(j);
    if (risk.length || j.status === 'conflict') {
      if (!(r.status === 'waiting' && r.wait && r.wait.job === j.id)) wait(r, `改动「${j.title}」要你批准（${j.status === 'conflict' ? '合并冲突' : risk[0]}）`, 'approve', j.id);
      return false;
    }
    const ok = await approve(j);
    if (!runs.includes(r) || !LIVE.has(r.status)) return false;
    if (j.status === 'applying') return false;
    if (!ok) { wait(r, `改动「${j.title}」合并冲突，要你处理`, 'approve', j.id); return false; }
    rlog(r, `已合并「${j.title}」`);
    r.pending = null;
    return true;
  }

  async function step(r) {
    // 等收手和派单一起结束；从工作步骤重新进入，后面的审查和批准也核对新版本。
    for (const id of [r.pending, r.cur].filter(Boolean)) {
      const old = find(id);
      if (old?.handedTo) {
        const row = r.jobs.findLast(x => x.id === id);
        if (!row) return end(r, 'failed', '找不到交棒前的流程步骤');
        r.i = row.step; r.cur = old.handedTo; r.status = 'running'; r.wait = null;
        if (r.pending === id) r.pending = null;
        if (r.lastWrite === id) r.lastWrite = null;
        r.jobs.push({ ...row, id: r.cur });
        rlog(r, '流程接着跟进交棒任务 ' + r.cur);
        return;
      }
      if (old?.stopReason) return;
    }
    // 在等你批准改动：你在任务详情 / 需要你处理里批了就接着走
    if (r.status === 'waiting') {
      if (r.wait && r.wait.kind === 'approve') {
        const j = find(r.wait.job);
        if (!j) return end(r, 'failed', '找不到等你批准的任务，请重新核对流程');
        if (j.status === 'applied') { r.status = 'running'; r.wait = null; if (r.pending === j.id) r.pending = null; rlog(r, '改动已批准，接着走'); return; }
        else if (j.status === 'rejected') { end(r, 'failed', `改动「${j.title}」被拒绝了`); return; }
        else if (j.status === 'failed' || j.status === 'cancelled' || j.status === 'timeout' || (TERMINAL.has(j.status) && !['awaiting', 'conflict'].includes(j.status))) {
          const reason = j.status === 'cancelled' ? `改动「${j.title}」已取消`
            : j.status === 'timeout' ? `改动「${j.title}」已超时`
            : `改动「${j.title}」失败：${(j.error || j.status).split('\n')[0].slice(0, 120)}`;
          end(r, 'failed', reason);
          return;
        }
        else return;
      } else return;
    }
    const st = r.steps[r.i];
    if (!st) { if (await mergePending(r)) end(r, 'done'); return; }

    if (st.type === 'job') {
      if (!r.cur) {
        if (!(await mergePending(r))) return; // 前一单先合进去，这一单在它的基础上做
        const t = st.job ? { name: exName(st.job.executor), job: { ...st.job, prompt: inlinePrompt(r, st) } } : findTpl(st.tpl);
        if (!t) return end(r, 'failed', `第 ${r.i + 1} 步的模板被删了`);
        // 退回到另一个派单步骤时，也要保留该步骤的人工确认要求。
        const needsApproval = t.job.needs_approval ?? Boolean(st.job);
        let lock;
        if (st.lockFrom != null) {
          // 写验收测试那一单已经批准合进目录（mergePending）；先提交，锁定要求文件在 HEAD 里
          const row = r.jobs.findLast((x) => x.step === st.lockFrom && x.kind === 'job');
          const tj = row && find(row.id);
          if (!tj) return end(r, 'failed', `第 ${st.lockFrom + 1} 步的任务记录没了`);
          const files = (tj.files || []).filter((f) => f.st !== 'D').map((f) => f.path);
          if (!files.length) return end(r, 'failed', `第 ${st.lockFrom + 1} 步没写出验收测试${tj.answer ? '（' + String(tj.answer).trim().replace(/\s+/g, ' ').slice(-200) + '）' : ''}，把需求补清楚再跑`);
          if (tj.status !== 'applied') return end(r, 'failed', `第 ${st.lockFrom + 1} 步的验收测试还没合进目录（${tj.status}）`);
          if (!tj.commit) {
            try { rlog(r, `已提交验收测试 ${(await commitJob(tj, tj.commitMsg || tj.title)).slice(0, 8)}`); }
            catch (e) { return end(r, 'failed', `提交验收测试失败：${e.message}`); }
          }
          if (files.length > LOCK_MAX) rlog(r, `验收测试有 ${files.length} 个文件，只锁前 ${LOCK_MAX} 个`);
          lock = files.slice(0, LOCK_MAX);
        }
        let j;
        const redo = r.redo?.step === r.i ? r.redo : null;
        const prev = redo && find(redo.from);
        // 旧运行没有 redo.review，意见来自最近刚退回的审查步骤。
        const review = redo && o.sourceParent(redo.review || r.jobs.findLast(row => row.kind === 'review')?.id || r.id);
        if (r.redo && r.redo.step === r.i && prev && prev.files && prev.files.length && TERMINAL.has(prev.status)) {
          j = await reworkJob(prev, { note: r.redo.note, upWhy: '被审查退回', needs_approval: needsApproval }, '流程', review);
          rlog(r, `第 ${r.i + 1} 步按审查意见返工（第 ${r.loops} 轮）→ 任务 ${j.id}`);
        } else {
          const note = r.redo && r.redo.step === r.i ? '\n\n---\n上一轮的审查意见：\n' + r.redo.note : '';
          j = await create({ ...t.job, ...(r.taint && { taint: r.taint }), ...(lock && { lock }), needs_approval: needsApproval, prompt: t.job.prompt + note, ...(note && prev ? { up: prev.id, upWhy: '被审查退回' } : {}), cwd: r.cwd || t.job.cwd, title: `${r.name} · ${st.tests ? '写验收测试' : t.name}`, from: r.from === 'schedule' ? 'schedule' : r.from, pipe: r.id, chat: r.chat, via: r.via }, { previous: prev, lastRun: review, step: prev ? 'rework' : undefined, ...(st.tests && { acceptTests: true }) });
          rlog(r, `第 ${r.i + 1} 步派给 ${exName(t.job.executor)} → 任务 ${j.id}`);
        }
        r.redo = null; r.cur = j.id; r.jobs.push({ step: r.i, id: j.id, kind: 'job' });
        return;
      }
      const j = find(r.cur);
      if (!j) return end(r, 'failed', `第 ${r.i + 1} 步的任务记录没了`);
      if (j.cascadeNext) {
        r.cur = j.cascadeNext; r.jobs.push({ step: r.i, id: r.cur, kind: 'job' });
        return;
      }
      if (j.autoRework?.cascade && j.autoRework.state === 'pending') return;
      if (!TERMINAL.has(j.status)) return;
      if (['awaiting', 'applied', 'done'].includes(j.status)) {
        if (j.mode === 'write' && j.files && j.files.length) { r.lastWrite = j.id; if (j.status === 'awaiting') r.pending = j.id; }
        rlog(r, `第 ${r.i + 1} 步完成（${j.files && j.files.length ? j.files.length + ' 个文件改动' : '没有文件改动'}）`);
        return next(r);
      }
      return end(r, 'failed', `第 ${r.i + 1} 步任务${j.status === 'cancelled' ? '被取消' : j.status === 'conflict' ? '合并冲突' : '失败'}：${(j.error || '').split('\n')[0].slice(0, 120)}`);
    }

    if (st.type === 'review') {
      if (!r.cur) {
        const target = r.lastWrite ? find(r.lastWrite) : null;
        if (!target && r.lastWrite) return end(r, 'failed', '找不到要审查的任务，请重新核对流程');
        if (!target) { rlog(r, `第 ${r.i + 1} 步：前面没有改动，跳过审查`); return next(r); }
        // 补丁读不出（哈希对不上）或太长看不完整：不让审查者半看着下结论，转人工
        let prompt;
        try { prompt = await reviewPrompt(target, st.focus); } catch (e) { return manualReview(r, target, e.message); }
        const rex = reviewer(st, target, r.jobs.filter((x) => x.of === target.id).map((x) => find(x.id)?.executor));
        if (!rex) return manualReview(r, target, NO_REVIEWER);
        let j;
        try { j = await create({ ...nodeFields(target), ...(r.taint && { taint: r.taint }), executor: rex, role: 'review', mode: 'read', prompt, cwd: target.cwd, title: `${r.name} · 审查`, from: r.from === 'schedule' ? 'schedule' : r.from, pipe: r.id, chat: r.chat, via: r.via }, { lastRun: target }); }
        catch (e) { return manualReview(r, target, '审查没有启动，请你核对改动：' + e.message); }
        r.cur = j.id; r.jobs.push({ step: r.i, id: j.id, kind: 'review', of: target.id });
        rlog(r, `第 ${r.i + 1} 步让 ${exName(rex)}${st.executor === 'auto' ? '（自动换一家）' : ''} 审查任务 ${target.id} → ${j.id}`);
        r.reviewer = rex;
        return;
      }
      const j = find(r.cur);
      if (!j) return end(r, 'failed', `第 ${r.i + 1} 步的审查记录没了`);
      if (!TERMINAL.has(j.status)) return;
      if (j.status === 'failed') return manualReview(r, find(r.lastWrite), `审查没能给出结论，请你查看任务 ${j.id} 后核对改动`);
      if (j.status !== 'done') return end(r, 'failed', `第 ${r.i + 1} 步审查没跑完：${(j.error || j.status).split('\n')[0].slice(0, 120)}`);
      const ans = String(j.answer || '');
      const v = verdictOf(ans);
      if (v === '通过') { rlog(r, `第 ${r.i + 1} 步审查通过`); return next(r); }
      if (!v) return manualReview(r, find(r.lastWrite), `审查没有给出唯一明确的最终结论，请你看过审查结果（任务 ${j.id}）再批准改动`);
      if (lesson) { try { lesson(r.lastWrite ? find(r.lastWrite) : null, ans, j.id); } catch { /* 记不上不影响流程 */ } }
      if (r.loops >= r.maxLoops) return end(r, 'failed', `审查 ${r.loops + 1} 次还没通过（最后一次见任务 ${j.id}）`);
      const back = st.back != null ? st.back : r.steps.map((s, k) => (s.type === 'job' && k < r.i ? k : -1)).filter((k) => k >= 0).pop();
      r.loops++;
      r.redo = { step: back, from: r.lastWrite, review: j.id, note: `审查者（${exName(r.reviewer || st.executor)}）的意见：\n` + ans.slice(-4000) };
      rlog(r, `第 ${r.i + 1} 步审查不通过，退回第 ${back + 1} 步返工（第 ${r.loops}/${r.maxLoops} 轮）`);
      r.pending = null; // 这版不合了，返工会在它的基础上改
      r.i = back; r.cur = null;
      return;
    }

    if (st.type === 'confirm') {
      next(r);
      wait(r, st.note || `第 ${r.i} 步：确认后继续`, 'confirm', r.pending || r.lastWrite || '');
      return;
    }

    if (st.type === 'commit') {
      if (!(await mergePending(r))) return;
      if (!runs.includes(r) || !LIVE.has(r.status)) return;
      const done = [];
      for (const x of r.jobs.filter((x) => x.kind === 'job')) {
        if (!runs.includes(r) || !LIVE.has(r.status)) return;
        const j = find(x.id);
        if (!j || j.status !== 'applied' || j.commit || !(j.files && j.files.length)) continue;
        try {
          const sha = await commitJob(j, j.commitMsg || j.title);
          if (!runs.includes(r) || !LIVE.has(r.status)) return;
          done.push(sha.slice(0, 8));
        } catch (e) {
          if (!runs.includes(r) || !LIVE.has(r.status)) return;
          return end(r, 'failed', `提交「${j.title}」失败：${e.message}`);
        }
      }
      if (!runs.includes(r) || !LIVE.has(r.status)) return;
      rlog(r, done.length ? `已提交 ${done.join('、')}` : '没有要提交的改动');
      return next(r);
    }
  }

  let busy = false;
  async function loop() {
    if (busy) return; busy = true;
    try {
      for (const file of pendingWrites) if (!persist(file, file === PF ? list : runs, true)) return;
      const position = r => JSON.stringify([r.i, r.status, r.cur, r.pending]);
      for (const r of runs.filter((x) => LIVE.has(x.status))) {
        for (let k = 0; k < 6 && runs.includes(r) && LIVE.has(r.status); k++) {
          const before = position(r);
          const dispatch = r.status === 'running' && !r.cur && ['job', 'review'].includes(r.steps[r.i]?.type);
          if (dispatch) {
            r.dispatching = true;
            if (!persist(RF, runs, true)) { delete r.dispatching; return; }
          }
          try { await step(r); } catch (e) { end(r, 'failed', '出错：' + e.message); }
          finally { delete r.dispatching; }
          if (!dispatch && position(r) === before) break;
          if (!persist(RF, runs, true)) return;
          if (position(r) === before) break;
        }
      }
    } finally { busy = false; }
  }
  const kick = () => setTimeout(loop, 50);
  setInterval(loop, 4000).unref();

  // ------------------------------------------------ 接口
  function needs() {
    return runs.filter((r) => r.status === 'waiting').map((r) => ({ kind: 'pipe', id: r.id, title: `流程「${r.name}」`, why: r.wait ? r.wait.why : '', job: r.wait ? r.wait.job : '', wait: r.wait ? r.wait.kind : '', at: r.wait ? r.wait.at : r.upd }));
  }
  const activeRunIds = () => new Set(runs.filter((r) => LIVE.has(r.status)).map((r) => r.id));
  async function handle(p, M, q, body, signedWindow, boardComment) {
    if (p === '/flow/pipes' && M === 'GET') return [200, { list: all().map(pipeBrief), max: MAX_PIPES, maxSteps: MAX_STEPS }];
    if (p === '/flow/runs' && M === 'GET') {
      if (q.get('id')) { const r = runs.find((x) => x.id === q.get('id')); if (!r) throw new Error('没有这次运行'); return [200, runBrief(r)]; }
      return [200, { list: retained(runs, 20).reverse().map(runBrief) }];
    }
    const b = await body();
    if (p === '/flow/pipes') {
      if (b.action === 'save') {
        if (builtins().some((x) => x.id === b.id || x.name === String(b.name || '').trim())) throw new Error('内置流程不能改，换个名字另存一份');
        const v = norm(b);
        const old = b.id ? list.find((x) => x.id === b.id) : list.find((x) => x.name === v.name);
        if (b.id && !old) throw new Error('没有这个流程');
        if (!old && list.length >= MAX_PIPES) throw new Error(`流程最多 ${MAX_PIPES} 个`);
        const x = old ? { ...old } : { id: 'p' + Date.now().toString(36), createdAt: Date.now(), runs: 0 };
        Object.assign(x, v, { upd: Date.now() });
        persist(PF, old ? list.map(y => y === old ? x : y) : [...list, x]);
        return [200, pipeBrief(x)];
      }
      const x = findPipe(String(b.id || b.name || ''));
      if (!x) throw new Error('没有这个流程');
      if (b.action === 'delete') {
        if (x.builtin) throw new Error('内置流程不能删');
        if (runs.some((r) => r.pipe === x.id && LIVE.has(r.status))) throw new Error('这个流程正在跑，先终止');
        // 删了流程、定时任务还指着它，到点就每次失败（幽灵定时）：先让人处理定时任务
        const using = o.schedsUsing ? o.schedsUsing(x.id) : [];
        if (using.length) throw new Error(`定时任务还在用这个流程：${using.slice(0, 5).join('、')}${using.length > 5 ? ` 等 ${using.length} 个` : ''}。先删掉或改掉这些定时任务`);
        persist(PF, list.filter(y => y !== x)); return [200, { ok: true }];
      }
      if (b.action === 'run') return [200, runBrief(await start(x.id, { from: b.from || 'page', cwd: b.cwd ? String(b.cwd) : '', prompt: b.prompt, verify: b.verify ? String(b.verify) : '', chat: b.chat, via: b.via }))];
      throw new Error('bad action');
    }
    if (p === '/flow/runs' && b.action === 'start') {
      const v = norm({ ...b, name: String(b.name || '').trim() || '临时线路' });
      return [200, runBrief(await start('', { def: v, prompt: b.prompt, from: b.from || 'page', cwd: v.cwd, chat: b.chat, via: b.via }))];
    }
    if (p === '/flow/runs') {
      // boardComment 只由已校验版本和来源的看板事务传入。HTTP 请求体不能提供这个参数。
      const r = boardComment?.job || runs.find((x) => x.id === b.id);
      if (!r || r.id !== b.id) throw new Error('没有这次运行');
      if (b.action === 'continue') {
        if (M !== 'POST') return [405, { error: '流程继续需要 POST' }];
        if (boardComment) return o.joinBoardComment(r, boardComment.text, boardComment.index) ?
          [200, { ok: true }] : [409, { error: '执行者不支持中途加入' }];
        if (r.status !== 'waiting') throw new Error('这次运行不在等你');
        if (b.by === 'feishu' && b.waitAt !== (r.wait?.at || r.upd)) throw new Error('这一步已经变了，请重新看卡片');
        if (r.wait && r.wait.kind === 'approve') throw new Error('这一步要先批准改动（在任务详情里点「批准并合并」）');
        if (!signedWindow && ((b.by !== 'feishu' && !mcpApprove()) || r.wait?.manual || r.steps[r.i - 1]?.type === 'review')) return [403, { error: '这一步需要人工确认，请转告用户到控制台查看并决定是否继续' }];
        const next = changeRun(r, v => { v.status = 'running'; v.wait = null; rlog(v, '你点了继续'); });
        kick(); return [200, runBrief(next)];
      }
      if (b.action === 'stop') {
        if (!LIVE.has(r.status)) throw new Error('已经结束了');
        if (r.dispatching) throw new Error('正在派单，请稍后再终止');
        const j = r.cur && find(r.cur);
        const stopped = changeRun(r, v => markEnd(v, 'stopped'));
        if (j && !TERMINAL.has(j.status)) cancelJob(j);
        notifyEnd(stopped); return [200, runBrief(stopped)];
      }
      if (b.action === 'delete') {
        if (LIVE.has(r.status)) throw new Error('还在跑，先终止');
        persist(RF, runs.filter(x => x !== r)); return [200, { ok: true }];
      }
      throw new Error('bad action');
    }
    throw new Error('not found');
  }
  function readyToApprove(j, signedWindow) {
    if (!j.pipe) return true;
    const r = runs.find((r) => r.id === j.pipe);
    // 线路已停止或历史记录已清理时，只有窗口能接管遗留补丁。
    if (!r || !LIVE.has(r.status)) return signedWindow;
    return r.status === 'waiting' && r.wait?.kind === 'approve' && r.wait.job === j.id && (!r.wait.manual || signedWindow);
  }
  function legacyParent(job) {
    const history = runs.find(r => r.id === job.pipe)?.jobs || [];
    const index = history.findIndex(row => row.id === job.id);
    const earlier = index < 0 ? [] : history.slice(0, index);
    if (job.role !== 'review') {
      const prior = earlier.at(-1);
      return prior?.kind === 'review' && o.sourceParent(prior.id);
    }
    const target = earlier.findLast(row => row.kind === 'job' && (!find(row.id) || find(row.id).files?.length));
    return target ? o.sourceParent(target.id) : { id: job.pipe, taint: { why: '审查目标来源未知' } };
  }
  function isAgyRun(id) {
    const r = runs.find((x) => x.id === id);
    if (!r) return false;
    const agyHost = o.agyHost || '反重力';
    const isAgyEx = typeof o.isAgyExecutor === 'function' ? o.isAgyExecutor : () => false;
    if (r.via === agyHost || isAgyEx(r.via)) return true;
    if (Array.isArray(r.steps) && r.steps.some((st) => isAgyEx(st?.executor) || isAgyEx(st?.job?.executor))) return true;
    if (Array.isArray(r.jobs) && r.jobs.some((row) => isAgyEx(find(row.id)?.executor))) return true;
    if (r.cur && isAgyEx(find(r.cur)?.executor)) return true;
    return false;
  }
  return { _tick: loop, runName: (id) => runs.find((r) => r.id === id)?.name || '', runSug: (id) => runs.find((r) => r.id === id)?.sug || '', NO_REVIEWER, legacyParent, handle, needs, start, activeRunIds, readyToApprove, findPipe, stepText, reviewPrompt, verdictOf, reviewerFor: (target, used) => reviewer({ executor: 'auto' }, target, used), isLive: (pid) => runs.some((r) => r.pipe === pid && LIVE.has(r.status)), isAgyRun };
};
