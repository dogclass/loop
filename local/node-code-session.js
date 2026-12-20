'use strict';
// ============================================================================
// 节点侧 Code 模式会话运行器（CM-B，零依赖）：
//   - 复用 remote/code-driver.js（Claude / 反重力 / Codex 三家驱动与四档权限映射，不另写一套）
//   - 独立校验项目登记、子目录防越界/编码绕过、禁止「全部放开」权限档
//   - 序号去重（内存 + <dir>/code-dedup.json 原子落盘）：poll 重试 / 重连绝不重复发送同一轮
//   - 批准与提问挂起绝不超时放行；通过 /node/events 上报、通过 /node/poll 的 codeDecisions 收回决定
//   - 掉线恢复：续接 sid 仍在则直接续接；CLI 报会话不存在时发出「上下文已丢，从新对话开始」并以新对话只发当前这一条
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const configFile = require('./node-config.js');
const { assertProxyReady } = require('./slot-proxy.js');
const platform = require('../remote/platform/index.js');
const proto = require('../remote/node-proto.js');
const { codeAction } = require('../remote/window-proof.js');
const { acceptAction } = require('./node-approval.js');
const { writeJson } = require('../remote/jsonfile.js');
const { redactStyle } = require('../remote/flow-private-output.js');
const codeView = require('../remote/code-view.js');
const codeFork = require('../remote/code-fork.js');
const writeGate = require('../remote/code-write-gate.js'); // 存底不卡对话 I：轮前快照挂到写闸门后面
const GATE_TIMEOUT_MS = 10 * 60 * 1000; // 轮前快照到点还没拍好，这一轮按「不能一键恢复」放行
const {
  createCodeDriver,
  waitStartup,
  DRIVERS,
  classifyTool,
  stepExtras,
  extractFilePath,
  relToCwd,
} = require('../remote/code-driver.js');

const MAX_DEDUP = 500;
const EVENT_BYTES = 2 * 1024 * 1024, EVENT_COUNT = 1024, BATCH_BYTES = 256 * 1024 - 256;
const INTERACTIVE = new Set(['approval', 'approval_done', 'question', 'question_done']);
const fault = (status, message) => Object.assign(new Error(message), { status });

