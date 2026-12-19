'use strict';
// ============================================================================
// 工作流页的「对话」：在页面上直接跟主控 Claude 说话，它用 flow 工具派单 / 查进展 / 批准 / 建定时任务。
//
//   每条消息跑一次 `claude -p --output-format stream-json --resume <会话>`（和工作台 CloudCLI 同一种用法），
//   所以对话就是一个普通的 Claude 会话：之后在终端里 `cc <账号> --resume <会话>` 也能接着聊。
//   - 这里的 Claude 只开 flow 工具和只读工具（Read / Grep / Glob），不直接改文件、不跑命令：改代码交给执行者
//   - 进展钩子（flow-hook.js）照常生效：每条消息都带上工作流的新变化
//   - 记录存 ~/.config/vpsc/flow/chats.json（最多 30 个对话，每个留最近 300 条）
//   - 回环版（本机控制，传了 local）：用本机装的官方 claude、用户自己登录的账号；flow 工具靠 --mcp-config 临时带上，
//     不改用户的 Claude 配置（从程序里调 claude mcp add 清过一次凭证）；目录可以是本机节点开放的项目
// ============================================================================
const childProcess = require('child_process');
const os = require('os');
const { inside } = require('./platform/index.js');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const { category } = require('./flow-size.js');
const picker = require('./flow-chat-pick.js');
const codeFork = require('./code-fork.js');
const { CHAT_MODEL_RE, CHAT_QUOTA_RE } = require('./flow-classify.js');
const { cacheStats, addModelCache } = require('./gateway-core.js');
const { ymd, hms } = require('./time.js');

// 只拼本轮给模型的消息。历史由会话续接，工作流进展仍由 UserPromptSubmit 按游标附上。
function latestPrompt(c, text, summary, quota, resuming = Boolean(c.sid)) {
  const now = Date.now();
  const status = [`北京时间 ${ymd(now)} ${hms(now)}`];
  if (quota) status.push('本轮额度：' + quota);
  if (c.queue?.length) status.push(`另有 ${c.queue.length} 条消息待发送`);
  if (summary) text = resuming
    ? '用户本轮消息：\n' + text + '\n\n之前的对话摘要：\n' + summary
    : '之前的对话摘要：\n' + summary + '\n\n用户本轮消息：\n' + text;
  return text + '\n\n【本轮状态】' + status.join('；');
}

