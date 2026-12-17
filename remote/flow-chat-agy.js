'use strict';
const fs = require('node:fs');
const path = require('node:path');
const platform = require('./platform/index.js');
const { accountHome, safeSlot } = require('./node-proto.js');
const { capsOf } = require('./executor-caps.js');
const { connect } = require('./acp-client.js');
const { decide, projectAccess, flowTool } = require('./acp-policy.js');
const { redactStyle } = require('./flow-private-output.js');
const { agyEnv } = require('./platform/account-cli.js');
const { storeDir } = require('./opencode-auth.js');
const ID = 'agy', HOST = capsOf(ID).name;
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function validateEffort(e) {
  const v = e == null ? '' : String(e).trim();
  if (!v) return '';
  if (!AGY_EFFORTS.includes(v)) {
    throw Object.assign(Error(`反重力主控不支持思考强度「${v}」（可用：${AGY_EFFORTS.join(' / ')}）`), { status: 400 });
  }
  return v;
}
const consoleOK = (os = process.platform) => os === 'win32';

function chatDir(conf, id, remove = false) {
  if (!/^c[\da-f-]{36}$/.test(id)) throw Error('对话编号无效');
  let base = conf;
  for (const part of ['flow', 'acp-cwd']) {
    base = path.join(base, part);
    try { fs.mkdirSync(base, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (!fs.lstatSync(base).isDirectory()) throw Error('对话目录无效');
  }
  const dir = path.join(base, id);
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st && !remove && st.isDirectory() && !fs.readdirSync(dir).length) return dir;
  if (st) fs.rmSync(dir, { recursive: st.isDirectory(), force: true });
  if (!remove) fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}
function permissions(home, conf, local, cfg, cwd) {
  const slots = fs.readdirSync(home).filter(n => /^\.(?:claude|codex)(?:-|$)/i.test(n));
  const profiles = path.join(home, '.agy-homes');
  const agySlots = fs.existsSync(profiles) ? fs.readdirSync(profiles).map(n => path.join(profiles, n)) : [];
  return projectAccess({ home, cwd, registered: [...(local?.dirs?.() || []), ...Object.keys(cfg?.verify || {})],
    configDirs: [conf, local?.env?.VPSC_CONF_DIR, process.env.VPSC_CONF_DIR], opencodeData: storeDir(home),
    slotDirs: [...slots.map(n => path.join(home, n)), ...agySlots, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME] });
}

function master({ HOME, CONF_DIR, getCfg, local, accounts, recordChat, ledger, spawn, bin, push, brief, save, saveNow = save, add, pickDir, handoffText, latestPrompt,
  system, names, redact, enabled, loggedIn, cleanUpdater = platform.cleanAgyUpdater, platformName = process.platform,
  retryDelay = 1500, timeout, maxTimeout, permissionTimeout = 5000 }) {
  const runs = new Map();
  function executable() {
    if (bin) return bin;
    try {
      const file = platform.accountExecutable(ID, HOME, CONF_DIR);
      if (file && fs.statSync(file).isFile()) { fs.accessSync(file, fs.constants.X_OK); return file; }
    }
    catch { /* 账号配置指向的 CLI 可能已经卸载。 */ }
    return '';
  }
  const clean = text => redactStyle(redact(text));
  const scrubEnv = (slot) => {
    const env = agyEnv({ ...process.env }, accountHome(HOME, ID, slot), { windows: true });
    for (const k of Object.keys(env)) if (/API_KEY$|TOKEN$|SECRET$|PASSWORD$|^VPSC_/i.test(k)) delete env[k];
    return env;
  };
  // 在终端接着聊（12-07 Windows 实测 agy --conversation <ACP 会话号> 能接上）：本机弹一个命令行窗口，
  // 用同一槽位环境、同一对话目录跑反重力自己的交互界面。那边改文件 / 跑命令由反重力当面问用户，不经白名单，也没有工作流工具。
  const canTerminal = (c) => consoleOK(platformName) && Boolean(c.sid) && !c.running;
  function terminal(c) {
    if (!consoleOK(platformName)) throw Error('只有 Windows 本机能开反重力终端');
    if (!c.sid) throw Error('这个对话还没有会话，先发一条');
    if (c.running || runs.has(c.id)) throw Error('等这轮回复结束再开终端');
    const command = executable();
    if (!command || /\.(cmd|bat)$/i.test(command)) throw Error('未找到可直接运行的反重力程序');
    if (!safeSlot(c.slot) || !/^[\w-]{1,128}$/.test(c.sid)) throw Error('对话信息无效');
    const dir = chatDir(CONF_DIR, c.id);
    // cmd 的 start 行：引号里 % ! ^ 仍会被展开，带这些字符的路径不拼
    if ([dir, command].some(s => /["%!^\r\n]/.test(s))) throw Error('路径里有命令行不支持的字符');
    const line = `"start "${HOST}主控" /WAIT /D "${dir}" "${command}" --conversation ${c.sid}"`;
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line],
      { cwd: dir, env: scrubEnv(c.slot), windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true });
    child?.unref?.();
    push(c, 'sys', '已在新终端窗口里接着这个会话：那边改文件、跑命令反重力会当面问你；聊完回这里再发');
    return child;
  }
  function stop(c, opts = false) {
    const run = runs.get(c.id);
    if (!run) return;
    const steer = typeof opts === 'boolean' ? opts : Boolean(opts?.steer);
    const forceDequeue = typeof opts === 'boolean' ? opts : Boolean(opts?.forceDequeue || opts?.steer);
    run.stopped = true;
    run.steer = steer;
    run.forceDequeue = forceDequeue;
    if (!forceDequeue && c.queue?.length) c.queueHold = true;
    run.abortConnect?.abort();
    if (run.client && !run.cancelTimer) {
      if (run.sessionId) run.client.cancel(run.sessionId);
      run.cancelTimer = setTimeout(() => { run.client.close().catch(() => push(c, 'sys', '结束进程树失败', { err: true })); }, 3000);
    }
  }
  async function sendNext(c) {
    const next = c.queue.shift();
    try { return await send(next, c); }
    catch {
      c.queue.unshift(next); c.queueHold = true;
      push(c, 'sys', '排队的消息没发出去，原文留在草稿箱。请检查账号和文件夹。', { err: true });
      saveNow(c);
      return brief(c);
    }
  }
  async function send(b, c, manual) {
    if (!enabled) throw Error('反重力主控未启用');
    let text = clean(String(b.text || '').trim());
    if (!text || text.length > 20000) throw Error('消息为空或过长');
    // 用户指定的模型（会话建好后用 session/set_model 换）；没带就沿用这个对话上次指定的
    const want = b.model == null ? '' : String(b.model);
    if (want && (!/^[\w./:-]{1,100}$/.test(want) || clean(want) !== want)) throw Error('模型名无效');
    const pick = b.model !== undefined ? want : ((c?.master === ID && c.pick) || '');
    const wantEffort = b.effort !== undefined ? validateEffort(b.effort) : undefined;
    const effort = wantEffort !== undefined ? wantEffort : ((c?.master === ID && c.effort) || '');
    if (c?.running) {
      c.queue ||= [];
      if (c.queue.length >= 5) throw Error('排队消息已满');
      const prevT = c.queue.length ? Math.max(...c.queue.map((x) => Number(x?.t) || 0)) : 0;
      const attachments = Array.isArray(b.attachments) ? b.attachments.slice(0, 20).map((a) => {
        if (typeof a === 'string') return clean(a.trim()).slice(0, 500);
        if (a && typeof a === 'object' && !Array.isArray(a)) {
          const ref = {};
          for (const k of ['id', 'name', 'path', 'mime', 'kind', 'type']) {
            if (typeof a[k] === 'string' && a[k].trim()) ref[k] = clean(a[k].trim()).slice(0, 500);
          }
          if (Number.isFinite(a.size) && a.size >= 0) ref.size = Math.round(a.size);
          return Object.keys(ref).length ? ref : null;
        }
        return null;
      }).filter(Boolean) : [];
      const qKey = typeof b.messageKey === 'string' && b.messageKey.trim() ? b.messageKey.trim().slice(0, 120) : undefined;
      const qItem = {
        text,
        ...(b.model !== undefined && { model: want }),
        ...(wantEffort !== undefined && { effort: wantEffort }),
        ...(attachments.length && { attachments }),
        t: Math.max(Date.now(), prevT + 1),
        ...(qKey && { messageKey: qKey }),
      };
      if (b.steer) { c.queue.unshift(qItem); stop(c, true); }
      else {
        c.queue.push(qItem);
        const active = runs.get(c.id);
        if (active?.stopped && !active.forceDequeue) c.queueHold = true;
      }
      saveNow(c); return brief(c);
    }
    const command = executable();
    if (!command || /\.(cmd|bat)$/i.test(command)) throw Error('未找到可直接运行的反重力程序');
    const requested = !c && b.slot && b.slot !== 'auto' ? b.slot : '';
    if (requested && !safeSlot(requested)) throw Error('账号名无效');
    let cwd;
    try { cwd = c?.cwd || manual?.cwd || pickDir(b.cwd); } catch { throw Error('请选择可用的项目目录'); }
    const lock = c || manual;
    const run = { stopped: false };
    if (lock) { lock.running = true; runs.set(lock.id, run); }
    const job = { executor: ID, mode: 'read', role: 'master', model: c?.model, account: requested || (getCfg?.()?.chatAutoSwitch === false ? c?.slot : '') };
    try {
      const choice = await accounts?.select?.(job, { claim: true, current: c?.slot, keep: !!c });
      const slot = choice ? choice.slot : requested || c?.slot || 'default';
      if (!safeSlot(slot) || clean(slot) !== slot || loggedIn && !await loggedIn(slot)) throw Error('没有可用的反重力账号');
      if (run.stopped && lock) {
        await accounts?.finish?.(job, false);
        runs.delete(lock.id); lock.running = false; save();
        if (lock.queue?.length && (!lock.queueHold || run.forceDequeue || run.steer)) {
          return sendNext(lock);
        }
        return brief(lock);
      }
      const old = manual || (c && c.slot !== slot ? c : null);
      if (!c || old) {
        c = { id: 'c' + require('node:crypto').randomUUID(), master: ID, cwd, slot, title: text.split('\n')[0].slice(0, 40), createdAt: Date.now(), msgs: [], n: 0 };
      }
      if (b.model !== undefined) c.pick = want;
      else if (pick) c.pick = pick;
      if (wantEffort !== undefined) c.effort = wantEffort;
      else if (effort) c.effort = effort;
      const dir = chatDir(CONF_DIR, c.id);
      const env = scrubEnv(slot);
      run.marker = require('node:crypto').randomUUID();
      env.VPSC_ACP_ROUND = run.marker;
      run.abortConnect = new AbortController();
      Object.assign(run, { command, env, quota: choice?.reason && clean(choice.reason) });
      if (lock) runs.delete(lock.id);
      runs.set(c.id, run);
      if (!c.n) add(c);
      if (old) {
        c.title = ('接手 · ' + old.title).slice(0, 40); c.from = old.id; old.next = c.id;
        c.queue = old.queue; old.queue = []; old.running = false;
        c.queueHold = Boolean(old.queueHold);
        if (manual && old.master !== ID) old.autoNext = c.id;
        if (!manual) { old.autoNext = c.id; text = handoffText(old, slot) + '\n\n用户本轮消息：\n' + text; }
        push(old, 'sys', '接手到账号 ' + slot);
      }
      push(c, 'user', text);
      c.running = true; job.id = c.id; save();
      void round(c, job, text, dir, run);
      return brief(c);
    } catch {
      if (lock) { runs.delete(lock.id); lock.running = false; }
      if (run.client) { runs.delete(c.id); await run.client.close(); }
      try { await accounts?.finish?.(job, false); } catch { /* 启动失败仅返回固定提示。 */ }
      throw Error('反重力主控未能启动，请检查账号与对话目录');
    }
  }
  async function round(c, job, text, dir, run) {
    const start = Date.now(), sid = c.sid;
    let client = null;
    let tok, failed = false, buffer = '', refused = false;
    const inputs = [];
    const tools = new Map();
    function flush() { if (buffer.trim()) push(c, 'assistant', clean(buffer)); buffer = ''; }
    try {
      const env = { VPSC_CONF_DIR: CONF_DIR, VPSC_AGENT_PORT: process.env.VPSC_AGENT_PORT || '7690', ...local?.env, VPSC_FLOW_VIA: HOST, VPSC_FLOW_CHAT: c.id };
      const params = { cwd: dir, mcpServers: [{ name: 'flow', command: process.execPath, args: [path.join(__dirname, 'flow-mcp.js')],
        env: Object.keys(env).sort().map(name => ({ name, value: env[name] })) }] };
      const conn = await connect({
        command: run.command, args: capsOf(ID).acp.command, cwd: dir, env: run.env, spawn, redact: clean,
        permissionTimeout, ...(timeout !== undefined && { timeout }), ...(maxTimeout !== undefined && { maxTimeout }),
      }, {
        sessionParams: params, sessionId: sid || '', mode: sid ? 'resume' : 'new',
        retries: 1, retryDelay, signal: run.abortConnect?.signal, isStopped: () => run.stopped,
        onClient(cl) { client = cl; run.client = cl; },
      });
      client = conn.client;
      run.client = client;
      const session = conn.session;
      if (run.stopped) return;
      const id = sid || session?.sessionId;
      if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || clean(id) !== id) throw Error();
      c.sid = id;
      const model = session?.models?.currentModelId;
      if (typeof model === 'string' && /^[\w./:-]{1,100}$/.test(model) && clean(model) === model) c.model = model;
      // 指定了模型、会话报的不是它：换过去。换不动（没有这个模型、对方不认这个请求、半天不回）就照会话自己的模型跑，说一声，下轮不再试
      if (c.pick && c.pick !== model && !run.stopped) {
        let timer;
        try {
          await Promise.race([client.setModel(id, c.pick), new Promise((_, no) => { timer = setTimeout(() => no(Error()), 15000); })]);
          c.model = c.pick;
        } catch { push(c, 'sys', '换不了指定的模型，这一轮用' + (c.model ? ' ' + c.model : '默认模型')); delete c.pick; }
        finally { clearTimeout(timer); }
      }
      // 思考强度：必须在换完模型之后设（换模型会重置 thought_level）；设不上不打断本轮，提示一句照默认跑
      if (c.effort && !run.stopped && typeof client.setConfigOption === 'function') {
        let timer;
        try {
          await Promise.race([
            client.setConfigOption(id, 'thought_level', c.effort),
            new Promise((_, no) => { timer = setTimeout(() => no(Error()), 15000); }),
          ]);
        } catch {
          push(c, 'sys', `当前模型不支持思考强度「${c.effort}」，这一轮按模型默认强度跑`);
        } finally {
          clearTimeout(timer);
        }
      }
      save();
      if (run.stopped) { client.cancel(id); return; }
      run.sessionId = id;
      // 摘要送到了才算数：压缩后第一轮如果开了新会话却没发成（c.sid 已记下），下一轮续接时照样带上
      const usedCompact = Boolean(c.compactPending);
      const promptBody = latestPrompt(c, text, c.compactPending, run.quota, Boolean(sid));
      const result = await client.prompt(id, sid ? promptBody : system + '\n本轮工作项目：' + clean(c.cwd) + '\n\n' + promptBody, {
        onUpdate(u) {
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
            // 整段攒着，到工具调用或本轮结束再推一条（和 Claude 主控按整块推一致）：
            // 原来按分句推，界面上一条回复碎成十几个气泡、列表和括号被拆开（12-09 真窗口走查）；整段脱敏也不会拆坏分块到达的令牌或邮箱。
            buffer += u.content.text;
            if (buffer.length > 30000) flush();
          } else if (u?.sessionUpdate === 'usage_update' && Number.isSafeInteger(u.used) && u.used >= 0) {
            c.ctx = u.used; tok = { in: u.used, out: 0, cached: 0 };
            if (Number.isSafeInteger(u.size) && u.size > 0) c.ctxMax = u.size;
          } else if (['tool_call', 'tool_call_update'].includes(u?.sessionUpdate)) {
            flush();
            const tool = tools.get(u.toolCallId);
            if (!tool && u.sessionUpdate === 'tool_call') {
              const d = decide(u, { roots: [], denied: [] });
              const name = d.allow && flowTool(u) || d.kind;
              tools.set(u.toolCallId, { name, label: names[name] || name });
              push(c, 'tool', names[name] || name, { tool: name });
            } else if (tool && ['completed', 'failed'].includes(u.status)) {
              push(c, 'tool', tool.label + (tool.denied ? ' · 已拒绝' : u.status === 'failed' ? ' · 失败' : tool.name === 'read' ? ' · 已读' : ' · 完成'), { tool: tool.name });
            }
          }
        },
        onPermission(call, options) {
          let policy = { roots: [], denied: [] };
          if (['read', 'search'].includes(call?.kind)) {
            try { policy = permissions(HOME, CONF_DIR, local, getCfg?.(), c.cwd); }
            catch { /* 目录清单读不到时，空根拒绝读，仍记录决定。 */ }
          }
          const d = decide(call, policy);
          const option = options.find(o => o.kind === (d.allow ? 'allow_once' : 'reject_once'));
          const allowed = d.allow && !!option;
          const tool = tools.get(call?.toolCallId);
          if (tool) tool.denied = !allowed;
          if (!allowed) refused = true;
          push(c, 'tool', clean([d.kind, allowed ? '放行' : '拒绝', '规则 ' + d.rule, d.location].join(' · ')), { tool: tool?.name || d.kind });
          return option?.optionId ?? null;
        },
      });
      if (usedCompact) {
        delete c.compactPending;
        if (c.compactions?.length && c.ctx > 0) c.compactions[c.compactions.length - 1].afterCtx = c.ctx;
      }
      const u = result?.usage;
      if (u) {
        const n = k => Number.isSafeInteger(u[k]) && u[k] >= 0 ? u[k] : 0;
        tok = { in: n('inputTokens'), out: n('outputTokens'), cached: n('cachedReadTokens') };
        // usage_update.used 是整个上下文的占用，只有最终用量可以分出缓存。
        inputs.push([c.model, { input: tok.in, cacheRead: tok.cached, cacheWrite: n('cachedWriteTokens') }]);
      }
    } catch { failed = !run.stopped; if (failed) push(c, 'sys', '反重力主控请求失败', { err: true }); }
    finally {
      flush();
      // 反重力有一步被拒后会把整轮取消、一句话不回（12-09 实测）：别让对话无声结束
      if (refused && !failed && !run.stopped && !c.msgs.some(m => m.role === 'assistant' && m.t >= start))
        push(c, 'sys', '有一步被本机规则拒了（上面标「拒绝」的那行），反重力随即停了这一轮，没有回复', { err: true });
      clearTimeout(run.cancelTimer);
      try {
        if (client) {
          try { await client.close(); }
          catch { push(c, 'sys', '结束进程树失败', { err: true }); }
          try { await cleanUpdater(client.pid, run.command, dir, run.marker); }
          catch { push(c, 'sys', '反重力后台更新进程清理失败', { err: true }); }
        }
        const secs = Math.round((Date.now() - start) / 1000);
        await recordChat(c, { executor: ID, role: 'master', account: c.slot, model: c.model || '', secs, tok, err: failed }, inputs);
        ledger?.chat({ id: c.id + '-' + c.n, executor: ID, account: c.slot, model: c.model, secs, tok, result: run.stopped ? 'abandoned' : failed ? 'failed' : 'completed' });
      } catch { push(c, 'sys', '反重力用量登记失败', { err: true }); }
      finally {
        // 不等结束测量（agy usage 约 10 秒）：名额在 finish 的同步部分已让出，这一轮先结束
        if (accounts?.finish) void (async () => accounts.finish(job, !failed && !run.stopped))().catch(() => { push(c, 'sys', '账号用量登记失败', { err: true }); save(); });
        if (run.stopped) push(c, 'sys', '（已停止）');
        runs.delete(c.id); c.running = false; save();
        if (c.queue?.length && (!c.queueHold || run.forceDequeue || run.steer)) {
          void sendNext(c);
        }
      }
    }
  }
  return { send, stop, clean, terminal, canTerminal, remove(c) {
    try { chatDir(CONF_DIR, c.id, true); } catch { throw Error('无法清理反重力对话目录'); }
  },
    async available() {
      try { const command = executable(); return !!(enabled && command && !/\.(cmd|bat)$/i.test(command) && await loggedIn?.()); }
      catch { return false; }
    } };
}
module.exports = { master, ID, HOST };