function createNodeCodeSessions({
  dir,
  owner = require('node:os').homedir(),
  hostPlatform = process.platform,
  post,
  abortSignal,
  getConfig,
  publicKey,
  executionMode = () => 'window',
  sensitive = () => false,
  log = () => {},
  onNeedFlush = () => {},
  codeBins = null,
  codeCliCaps = null,
  codeSpawn,
  codeExecFileSync,
  codeKillTree,
  codeAcpRetryDelay,
  codeAcpTimeout,
  codeAcpMaxTimeout,
  gitBin: customGitBin,
  canWindow = () => false, // 终端互切能不能在这台机器上开窗口（只有本机节点、不隔离账号时是 true）
  now = Date.now,
} = {}) {
  const dedupFile = path.join(dir, 'code-dedup.json');
  const gateWaitFile = path.join(dir, 'gate-waits.jsonl'); // 每轮 AI 第一次写时闸门让它等了多久（tools/gate-waits.js 汇总）
  const active = new Map(); // sessionId -> entry
  const pendingApprovals = new Map(); // aid -> { sessionId, turnN, seq, resolve }
  const pendingQuestions = new Map(); // qid -> { sessionId, turnN, seq, resolve }
  const finishedCache = new Map(); // dedupKey -> result payload
  let closing = false;

  // 加载持久化去重记录（防止节点重启后同一轮被重复执行）
  const dedupOrder = [];
  const dedupSet = new Set();
  let dedupError = '';
  try {
    const stat = fs.lstatSync(dedupFile, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size > 128 * 1024) throw Error();
      const saved = JSON.parse(fs.readFileSync(dedupFile, 'utf8'));
      if (!Array.isArray(saved?.keys) || saved.keys.length > MAX_DEDUP ||
          !saved.keys.every(k => typeof k === 'string' && /^cs[\w-]{6,64}:[1-9]\d{0,15}:[1-9]\d{0,15}$/.test(k))) throw Error();
      for (const k of saved.keys) if (!dedupSet.has(k)) { dedupSet.add(k); dedupOrder.push(k); }
    }
  } catch {
    dedupError = '节点去重记录损坏或无法读取，未执行，请检查 code-dedup.json 后重启节点';
  }

  function recordDedup(key) {
    const keys = [...dedupOrder, key].slice(-MAX_DEDUP);
    if (!writeJson(dedupFile, { keys }, 0, { durable: true })) return false;
    dedupSet.add(key);
    dedupOrder.push(key);
    while (dedupOrder.length > MAX_DEDUP) {
      const old = dedupOrder.shift();
      dedupSet.delete(old);
      finishedCache.delete(old);
    }
    return true;
  }

  function resolveBinsFromConfig() {
    if (codeBins && typeof codeBins === 'object') return codeBins;
    const cfg = getConfig?.();
    const out = {};
    for (const id of Object.keys(DRIVERS)) {
      const configured = cfg?.executors?.[id]?.bin;
      if (configured) out[id] = configured;
    }
    return out;
  }

  function resolveGitBin() {
    if (customGitBin) return customGitBin;
    try { return configFile.gitBinary(); } catch { return ''; }
  }

  function executorBaseEnv(executor, slot) {
    const cfg = getConfig?.();
    // N2 ④-2 / ②：PATH 最后接上回环自带的 node、简易 npm 和视频工具
    const base = require('./exec-tools.js').extendPath(configFile.cleanEnv(), dir, { platform: hostPlatform });
    const proxy = configFile.proxyEnv(configFile.executorProxy(cfg, executor, slot), process.env);
    return { ...base, ...proxy };
  }

  function safeRedact(text) {
    const s = redactStyle(String(text ?? ''));
    return sensitive(s) ? '[已打码]' : s;
  }

  const driverOptions = {
    HOME: owner,
    CONF_DIR: dir,
    getBins: resolveBinsFromConfig,
    cliCaps: codeCliCaps,
    platformName: hostPlatform,
    ...(codeSpawn && { spawn: codeSpawn }),
    ...(codeExecFileSync && { execFileSync: codeExecFileSync }),
    ...(codeKillTree && { killTree: codeKillTree }),
    ...(codeAcpRetryDelay !== undefined && { acpRetryDelay: codeAcpRetryDelay }),
    ...(codeAcpTimeout !== undefined && { acpTimeout: codeAcpTimeout }),
    ...(codeAcpMaxTimeout !== undefined && { acpMaxTimeout: codeAcpMaxTimeout }),
    redact: safeRedact,
    baseEnv: executorBaseEnv,
    now,
  };
  const driver = createCodeDriver(driverOptions);

  async function probeCaps() {
    // 无人值守时实际开轮才在本轮沙箱内探测，登记时由控制面显示协议默认档。
    if (executionMode() === 'bwrap') return null;
    await driver.ensureAllProbed();
    const list = driver.listCaps({ canTerminal: () => false });
    const out = {};
    for (const item of list) {
      out[item.id] = {
        available: Boolean(item.available),
        ...(item.unavailableReason && { unavailableReason: item.unavailableReason }),
        permModes: item.permModes,
        ...(item.nativeTodos !== undefined && { nativeTodos: item.nativeTodos }),
        ...(item.nativeTodosReason && { nativeTodosReason: item.nativeTodosReason }),
        ...(item.defaultToolsCount !== undefined && { defaultToolsCount: item.defaultToolsCount }),
      };
    }
    return out;
  }

  async function resolveProjectDir(cfg, projectId, subdir = '', signal) {
    if (!cfg || cfg.enabled === false) throw fault(403, '本机拒绝：节点已停用');
    const project = Array.isArray(cfg.projects) ? cfg.projects.find((p) => p.id === projectId) : null;
    if (!project) throw fault(403, '本机拒绝：项目未登记');
    proto.checkCodeSubdir(subdir || '');
    const { root } = await configFile.projectInfo(project.path, dir, { home: owner, requireGit: false, signal });
    signal?.throwIfAborted();
    if (!subdir) return { root, cwd: root, project };
    const candidate = path.resolve(root, subdir);
    let realTarget;
    try {
      realTarget = fs.realpathSync.native ? fs.realpathSync.native(candidate) : fs.realpathSync(candidate);
    } catch {
      throw fault(404, '本机拒绝：子目录不存在');
    }
    if (!fs.statSync(realTarget, { throwIfNoEntry: false })?.isDirectory()) {
      throw fault(400, '本机拒绝：目标不是目录');
    }
    if (!platform.inside(realTarget, root)) {
      throw fault(403, '本机拒绝：目录超出已登记项目范围');
    }
    const rel = path.relative(root, realTarget).split(path.sep).join('/');
    if (rel.split('/').some((seg) => /^\.git$/i.test(seg))) {
      throw fault(403, '本机拒绝：不允许访问 .git 目录');
    }
    return { root, cwd: realTarget, project };
  }

  function running() {
    const out = [];
    for (const entry of active.values()) {
      if (entry.discard) continue;
      out.push({
        sessionId: entry.sessionId,
        turnN: entry.turnN,
        seq: entry.seq,
        ...(entry.waitingId && { waitingId: entry.waitingId }),
      });
    }
    return out;
  }

  function hasActive() {
    for (const entry of active.values()) {
      if (!entry.discard) return true;
    }
    return false;
  }

  function release(entry) {
    if (entry.finished && entry.discard && active.get(entry.sessionId) === entry) {
      active.delete(entry.sessionId);
    }
  }

  // 按 node-proto.checkCodeEvents 的上限裁剪：驱动原样转来的 init / todos 等超长会让整批 400
  const cut = (v, n) => String(v ?? '').slice(0, n);
  function fitEvent(op, f) {
    if (op === 'init' && f.init && typeof f.init === 'object') {
      const i = f.init, o = {};
      if (Array.isArray(i.tools)) o.tools = i.tools.slice(0, 500).map((t) => cut(t, 120));
      if (Array.isArray(i.mcpServers)) o.mcpServers = i.mcpServers.slice(0, 100).map((m) => ({ name: cut(m?.name, 120), status: cut(m?.status, 60), ok: Boolean(m?.ok) }));
      if (Array.isArray(i.skills)) o.skills = i.skills.slice(0, 500).map((s) => ({ name: cut(s?.name, 120), ...(s?.desc !== undefined && { desc: cut(s.desc, 200) }) }));
      const SRCS = ['cli', 'skill', 'plugin', 'mcp', 'file'];
      if (Array.isArray(i.commands)) o.commands = i.commands.slice(0, 400).map((c) => ({ name: cut(c?.name, 120), ...(c?.desc && { desc: cut(c.desc, 200) }), src: SRCS.includes(c?.src) ? c.src : 'cli' }));
      if (Array.isArray(i.termCommands)) o.termCommands = i.termCommands.slice(0, 100).map((t) => cut(t, 120));
      if (Array.isArray(i.plugins)) o.plugins = i.plugins.slice(0, 100).map((t) => cut(t, 120));
      return { ...f, init: { ...i, ...o } };
    }
    if (op === 'activity') return { ...f, state: cut(f.state, 40), label: cut(f.label, 80) };
    if (op === 'todos' && Array.isArray(f.todos)) {
      return { todos: f.todos.slice(0, 200).map((t) => ({ id: cut(t?.id, 80), subject: cut(t?.subject, 300), activeForm: cut(t?.activeForm, 300), status: cut(t?.status, 40) })) };
    }
    return f;
  }
  // 批准卡 / 提问卡不能因为含私密字段整条丢掉：丢了这一轮会永远停在「等你批准」却看不到卡片
  function maskCard(v, keep) {
    if (Array.isArray(v)) return v.map((x) => maskCard(x, keep));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keep.has(k) ? x : maskCard(x, keep)]));
    return typeof v === 'string' && sensitive(v) ? '[已打码]' : v;
  }
  const CARD_KEEP = new Set(['aid', 'qid', 'turnN', 'kind', 'options', 'createdAt', 'multiSelect']);

  function pushEvent(entry, op, fields = {}) {
    if (entry.discard) return;
    if (op === 'allow_session' && String(fields.key || '').length > 120) return; // 控制面存不下，只在本轮生效
    let item = { evSeq: ++entry.evSeq, at: now(), op, ...fitEvent(op, fields) };
    let json = JSON.stringify(item);
    const isSecret = entry.isSecret || sensitive;
    if (isSecret(json)) {
      if (op !== 'approval' && op !== 'question') return;
      item = maskCard(item, new Set([...CARD_KEEP, 'evSeq', 'at', 'op']));
      json = JSON.stringify(item);
      if (isSecret(json)) return;
    }
    // 保留正在发送的前缀，断线重试不能改写同一 evSeq 的内容。给审批与提问单独留出两批空间。
    let bytes = Buffer.byteLength(json) + 1;
    const omit = bytes > BATCH_BYTES || (!INTERACTIVE.has(op) &&
      (entry.events.length >= EVENT_COUNT - 32 || entry.eventBytes + bytes > EVENT_BYTES - 2 * BATCH_BYTES));
    if (omit) {
      if (entry.omitted) return;
      item = { evSeq: item.evSeq, at: item.at, op: 'sys', text: '（节点待传记录过多或单条过大，已省略部分过程记录）' };
      bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    }
    if (entry.events.length >= EVENT_COUNT || entry.eventBytes + bytes > EVENT_BYTES) return;
    if (omit) entry.omitted = item;
    entry.events.push({ item, bytes });
    entry.eventBytes += bytes;
    onNeedFlush();
    return !omit;
  }

  // 控制面收不下这一轮时补交一条失败结果，免得会话停在「运行中」等 90 秒租约过期、再被误标成节点断开
  function failResult(spec, text) {
    const res = { v: 1, kind: 'code', sessionId: spec.sessionId, turnN: spec.turnN, seq: spec.seq, status: 'failed', errText: safeRedact(text).slice(0, 8000), changedFiles: [] };
    try { proto.checkCodeResult(res); } catch { return null; }
    return res;
  }

  async function deliver(entry) {
    try {
      while (entry.events.length && !entry.discard && !closing) {
        const batch = [];
        let size = 0;
        for (const { item, bytes } of entry.events) {
          if (size + bytes > BATCH_BYTES || batch.length === 200) break;
          batch.push(item);
          size += bytes;
        }
        await post('events', {
          v: 1,
          kind: 'code',
          sessionId: entry.sessionId,
          turnN: entry.turnN,
          seq: entry.seq,
          items: batch,
        }, abortSignal);
        if (entry.discard) return;
        entry.events.splice(0, batch.length);
        entry.eventBytes -= size;
        if (entry.omitted && batch.includes(entry.omitted)) entry.omitted = null;
      }
      if (!entry.result || entry.discard || closing) return;
      await post('result', entry.result, abortSignal);
      entry.discard = true;
      if (entry.postContextTask) {
        void entry.postContextTask();
        entry.postContextTask = null;
      }
    } catch (e) {
      if (e.status === 409 || e.status === 403 || e.status === 400) {
        const why = e.status === 400 && !entry.discard ? failResult(entry, '控制面拒收了节点上报的过程记录：' + (e.message || '格式不符')) : null;
        entry.discard = true;
        entry.events.length = 0;
        abortEntry(entry, '控制面拒绝或轮次已失效');
        if (why) void post('result', why, abortSignal).catch(() => { /* 控制面再按租约收尾 */ });
      }
    }
  }

  function sendEntry(entry) {
    if (entry.discard) { release(entry); return Promise.resolve(); }
    if (!entry.sending) {
      entry.sending = deliver(entry).finally(() => {
        entry.sending = null;
        release(entry);
      });
    }
    return entry.sending;
  }

  async function flush() {
    if (closing) return;
    await Promise.all([...active.values()].map(sendEntry));
  }

  function abortEntry(entry, reason = '用户停止了本轮') {
    if (!entry || entry.run.stopped) return;
    entry.run.stopped = true;
    entry.stoppedDuringStart = !entry.run.proc && !entry.run.acpClient && !entry.run.codexClient;
    entry.startup.abort();
    driver.cancelContextProbe(entry.sessionId);
    for (const [, w] of [...pendingApprovals.entries()]) {
      if (w.sessionId === entry.sessionId && w.turnN === entry.turnN && w.seq === entry.seq) {
        w.resolve({ decision: 'reject', reason });
      }
    }
    for (const [, w] of [...pendingQuestions.entries()]) {
      if (w.sessionId === entry.sessionId && w.turnN === entry.turnN && w.seq === entry.seq) {
        w.resolve({ cancelled: true, answers: {} });
      }
    }
    if (entry.run.proc) driver.killProc(entry.run.proc);
    if (entry.run.abortConnect) entry.run.abortConnect.abort();
    if (entry.run.acpClient) {
      try { if (entry.run.sessionId) entry.run.acpClient.cancel(entry.run.sessionId); } catch { /* 忽略取消异常 */ }
      const t = setTimeout(() => { entry.run.acpClient.close().catch(() => { /* 已关闭 */ }); }, 1500);
      t.unref?.();
    }
    if (entry.run.codexClient) {
      if (entry.run.threadId && entry.run.turnId) {
        void entry.run.codexClient.interruptTurn({ threadId: entry.run.threadId, turnId: entry.run.turnId });
      }
      const t = setTimeout(() => { entry.run.codexClient.close().catch(() => { /* 已关闭 */ }); }, 1500);
      t.unref?.();
    }
  }

  function startTurn(spec, cfg) {
    if (closing) return;
    let valid;
    try {
      valid = proto.checkCodeTurnSpec(spec);
    } catch (e) {
      log('拒收无效的 Code 轮次请求：' + e.message);
      const why = spec && typeof spec === 'object' && failResult(spec, '本机拒收这一轮：' + e.message + '（节点版本可能比控制面旧，更新节点后再试）');
      if (why) void post('result', why, abortSignal).catch(() => {});
      return;
    }
    const dedupKey = `${valid.sessionId}:${valid.turnN}:${valid.seq}`;
    const existing = active.get(valid.sessionId);
    if (existing && existing.turnN === valid.turnN && existing.seq === valid.seq) {
      // 同一轮正在跑，直接去重忽略
      return;
    }
    if (finishedCache.has(dedupKey)) {
      // 已跑完但回执可能丢在路上：只重交缓存的结果，绝不重跑
      const cached = finishedCache.get(dedupKey);
      void post('result', cached, abortSignal).catch(() => { /* 下次再试 */ });
      return;
    }
    if (dedupSet.has(dedupKey)) {
      // 节点重启或历史已执行过同一序号，绝不重跑
      log(`Code 轮次 ${dedupKey} 已执行过，跳过重复领取`);
      const why = failResult(valid, '节点重启前已经领过这一轮，结果没保存下来；为免重复执行不再重跑，请重新发送');
      if (why) void post('result', why, abortSignal).catch(() => {});
      return;
    }
    if (existing && !existing.finished) {
      // 同一会话有旧轮次仍在跑，不并行覆盖
      return;
    }

    let mode;
    try {
      mode = executionMode();
      if (mode === 'window') {
        acceptAction(dir, publicKey, codeAction('code-turn', cfg.name, valid), valid.windowProof, now());
      } else if (mode !== 'bwrap' || hostPlatform !== 'linux' || cfg.isolation !== 'bwrap') {
        throw Error('本机拒绝：Code 沙箱不可用');
      }
    } catch (e) {
      const message = safeRedact(e.message);
      log(message);
      const why = failResult(valid, message);
      if (why) void post('result', why, abortSignal).catch(() => {});
      return;
    }

    // 关键红线：在起任何进程之前先持久化去重序号
    if (dedupError || !recordDedup(dedupKey)) {
      const message = dedupError || '节点去重记录写入失败，未执行，请检查磁盘空间和目录权限';
      log(message);
      const why = failResult(valid, message);
      if (why) void post('result', why, abortSignal).catch(() => { /* 重领时再次拒绝 */ });
      return;
    }
    driver.cancelContextProbe(valid.sessionId);

    const entry = {
      mode, node: cfg.name,
      sessionId: valid.sessionId,
      turnN: valid.turnN,
      seq: valid.seq,
      dedupKey,
      evSeq: 0,
      events: [],
      eventBytes: 0,
      result: null,
      sending: null,
      finished: false,
      discard: false,
      waitingId: '',
      postContextTask: null,
      startup: new AbortController(),
      run: { stopped: false, proc: null, acpClient: null, codexClient: null, abortConnect: null },
    };
    active.set(valid.sessionId, entry);

    entry.task = executeNodeTurn(entry, valid, cfg).then((result) => {
      entry.finished = true;
      entry.result = result;
      finishedCache.set(dedupKey, result);
      return sendEntry(entry);
    }).catch((err) => {
      entry.finished = true;
      const msg = (entry.cleanText || safeRedact)(err?.message || '节点执行 Code 会话失败');
      entry.result = {
        v: 1,
        kind: 'code',
        sessionId: valid.sessionId,
        turnN: valid.turnN,
        seq: valid.seq,
        status: entry.run.stopped ? 'stopped' : 'failed',
        errText: msg,
        changedFiles: [],
      };
      finishedCache.set(dedupKey, entry.result);
      return sendEntry(entry);
    });
  }

  async function executeNodeTurn(entry, spec, cfg) {
    try { return await runNodeTurn(entry, spec, cfg); }
    finally {
      try { await entry.boxDriver?.close(); }
      finally {
        try { await entry.box?.close(); }
        finally { if (entry.imgDir) fs.rmSync(entry.imgDir, { recursive: true, force: true }); }
      }
    }
  }

  async function runNodeTurn(entry, spec, cfg) {
    const signal = entry.startup.signal;
    let imgDir = null;
    const images = [];
    let cwd, runCwd, turnDriver = driver;
    let refDirs = [];
    let permCap;
    const proxyCheck = configFile.proxyGuard(configFile.proxyEnv(configFile.executorProxy(cfg, spec.executor, spec.slot), process.env));
    const isSecret = entry.isSecret = (text) => sensitive(text) || Boolean(proxyCheck?.(text) || entry.box?.sensitive(text));
    const cleanText = entry.cleanText = (text) => {
      const s = redactStyle(String(text ?? ''));
      return isSecret(s) ? '[已打码]' : s;
    };
    const step = (label) => {
      if (!entry.run.stopped) pushEvent(entry, 'activity', { state: 'starting', label });
    };
    const stopped = () => {
      return { v: 1, kind: 'code', sessionId: spec.sessionId, turnN: spec.turnN, seq: spec.seq, status: 'stopped', changedFiles: [] };
    };

    try {
      step('核对项目目录');
      const resolved = await resolveProjectDir(cfg, spec.project, spec.subdir || '', signal);
      // 和派单一样：项目登记时允许的执行者才能跑
      if (Array.isArray(resolved.project.executors) && !resolved.project.executors.includes(spec.executor)) throw fault(403, '本机拒绝：项目未允许这个执行者');
      cwd = forkCwd(spec.forkId, spec.subdir) || resolved.cwd;
      for (const rp of spec.refProjects || []) {
        const r = await resolveProjectDir(cfg, rp, '', signal);
        refDirs.push(r.cwd);
      }
      runCwd = cwd;
      if (Array.isArray(spec.images) && spec.images.length) {
        imgDir = entry.imgDir = path.join(dir, 'code-img', spec.sessionId);
        fs.rmSync(imgDir, { recursive: true, force: true });
        fs.mkdirSync(imgDir, { recursive: true });
      }
      if (entry.mode === 'bwrap') {
        step('准备 Code 沙箱');
        const box = require('./linux-box.js');
        const { bin, reason } = driver.resolveBinInfo(spec.executor);
        if (!bin) throw Error(reason);
        const [cmd, args] = driver.directCommand(bin, []);
        entry.box = await box.codeTurn({ state: dir, owner, spec, work: cwd, refs: refDirs, imgDir,
          bin: { cmd, args }, resourceLimits: cfg.resourceLimits, spawn: codeSpawn, execFileSync: codeExecFileSync });
        runCwd = box.WORK;
        refDirs = entry.box.refDirs;
        turnDriver = entry.boxDriver = createCodeDriver({ ...driverOptions, ...entry.box.driverOptions, redact: cleanText });
      }
      step('探测权限');
      signal.throwIfAborted();
      await waitStartup(turnDriver.ensurePermProbed(spec.executor, step), signal);
      if (entry.run.stopped) return stopped();
      permCap = turnDriver.validatePermMode(spec.executor, spec.permMode).cap;
      if (spec.model) turnDriver.validateModel(spec.model);
      if (spec.effort) turnDriver.validateEffort(spec.effort, spec.executor);
      if (imgDir) {
        step('准备附件');
        const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
        for (const im of spec.images) {
          if (entry.run.stopped) return stopped();
          const r = await post('code-image', { v: 1, sessionId: spec.sessionId, turnN: spec.turnN, seq: spec.seq, aid: im.aid }, signal);
          signal.throwIfAborted();
          const buf = Buffer.from(String(r?.base64 || ''), 'base64');
          if (r?.aid !== im.aid || buf.length !== im.size || crypto.createHash('sha256').update(buf).digest('hex') !== im.sha256) throw fault(400, '图片下载不完整：' + im.name);
          const file = path.join(imgDir, im.aid + '.' + EXT[im.mime]);
          fs.writeFileSync(file, buf); // guard:ok 临时图片不是状态文件：sha256 核对过才写，跑完整个目录删掉
          const imagePath = entry.box?.imageDir ? path.posix.join(entry.box.imageDir, path.basename(file)) : file;
          images.push({ path: imagePath, mime: im.mime, name: im.name });
        }
      }
    } catch (e) {
      if (entry.run.stopped) return stopped();
      const msg = cleanText(e.message || '本机拒绝执行此 Code 会话');
      pushEvent(entry, 'sys', { text: msg, err: true });
      return {
        v: 1,
        kind: 'code',
        sessionId: spec.sessionId,
        turnN: spec.turnN,
        seq: spec.seq,
        status: 'failed',
        errText: msg,
        changedFiles: [],
      };
    }

    const gitBin = resolveGitBin();
    const gitEnv = hostPlatform === 'win32' ? process.env : configFile.cleanEnv();
    let startTree = null;
    // 控制面要了按轮快照（spec.snap，新版控制面才带）：和本机会话一样在节点仓库里建 refs/vpsc/code/<会话>/t<N>-start|end，
    // 好按轮 / 按文件撤销、回到这里、从此处分叉；没要就照旧只取临时树算改动清单
    let snap = null;
    const warnGit = text => {
      if (text) pushEvent(entry, 'sys', { text: cleanText(text), gitWarning: true });
    };
    // 写闸门（存底不卡对话 I）：控制面要了（spec.snap.gate，节点 hello 报了 codeWriteGate 才带）、执行者拦得住写，
    // 轮前快照就在后台拍，执行者先开跑，AI 第一次要改文件时才停下等；拦不住的（沙箱、旧版 Claude、Codex「自动」档）照旧先拍再开跑
    let gate = null;
    if (gitBin && spec.snap?.gate && turnDriver.gateSupport?.(spec.executor, spec.permMode)?.ok) {
      gate = writeGate.createGate({
        timeoutMs: GATE_TIMEOUT_MS,
        onChange(g, why) {
          if (why === 'first') writeGate.recordWait(gateWaitFile, g, { exec: spec.executor || '', where: 'node' });
          if (why === 'wait' && g.pending) pushEvent(entry, 'activity', { state: 'waiting_snap', label: '等存底完成才能改文件' });
          else if ((why === 'release' || why === 'state') && g.waitedOnce && !(g.pending && g.waiting)) pushEvent(entry, 'activity', { state: 'thinking', label: '思考中' });
          if (why === 'wait') g.waitedOnce = true;
        },
      });
      const onStop = () => gate.abort('本轮已停止');
      if (signal.aborted) onStop(); else signal.addEventListener('abort', onStop, { once: true });
      gate.progress({ phase: 'snapshot', done: 0, total: 0 });
      gate.job = (async () => {
        try {
          const st = await codeView.takeSnapshot(cwd, spec.sessionId, `t${spec.turnN}-start`, {
            bin: gitBin, env: gitEnv, sessionId: spec.sessionId, signal: gate.signal,
            withBase: spec.snap.base, parentCommit: spec.snap.prev, message: `turn ${spec.turnN} start`,
          });
          if (!gate.pending) return;
          gate.result = st;
          gate.open();
        } catch (e) {
          if (gate.signal.aborted) return;
          gate.fail('拍轮前快照失败：' + cleanText(e?.message || '未知错误').slice(0, 200));
        }
      })();
    }
    if (gitBin && !gate) {
      try {
        step('检查仓库');
        const opts = { bin: gitBin, env: gitEnv, sessionId: spec.sessionId, signal, step };
        if (spec.snap) {
          const st = await codeView.takeSnapshot(cwd, spec.sessionId, `t${spec.turnN}-start`, {
            ...opts, withBase: spec.snap.base, parentCommit: spec.snap.prev, message: `turn ${spec.turnN} start`,
          });
          snap = { isGit: st.isGit };
          warnGit(st.gitWarning);
          if (st.baseCommit) snap.base = st.baseCommit;
          if (st.commit) { snap.start = st.commit; startTree = st.tree; }
        } else {
          step('拍轮前快照');
          startTree = (await codeView.snapshotTree(cwd, opts)).tree;
        }
      } catch (err) {
        if (entry.run.stopped) return stopped();
        // 新控制面承诺了按轮撤销。非仓库由 takeSnapshot 返回 isGit:false，仓库快照出错则不能带病开跑。
        if (spec.snap) throw err;
        // 旧控制面只要改动清单，取不到临时树仍可用步骤汇总。
      }
    } else if (!gitBin && spec.snap) {
      snap = { isGit: false };
      warnGit('执行机找不到 Git。可以继续聊天，但没有快照，无法一键撤销改动。');
    }

    if (entry.run.stopped) return stopped();
    const slotProxy = configFile.hasSlotProxy(cfg, spec.executor, spec.slot || 'default');
    if (slotProxy) await assertProxyReady(slotProxy, { slot: spec.slot || 'default' });
    step('启动执行者');
    const allows = new Set(Array.isArray(spec.sessionAllows) ? spec.sessionAllows : []);
    let curSid = spec.sid || '';
    let curModel = spec.model || '';
    let contextLost = false;
    const stepFiles = new Map();

    const outcome = await turnDriver.runTurn({
      sessionId: spec.sessionId,
      turnN: spec.turnN,
      executor: spec.executor,
      cwd: runCwd,
      refDirs,
      slot: spec.slot || 'default',
      pick: spec.model || '',
      model: curModel,
      effort: spec.effort || '',
      sid: curSid,
      permMode: spec.permMode,
      permCap,
      promptText: spec.prompt,
      images,
      initialTodos: Array.isArray(spec.todos) ? spec.todos : [],
      allowFreshOnMissing: Boolean(spec.expectResume && spec.sid),
      run: entry.run,
      startupSignal: signal,
      ...(gate && {
        gate: {
          get pending() { return gate.pending; },
          wait: () => gate.wait(),
          // Claude 钩子没生效：开闸前就写了的，这一轮不能一键恢复（控制面收到 noSnap: 'hook' 后这个会话以后都先拍再开跑）
          hookMissed(toolName, { beforeOpen = true } = {}) { if (beforeOpen) gate.hookMissedBeforeOpen = true; gate.hookMissedOnce = true; },
        },
      }),
      onPid() {
        pushEvent(entry, 'activity', { state: 'thinking', label: '思考中' });
      },
      onSid(sid) {
        curSid = sid;
        pushEvent(entry, 'sid', { sid });
      },
      onModel(model) {
        curModel = model;
        pushEvent(entry, 'model', { model });
      },
      onInit(init) {
        pushEvent(entry, 'init', { init });
      },
      onActivity(state, label, detail) {
        pushEvent(entry, 'activity', { state, label, ...(detail && { detail: cleanText(detail).slice(0, 200) }) });
      },
      onText(text, model) {
        pushEvent(entry, 'text', { text: cleanText(text).slice(0, 100000), ...(model && { model }) });
      },
      onSys(text, extra = {}) {
        pushEvent(entry, 'sys', { text: cleanText(text).slice(0, 8000), ...(extra.err && { err: true }) });
      },
      onContextLost() {
        contextLost = true;
        curSid = '';
        pushEvent(entry, 'sys', { text: '上下文已丢，从新对话开始', contextLost: true });
      },
      onStepStart({ id, toolName, input, title, parent }) {
        const cls = classifyTool(toolName, input);
        const rawFile = extractFilePath(input);
        const relFile = rawFile ? relToCwd(rawFile, runCwd) : '';
        if ((cls.kind === 'create' || cls.kind === 'edit') && relFile) {
          stepFiles.set(relFile, { path: relFile, st: cls.kind === 'create' ? 'A' : 'M', add: 0, del: 0, bin: false });
        }
        pushEvent(entry, 'step_start', {
          step: {
            ...(id && { id: String(id).slice(0, 120) }),
            ...(typeof parent === 'string' && parent && { parent: parent.slice(0, 120) }),
            toolName: String(toolName || '').slice(0, 120),
            ...(title && { title: cleanText(title).slice(0, 200) }),
            ...(relFile && { file: cleanText(relFile).slice(0, 400) }),
            ...((input?.command || input?.CommandLine) && { command: cleanText(input.command || input.CommandLine).slice(0, 400) }),
            ...stepExtras(cls.kind, input, cleanText),
          },
        });
      },
      onStepEnd(stepId, status, extra = {}) {
        // 输出只截到协议上限，控制面再按自己的规则掐头留尾、算每轮预算
        const out = typeof extra.output === 'string' && extra.output ? cleanText(extra.output) : '';
        pushEvent(entry, 'step_end', { stepId: String(stepId || '').slice(0, 120), status: status === 'error' ? 'error' : 'done', ...(out && { output: out.length > 3000 ? out.slice(0, 1800) + '\n…（中间省略）…\n' + out.slice(-1000) : out }) });
      },
      onTodos(todos) {
        pushEvent(entry, 'todos', { todos });
      },
      onContext(patch) {
        pushEvent(entry, 'context', { patch });
      },
      onAllowSession(key) {
        allows.add(key);
        pushEvent(entry, 'allow_session', { key });
      },
      hasAllowKey(key) {
        return allows.has(key);
      },
      requestApproval(reqInfo) {
        const aid = 'ap-' + crypto.randomUUID();
        // 原文留在节点。打码、截断或原请求另有目标时，不能用展示文字代替原操作批准。
        const raw = reqInfo.rawFile;
        const command = reqInfo.command && cleanText(reqInfo.command).slice(0, proto.APPROVAL_COMMAND_MAX);
        const file = reqInfo.file && cleanText(reqInfo.file).slice(0, 300);
        // 只允许去掉原工作目录、开头的 ./ 或统一系统分隔符，不折叠上级目录。
        const relative = typeof raw === 'string' && raw.split(path.sep).join('/').replace(/^(?:\.\/)+/, '');
        const changed = raw && raw !== file && (!file || raw !== path.join(runCwd, file));
        const unverified = reqInfo.unverified || reqInfo.truncated || typeof reqInfo.tool !== 'string' ||
          typeof reqInfo.kind !== 'string' || command !== reqInfo.command || file !== reqInfo.file ||
          reqInfo.execCwd && reqInfo.execCwd !== runCwd ||
          changed && (!file || relative !== file);
        const card = {
          aid,
          turnN: spec.turnN,
          tool: String(reqInfo.tool || 'unknown').slice(0, 120),
          kind: String(reqInfo.kind || 'other').slice(0, 40),
          title: cleanText(reqInfo.title || reqInfo.tool || '需要批准').slice(0, 200),
          detail: cleanText(reqInfo.detail || '').slice(0, 500),
          ...(command && { command }),
          ...(file && { file }),
          ...(reqInfo.background && { background: true }),
          ...(reqInfo.disableSandbox && { disableSandbox: true }),
          ...((changed || reqInfo.phoneOnceOnly) && !unverified && { phoneOnceOnly: true }),
          ...(unverified && { unverified: true }),
          options: ['allow', 'allow_session', 'reject'],
          createdAt: now(),
        };
        if (!pushEvent(entry, 'approval', { approval: card })) return Promise.resolve({ decision: 'reject', reason: '节点无法传回审批请求，已拒绝' });
        entry.waitingId = aid;
        // 绝不超时自动放行：挂起直到控制面经 poll 返回 codeDecisions 或本轮被停
        return new Promise((resolve) => {
          pendingApprovals.set(aid, {
            sessionId: spec.sessionId,
            turnN: spec.turnN,
            seq: spec.seq,
            resolve(outcome) {
              pendingApprovals.delete(aid);
              if (entry.waitingId === aid) entry.waitingId = '';
              pushEvent(entry, 'approval_done', { aid });
              resolve(outcome);
            },
          });
        });
      },
      requestQuestion(rawQuestions) {
        const qid = 'qa-' + crypto.randomUUID();
        const questions = (Array.isArray(rawQuestions) ? rawQuestions : []).map((q, idx) => ({
          id: String(q.id || idx).slice(0, 80),
          header: cleanText(q.header || '').slice(0, 80),
          question: cleanText(q.question || q.prompt || '').slice(0, 1000),
          multiSelect: Boolean(q.multiSelect || q.multi_select),
          options: (Array.isArray(q.options) ? q.options : []).map((o) => ({
            label: cleanText(typeof o === 'string' ? o : (o.label || o.value || '')).slice(0, 200),
            description: cleanText(typeof o === 'object' && o?.description ? o.description : '').slice(0, 300),
          })),
        }));
        const card = { qid, turnN: spec.turnN, questions, createdAt: now() };
        if (!pushEvent(entry, 'question', { question: card })) return Promise.resolve({ cancelled: true, answers: {} });
        entry.waitingId = qid;
        return new Promise((resolve) => {
          pendingQuestions.set(qid, {
            sessionId: spec.sessionId,
            turnN: spec.turnN,
            seq: spec.seq,
            resolve(outcome) {
              pendingQuestions.delete(qid);
              if (entry.waitingId === qid) entry.waitingId = '';
              pushEvent(entry, 'question_done', {
                qid,
                cancelled: Boolean(outcome.cancelled),
                ...(outcome.answers && { answers: outcome.answers }),
              });
              resolve(outcome);
            },
          });
        });
      },
    });

    // 写闸门收尾：轮前快照还在拍就等它拍完（只差这一步）；停了就中止。没拍成 / 钩子没拦住的，这一轮报 noSnap（不能一键恢复）
    if (gate) {
      if (gate.pending && !entry.run.stopped) await gate.settled;
      else if (gate.pending) gate.abort('本轮已停止');
      const st = gate.result;
      if (gate.state === 'open' && st) {
        snap = { isGit: Boolean(st.isGit) };
        warnGit(st.gitWarning);
        if (st.baseCommit) snap.base = st.baseCommit;
        if (st.commit && !gate.hookMissedBeforeOpen) { snap.start = st.commit; startTree = st.tree; }
      } else if (gate.state !== 'aborted') snap = { isGit: true };
      if (snap && gate.state !== 'aborted') {
        const code = gate.hookMissedBeforeOpen ? 'hook' : gate.state === 'open' ? '' : (gate.code || 'failed');
        if (code) {
          snap.noSnap = code;
          const text = code === 'hook' ? '' : cleanText(gate.reason || '').slice(0, 300);
          if (text) snap.noSnapText = text;
        }
        if (gate.hookMissedOnce) snap.noHook = true;
      }
    }

    // 计算本轮改动文件清单（git 用临时树 diff，不创建隐藏 ref、不碰 HEAD 与索引；非 git 用步骤汇总）
    let changedFiles = [...stepFiles.values()];
    if (startTree && gitBin && !entry.stoppedDuringStart) {
      try {
        let endSnap;
        if (snap?.start) {
          endSnap = await codeView.takeSnapshot(cwd, spec.sessionId, `t${spec.turnN}-end`, {
            parentCommit: snap.start, message: `turn ${spec.turnN} end`, bin: gitBin, env: gitEnv,
          });
          warnGit(endSnap?.gitWarning);
          if (endSnap?.commit) snap.end = endSnap.commit;
        } else endSnap = await codeView.snapshotTree(cwd, { bin: gitBin, env: gitEnv, sessionId: spec.sessionId });
        if (endSnap?.tree === startTree) changedFiles = [];
        else if (endSnap?.tree) {
          const diff = await codeView.diffBetween(cwd, startTree, endSnap.tree, { bin: gitBin, env: gitEnv, redact: cleanText, sensitive: isSecret });
          if (diff?.fileList) changedFiles = diff.fileList;
        }
      } catch { /* 回退到步骤汇总 */ }
    }

    const status = entry.run.stopped ? 'stopped' : outcome.failed ? 'failed' : 'completed';
    const dMeta = DRIVERS[spec.executor];
    if (entry.mode === 'window' && status === 'completed' && dMeta?.protocol === 'claude-stream' && curSid && !entry.run.stopped && !closing) {
      const capturedSid = curSid;
      entry.postContextTask = () => driver.fetchClaudeContextBreakdown({
        sessionId: spec.sessionId,
        executor: spec.executor,
        cwd,
        slot: spec.slot || 'default',
        expectedSid: capturedSid,
        isStillValid: () => !closing && !active.has(spec.sessionId),
        async onResult(patch) {
          if (closing || isSecret(JSON.stringify(patch))) return;
          await post('code-context', {
            v: 1,
            sessionId: spec.sessionId,
            turnN: spec.turnN,
            seq: spec.seq,
            sid: capturedSid,
            patch,
          }, abortSignal).catch(() => { /* 后台分项回传失败不影响已完成轮次 */ });
        },
      });
    }

    const result = {
      v: 1,
      kind: 'code',
      sessionId: spec.sessionId,
      turnN: spec.turnN,
      seq: spec.seq,
      status,
      ...(curSid && { sid: curSid }),
      ...(curModel && { model: curModel }),
      ...(contextLost && { contextLost: true }),
      ...(snap && { snap }),
      ...(outcome.turnId && { turnId: String(outcome.turnId).slice(0, 200) }),
      cost: Number(outcome.cost) || 0,
      ...(outcome.tok && { tok: outcome.tok }),
      ...(outcome.errText && { errText: cleanText(outcome.errText).slice(0, 4000) }),
      changedFiles: changedFiles.slice(0, 2000),
    };
    if (isSecret(JSON.stringify(result))) {
      result.errText = '本机拒绝：结果含私密字段';
      result.changedFiles = [];
    }
    return result;
  }

  function applyDecisions(decisions = []) {
    for (const d of decisions) {
      if (!d || typeof d !== 'object') continue;
      const entry = active.get(d.sessionId);
      const waiter = d.kind === 'approval' ? pendingApprovals.get(d.id) : d.kind === 'question' && pendingQuestions.get(d.id);
      if (!entry || !waiter || waiter.sessionId !== d.sessionId || waiter.turnN !== d.turnN || waiter.seq !== d.seq) continue;
      // 使用领取该轮时的策略，运行中切换隔离设置不能给原来未隔离的进程免签。
      if (entry.mode === 'window') {
        try { acceptAction(dir, publicKey, codeAction('code-decision', entry.node, d), d.windowProof, now()); }
        catch (e) { log(safeRedact(e.message)); continue; }
      }
      if (d.kind === 'approval') {
        waiter.resolve({
          decision: ['allow', 'allow_session', 'reject'].includes(d.decision) ? d.decision : 'reject',
          reason: typeof d.reason === 'string' ? d.reason : '',
          ...(d.fromPhone === true && { fromPhone: true }),
        });
      } else {
        waiter.resolve({
          cancelled: Boolean(d.cancelled),
          answers: d.answers && typeof d.answers === 'object' ? d.answers : {},
        });
      }
    }
  }

  function cancelTurns(cancels = []) {
    for (const c of cancels) {
      if (!c || typeof c !== 'object') continue;
      const entry = active.get(c.sessionId);
      if (entry && entry.turnN === c.turnN && entry.seq === c.seq) {
        if (c.reason === 'obsolete') {
          entry.discard = true;
          entry.events.length = 0;
        }
        abortEntry(entry, c.reason === 'steer' ? '用户插话' : c.reason === 'obsolete' ? '控制面已重置本轮' : '用户停止了本轮');
        release(entry);
      } else if (c.reason !== 'obsolete' && typeof c.sessionId === 'string' && Number.isSafeInteger(c.turnN) && Number.isSafeInteger(c.seq)) {
        // 节点已没有这轮（可能刚结束或未启动），补交 stopped 回执让控制面收尾
        void post('result', {
          v: 1,
          kind: 'code',
          sessionId: c.sessionId,
          turnN: c.turnN,
          seq: c.seq,
          status: 'stopped',
          changedFiles: [],
        }, abortSignal).catch(() => { /* 忽略补交失败 */ });
      }
    }
  }

  // ---- 写操作（UX-C ①a，hello 带 codeSnapshot / codeSafeRewind2 的节点才会收到）----
  // 会话状态（各轮快照号、已撤销文件、跟踪路径）由控制面随请求带来，节点不另存任何撤回台账；核对靠重新看磁盘。
  // 进行中的那个会话不许动（控制面也挡一次）。
  const ACT_KINDS = new Set([
    'snap-preview', 'revert-turn', 'revert-file', 'restore', 'refs-clean', 'refs-copy',
    'rewind-preview', 'rewind-prepare', 'rewind-apply', 'rewind-inspect', 'rewind-undo',
    'rewind-ref-promote', 'rewind-ref-discard',
    'fork-claude', 'fork-session', 'worktree-add', 'worktree-remove', 'bring-back', 'term-open', 'term-import', 'session-view',
  ]);
  const ACT_SID = /^cs[\w-]{8,80}$/;
  function realNativeSync(p) {
    try { return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); }
    catch { return fs.realpathSync(p); }
  }
  function actSession(x, { includeRewindMeta = false } = {}) {
    const turns = Array.isArray(x?.turns) ? x.turns.slice(0, 2000).map((t) => ({
      n: Number(t?.n),
      ...(typeof t?.startCommit === 'string' && { startCommit: t.startCommit }),
      ...(typeof t?.endCommit === 'string' && { endCommit: t.endCommit }),
      ...(Array.isArray(t?.revertedFiles) && { revertedFiles: t.revertedFiles.filter((p) => typeof p === 'string').slice(0, 2000) }),
      ...(includeRewindMeta && Array.isArray(t?.changedFiles) && {
        changedFiles: t.changedFiles.slice(0, codeView.MAX_REWIND_FILES).map((f) => ({
          ...(typeof f?.path === 'string' && { path: f.path }),
          ...(typeof f?.from === 'string' && { from: f.from }),
        })).filter((f) => f.path || f.from),
      }),
    })).filter((t) => Number.isInteger(t.n) && t.n > 0) : [];
    return {
      turns,
      ...(typeof x?.baseCommit === 'string' && { baseCommit: x.baseCommit }),
      trackedPaths: Array.isArray(x?.trackedPaths) ? x.trackedPaths.filter((p) => typeof p === 'string').slice(0, 5000) : [],
      // 控制面发来的是 [{ from, to }] 数组（以前只收非数组对象，正常的改名记录会被丢掉）
      ...(Array.isArray(x?.trackedRenames) && {
        trackedRenames: x.trackedRenames.slice(0, 5000)
          .filter((r) => r && typeof r.from === 'string' && typeof r.to === 'string' && r.from && r.to)
          .map((r) => ({ from: r.from, to: r.to })),
      }),
    };
  }
  // 分叉出来的会话跑在节点数据目录的独立副本里（code-forks/<副本编号>），重新解析真实路径并严格核对副本边界
  function verifyForkTarget(forkId, subdir = '', { mustExist = true } = {}) {
    const at = codeFork.forkDir(dir, forkId);
    const forksBase = path.join(dir, 'code-forks');
    const realDir = realNativeSync(dir);
    if (!mustExist) {
      const fbSt = fs.lstatSync(forksBase, { throwIfNoEntry: false });
      if (fbSt) {
        if (fbSt.isSymbolicLink() || !fbSt.isDirectory()) throw fault(403, '分叉副本根目录异常');
        const realFb = realNativeSync(forksBase);
        if (!platform.inside(realFb, realDir)) throw fault(403, '分叉副本根目录超出边界');
        const atSt = fs.lstatSync(at, { throwIfNoEntry: false });
        if (atSt && atSt.isSymbolicLink()) throw fault(403, '分叉副本目录不能是符号链接');
      }
      if (subdir) {
        proto.checkCodeSubdir(subdir);
        const segs = String(subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
        return { forkRoot: at, where: path.join(at, ...segs) };
      }
      return { forkRoot: at, where: at };
    }
    const fbSt = fs.lstatSync(forksBase, { throwIfNoEntry: false });
    if (!fbSt) throw fault(409, '分叉副本不在了');
    if (fbSt.isSymbolicLink() || !fbSt.isDirectory()) throw fault(403, '分叉副本根目录异常');
    const realFb = realNativeSync(forksBase);
    if (!platform.inside(realFb, realDir)) throw fault(403, '分叉副本根目录超出边界');
    const atSt = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!atSt) throw fault(409, '分叉副本不在了');
    if (atSt.isSymbolicLink() || !atSt.isDirectory()) throw fault(403, '分叉副本目录不能是符号链接');
    const realAt = realNativeSync(at);
    if (!platform.inside(realAt, realFb) || codeView.sameRealPath(realAt, realFb)) {
      throw fault(403, '分叉副本目录超出副本边界');
    }
    if (!subdir) return { forkRoot: realAt, where: realAt };
    proto.checkCodeSubdir(subdir);
    const segs = String(subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    let cur = realAt;
    for (const seg of segs) {
      if (seg === '.' || seg === '..' || /^\.git$/i.test(seg)) throw fault(403, '子目录路径无效');
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) throw fault(404, '本机拒绝：分叉副本子目录不存在');
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw fault(403, '本机拒绝：分叉副本子目录不能经过符号链接或目录联接');
      }
      const realCur = realNativeSync(cur);
      if (!platform.inside(realCur, realAt) || !codeView.sameRealPath(realCur, cur)) {
        throw fault(403, '本机拒绝：分叉副本子目录超出副本边界');
      }
    }
    const realWhere = realNativeSync(cur);
    if (!platform.inside(realWhere, realAt)) {
      throw fault(403, '本机拒绝：分叉副本子目录超出副本边界');
    }
    const rel = path.relative(realAt, realWhere).split(path.sep).join('/');
    if (rel.split('/').some((seg) => /^\.git$/i.test(seg))) {
      throw fault(403, '本机拒绝：不允许访问 .git 目录');
    }
    return { forkRoot: realAt, where: realWhere };
  }
  function forkCwd(forkId, subdir) {
    if (!forkId) return '';
    return verifyForkTarget(forkId, subdir || '', { mustExist: true }).where;
  }
  async function handleAct(req, cwd, bin, env) {
    const sessionId = String(req.sessionId || '');
    if (!ACT_SID.test(sessionId)) throw fault(400, '会话号无效');
    if (active.has(sessionId) && !['snap-preview', 'rewind-preview', 'rewind-inspect', 'session-view', 'term-import', 'fork-claude', 'fork-session'].includes(req.kind)) throw fault(409, '这个会话正在回复，先停下再操作');
    const git = { bin, env };
    // 分叉副本的会话目录：控制面告诉副本编号，节点自己拼路径并严格核对副本边界
    const forkMayNotExist = req.kind === 'worktree-add' || req.kind === 'worktree-remove' || req.kind === 'fork-claude';
    const forkInfo = req.forkId
      ? verifyForkTarget(req.forkId, (req.kind === 'worktree-add' || req.kind === 'worktree-remove') ? '' : (req.subdir || ''), { mustExist: !forkMayNotExist })
      : null;
    const at = forkInfo ? forkInfo.forkRoot : '';
    const where = forkInfo ? forkInfo.where : cwd;
    const realWhere = (forkMayNotExist && req.forkId) ? where : realNativeSync(where);
    switch (req.kind) {
      case 'snap-preview': return codeView.previewRestore(realWhere, String(req.commit || ''), { ...git, redact: safeRedact });
      case 'rewind-preview': {
        const turnN = Number(req.turn);
        if (!Number.isInteger(turnN) || turnN < 1) throw fault(400, '轮次无效');
        return codeView.previewRewind(realWhere, actSession(req.session, { includeRewindMeta: true }), turnN, {
          ...git,
          redact: safeRedact,
          platformName: hostPlatform,
        });
      }
      case 'rewind-prepare': {
        const turnN = Number(req.turn);
        if (!Number.isInteger(turnN) || turnN < 1) throw fault(400, '轮次无效');
        const overwrite = Array.isArray(req.overwrite) ? req.overwrite.filter((p) => typeof p === 'string') : [];
        return codeView.prepareRewind(realWhere, actSession(req.session, { includeRewindMeta: true }), turnN, {
          sessionId,
          overwrite,
          ...git,
          platformName: hostPlatform,
        });
      }
      case 'rewind-apply': {
        return codeView.applyPreparedRewind(realWhere, {
          targetCommit: String(req.targetCommit || ''),
          undoCommit: String(req.undoCommit || ''),
          tempTag: String(req.tempTag || ''),
          realCwd: String(req.realCwd || ''),
          items: req.items,
          ...git,
          platformName: hostPlatform,
        });
      }
      case 'rewind-inspect': {
        return codeView.inspectPaths(realWhere, req.paths, {
          realCwd: String(req.realCwd || ''),
          ...git,
          platformName: hostPlatform,
        });
      }
      case 'rewind-undo': {
        const undo = req.undo;
        if (!undo || typeof undo !== 'object' || Array.isArray(undo)) throw fault(400, '缺少存底记录');
        if (undo.project !== undefined && undo.project !== req.project) throw fault(409, '存底归属项目不匹配，不能找回');
        if (undo.subdir !== undefined && undo.subdir !== (req.subdir || '')) throw fault(409, '存底归属子目录不匹配，不能找回');
        if (undo.forkId !== undefined && undo.forkId !== (req.forkId || '')) throw fault(409, '存底归属副本不匹配，不能找回');
        return codeView.undoRewind(realWhere, undo, {
          sessionId,
          ...git,
          platformName: hostPlatform,
        });
      }
      case 'rewind-ref-promote': {
        await codeView.withDirLock(realWhere, () => codeView.promoteUndoRef(realWhere, sessionId, String(req.tempTag || ''), String(req.commit || ''), git));
        return { ok: true };
      }
      case 'rewind-ref-discard': {
        await codeView.withDirLock(realWhere, () => codeView.discardTempRef(realWhere, sessionId, String(req.tag || ''), String(req.commit || ''), git));
        return { ok: true };
      }
      case 'session-view': {
        const v = await codeView.readSessionView(realWhere, actSession(req.session), { scope: req.scope === 'turn' ? 'turn' : 'session', turn: req.turn, ...git, redact: safeRedact, sensitive });
        return v;
      }
      case 'revert-turn': return codeView.withDirLock(realWhere, () => codeView.revertTurn(realWhere, actSession(req.session), req.turn, git));
      case 'revert-file': {
        return codeView.withDirLock(realWhere, async () => {
          const s = actSession(req.session);
          const res = await codeView.revertFile(realWhere, s, String(req.path || ''), { turn: req.turn, ...git });
          const t = req.turn !== undefined && req.turn !== null && req.turn !== '' ? s.turns.find((x) => x.n === Number(req.turn)) : null;
          return { ...res, ...(t && { revertedFiles: t.revertedFiles || [] }) };
        });
      }
      case 'restore': return codeView.withDirLock(realWhere, () => codeView.restoreToCommit(realWhere, String(req.commit || ''), git));
      case 'refs-clean': {
        const turns = Array.isArray(req.turns) ? req.turns.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
        const removed = turns ? await codeView.cleanupTurnRefs(realWhere, sessionId, turns, git) : await codeView.cleanupSessionRefs(realWhere, sessionId, git);
        return { ok: true, removed };
      }
      case 'refs-copy': {
        if (!ACT_SID.test(String(req.to || ''))) throw fault(400, '新会话号无效');
        const turns = (Array.isArray(req.turns) ? req.turns : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
        return { ok: true, copied: await codeFork.copyRefs({ cwd: realWhere, from: sessionId, to: req.to, turns, ...git }) };
      }
      case 'fork-claude': {
        const texts = (Array.isArray(req.texts) ? req.texts : []).map((t) => String(t || '')).slice(0, 2000);
        const slot = String(req.slot || 'default');
        if (slot !== 'default' && !proto.safeSlot(slot)) throw fault(400, '账号名无效');
        // 从分叉出来的会话再分叉：原会话文件在它自己的副本目录名下
        const src = req.fromForkId ? forkCwd(String(req.fromForkId), req.subdir) : cwd;
        return codeFork.forkClaudeLog({ home: owner, slot, cwd: src, sid: String(req.sid || ''), texts, keep: req.keep, ...(at && { newCwd: where }) });
      }
      case 'fork-session': {
        const slot = String(req.slot || 'default');
        if (slot !== 'default' && !proto.safeSlot(slot)) throw fault(400, '账号名无效');
        return driver.forkSession({ executor: String(req.executor || ''), slot, cwd: realWhere, sid: String(req.sid || ''), turnId: String(req.turnId || '') });
      }
      case 'worktree-add': {
        if (!at) throw fault(400, '缺副本编号');
        const r = await codeFork.addWorktree({ cwd, commit: String(req.commit || ''), dest: at, ...git });
        return { ok: true, cwd: r.cwd };
      }
      case 'worktree-remove': {
        if (!at) throw fault(400, '缺副本编号');
        return codeFork.removeWorktree({ cwd, dest: at, ...git });
      }
      case 'bring-back': {
        if (!at) throw fault(400, '缺副本编号');
        const r = await codeFork.bringBack({ forkCwd: realWhere, baseCommit: String(req.commit || ''), cwd, dryRun: Boolean(req.dryRun), ...git });
        delete r.patch;
        return r;
      }
      case 'term-open': return termOpen(req, realWhere);
      case 'term-import': {
        const file = codeFork.findClaudeLog({ home: owner, slot: String(req.slot || 'default'), cwd: realWhere, sid: String(req.sid || '') });
        if (!file) return { rows: [], offset: 0, size: 0, missing: true };
        const r = await codeFork.readClaudeTail({ file, sid: String(req.sid), offset: Number(req.offset) || 0 });
        r.rows = r.rows.filter((x) => !sensitive(x.text)).map((x) => ({ ...x, text: safeRedact(x.text) }));
        return r;
      }
    }
    throw fault(400, '未知操作');
  }
  // 终端互切：只有本机节点（这台电脑的桌面就是用户的）在点了之后开窗口；别的节点只给一行命令，用户自己去那台机器上接着聊。
  // 不管哪种，聊完都要在界面上点「聊完了，补回来」（term-import），节点不主动推。
  async function termOpen(req, where) {
    const executor = String(req.executor || '');
    const sid = String(req.sid || '');
    const slot = String(req.slot || 'default');
    if (!DRIVERS[executor]?.terminal) throw fault(400, '这个执行者没有终端互切');
    if (!/^[\w-]{1,128}$/.test(sid)) throw fault(409, '会话还没有会话号');
    if (slot !== 'default' && !proto.safeSlot(slot)) throw fault(400, '账号名无效');
    const file = codeFork.findClaudeLog({ home: owner, slot, cwd: where, sid });
    const offset = file ? fs.statSync(file).size : 0;
    const bin = driver.resolveBin(executor);
    const binPath = bin && typeof bin === 'object' ? bin.cmd : bin;
    const cap = driver.permModesFor(executor)?.[req.permMode];
    const permArgs = cap?.supported && cap.native ? ['--permission-mode', cap.native] : [];
    const confDir = slot !== 'default' ? codeFork.claudeDir(owner, slot) : '';
    const win = hostPlatform === 'win32';
    const q = (v) => win ? '"' + String(v).replace(/"/g, '') + '"' : "'" + String(v).replace(/'/g, "'\\''") + "'";
    const cmd = win
      ? `cd /d ${q(where)} && ${confDir ? `set "CLAUDE_CONFIG_DIR=${confDir}" && ` : ''}claude --resume ${sid}${permArgs.length ? ' ' + permArgs.join(' ') : ''}`
      : `cd ${q(where)} && ${confDir ? `CLAUDE_CONFIG_DIR=${q(confDir)} ` : ''}claude --resume ${sid}${permArgs.length ? ' ' + permArgs.join(' ') : ''}`;
    if (!req.window || !canWindow()) return { opened: false, cmd, offset };
    if (!binPath || /\.(bat|cmd)$/i.test(binPath)) return { opened: false, cmd, offset, why: '没找到可直接运行的 Claude 程序' };
    const slotProxy = configFile.hasSlotProxy(getConfig?.(), executor, slot);
    if (slotProxy) await assertProxyReady(slotProxy, { slot });
    const args = bin && typeof bin === 'object' ? [bin.cmd, ...(bin.args || []), '--resume', sid, ...permArgs] : [binPath, '--resume', sid, ...permArgs];
    const host = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
    const child = (codeSpawn || require('node:child_process').spawn)(host, args, { cwd: where, env: driver.buildExecutorEnv(executor, slot), detached: true, windowsHide: false, stdio: 'ignore' });
    child.on?.('error', () => { /* 开不了窗口：用户会看到窗口没出来，命令仍在回包里 */ });
    child.unref?.();
    return { opened: true, cmd, offset };
  }

  async function handleRead(req, cfg) {
    try {
      const resolvedDir = (await resolveProjectDir(cfg, req.project, req.subdir || '')).cwd;
      // 分叉副本里的会话：读也读副本；写操作自己区分原目录（cwd）和副本（where）
      const cwd = ACT_KINDS.has(req.kind) ? resolvedDir : (forkCwd(req.forkId, req.subdir) || resolvedDir);
      const gitBin = resolveGitBin();
      const gitEnv = hostPlatform === 'win32' ? process.env : configFile.cleanEnv();
      let data;
      if (req.kind === 'files') {
        data = await codeView.listSessionFiles(cwd, null, {
          q: req.q || '',
          limit: req.limit,
          tree: Boolean(req.tree),
          bin: gitBin || 'git',
          env: gitEnv,
        });
      } else if (req.kind === 'file') {
        data = await codeView.readSessionFile(cwd, req.path || '', {
          since: req.since || undefined,
          platformName: hostPlatform,
        });
      } else if (req.kind === 'work-view') {
        data = await codeView.readSessionView(cwd, null, {
          scope: 'work',
          bin: gitBin || 'git',
          env: gitEnv,
          redact: safeRedact,
          sensitive,
        });
        data.canRevert = false;
      } else if (ACT_KINDS.has(req.kind)) {
        data = await handleAct(req, cwd, gitBin || 'git', gitEnv);
      } else {
        throw fault(400, '未知读取类型');
      }
      if (sensitive(JSON.stringify(data))) {
        throw fault(403, '内容含私密字段，拒绝返回');
      }
      return { v: 1, id: req.id, ok: true, data };
    } catch (e) {
      const errData = {};
      if (Array.isArray(e?.conflicts)) {
        const list = e.conflicts.filter((x) => typeof x === 'string');
        errData.conflicts = list.slice(0, 500);
        errData.conflictsTotal = Number.isSafeInteger(e.conflictsTotal) ? Math.max(e.conflictsTotal, list.length) : list.length;
      }
      if (e?.rollback && typeof e.rollback === 'object' && !Array.isArray(e.rollback)) {
        errData.rollback = {
          ok: Boolean(e.rollback.ok),
          restored: Array.isArray(e.rollback.restored) ? e.rollback.restored.filter((x) => typeof x === 'string').slice(0, 5000) : [],
          skipped: Array.isArray(e.rollback.skipped) ? e.rollback.skipped.slice(0, 5000) : [],
          failed: Array.isArray(e.rollback.failed) ? e.rollback.failed.slice(0, 5000) : [],
        };
      }
      if (Array.isArray(e?.unrolledFiles)) errData.unrolledFiles = e.unrolledFiles.slice(0, 5000);
      if (typeof e?.undoCommit === 'string' && codeView.SHA_RE.test(e.undoCommit)) errData.undoCommit = e.undoCommit;
      if (typeof e?.tempTag === 'string') errData.tempTag = e.tempTag;
      if (typeof e?.realCwd === 'string') errData.realCwd = e.realCwd;
      const hasData = Object.keys(errData).length > 0 && !sensitive(JSON.stringify(errData));
      return {
        v: 1,
        id: req.id,
        ok: false,
        status: e.status || 400,
        error: e.status && !sensitive(e.message || '') ? String(e.message).slice(0, 400) : '本机无法完成读取请求',
        ...(hasData && { data: errData }),
      };
    }
  }

  function stop() {
    closing = true;
    const procs = [];
    for (const entry of [...active.values()]) {
      if (entry.run.proc) procs.push(entry.run.proc);
      abortEntry(entry, '节点停止');
    }
    return driver.close(procs);
  }

  function tasks() {
    return [...active.values()].map((e) => e.task).filter(Boolean);
  }

  return {
    probeCaps,
    startTurn,
    applyDecisions,
    cancelTurns,
    handleRead,
    running,
    hasActive,
    flush,
    stop,
    tasks,
    _t: { active, dedupSet, pendingApprovals, pendingQuestions, driver, resolveProjectDir },
  };
}

module.exports = { createNodeCodeSessions };