module.exports = function flowChat({ HOME, CONF_DIR, NAME_RE, accounts, usage, ledger, size, learn, auth, getCfg, onReply, redact = s => s, spawn = childProcess.spawn, bin: binOverride, agy = {}, local = null, platformName = process.platform }) {
  // local：{ env: flow-mcp 要的环境变量, dirs: () => 本机节点开放的项目目录 }
  const WIN = platformName === 'win32';
  const terminals = new Map();
  const FILE = path.join(CONF_DIR, 'flow', 'chats.json');
  const RUN_MS = 30 * 60e3;
  const MAX_CHATS = 30, MAX_MSGS = 300, QUEUE_MAX = 5;
  const SYS = '你在用户 VPS 控制台「AI 工作流」页的对话框里，是工作流的主控。你自己不改文件、不跑命令：'
    + '要改代码 / 跑东西就用 flow 工具派给执行者（Codex / Cursor / OpenCode / Grok / 反重力），需要时并行派、用 wait=false 不干等；'
    + '查进展用 jobs / job_status / wait，批准 / 取消 / 重做用 control（批准只在用户明确说了时），定时任务用 schedule，任务模板用 templates，多步流程（派单→审查→确认→提交）用 pipes。'
    + '用户消息里的 @ 是在点名：@codex / @cursor / @opencode / @grok / @agy（反重力）= 指定派给这个执行者；@~/路径 = 在这个目录干；@模板:名字 = 按这个模板派（templates run）。'
    + '可以用 Read / Grep / Glob 看代码来写清任务说明。回复用中文，简短，说清派了哪几单、各自在干什么。';

  const AGY = require('./flow-chat-agy.js');
  let chats = [];
  try { chats = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { chats = []; }
  const procs = new Map(); // 对话 id → 子进程
  let saveT = null;
  function normalizeAttachments(raw) {
    if (!Array.isArray(raw) || !raw.length) return [];
    const out = [];
    for (const a of raw.slice(0, 20)) {
      if (typeof a === 'string') {
        const s = redact(a.trim()).slice(0, 500);
        if (s) out.push(s);
      } else if (a && typeof a === 'object' && !Array.isArray(a)) {
        const ref = {};
        for (const k of ['id', 'name', 'path', 'mime', 'kind', 'type']) {
          if (typeof a[k] === 'string' && a[k].trim()) ref[k] = redact(a[k].trim()).slice(0, 500);
        }
        if (Number.isFinite(a.size) && a.size >= 0) ref.size = Math.round(a.size);
        if (Object.keys(ref).length) out.push(ref);
      }
    }
    return out;
  }
  function nextQueueTime(queue) {
    const prev = Array.isArray(queue) && queue.length ? Math.max(...queue.map((x) => Number(x?.t) || 0)) : 0;
    return Math.max(Date.now(), prev + 1);
  }
  function matchesExpect(item, expect) {
    if (expect === undefined || expect === null || expect === '') return true;
    if (!item) return false;
    if (typeof expect === 'number') return Number(item.t) === expect;
    if (typeof expect === 'string') {
      return (Boolean(item.messageKey) && item.messageKey === expect)
        || (item.t != null && String(item.t) === expect);
    }
    if (typeof expect === 'object' && !Array.isArray(expect)) {
      let checked = false;
      if (expect.t !== undefined) { checked = true; if (Number(item.t) !== Number(expect.t)) return false; }
      if (expect.messageKey !== undefined) { checked = true; if (item.messageKey !== expect.messageKey) return false; }
      return checked;
    }
    return false;
  }
  function mergeAndWrite(targetChat) {
    let onDisk = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      if (Array.isArray(parsed)) onDisk = parsed;
    } catch { /* 首次写盘或文件尚未生成 */ }
    if (onDisk) {
      const byId = new Map(onDisk.filter((x) => x && x.id).map((x) => [x.id, x]));
      for (const c of chats) {
        if (!c || !c.id) continue;
        if (targetChat && c.id === targetChat.id) continue;
        const diskC = byId.get(c.id);
        if (diskC && (Number(diskC.upd) || 0) > (Number(c.upd) || 0) && !c.running && !procs.has(c.id)) {
          if (diskC.queueHold !== undefined) c.queueHold = Boolean(diskC.queueHold);
        }
      }
    }
    writeJson(FILE, chats.slice(-MAX_CHATS));
  }
  function save() {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      saveT = null;
      mergeAndWrite(null);
    }, 300);
  }
  function saveNow(targetChat = null) {
    clearTimeout(saveT);
    saveT = null;
    mergeAndWrite(targetChat);
  }
  function push(c, role, text, extra) {
    c.n = (c.n || 0) + 1;
    c.msgs.push({ n: c.n, role, text: redact(String(text)).slice(0, 40000), t: Date.now(), ...(extra || {}) });
    if (c.msgs.length > MAX_MSGS) c.msgs = c.msgs.slice(-MAX_MSGS);
    c.upd = Date.now(); save();
  }
  for (const c of chats) {
    if (c.running) { c.running = false; push(c, 'sys', '（控制台服务重启，上一条回复中断了）'); }
    delete c.forceDequeue; delete c.steer; delete c.stopped;
    if (c.queue?.length && !c.queueHold) {
      c.queueHold = true;
      push(c, 'sys', '服务重启，未发的 ' + c.queue.length + ' 条已留在草稿箱。请核对后手动发送。');
    }
  }
  const chatBrief = (c) => ({
    autoNext: c.autoNext, fixed: Boolean(c.fixed), pick: c.pick || '', model: c.model || '', effort: c.effort || '',
    id: c.id, title: c.title, cwd: c.cwd, slot: c.slot, sid: c.sid || '', running: Boolean(c.running),
    queueHold: Boolean(c.queueHold),
    queue: (c.queue || []).map((x) => x.text.slice(0, 200)),
    queueItems: (c.queue || []).map((x) => ({
      text: String(x.text || '').slice(0, 200),
      t: x.t,
      ...(x.messageKey && { messageKey: x.messageKey }),
      ...(x.model && { model: x.model }),
      ...(x.effort && { effort: x.effort }),
      ...(Array.isArray(x.attachments) && x.attachments.length && { attachments: x.attachments }),
    })),
    ...(c.forkOf && { forkOf: { id: c.forkOf.id, title: c.forkOf.title || '', n: c.forkOf.n } }),
    upd: c.upd, createdAt: c.createdAt,
  });
  function brief(c) {
    const base = chatBrief(c);
    if (c.master !== AGY.ID) return { ...base, master: 'claude', terminal: canTerminal(c), ...(terminals.has(c.id) && { terminalOpen: true }) };
    return { ...base, master: c.master, cwd: agyMaster.clean(c.cwd), terminal: agyMaster.canTerminal(c) && !terminals.has(c.id), ...(terminals.has(c.id) && { terminalOpen: true }) };
  }
  const find = (id) => { const c = chats.find((x) => x.id === id); if (!c) throw new Error('没有这个对话'); return c; };

  function pickDir(d) {
    let r;
    try { r = fs.realpathSync(String(d || HOME).replace(/^~(?=[\\/]|$)/, HOME)); } catch { throw new Error('目录不存在：' + d); }
    if (local) {
      const roots = [HOME, ...(local.dirs?.() || [])].filter((x) => x && path.isAbsolute(x));
      // 回环前端认这句的开头和路径（loop-task.js lpDirNotOpen），弹「把它加成项目」
      if (!roots.some((x) => inside(r, x))) throw new Error(`这个文件夹还没开放给回环：${r}\n在「设置 → 这台电脑」把它添加成项目再试；主目录（${HOME}）里的文件夹不用添加。`);
      return r;
    }
    if (r !== HOME && !r.startsWith(HOME + '/')) throw new Error('目录要在主目录里：' + r);
    return r;
  }
  // Windows：npm 装的只在 PATH 上放 claude.cmd（不经 shell 起不了），真程序在包里的 bin\claude.exe；和 local/node-config.js 同一张表
  function winClaude() {
    const apps = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs');
    return [...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map((x) => path.join(x, 'claude.exe')),
      path.join(os.homedir(), '.local', 'bin', 'claude.exe'), path.join(apps, 'claude-code', 'claude.exe'),
      path.join(apps, 'claude-code', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')];
  }
  const claudeBin = () => binOverride || (WIN ? winClaude() : [path.join(HOME, '.local/bin/claude'), '/usr/local/bin/claude'])
    .find((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile());

  // 工具调用显示成一句人话
  const TOOL_NAME = { dispatch: '派单', executors: '查执行者', jobs: '看任务列表', job_status: '查任务', wait: '等任务', control: '操作任务', schedule: '定时任务' };
  function toolText(name, a) {
    const n = String(name || '').replace(/^mcp__flow__/, '');
    a = a || {};
    if (n === 'dispatch') return `派单给 ${a.executor}${a.model ? '（' + a.model + '）' : ''}：${a.title || String(a.prompt || '').split('\n')[0].slice(0, 60)}${a.mode === 'write' ? ' · 可改文件' : ' · 只读'}${a.wait === false ? ' · 不等' : ''}`;
    if (n === 'control' && a.action === 'handoff') return '交棒任务 ' + a.id; // 备注由任务侧使用当单凭据过滤后记录
    if (n === 'control') return `${{ approve: '批准', reject: '拒绝', cancel: '取消', retry: '重做', delete: '删除' }[a.action] || a.action} 任务 ${a.id}${a.note ? '：' + a.note : ''}`;
    if (n === 'schedule') return `定时任务 · ${a.action}${a.title ? '：' + a.title : ''}${a.at ? ' ' + a.at : ''}${a.every_minutes ? ' 每 ' + a.every_minutes + ' 分钟' : ''}`;
    if (n === 'wait') return `等任务${a.ids && a.ids.length ? ' ' + a.ids.join('、') : '（全部在跑的）'}`;
    if (n === 'job_status') return '查任务 ' + a.id;
    if (TOOL_NAME[n]) return TOOL_NAME[n];
    if (n === 'Read') return '看文件 ' + String(a.file_path || '').replace(HOME, '~');
    if (n === 'Grep') return '搜索 ' + String(a.pattern || '').slice(0, 60);
    if (n === 'Glob') return '找文件 ' + String(a.pattern || '').slice(0, 60);
    return n;
  }

  // 账号 settings.json 里写的默认模型（没写就是空）
  function settingsModel(slot) {
    const dir = path.join(HOME, slot && slot !== 'default' ? '.claude-' + slot : '.claude');
    try { const m = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).model; return typeof m === 'string' && MODEL_RE.test(m) ? m : ''; } catch { return ''; }
  }
  // 最近一周自动模式下的轮数和降档轮数（心跳用：一直没降档 = 等于没生效）
  function pickStats(now = Date.now()) {
    const s = { n: 0, cheap: 0, why: {} };
    for (const c of chats) for (const m of c.msgs) {
      if (m.role !== 'user' || !m.auto || now - m.t > 7 * 864e5) continue;
      s.n++;
      if (m.auto === 'cheap') s.cheap++;
      else { const k = String(m.why || '').replace(/（.*）/, ''); s.why[k] = (s.why[k] || 0) + 1; }
    }
    return s;
  }

  // 用量逐次记，详情按对话累计。缓存写入也算输入，不改原来计费使用的 tok。
  function recordChat(c, row, inputs) {
    const turn = { channel: 'chat', ...cacheStats(), byModel: {} };
    const chat = { channel: 'chat', ...c.cache, byModel: { ...c.cache?.byModel } };
    for (const [model, counts] of inputs) {
      if (!cacheStats(counts).inputTotal) continue;
      for (const total of [turn, chat]) {
        Object.assign(total, cacheStats(counts, total));
        addModelCache(total.byModel, model || 'default', counts);
      }
    }
    if (turn.inputTotal) c.cache = chat;
    return usage?.record({ kind: 'chat', id: c.id, ...row, ...turn });
  }

  const agyMaster = AGY.master({ HOME, CONF_DIR, getCfg, local, accounts, recordChat, ledger, spawn, push, brief, save, saveNow, pickDir, handoffText, latestPrompt,
    system: local ? SYS.replace('用户 VPS 控制台', '用户本机控制台（回环）') : SYS, names: TOOL_NAME, redact,
    add(c) { chats.push(c); if (chats.length > MAX_CHATS) chats = chats.slice(-MAX_CHATS); }, enabled: true, ...agy });

  async function send(b, manualFrom, phone = false, messageKey) {
    let c = b.id ? find(b.id) : null;
    while (c?.autoNext && !terminals.has(c.id)) c = find(c.autoNext);
    if (c && terminals.has(c.id)) throw Object.assign(Error(terminalBusy), { status: 409 });
    let text = redact(String(b.text || '').trim());
    if (!text) throw new Error('消息是空的');
    if (text.length > 20000) throw new Error('消息太长');
    const fallback = messageKey && { key: messageKey, text };
    const bin = claudeBin();
    if (!bin) throw new Error(local ? '本机没找到 Claude Code（claude.exe）：先装好并在终端里登录自己的账号' : 'VPS 上没装 Claude Code');
    phone = phone || Boolean(c?.phone || manualFrom?.phone);
    if (phone && c) c.phone = true;
    const model = b.model !== undefined ? pickModel(b.model) : c?.pick;
    const effort = b.effort !== undefined ? pickEffort(b.effort, 'claude') : (c?.effort || '');
    const level = ['light', 'mid', 'heavy'].includes(b.level) ? b.level : '';
    const fixed = b.fixed ?? c?.fixed;
    const kind = b.kind === 'jobs' ? 'jobs' : '';
    const attachments = normalizeAttachments(b.attachments);
    const qKey = messageKey || (typeof b.messageKey === 'string' && b.messageKey.trim() ? b.messageKey.trim().slice(0, 120) : undefined);
    if (c?.running) {
      // 正在回：排队，等这一轮说完自动发（手动模式 queueHold 时留在草稿箱）；插话（steer）= 先停掉这一轮，马上发这条
      c.queue = c.queue || [];
      if (c.queue.length >= QUEUE_MAX) throw new Error(`已经排了 ${QUEUE_MAX} 条，等它说完再发`);
      const qItem = {
        text, kind, level,
        ...(b.model !== undefined && { model }),
        ...(b.effort !== undefined && { effort }),
        fixed,
        ...(attachments.length && { attachments }),
        t: nextQueueTime(c.queue),
        ...(qKey && { messageKey: qKey }),
      };
      if (b.steer) { c.queue.unshift(qItem); c.steer = true; const pr = procs.get(c.id); if (pr) kill(pr); }
      else {
        c.queue.push(qItem);
        if (c.stopped && !c.forceDequeue) c.queueHold = true;
      }
      saveNow(c);
      return brief(c);
    }
    if (c && b.model !== undefined) c.pick = model;
    if (c && b.effort !== undefined) c.effort = effort;
    if (c && b.fixed !== undefined) c.fixed = Boolean(b.fixed);
    const requested = !c && b.slot && b.slot !== 'auto' ? String(b.slot) : '';
    const checkSlot = (slot) => {
      if (slot && slot !== 'default' && (!NAME_RE.test(slot) || !fs.existsSync(path.join(HOME, '.claude-' + slot)))) throw new Error('没有这个 Claude 账号：' + slot);
    };
    checkSlot(requested);
    const cwd = c?.cwd || pickDir(b.cwd);
    const lock = c || manualFrom;
    if (lock) lock.running = true;
    const job = { id: c?.id, executor: 'claude', account: requested || (c && getCfg?.().chatAutoSwitch === false ? c.slot : ''), model };
    try {
      const r = accounts && await accounts.select(job, { claim: true, current: c?.slot, keep: Boolean(c), stale: require('./flow-acct-cost.js').INTERACTIVE_STALE_MS });
      if (r && !r.slot) throw new Error(r.reason);
      const slot = r?.slot || c?.slot || requested || 'default';
      checkSlot(slot);
      const old = manualFrom || (c && c.slot !== slot ? c : null);
      if (!c || old) {
        c = { id: 'c' + require('crypto').randomUUID(), title: text.split('\n')[0].slice(0, 40), cwd, slot, createdAt: Date.now(), msgs: [], n: 0, pick: model, effort: b.effort !== undefined ? effort : (old?.effort || ''), fixed: b.fixed ?? old?.fixed };
        if (phone) c.phone = true;
        chats.push(c);
        if (chats.length > MAX_CHATS) chats = chats.slice(-MAX_CHATS);
      }
      if (old) {
        c.title = ('接手 · ' + old.title).slice(0, 40); c.from = old.id; old.next = c.id;
        c.queue = old.queue; old.queue = [];
        c.queueHold = Boolean(old.queueHold);
        if (old.master === AGY.ID) old.autoNext = c.id;
        if (!manualFrom) {
          old.autoNext = c.id;
          push(old, 'sys', `当前账号放不下下一条，自动接手到 ${slot}：${r.reason}`);
          text = handoffText(old, slot) + '\n\n用户本轮消息：\n' + text;
        }
        old.running = false;
      }
      if (r) push(c, 'sys', (requested ? '指定' : old ? '接手到' : '本轮用') + '账号 ' + slot + '：' + r.reason);
      job.id = c.id;
      const cfg = getCfg?.() || {};
      const choice = { text, kind, level, auto: cfg.chatAuto !== false, fixed: fixed ?? c.fixed, isNew: !c.sid && !c.msgs.some(m => m.role === 'assistant'),
        ctx: c.ctx, pick: model, seen: c.dflt || settingsModel(c.slot), cheap: cfg.chatCheap, short: cfg.chatShort };
      c.running = true;
      // 关键词能判的（明显轻活 / 要拍板）直接用，判断不了才问便宜模型：每轮都起进程会多等几秒
      const sized = size && cfg.autoOpt?.router !== false && !picker.fixedDecision(choice) && ['判断不了', '不是短消息'].includes(picker.classify(text, kind).why)
        ? await size({ prompt: text, mode: 'read', role: 'chat', cwd, slot }) : null;
      let decision = picker.decide(choice, sized);
      const cls = sized?.cls || category({ prompt: text, role: 'chat', cwd });
      const base = level || sized?.level || (decision.cheap ? 'light' : 'mid');
      const modelAt = lv => lv === 'light' ? choice.cheap || picker.CHEAP_DEF : choice.seen;
      const adjustment = learn && cfg.autoOpt?.learn !== false && !model && !picker.fixedDecision(choice)
        ? await learn({ cls, level: base, modelAt, prompt: text, cwd }) : null;
      if (adjustment) decision = picker.decide(choice, adjustment);
      const prior = c.lastMeter;
      if (prior && cfg.autoOpt?.learn !== false && model && picker.rank(prior.model) > 0 &&
          picker.rank(decision.model || model) > picker.rank(prior.model) && c.msgs.findLast(m => m.role === 'user')?.text === text) {
        ledger?.strongerResend?.(prior);
      }
      return start(c, text, { quota: r?.reason && redact(r.reason), decision, sized, cls, level: adjustment?.level || base, adjustment, job, fallback });
    } catch (e) {
      if (lock) lock.running = false;
      if (c) c.running = false;
      if (accounts) await accounts.finish(job, false);
      throw e;
    }
  }
  function handoffText(old, slot) {
    const who = (s) => (s === 'default' ? '默认账号' : '账号 ' + s);
    let budget = 9000;
    const tail = [];
    for (const m of [...old.msgs].reverse()) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const t = String(m.text || '').trim(); if (!t) continue;
      const s = (m.role === 'user' ? '用户：' : '主控：') + (t.length > 1500 ? t.slice(0, 700) + ' …（中间省略）… ' + t.slice(-700) : t);
      if (budget - s.length < 0 && tail.length) break;
      budget -= s.length; tail.unshift(s);
      if (tail.length >= 8) break;
    }
    return `【接手】之前是${old.master === AGY.ID ? '反重力' : 'Claude'}主控，对话「${old.title}」用的是${who(old.slot || 'default')}，现在切到${who(slot)}让你接着做。`
      + '先读下面的节选和自动附上的工作流现状，用三五句话说清你理解的待办（哪些单在跑、哪些等审查 / 批准、下一步做什么）；已经派过的单不要重派，然后按待办接着做或等用户指示。\n\n'
      + '## 之前对话的最后几轮（节选）\n' + (tail.join('\n\n') || '（没有内容）');
  }
  function claudeOptions(c) {
    const env = require('./executor-caps.js').dropClaudeSession({ ...process.env, NO_COLOR: '1',
      VPSC_FLOW_VIA: c.phone ? '飞书对话' : '工作流页对话', VPSC_FLOW_CHAT: c.id, VPSC_FLOW_CHAT_SLOT: c.slot || 'default' });
    delete env.CLAUDE_CONFIG_DIR;
    if (c.slot !== 'default') env.CLAUDE_CONFIG_DIR = path.join(HOME, '.claude-' + c.slot);
    require('./executor-caps.js').dropGatewayEnv(env, c.slot !== 'default'); // 订阅号不吃全局 key / 中转地址
    const args = [];
    const bridge = { command: process.execPath, args: [path.join(__dirname, 'flow-mcp.js')] };
    // Claude Code 权限规则用 // 表示绝对路径，Windows 盘符 C: 写成 //c/。
    const absolute = d => '//' + d.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, x) => x.toLowerCase()).replace(/^\/+|\/+$/g, '');
    if (local) {
      // 飞书也要连回这一份本机控制面，不能依赖 MCP 默认继承进程环境。
      const vars = { ...local.env, VPSC_FLOW_VIA: env.VPSC_FLOW_VIA, VPSC_FLOW_CHAT: c.id };
      bridge.env = Object.fromEntries(Object.keys(vars).sort().map(k => [k, vars[k]]));
    }
    if (c.phone) {
      bridge.args.push('--feishu');
      args.push('--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { flow: bridge } }),
        '--allowedTools', 'mcp__flow', '--append-system-prompt', '你是飞书私聊里的工作流主控。用 flow 派单、查进展，按用户原话做。批准请用户点卡片，风险操作请到电脑控制台操作。');
    } else if (local) {
      // 本机：只带这一个 flow 工具（不读用户别的 MCP），控制台数据目录和 SSH 目录整个不许读
      const deny = [CONF_DIR, local.env?.VPSC_CONF_DIR, path.join(HOME, '.ssh')].filter(Boolean).map(d => 'Read(' + absolute(d) + '/**)');
      deny.push('Read(~/.ssh/**)');
      args.push('--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { flow: bridge } }),
        '--settings', JSON.stringify({ permissions: { deny: [...new Set(deny)] } }), '--allowedTools', 'mcp__flow', 'Read', 'Grep', 'Glob',
        '--append-system-prompt', SYS.replace('用户 VPS 控制台', '用户本机控制台（回环）'));
    } else {
      // Grep、Glob 的路径匹配也走 Read 规则。Bash 能间接读文件，整项拒绝并继续从 --tools 排除。
      const dirs = new Set(['~/.ssh']);
      for (const dir of [CONF_DIR, path.join(HOME, '.ssh')]) {
        dirs.add(absolute(dir));
        try { dirs.add(absolute(fs.realpathSync.native(dir))); } catch { /* 目录还没建立时保留原路径 */ }
      }
      const deny = ['Bash', ...[...dirs].flatMap(d => ['Read(' + d + ')', 'Read(' + d + '/**)'])];
      args.push('--tools', 'Read,Grep,Glob', '--settings', JSON.stringify({ permissions: { deny } }),
        '--allowedTools', 'mcp__flow', 'Read', 'Grep', 'Glob', '--append-system-prompt', SYS);
    }
    return { args, env };
  }

  const terminalBusy = '终端里还在聊，关了终端窗口再在这里发';
  function canTerminal(c) {
    return Boolean(local && WIN && /^[\w-]{1,128}$/.test(c.sid || '') && !c.running && !terminals.has(c.id));
  }
  function sessionLog(c) {
    const projects = path.join(HOME, c.slot && c.slot !== 'default' ? '.claude-' + c.slot : '.claude', 'projects');
    const name = c.sid + '.jsonl';
    const lookup = dir => {
      const file = path.join(projects, dir, name);
      if (fs.lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() &&
          fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    };
    // Claude 把 cwd 的每个非 ASCII 字母数字替成短横线。旧版目录名不同时，只接受唯一的同 sid 文件。
    try {
      const direct = lookup(c.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      if (direct) return direct;
    } catch (e) { if (e.code !== 'ENAMETOOLONG') throw e; }
    if (!fs.existsSync(projects)) return;
    const matches = fs.readdirSync(projects, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => lookup(e.name)).filter(Boolean);
    if (matches.length === 1) return matches[0];
  }
  function markWebOffset(c) {
    // 网页轮次另有 stream-json 入库；只在首次交接或网页回复结束时越过这段已保存的记录。
    const file = sessionLog(c);
    c.terminalOffset = file ? fs.statSync(file).size : 0;
    c.terminalLogSid = c.sid;
  }
  function terminalLine(c, line) {
    const row = JSON.parse(line);
    if (!row || row.isSidechain || row.isMeta || row.parent_tool_use_id) return;
    if ([row.sessionId, row.session_id].some(id => id && id !== c.sid)) return;
    const content = row.message?.content;
    const user = row.type === 'user';
    if (!user && row.type !== 'assistant') return;
    if (!user) c.ctx = picker.ctxOf(row.message?.usage) || c.ctx;
    for (const block of Array.isArray(content) ? content : [{ type: 'text', text: content }]) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
        push(c, user ? 'user' : 'assistant', block.text.trim(), { via: 'terminal' });
      else if (!user && block?.type === 'tool_use')
        push(c, 'tool', toolText(block.name, block.input), { via: 'terminal', tool: String(block.name || '').replace(/^mcp__flow__/, '') });
    }
  }
  async function importTerminal(c) {
    const file = sessionLog(c);
    if (!file) return;
    let start = c.terminalOffset || 0;
    const size = (await fsp.stat(file)).size;
    if (size < start) start = 0;
    if (size === start) return;
    const stream = fs.createReadStream(file, { start, end: size - 1 });
    let tail = Buffer.alloc(0);
    function consume(bytes) {
      try { terminalLine(c, bytes.toString('utf8')); } catch { /* 单条损坏不挡住后面的轮次。 */ }
    }
    for await (const chunk of stream) {
      const bytes = Buffer.concat([tail, chunk]);
      let off = 0, end;
      while ((end = bytes.indexOf(10, off)) !== -1) {
        consume(bytes.subarray(off, end));
        start += end - off + 1; c.terminalOffset = start; off = end + 1;
      }
      tail = bytes.subarray(off);
    }
    if (tail.length) { consume(tail); c.terminalOffset = size; }
  }
  function terminal(c) {
    if (!canTerminal(c)) throw Error('请在 Windows 本机等有会话号的对话回复结束后开终端');
    if (!require('./node-proto.js').safeSlot(c.slot || 'default')) throw Error('对话账号无效');
    const bin = claudeBin();
    if (!bin || /\.(bat|cmd)$/i.test(bin)) throw Error('未找到可直接运行的 Claude 程序');
    if (c.terminalLogSid !== c.sid) markWebOffset(c);
    const { args, env } = claudeOptions(c);
    // conhost 直接托管交互进程；参数数组交给系统，不经过 cmd 展开，监听的是整个窗口的寿命。
    const host = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
    const child = spawn(host, [bin, '--resume', c.sid, ...args], { cwd: c.cwd, env, detached: true, windowsHide: false, stdio: 'ignore' });
    trackTerminal(c, child);
  }
  function trackTerminal(c, child) {
    terminals.set(c.id, child);
    if (Number.isSafeInteger(child.pid)) c.terminalPid = child.pid;
    save();
    const listen = (child.once || child.on).bind(child);
    listen('error', () => finishTerminal(c, child, true));
    listen('exit', () => finishTerminal(c, child, false));
  }
  async function finishTerminal(c, owner, error) {
    // Windows 可以同时通知 error 和 exit；导入期间保持占用，避免 UI 在补录中途开新轮次。
    if (terminals.get(c.id) !== owner) return;
    terminals.set(c.id, 'importing');
    try {
      if (error) push(c, 'sys', '终端窗口没能打开', { err: true });
      else if (c.master !== AGY.ID) await importTerminal(c);
    } catch { push(c, 'sys', '终端会话记录读取失败', { err: true }); }
    finally { delete c.terminalPid; terminals.delete(c.id); save(); }
  }
  // 窗口可以活得比控制面久。重启后继续占用同一会话，直到窗口退出才恢复网页发送。
  for (const c of chats) {
    const pid = c.terminalPid;
    if (!Number.isSafeInteger(pid) || pid < 1 || !local || !WIN ||
        !/^[\w-]{1,128}$/.test(c.sid || '') || !require('./node-proto.js').safeSlot(c.slot || 'default')) continue;
    terminals.set(c.id, pid);
    const watch = () => {
      try { process.kill(pid, 0); } catch (e) {
        if (e.code === 'ESRCH') { finishTerminal(c, pid, false); return; }
      }
      setTimeout(watch, 1000).unref();
    };
    watch();

  }

  // o.force：便宜模型用不了，换回强模型重发（用户那条消息不重复记）
  function start(c, text, o = {}) {
    const bin = claudeBin();
    const d = o.force ? { cheap: false, model: '', auto: 'strong', why: o.force } : o.decision;
    // 降过档的对话，换回来要写明模型：只靠续会话的默认值，可能沿用上一轮的便宜模型
    const model = d.cheap ? d.model : o.job.model || (c.downed ? c.dflt || settingsModel(c.slot) || 'default' : '');
    if (d.cheap) c.downed = true;
    const strong = o.job.model || c.dflt || settingsModel(c.slot); // 周报估「省了多少」时和它比
    const tag = d.auto ? { why: d.why } : {};
    if (o.force) { const u = [...c.msgs].reverse().find((m) => m.role === 'user'); if (u) Object.assign(u, { auto: d.auto, why: d.why }); }
    else push(c, 'user', text, d.auto ? { auto: d.auto, why: d.why } : undefined);
    c.running = true; save();
    const { args, env } = claudeOptions(c);
    const usedCompact = !c.sid && Boolean(c.compactPending);
    const cliPrompt = latestPrompt(c, text, usedCompact && c.compactPending, o.quota);
    args.unshift('-p', cliPrompt, '--output-format', 'stream-json', '--verbose');
    if (model) args.push('--model', model);
    if (c.effort) args.push('--effort', c.effort);
    if (c.sid) args.push('--resume', c.sid);
    // Windows 没有进程组：不 detached（否则会弹控制台窗口），停的时候用 taskkill /T 连子进程一起结束
    const p = spawn(bin, args, { cwd: c.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !WIN, windowsHide: true });
    procs.set(c.id, p);
    const inputs = [];
    let buf = '', err = '', gotText = false, usedTool = false, dispatched = false, tok = null, cost = 0, costReported = false, isErr = false, errText = '';
    // 便宜模型撞额度 / 用不了，而且这一轮还没调过任何工具（重发不会重复派单 / 批准）
    const canRetry = (msg) => d.cheap && !usedTool && !c.stopped && !c.steer && CHAT_MODEL_RE.test(msg);
    const t0 = Date.now(), startN = c.n;
    const onLine = (l) => {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.session_id && !c.sid) {
        c.sid = e.session_id;
        if (usedCompact) delete c.compactPending;
      }
      if (e.type === 'system' && e.subtype === 'init' && e.model) { c.model = String(e.model); if (!c.pick && (!model || model === 'default')) c.dflt = c.model; }
      if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
        if (!e.parent_tool_use_id) {
          c.ctx = picker.ctxOf(e.message.usage) || c.ctx;
          if (usedCompact && c.compactions?.length && c.ctx > 0) c.compactions[c.compactions.length - 1].afterCtx = c.ctx;
        }
        for (const x of e.message.content) {
          if (x.type === 'text' && x.text && x.text.trim()) { push(c, 'assistant', x.text.trim(), { model: c.model || '', ...tag }); gotText = true; }
          else if (x.type === 'tool_use') {
            const tool = String(x.name || '').replace(/^mcp__flow__/, '');
            usedTool = true;
            if (tool === 'dispatch') dispatched = true;
            push(c, 'tool', toolText(x.name, x.input), { tool });
          }
        }
      } else if (e.type === 'user' && e.message && Array.isArray(e.message.content)) {
        for (const x of e.message.content) if (x.type === 'tool_result' && x.is_error) push(c, 'sys', '工具出错：' + (Array.isArray(x.content) ? x.content.map((y) => y.text || '').join('') : String(x.content || '')).slice(0, 300));
      } else if (e.type === 'result') {
        if (e.session_id) {
          c.sid = e.session_id;
          const u = c.msgs.findLast((m) => m.role === 'user');
          if (u && !u.sid) u.sid = c.sid;
        }
        const msg = e.is_error && String(e.result || (Array.isArray(e.errors) && e.errors.join('\n')) || '').slice(0, 500);
        if (msg) {
          const last = c.msgs[c.msgs.length - 1];
          const retry = canRetry(msg);
          if (last && last.role === 'assistant' && last.text.trim() === msg.trim()) { last.role = 'sys'; last.err = !retry; }
          else if (!retry) push(c, 'sys', msg, { err: true });
          if (!retry && CHAT_MODEL_RE.test(msg)) push(c, 'sys', '这个模型现在用不了：在输入框旁边换个模型（或输入 /model opus），再点「重发」。', { fix: 'model' });
        }
        else if (!gotText && e.result) push(c, 'assistant', String(e.result), { model: c.model || '', ...tag });
        // 同一轮若报告了多个模型，按明细记一次，不能再加一遍整轮的 usage。
        const parts = Object.entries(e.modelUsage || {}).filter(([, u]) => Number.isFinite(u?.inputTokens));
        if (!parts.length && e.usage) parts.push([c.model || model || c.pick, {}]);
        for (const [name, u] of parts) {
          const all = parts.length === 1 ? e.usage : null;
          inputs.push([name, { input: u.inputTokens ?? all?.input_tokens ?? all?.input,
            cacheRead: u.cacheReadInputTokens ?? all?.cache_read_input_tokens ?? all?.cached_input_tokens,
            cacheWrite: u.cacheCreationInputTokens ?? all?.cache_creation_input_tokens }]);
        }
        c.cost = (c.cost || 0) + (Number(e.total_cost_usd) || 0);
        if (Number.isFinite(e.total_cost_usd)) costReported = true;
        cost += Number(e.total_cost_usd) || 0; tok = usage ? usage.addTokens(tok, e) : null; isErr = Boolean(e.is_error); if (msg) errText += '\n' + msg;
      }
    };
    p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    const t = setTimeout(() => { kill(p); push(c, 'sys', '（超过 30 分钟，已停止）'); }, RUN_MS);
    t.unref();
    let ended = false;
    const fin = async (code) => {
      if (ended) return; ended = true; // error 和 exit 可能都来
      clearTimeout(t); if (buf) onLine(buf);
      procs.delete(c.id);
      if (c.terminalLogSid && /^[\w-]{1,128}$/.test(c.sid || '')) {
        try { markWebOffset(c); } catch { /* 记录暂不可读，保留上次确认的偏移。 */ }
      }
      const retry = (isErr && canRetry(errText)) || (Boolean(code) && !gotText && canRetry(err));
      if (auth && !retry) { if (code || isErr) auth.mark('claude', c.slot || 'default', redact(errText + '\n' + err)); else if (gotText) auth.ok('claude', c.slot || 'default'); }
      recordChat(c, { executor: 'claude', account: c.slot || 'default', model: c.model || c.pick || '', secs: Math.round((Date.now() - t0) / 1000), tok, cost, err: isErr || Boolean(code && !gotText), ...(d.auto ? { auto: d.auto, strong } : {}) }, inputs);
      const meter = Boolean(ledger) && getCfg?.()?.autoOpt?.ledger !== false;
      // 结束测量要再查一次额度，不等它：名额在 finish 的同步部分已让出，这一轮先结束、排队的下一条接着发，账本这一行等测量回来再记
      const measuring = accounts && !retry ? (async () => accounts.finish(o.job, !code && !isErr && !c.stopped && !c.steer, meter))()
        .catch(e => { console.error('对话账号用量结算失败', c.id, e?.message || e); return null; }) : null;
      const turn = o.turn || { start: t0, tok: null, cost: 0 };
      if (meter) {
        if (tok) turn.tok = usage.addTokens(turn.tok, { usage: { input: tok.in, output: tok.out, cached_input_tokens: tok.cached } });
        turn.cost = costReported && turn.cost !== null ? turn.cost + cost : null;
      }
      const recordTurn = result => {
        if (!meter) { delete c.lastMeter; return; }
        const meta = c.lastMeter = { id: c.id + '-' + startN, cls: o.cls, model: c.model || c.pick || '', trial: o.adjustment?.trial };
        const row = { ...meta, routed: Boolean(o.sized), learned: Boolean(o.adjustment && !o.adjustment.monitorOnly),
          struggled: Boolean(o.force), level: o.force ? 'mid' : o.level, phone: c.phone, account: c.slot || 'default',
          secs: Math.round((Date.now() - turn.start) / 1000), tok: turn.tok, cost: turn.cost, result };
        if (!measuring) return ledger.chat({ ...row, quota: null });
        void measuring.then(quota => ledger.chat({ ...row, quota })).catch(() => { /* 账本追加失败已在 ledger 里报心跳 */ });
      };
      if (!retry) recordTurn(c.stopped || c.steer ? 'abandoned' : isErr || (code && !gotText) ? 'failed' : 'completed');
      if (!retry && !code && !isErr && !c.stopped && !c.steer && usedCompact) delete c.compactPending;
      c.running = false;
      if (retry) {
        push(c, 'sys', `便宜模型现在用不了（${(errText || err).trim().split('\n').pop().slice(0, 120)}），换回强模型重发`);
        try { start(c, text, { ...o, turn, force: '便宜模型用不了，换回强模型' }); return; } catch (e) { c.running = false; if (accounts) await accounts.finish(o.job, false); recordTurn('failed'); push(c, 'sys', '重发没成：' + e.message, { err: true }); }
      }
      if (code && !c.stopped && !c.steer && !gotText) push(c, 'sys', `Claude 出错（退出码 ${code}）：${err.trim().split('\n').slice(-4).join(' ') || '没有输出'}` + (/login|auth|credit|unauthor/i.test(err) ? '（这个账号可能没登录或没额度，换个账号试试）' : ''), { err: true });
      if (c.phone && onReply && !c.steer && !c.stopped) {
        try {
          const failed = o.fallback && !dispatched && (isErr || code) && CHAT_QUOTA_RE.test(errText + '\n' + err);
          if (failed) {
            let m = c.msgs.findLast(m => m.n > startN && m.err);
            if (!m) {
              push(c, 'sys', errText.trim() || err.trim() || 'Claude 本轮额度不足', { err: true });
              m = c.msgs.at(-1);
            }
            onReply(c, { ...m, fallback: o.fallback });
          } else for (const m of c.msgs) if (m.n > startN && (m.role === 'assistant' || m.err)) onReply(c, m);
        } catch { console.error('飞书回复未入队，请查看控制台对话'); }
      }
      const wasSteer = Boolean(c.steer);
      const forceDequeue = Boolean(c.forceDequeue);
      c.forceDequeue = false;
      if (c.steer) { push(c, 'sys', '（你插了话，这一轮先停下）'); c.steer = false; c.stopped = false; }
      else if (c.stopped) {
        if (!forceDequeue && c.queue?.length) c.queueHold = true;
        push(c, 'sys', '（已停止）' + (!forceDequeue && c.queue?.length ? '，待发内容留在草稿箱，请核对后手动发送。' : ''));
        c.stopped = false;
      } else if (!(c.queue && c.queue.length && !c.queueHold)) {
        // 回完一轮：发一条事件（控制台在后台时弹 Windows 通知，开了手机提醒的推到手机）
        const rec = { t: Date.now(), ev: 'Chat', sess: '', cwd: c.cwd || '', msg: '本轮已结束，请到控制台查看', slot: c.slot || '', sid: c.id };
        fs.appendFile(path.join(CONF_DIR, 'events.jsonl'), JSON.stringify(rec) + '\n', () => {});
      }
      c.upd = Date.now(); save();
      // 排队的下一条接着发（手动模式 queueHold 时不自动出队，除非 queue-send / steer 明确触发）
      if (c.queue?.length && (!c.queueHold || forceDequeue || wasSteer)) {
        while (c.queue?.length) {
          const nx = c.queue.shift();
          saveNow(c);
          try { await send({ id: c.id, text: nx.text, kind: nx.kind, level: nx.level, ...(nx.model !== undefined && { model: nx.model }), ...(nx.effort !== undefined && { effort: nx.effort }), fixed: nx.fixed, ...(nx.attachments?.length && { attachments: nx.attachments }) }, null, false, nx.messageKey); break; }
          catch (e) {
            // 手机有自己的逐条回退路径，窗口的草稿需要留在原对话。
            if (!c.phone) {
              c.queue.unshift(nx); c.queueHold = true;
              push(c, 'sys', '没发出去，原文留在草稿箱。' + e.message, { err: true });
              saveNow(c);
              break;
            }
            push(c, 'sys', '排队的消息没发出去：' + e.message, { err: true });
            if (nx.messageKey) onReply?.(c, { ...c.msgs.at(-1), fallback: CHAT_QUOTA_RE.test(e.message) && { key: nx.messageKey, text: nx.text } });
          }
        }
      }
    };
    p.on('error', (e) => { err += e.message; fin(127); });
    p.on('exit', (code) => fin(code));
    return brief(c);
  }
  function kill(p) {
    if (!p) return;
    if (!(p.pid > 0)) { try { p.kill('SIGTERM'); } catch { /* 已退出 */ } return; }
    if (WIN) {
      const sys = process.env.SystemRoot || 'C:\\Windows';
      try { childProcess.execFile(path.join(sys, 'System32', 'taskkill.exe'), ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { try { p.kill(); } catch { /* 已退出 */ } }
      return;
    }
    try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch { /* 已退出 */ } }
    setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* 已退出 */ } }, 3000).unref();
  }

  const MODEL_RE = /^[\w.:\[\]-]{1,60}$/;
  const MASTER_EFFORTS = {
    claude: ['low', 'medium', 'high', 'xhigh', 'max'],
    agy: ['low', 'medium', 'high', 'xhigh', 'max'],
  };
  function pickModel(m) { m = String(m || '').trim(); if (m && !MODEL_RE.test(m)) throw new Error('模型名不对：' + m); return m; }
  function pickEffort(e, master = 'claude') {
    const v = e == null ? '' : String(e).trim();
    if (!v) return '';
    const ok = MASTER_EFFORTS[master] || [];
    if (!ok.includes(v)) {
      const label = master === AGY.ID ? '反重力主控' : 'Claude 主控';
      throw Object.assign(new Error(`${label}不支持思考强度「${v}」（可用：${ok.join(' / ') || '无'}）`), { status: 400 });
    }
    return v;
  }
  function desc(file) {
    let t = ''; try { t = fs.readFileSync(file, 'utf8').slice(0, 4000); } catch { return ''; }
    const fm = t.match(/^---\n([\s\S]*?)\n---/);
    const d = fm && fm[1].match(/^description:\s*["']?(.+?)["']?\s*$/m);
    if (d) return d[1].slice(0, 120);
    return (t.replace(/^---[\s\S]*?---/, '').split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '').slice(0, 120);
  }
  function listCmds(slot, cwd) {
    const slotRe = NAME_RE || /^[A-Za-z0-9_-]{1,32}$/;
    const s = String(slot || 'default');
    if (s !== 'default' && !slotRe.test(s)) {
      const err = new Error('账号名不合法');
      err.status = 400;
      throw err;
    }
    const slotDir = s !== 'default' ? path.join(HOME, '.claude-' + s) : path.join(HOME, '.claude');
    if (!inside(slotDir, HOME)) {
      const err = new Error('账号目录不合法');
      err.status = 400;
      throw err;
    }
    if (fs.existsSync(slotDir)) {
      let realHome, realSlot;
      try { realHome = fs.realpathSync(HOME); realSlot = fs.realpathSync(slotDir); } catch { realSlot = ''; }
      if (!realSlot || !inside(realSlot, realHome)) {
        const err = new Error('账号目录越界');
        err.status = 400;
        throw err;
      }
    }
    const dirs = [[slotDir, '账号']];
    if (cwd) { try { dirs.push([path.join(pickDir(cwd), '.claude'), '项目']); } catch { /* 目录不对就不列 */ } }
    const out = [], seen = new Set();
    for (const [d, where] of dirs) {
      const walk = (dir, pre) => {
        let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          if (e.isDirectory() && pre.split(':').length < 3) walk(path.join(dir, e.name), pre + e.name + ':');
          else if (e.isFile() && e.name.endsWith('.md')) { const n = pre + e.name.slice(0, -3); if (!seen.has(n)) { seen.add(n); out.push({ name: n, desc: desc(path.join(dir, e.name)), kind: '命令', where }); } }
        }
      };
      walk(path.join(d, 'commands'), '');
      // skills：skills/<名>/SKILL.md，从 claude.ai 同步的在 skills/synced/<编号>/<名>/SKILL.md，往下找 3 层
      const findSkills = (dir, depth) => {
        let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          const p = path.join(dir, e.name);
          let isDir = e.isDirectory(); if (e.isSymbolicLink()) { try { isDir = fs.statSync(p).isDirectory(); } catch { isDir = false; } }
          if (!isDir) continue;
          const f = path.join(p, 'SKILL.md');
          if (fs.existsSync(f)) {
            let nm = e.name; try { const m = fs.readFileSync(f, 'utf8').slice(0, 2000).match(/^name:\s*["']?([\w:.-]+)/m); if (m) nm = m[1]; } catch { /* 用目录名 */ }
            if (!seen.has(nm)) { seen.add(nm); out.push({ name: nm, desc: desc(f), kind: 'skill', where }); }
          } else if (depth < 3) findSkills(p, depth + 1);
        }
      };
      findSkills(path.join(d, 'skills'), 1);
    }
    return out.slice(0, 200);
  }

  async function handle(p, M, q, body, source) {
    try {
      if (p === '/flow/masters' && M === 'GET') return [200, { list: [
        { id: 'claude', available: Boolean(claudeBin()) }, { id: AGY.ID, available: await agyMaster.available(), setModel: true }, // setModel：发消息时能带 model（界面据此给不给选）
      ] }];
      if (p === '/flow/chat-cmds' && M === 'GET') return [200, { list: listCmds(q.get('slot') || 'default', q.get('cwd') || '') }];
      if (p === '/flow/chats' && M === 'GET') return [200, { list: chats.slice().sort((a, b) => b.upd - a.upd).map(brief) }];
      if (p === '/flow/chat' && M === 'GET') {
        const c = find(q.get('id')); const after = Number(q.get('after')) || 0;
        // 上下文用量环（回环第 6 批 C4）：ctx = 最近一轮主会话的输入 token；窗口 Claude 按模型（带 [1m] 的 100 万）、反重力取 ACP usage 的 size
        const ctxMax = c.master === AGY.ID ? c.ctxMax || 0 : /\[1m\]/i.test(c.model || c.pick || '') ? 1e6 : 2e5;
        return [200, { ...brief(c), cost: c.cost || 0, ctx: c.ctx || 0, ctxMax, ...(c.cache && { cache: c.cache }), ...(c.compactions?.length && { compactions: c.compactions }), msgs: c.msgs.filter((m) => m.n > after) }];
      }
      if (p === '/flow/chat' && M === 'POST') {
        const b = await body();
        if (b.action === 'send') {
          let c = b.id ? find(b.id) : null;
          if (!c && b.master && !['claude', AGY.ID].includes(b.master)) throw Error('未知主控');
          while (c?.autoNext && !terminals.has(c.id)) c = find(c.autoNext);
          if ((c ? c.master : b.master) === AGY.ID) {
            if (source === 'feishu') throw Error('反重力主控仅支持控制台对话');
            if (c && terminals.has(c.id)) return [409, { error: terminalBusy }];
            return [200, await agyMaster.send(b, c)];
          }
        }
        if (b.action === 'send') return [200, await send(b, null, source === 'feishu', source === 'feishu' && b.messageKey)];
        const c = find(b.id);
        if (c.master === AGY.ID && b.action === 'set') {
          if (b.effort === undefined && b.model === undefined) return [400, { error: '反重力主控使用会话模型' }];
          if (b.model !== undefined) {
            const want = b.model == null ? '' : String(b.model).trim();
            if (want && (!/^[\w./:-]{1,100}$/.test(want) || agyMaster.clean(want) !== want)) return [400, { error: '模型名无效' }];
            c.pick = want;
          }
          if (b.effort !== undefined) c.effort = pickEffort(b.effort, AGY.ID);
          save();
          return [200, brief(c)];
        }
        if (c.master === AGY.ID && b.action === 'stop') { agyMaster.stop(c); saveNow(c); return [200, brief(c)]; }
        if (b.action === 'terminal') {
          // 弹的是本机窗口：只认控制台窗口发来的（代理验过窗口会话才加 x-vpsc-window）
          if (source !== 'console') return [403, { error: '请在本机控制台窗口打开终端' }];
          if (terminals.has(c.id)) return [409, { error: terminalBusy }];
          if (c.master === AGY.ID) trackTerminal(c, agyMaster.terminal(c)); else terminal(c);
          return [200, brief(c)];
        }
        if (terminals.has(c.id) && ['stop','delete','handoff'].includes(b.action)) return [409, { error: '请先关闭终端窗口' }];
        if (c.master === AGY.ID && b.action === 'delete' && !c.running) agyMaster.remove(c);
        if (b.action === 'set') {
          if (b.model !== undefined) c.pick = pickModel(b.model);
          if (b.effort !== undefined) c.effort = pickEffort(b.effort, 'claude');
          if (b.fixed !== undefined) c.fixed = Boolean(b.fixed);
          save();
          return [200, brief(c)];
        }
        if (['queue-move', 'queue-send', 'queue-take', 'queue-hold'].includes(b.action) && source !== 'console') {
          return [403, { error: '请在控制台窗口操作草稿箱' }];
        }
        if (b.action === 'queue-hold') {
          if (typeof b.on !== 'boolean') return [400, { error: 'on 必须是布尔值' }];
          c.queueHold = b.on;
          c.upd = Date.now();
          saveNow(c);
          return [200, brief(c)];
        }
        if (b.action === 'queue-move') {
          c.queue ||= [];
          const from = Number(b.from), to = Number(b.to);
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) return [400, { error: '调序下标无效' }];
          if (from >= c.queue.length) return [b.expect !== undefined ? 409 : 400, { error: b.expect !== undefined ? '队列已变化，请刷新后重试' : '调序下标越界' }];
          if (to >= c.queue.length) return [400, { error: '调序目标下标越界' }];
          if (b.expect !== undefined && !matchesExpect(c.queue[from], b.expect)) return [409, { error: '队列已变化，请刷新后重试' }];
          if (from !== to) {
            const [item] = c.queue.splice(from, 1);
            c.queue.splice(to, 0, item);
          }
          c.upd = Date.now();
          saveNow(c);
          return [200, brief(c)];
        }
        if (b.action === 'queue-take') {
          c.queue ||= [];
          const i = Number(b.i);
          if (!Number.isInteger(i) || i < 0) return [400, { error: '队列下标无效' }];
          if (i >= c.queue.length) return [b.expect !== undefined ? 409 : 400, { error: b.expect !== undefined ? '队列已变化，请刷新后重试' : '队列下标越界' }];
          if (b.expect !== undefined && !matchesExpect(c.queue[i], b.expect)) return [409, { error: '队列已变化，请刷新后重试' }];
          const [item] = c.queue.splice(i, 1);
          c.upd = Date.now();
          saveNow(c);
          const taken = {
            text: item.text,
            attachments: Array.isArray(item.attachments) ? item.attachments : [],
            model: item.model ?? '',
            effort: item.effort ?? '',
            ...(item.kind && { kind: item.kind }),
            ...(item.level && { level: item.level }),
            ...(item.fixed !== undefined && { fixed: item.fixed }),
            t: item.t,
            ...(item.messageKey && { messageKey: item.messageKey }),
          };
          return [200, { ...brief(c), text: taken.text, attachments: taken.attachments, taken }];
        }
        if (b.action === 'queue-send') {
          if (terminals.has(c.id)) return [409, { error: '请先关闭终端窗口' }];
          c.queue ||= [];
          const i = Number(b.i);
          if (!Number.isInteger(i) || i < 0) return [400, { error: '队列下标无效' }];
          if (i >= c.queue.length) return [b.expect !== undefined ? 409 : 400, { error: b.expect !== undefined ? '队列已变化，请刷新后重试' : '队列下标越界' }];
          if (b.expect !== undefined && !matchesExpect(c.queue[i], b.expect)) return [409, { error: '队列已变化，请刷新后重试' }];
          if (c.running) {
            if (i > 0) {
              const [item] = c.queue.splice(i, 1);
              c.queue.unshift(item);
            }
            c.upd = Date.now();
            saveNow(c);
            if (c.master === AGY.ID) {
              agyMaster.stop(c, { forceDequeue: true });
            } else {
              c.stopped = true;
              c.forceDequeue = true;
              const pr = procs.get(c.id);
              if (pr) kill(pr);
            }
            return [200, brief(c)];
          }
          const [item] = c.queue.splice(i, 1);
          c.upd = Date.now();
          saveNow(c);
          // 没发出去（没登录、账号满、CLI 不在……）就放回原位，草稿不能丢
          const putBack = (e) => { c.queue ||= []; c.queue.splice(Math.min(i, c.queue.length), 0, item); c.upd = Date.now(); saveNow(c); throw e; };
          if (c.master === AGY.ID) {
            return [200, await agyMaster.send({
              id: c.id,
              text: item.text,
              ...(item.model !== undefined && { model: item.model }),
              ...(item.effort !== undefined && { effort: item.effort }),
              ...(item.attachments?.length && { attachments: item.attachments }),
              ...(item.messageKey && { messageKey: item.messageKey }),
            }, c).catch(putBack)];
          }
          return [200, await send({
            id: c.id,
            text: item.text,
            kind: item.kind,
            level: item.level,
            ...(item.model !== undefined && { model: item.model }),
            ...(item.effort !== undefined && { effort: item.effort }),
            fixed: item.fixed,
            ...(item.attachments?.length && { attachments: item.attachments }),
          }, null, false, item.messageKey).catch(putBack)];
        }
        if (b.action === 'unqueue') {
          c.queue ||= [];
          const i = Number(b.i);
          if (b.expect !== undefined) {
            if (!Number.isInteger(i) || i < 0 || i >= c.queue.length || !matchesExpect(c.queue[i], b.expect)) {
              return [409, { error: '队列已变化，请刷新后重试' }];
            }
          }
          if (Number.isInteger(i) && c.queue[i]) { c.queue.splice(i, 1); c.upd = Date.now(); saveNow(c); }
          return [200, brief(c)];
        }
        if (b.action === 'stop') {
          const pr = procs.get(c.id);
          if (pr) {
            c.stopped = true; c.steer = c.forceDequeue = false;
            if (c.queue?.length) c.queueHold = true;
            kill(pr); saveNow(c);
          }
          return [200, brief(c)];
        }
        if (b.action === 'handoff') {
          const slot = b.slot || 'default';
          const current = c.master || 'claude', target = b.master ?? current;
          if (c.running) return [409, { error: '请等当前回复结束' }];
          if (!['claude', AGY.ID].includes(target)) throw Error('未知主控');
          if (target === current && slot === c.slot) throw Error('请选择其他账号');
          const text = handoffText(c, slot);
          if (target === AGY.ID) {
            if (source === 'feishu' || c.phone) throw Error('反重力主控仅支持控制台对话');
            if (!await agyMaster.available()) throw Error('反重力主控不可用，请检查程序和登录状态');
            if (c.running || terminals.has(c.id)) return [409, { error: '请等当前回复或终端结束' }];
            return [200, await agyMaster.send({ text, slot }, null, c)];
          }
          return [200, await send({ text, slot, cwd: c.cwd, model: b.model ?? c.pick }, c, source === 'feishu')];
        }
        if (b.action === 'fork') return [200, await forkChat(c, Number(b.n))];
        if (b.action === 'delete') { if (c.running) throw new Error('还在回复，先停止'); chats = chats.filter((x) => x !== c); save(); return [200, { ok: true }]; }
        throw new Error('bad action');
      }
    } catch (e) { return [e.status || 400, { error: e.message }]; }
    return null;
  }
  const accountInUse = (slot, tool) => {
    const wantAgy = tool === AGY.ID;
    if (tool && !wantAgy && !require('./executor-caps.js').capsOf(tool).claudeEvents) return '';
    const c = chats.find((c) => (wantAgy ? c.master === AGY.ID : c.master !== AGY.ID) && c.slot === slot && (c.running || terminals.has(c.id)));
    return c ? '对话 ' + c.id : '';
  };
  function inspect(id) {
    const c = chats.find((x) => x.id === id);
    if (!c) return null;
    const ctxMax = c.master === AGY.ID ? c.ctxMax || 0 : /\[1m\]/i.test(c.model || c.pick || '') ? 1e6 : 2e5;
    const msgs = Array.isArray(c.msgs) ? c.msgs : [];
    const lastUser = msgs.findLast((m) => m.role === 'user');
    const lastAssistant = msgs.findLast((m) => m.role === 'assistant');
    return {
      ...brief(c),
      cost: c.cost || 0,
      ctx: c.ctx || 0,
      ctxMax,
      turns: msgs.filter((m) => m.role === 'user').length,
      terminalOpen: terminals.has(c.id),
      compactions: Array.isArray(c.compactions) ? c.compactions : [],
      lastTurn: { user: lastUser?.text || '', assistant: lastAssistant?.text || '' },
    };
  }
  // 从此处分叉（UX-C ①b）：留到这条回复所在的这一轮，开一个新对话；原对话不动。
  // Claude 主控：同一个会话号下的提问和会话文件对得上就截会话文件、换新会话号原样接上；
  // 对不上（终端里另聊过、压缩过、老对话没记会话号）或反重力主控：新对话第一句带上前面的对话记录
  async function forkChat(c, n) {
    const fault = (status, msg) => Object.assign(new Error(msg), { status });
    if (c.running) throw fault(409, '还在回复，等这一轮结束再分叉');
    if (terminals.has(c.id)) throw fault(409, '终端窗口开着，先关终端再分叉');
    const at = c.msgs.findIndex((m) => m.n === n);
    if (at < 0) throw fault(404, '没有这条消息');
    const nextUser = c.msgs.findIndex((m, i) => i > at && m.role === 'user');
    const kept = c.msgs.slice(0, nextUser < 0 ? c.msgs.length : nextUser);
    const u = kept.findLast((m) => m.role === 'user');
    if (!u) throw fault(400, '这条之前还没有提问');
    let conv = { ok: false, reason: c.master === AGY.ID ? '反重力主控只能带对话记录' : '这一轮没记下会话号' };
    if (c.master !== AGY.ID && u.sid) {
      const run = [];
      for (const m of c.msgs) {
        if (m.role !== 'user') continue;
        if (m.sid === u.sid) run.push(m); else if (m.n < u.n) run.length = 0; else break;
      }
      conv = await codeFork.forkClaudeLog({ home: HOME, slot: c.slot || 'default', cwd: c.cwd, sid: u.sid, texts: run.map((m) => String(m.text || '')), keep: run.indexOf(u) + 1 })
        .catch((e) => ({ ok: false, reason: String(e.message || e).slice(0, 120) }));
    }
    const d = structuredClone({ ...c, msgs: kept });
    for (const k of ['running', 'stopped', 'steer', 'next', 'autoNext', 'from', 'terminalLogSid', 'terminalOffset', 'compactPending', 'compactions', 'phone', 'downed', 'cache']) delete d[k];
    const now = Date.now();
    Object.assign(d, {
      id: 'c' + require('crypto').randomUUID(),
      title: ('分叉 · ' + (c.title || '')).slice(0, 40),
      sid: conv.ok ? conv.sid : '',
      queue: [], queueHold: false, ctx: 0, cost: 0,
      createdAt: now, upd: now,
      forkOf: { id: c.id, title: String(c.title || '').slice(0, 40), n: u.n },
    });
    if (!conv.ok) d.compactPending = forkCarry(c, kept);
    push(d, 'sys', '从「' + (c.title || '对话') + '」这一轮分叉，原对话不动。' + (conv.ok ? '对话原样接上。' : '对话没能原样接上（' + conv.reason + '），下一句会带上前面的对话记录。'));
    chats.push(d);
    if (chats.length > MAX_CHATS) chats = chats.slice(-MAX_CHATS);
    save();
    return brief(d);
  }
  // 接不上时带给新对话的对话记录（走压缩摘要那条路：没有会话号时第一句前面带上）
  function forkCarry(c, kept) {
    let budget = 9000;
    const tail = [];
    for (const m of [...kept].reverse()) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const t = String(m.text || '').trim(); if (!t) continue;
      const line = (m.role === 'user' ? '用户：' : '主控：') + (t.length > 1500 ? t.slice(0, 700) + ' …（中间省略）… ' + t.slice(-700) : t);
      if (budget - line.length < 0 && tail.length) break;
      budget -= line.length; tail.unshift(line);
    }
    return '（这是从对话「' + (c.title || '') + '」分叉出来的，下面是分叉前的对话记录）' + String.fromCharCode(10) + tail.join(String.fromCharCode(10, 10));
  }
  async function compact(id, summarize) {
    const fault = (status, msg) => Object.assign(new Error(msg), { status });
    const c = chats.find((x) => x.id === id);
    if (!c) throw fault(404, '没有这个对话');
    if (c.running) throw fault(409, '对话正在回复，等这一轮结束再压缩');
    if (terminals.has(c.id)) throw fault(409, '终端窗口开着，先关终端再压缩');
    const turns = (c.msgs || []).filter((m) => m.role === 'user').length;
    if (turns < 4) throw fault(409, '对话还短，不用压缩');
    const res = await summarize(c, { handoffText: () => handoffText(c, c.slot || 'default') });
    if (c.running || terminals.has(c.id)) throw fault(409, '对话状态已变化，请稍后再压缩');
    const beforeCtx = c.ctx || 0;
    const summary = redact(String(res?.summary || '').trim());
    if (!summary) throw fault(500, '压缩摘要为空');
    c.compactions = Array.isArray(c.compactions) ? c.compactions : [];
    c.compactions.push({ at: Date.now(), beforeCtx, turns, summary });
    c.sid = '';
    delete c.terminalLogSid;
    delete c.terminalOffset;
    c.ctx = 0;
    c.compactPending = summary;
    c.upd = Date.now();
    save();
    return {
      id: c.id,
      beforeCtx,
      turns,
      summary,
      fallback: Boolean(res?.fallback),
      compactions: c.compactions.length,
    };
  }
  return { handle, pickStats, accountInUse, inspect, compact, diagChats: () => chats };
};
