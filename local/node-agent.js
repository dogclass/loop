#!/usr/bin/env node
'use strict';
const { capsOf, slotsOn, reportedCaps } = require('../remote/executor-caps.js');
const http = require('http');
const fs = require('fs');
const path = require('path');
const configFile = require('./node-config.js');
const platform = require('../remote/platform/index.js');
const { readSecret } = require('./caller-auth.js');
const { windowSigner } = require('./window-sign.js');
const { writeJson, readJson } = require('../remote/jsonfile.js');
const { accept, acceptAction } = require('./node-approval.js');
const { runJob: executeJob, withJobPower, sweepIdle, diskSpace, sweep, missingLock } = require('./node-work.js');
const { probe, probeModels, probeFreeModel } = require('./node-executor.js');
const { sanitizeModelCaps, isFreeModel } = require('../remote/flow-model.js');
const freeHealthMod = require('../remote/free-health.js');
const { applyJob, revertJob, remember } = require('./node-apply.js');
const flowFile = require('../remote/flow-file.js');
const proto = require('../remote/node-proto.js');
const protection = require('../remote/node-protection.js');
const account = require('./win-box/account.js');
const { examine } = require('./win-box/maintenance.js');
const linuxBox = require('./linux-box.js');
const { createNodeCodeSessions } = require('./node-code-session.js');
const { createEventQueue } = require('./node-events.js');
const { setTimeout: sleep } = require('timers/promises');
const projectMap = require('./project-map.js');
const MAP_EVERY = 10 * 60e3; // 大文件夹的项目地图十分钟增量刷新一次（没变的子项目沿用缓存）
const nextDelay = delay => Math.min(30000, delay * 2);
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function pidOf(dir) { return readJson(path.join(dir, 'node.lock'), null)?.pid; }
function lock(dir) {
  // 每个竞争者先公布自己的 pid。只有独占竞争阶段的进程可以回收旧锁。
  const claims = path.join(dir, 'node-locks');
  fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
  const claim = path.join(claims, String(process.pid)), file = path.join(dir, 'node.lock');
  if (!writeJson(claim, { pid: process.pid })) throw Error('无法登记节点进程');
  try {
    // 空闲时直接原子抢锁，同时启动的两个进程也能确定一个胜者。
    try { fs.linkSync(claim, file); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (fs.readdirSync(claims).some(n => n !== String(process.pid) && alive(Number(n))) || alive(pidOf(dir))) return null;
      fs.rmSync(file, { force: true });
      fs.linkSync(claim, file);
    }
    return () => { if (pidOf(dir) === process.pid) fs.rmSync(file, { force: true }); };
  } finally { fs.rmSync(claim, { force: true }); }
}
function transport(token, port = 17690, connection = {}) {
  return (route, body, signal) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/node/' + route, ...connection, method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vpsc-token': token }, signal, timeout: 35000 }, res => {
      const chunks = []; let size = 0;
      // 一次 poll 可以同时带回四张含补丁的单，每张请求上限为 32 MiB。
      // 图片下载（单张 ≤5 MB，base64 后约 6.7 MB）单独放宽
      const limit = route === 'poll' ? (4 * 32 + 4) * 1024 * 1024 : route === 'code-image' ? 8 * 1024 * 1024 : 1 << 20;
      res.on('data', c => { size += c.length; if (size > limit) req.destroy(Error('节点回复过大')); else chunks.push(c); });
      res.on('error', reject);
      res.on('end', () => {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks)); } catch { /* 状态码仍可用来处理断线与失效。 */ }
        if (res.statusCode !== 200) return reject(Object.assign(Error('节点请求失败'), { status: res.statusCode, obsolete: body?.obsolete }));
        if (!body) return reject(Error('控制面回复格式错误'));
        resolve(body);
      });
    });
    req.on('timeout', () => req.destroy(Error('隧道请求超时')));
    req.on('error', reject); req.end(JSON.stringify(body));
  });
}
// 自带控制面的回环可通过已有 SSH 回环口使用同一本套餐账。只传积分增量。
function planConnection(dir, port) {
  const registration = JSON.parse(require('../remote/platform/index.js').readGatewaySecret(path.join(dir, 'plan-node.json')));
  if (registration.v !== 1 || !/^[a-f0-9]{64}$/.test(registration.token)) throw Error('合账登记无效');
  return transport(registration.token, port);
}
function sleepSample(wall, awake) {
  const offset = () => wall() - awake();
  let last = offset();
  return () => {
    const current = offset();
    const elapsed = Math.max(0, Math.round(current - last));
    // 助手每半秒采样。忽略正常采样抖动，只在心跳获确认时移动起点。
    return { suspendedMs: elapsed >= 2000 ? elapsed : 0, ack() { last = current; } };
  };
}
function recentLogs(entries, now) {
  return entries.filter(entry => entry.at >= now - 30 * 864e5).slice(-50);
}
async function intake(config, sample) {
  if ((!config.fewerWhenActive && !config.pauseOnBattery) || !sample) return;
  const status = await sample();
  if (config.pauseOnBattery && status.battery) return 'battery';
  if (config.fewerWhenActive && status.interactive) return 'interactive';
}
async function startupChecks(checks, isolation, { runtime = process.versions.node, git = async () => {
  const r = await require('./node-executor.js').run(configFile.gitBinary(), ['--version'], { timeout: 5000 });
  return r.code === 0;
} } = {}) {
  const issues = [], [major, minor] = runtime.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 12) issues.push('runtime');
  try { if (!await git()) issues.push('git'); } catch { issues.push('git'); }
  if (isolation?.items?.some(i => i.label === '助手编译' && !i.ok)) issues.push('compiler');
  return issues.concat(configFile.ids.filter(id => !checks[id]?.installed || account.toolFailed(isolation, id)));
}
async function capabilities(cfg, dir, profile) {
  if (profile) {
    const { id, slot, explicit } = profile;
    const r = await probe(id, cfg.executors[id].bin, dir, undefined, explicit, undefined, undefined, explicit ? slot : undefined);
    if (r.installed && r.loggedIn) {
      const m = await probeModels(id, cfg.executors[id].bin, dir, undefined, explicit, undefined, undefined, explicit ? slot : undefined);
      if (m.models.length) Object.assign(r, m);
    }
    return { [id]: r };
  }
  const checks = await Promise.all(configFile.ids.map(async id => {
    const r = await probe(id, cfg.executors[id].bin, dir);
    if (r.installed && slotsOn(id, process.platform) && process.env.VPSC_EDITION !== 'loop') {
      r.accounts = await require('./node-accounts.js').inventory(id, dir, r.loggedIn, undefined, {
        proxyForSlot: slot => configFile.executorProxy(cfg, id, slot),
      });
      if (r.accounts.length) r.loggedIn = true;
    }
    if (r.installed && (r.loggedIn || !capsOf(id).loginRequired)) {
      const m = await probeModels(id, cfg.executors[id].bin, dir);
      if (m.models.length) Object.assign(r, m);
    }
    if (r.installed) r.caps = { resume: { supported: capsOf(id).resume.supported } };
    return [id, r];
  }));
  return Object.fromEntries(checks);
}
function loginStamp(dir, executor, slot, explicit, home = require('os').homedir()) {
  const hash = require('node:crypto').createHash('sha256');
  const caps = capsOf(executor);
  const accountDir = explicit && caps.accounts.multiSlot && proto.accountHome(home, executor, slot);
  try {
    if (caps.providerCredentials) {
      // OpenCode 保存会话也会改数据库时间，只以 credential 记录的实际变化为准。
      const { opencodeProviders, opencodeEntry } = require('./win-box/job-home.js');
      const entries = opencodeProviders(home).sort().map(id => [id, opencodeEntry(home, id)]);
      if (entries.length) return hash.update(JSON.stringify(entries)).digest('hex');
    } else {
      const roots = { CODEX_HOME: process.env.CODEX_HOME || path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude-node') };
      const file = caps.credentialFiles[0] && require('../remote/executor-caps.js').credentialPath(executor, accountDir || roots[caps.accounts.homeEnv] || home);
      if (fs.existsSync(file)) return hash.update(fs.readFileSync(file)).digest('hex');
    }
    // 凭据只在系统库时，用本人主动重新检测触发一次登录探测。
    return String(fs.statSync(path.join(dir, 'node-check'), { throwIfNoEntry: false })?.mtimeMs || 0);
  } catch { return 'unreadable'; }
}
async function fileCheck(dir, cfg, check, active, sensitive) {
  try {
    const project = cfg.projects.find(p => p.id === check.project && p.path === check.projectPath);
    if (cfg.enabled === false || !project) throw flowFile.fault(403, '本机拒绝：项目未登记或登记已变更');
    const root = configFile.projectRoot(project.path, dir);
    const spec = { id: check.job, attempt: check.attempt };
    const options = { root, sensitive, bin: configFile.gitBinary(), env: configFile.cleanEnv() };
    let files, base;
    if (check.source === 'live') {
      const job = active.get(check.job);
      if (!job?.preview || job.finished || job.key.attempt !== check.attempt || job.project?.path !== root ||
          job.project.id !== project.id) throw flowFile.fault(409, '正在写入');
      const preview = job.preview;
      options.work = preview.work;
      options.sensitive = text => sensitive(text) || preview.sensitive(text);
      files = flowFile.liveList(await preview.files(), options.sensitive);
      if (check.list) return { ok: true, files };
    } else {
      const { versionRecord, recordFile } = require('./node-apply.js');
      const rec = versionRecord(readJson(recordFile(dir, spec), {}), check.hash);
      if (!rec || rec.root !== root || rec.project !== project.id || !rec.paths?.includes(check.path) ||
          (check.entry?.from && !rec.paths.includes(check.entry.from)) || !rec.hash || rec.hash !== check.hash || (check.commit || '') !== (rec.commit || ''))
        throw flowFile.fault(403, '本机拒绝：项目或路径与本单记录不符');
      // 人工微调过的 / 正要微调的（2e ③ I4，只限能微调的文本文件）：读项目里的现状，不读合并时那次提交
      if (check.edited) {
        if (check.source !== 'disk' || !rec.commit || !flowFile.editable(check.path)) throw flowFile.fault(403, '本机拒绝：这个文件不能读现状');
        check = { ...check, commit: '' };
      }
      files = [check.entry]; base = rec.base;
      options.archive = require('./node-work.js').previewArchive(dir, spec);
      if (check.source === 'patch') {
        const patch = require('./node-work.js').patchBytes({ sha256: rec.hash, patch: check.patch });
        options.block = flowFile.patchBlock(patch, check.entry);
      }
    }
    const req = flowFile.request({ files, base, commit: check.commit,
      status: ({ live:active.get(check.job)?.settling ? 'settling' : 'running', disk:'applied', patch:'awaiting' })[check.source] }, check.path);
    if (check.strict === true) req.strict = true;
    return { ok: true, file: await flowFile.read(req, options) };
  } catch (e) {
    return { ok: false, status: e.status || 400, error: e.status && !sensitive(e.message) ? e.message : '本机无法读取这单文件' };
  }
}
// 就地微调（2e ③ I4）：只改本机合并记录里这单的文件，已整单 / 按文件撤销的不改；写成功后在记录里记下这个文件，之后预览读现状
async function fileEdit(dir, cfg, check, sensitive, { publicKey, now = Date.now, unattended = false } = {}) {
  try {
    if (!unattended) acceptAction(dir, publicKey, { action: 'file-edit', id: check.job, path: check.path,
      sha256: check.sha, text: check.text }, check.windowProof, now());
    const project = cfg.projects.find(p => p.id === check.project && p.path === check.projectPath);
    if (cfg.enabled === false || !project) throw flowFile.fault(403, '本机拒绝：项目未登记或登记已变更');
    // 和合并 / 撤销同一个按项目排队：不会和撤销同时动这个文件
    const { withProject } = require('./node-apply.js');
    const spec = { id: check.job, attempt: check.attempt, project: project.id, sha256: check.hash };
    const result = await withProject(dir, spec, cfg, async (root, file, rec) => {
      if (!rec.commit || rec.commit !== check.commit || !rec.paths?.includes(check.path) || check.entry?.path !== check.path)
        throw flowFile.fault(403, '本机拒绝：项目或路径与本单记录不符');
      if (rec.revertCommit || rec.revertedFiles?.includes(check.path)) throw flowFile.fault(409, '本机拒绝：这个文件已经撤销了');
      const r = await flowFile.writeText(root, { path: check.path, entry: check.entry }, { text: check.text, sha: check.sha, sensitive });
      if (!r.same && !rec.edits?.includes(check.path)) {
        rec.edits = [...(rec.edits || []), check.path];
        if (!writeJson(file, rec)) throw flowFile.fault(500, '文件已改好，但本机微调记录没存上');
      }
      return r;
    });
    return { ok: true, file: result };
  } catch (e) {
    const known = e.status || /^本机拒绝/.test(e.message || '');
    return { ok: false, status: e.status || 403, error: known && !sensitive(e.message) ? e.message : '本机没能保存这个文件' };
  }
}
const TOOLS_APPROVAL_MSG = '这台机器要本机批准，请到它自己的窗口里操作';
function verifyToolsWindowProof(dir, publicKey, checkKind, payload, now = Date.now(), nodeName) {
  const crypto = require('crypto');
  const { signedBytes } = require('../remote/window-proof.js');
  const p = payload.windowProof;
  const expectedAction = checkKind === 'tools-check' ? 'tools-check' : ('tools-' + String(payload.action || ''));
  if (!publicKey || !p || typeof p !== 'object' || payload.windowAction !== expectedAction ||
      typeof payload.windowId !== 'string' || !payload.windowId ||
      typeof nodeName !== 'string' || !nodeName) {
    throw flowFile.fault(403, TOOLS_APPROVAL_MSG);
  }
  // 目标节点名必须与本节点一致（发给节点 A 的签名不能在节点 B 上重放）
  if (payload.node !== undefined ? payload.node !== nodeName : payload.windowId !== nodeName) {
    throw flowFile.fault(403, TOOLS_APPROVAL_MSG);
  }
  const fingerprint = crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  if (p.key !== fingerprint || typeof p.signature !== 'string' || !/^[a-f0-9]{128}$/.test(p.signature) ||
      typeof p.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(p.nonce) ||
      !Number.isSafeInteger(p.at) || Math.abs(now - p.at) > 120000) {
    throw flowFile.fault(403, TOOLS_APPROVAL_MSG);
  }
  const reconstructed = {
    action: expectedAction,
    id: payload.windowId,
    node: payload.node,
    to: payload.to,
    tool: payload.tool,
    key: payload.key,
    name: payload.name,
    from: payload.from,
    slot: payload.slot,
    project: payload.project,
    overwrite: payload.overwrite,
    spec: payload.spec,
    env: payload.env,
    skillFiles: payload.skillFiles,
    accounts: payload.accounts,
    resolvedMeta: payload.resolvedMeta,
  };
  const sig = Buffer.from(p.signature, 'hex');
  try {
    let ok = crypto.verify(null, signedBytes(reconstructed, p), publicKey, sig);
    // 兼容控制面在验签后才补写 resolvedMeta 的旧流程；若签名本身覆盖了 resolvedMeta，篡改或删去均无法通过
    if (!ok && payload.resolvedMeta !== undefined) {
      const legacy = { ...reconstructed };
      delete legacy.resolvedMeta;
      ok = crypto.verify(null, signedBytes(legacy, p), publicKey, sig);
    }
    if (!ok) throw Error();
  } catch { throw flowFile.fault(403, TOOLS_APPROVAL_MSG); }
  const file = path.join(dir, 'tools-nonces.json');
  let used;
  try { used = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw flowFile.fault(403, TOOLS_APPROVAL_MSG); used = {}; }
  for (const [k, at] of Object.entries(used)) if (now - at > 300000) delete used[k];
  if (Object.hasOwn(used, p.nonce)) throw flowFile.fault(403, TOOLS_APPROVAL_MSG);
  used[p.nonce] = p.at;
  if (!writeJson(file, used)) throw flowFile.fault(403, TOOLS_APPROVAL_MSG);
}
async function listCheck(dir, cfg, check, sensitive, cache, owner = require('os').homedir(), opts = {}) {
  const isToolsKind = ['tools-scan', 'tools-apply', 'tools-check','tools-quarantine','tools-probe'].includes(check.kind);
  const payload = check.payload && typeof check.payload === 'object' ? check.payload : {};
  const secretValues = isToolsKind ? [
    ...Object.values(payload.env || {}),
    ...Object.values(payload.spec?.headers || {}),
  ].filter(v => typeof v === 'string' && v.length > 0) : [];
  try {
    if (isToolsKind) {
      if (cfg.enabled === false) throw flowFile.fault(403, '本机拒绝：节点已停用');
      const toolsMod = require('../remote/tools.js');
      const hostPlatform = opts.hostPlatform || process.platform;
      const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
      if (check.kind === 'tools-probe') {
        if (hostPlatform !== 'linux' || !opts.probeEnabled || opts.requiresApproval) throw flowFile.fault(403,'仅接受执行机沙箱检查');
        toolsMod.validateCatalogProbe(payload);
        const result=await (opts.probe || linuxBox.catalogCheck)(dir,payload.spec,opts.signal);
        return {ok:true,check:{ok:result.ok,status:result.status,toolCount:result.toolCount || 0}};
      }
      if (check.kind === 'tools-quarantine') {
        const q=require('../remote/tools-quarantine.js');
        return {ok:true,result:await q.disable(owner,payload,{confirm:opts.confirmAdvisory,hostPlatform})};
      }
      if (check.kind === 'tools-apply' || check.kind === 'tools-check') {
        // 批注 6：需本机批准的节点必须验窗口签名，防止被攻破的控制面下发任意命令
        // 无人值守节点由 VPS 验窗口签名。恢复单仍必须携带这份证明。
        if (payload.action === 'restore' && (payload.windowAction !== 'tools-restore' ||
            !/^[0-9a-f]{128}$/.test(payload.windowProof?.signature || ''))) {
          throw flowFile.fault(403, TOOLS_APPROVAL_MSG);
        }
        if (opts.requiresApproval) {
          verifyToolsWindowProof(dir, opts.publicKey, check.kind, payload, nowFn(), cfg.name);
        }
      }
      const projects = cfg.projects.map(p => {
        try { return configFile.projectRoot(p.path, dir, undefined, undefined, false); } catch { return ''; }
      }).filter(Boolean);
      let projectPath = '';
      if (payload.project || check.project) {
        const pid = payload.project || check.project;
        const proj = cfg.projects.find(p => p.id === pid);
        if (!proj) throw flowFile.fault(403, '本机拒绝：项目未登记');
        projectPath = configFile.projectRoot(proj.path, dir, undefined, undefined, false);
      }
      if (check.kind === 'tools-scan') {
        if (payload.quarantines !== undefined && typeof payload.quarantines !== 'boolean') throw flowFile.fault(400,'停用记录开关无效');
        // 出节点前收拾到协议上限以内；像密钥的那一条单独不列，不连累整份
        const scanned = toolsMod.fitScanForWire(toolsMod.scan(owner, payload.accounts, { projects }), sensitive, payload.quarantines === true);
        if (payload.quarantines === true) scanned.quarantines=require('../remote/tools-quarantine.js').reports(owner).slice(0,500);
        if (sensitive(JSON.stringify(scanned))) throw flowFile.fault(403, '工具扫描结果含私密字段');
        return { ok: true, tools: scanned };
      }
      if (check.kind === 'tools-apply') {
        // 批注 6：节点端独立重做安装与字段白名单校验，不信控制面结论
        toolsMod.validateApplyPayload(payload);
        const res = toolsMod.applyAction(owner, { ...payload, ...(projectPath && { project: projectPath }) }, { projects, hostPlatform, verifyHook: opts.verifyHook });
        if (sensitive(JSON.stringify(res))) throw flowFile.fault(403, '工具操作结果含私密字段');
        return { ok: true, result: res };
      }
      const { timeoutMs } = toolsMod.validateCheckPayload(payload);
      const chk = await toolsMod.checkInstalled(owner, {
        ...payload,
        timeoutMs,
        hostPlatform,
        signal: opts.signal,
        ...(projectPath && { project: projectPath }),
      });
      if (sensitive(JSON.stringify(chk))) throw flowFile.fault(403, '工具检查结果含私密字段');
      return { ok: true, check: chk };
    }
    const project = cfg.projects.find(p => p.id === check.project);
    if (cfg.enabled === false || !project) throw flowFile.fault(403, '本机拒绝：项目未登记');
    if (check.kind !== 'files' && check.kind !== 'facts') throw flowFile.fault(400, '查询种类无效');
    const root = configFile.projectRoot(project.path, dir, undefined, undefined, false);
    let bin = '';
    try { bin = configFile.gitBinary(); } catch { bin = ''; /* 无 git 时退回目录遍历 */ }
    const env = process.platform === 'win32' ? process.env : configFile.cleanEnv();
    if (check.kind === 'facts') {
      const facts = await require('../remote/actions.js').collectProjectFacts(root, { bin, env, sensitive });
      if (sensitive(JSON.stringify(facts))) throw flowFile.fault(403, '项目信息含私密字段');
      return { ok: true, facts };
    }
    // 会话开在项目子目录时按子目录列，路径才和会话里的相对路径对得上；回包带上 subdir 让控制面知道已按子目录列过
    const sub = check.subdir ? String(check.subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
    let listRoot = root;
    if (sub) {
      proto.checkCodeSubdir(sub);
      let real;
      try { real = fs.realpathSync(path.resolve(root, sub)); } catch { throw flowFile.fault(404, '本机拒绝：子目录不存在'); }
      if (!fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) throw flowFile.fault(400, '本机拒绝：目标不是目录');
      const realRoot = fs.realpathSync(root);
      if (!platform.inside(real, realRoot) || path.relative(realRoot, real).split(/[\\/]/).some(s => /^\.git$/i.test(s))) {
        throw flowFile.fault(403, '本机拒绝：目录超出已登记项目范围');
      }
      listRoot = real;
    }
    const res = await require('../remote/actions.js').listProjectFiles(listRoot, {
      q: check.q,
      limit: check.limit,
      bin,
      env,
      cache,
      sensitive,
    });
    if (sensitive(JSON.stringify(res))) throw flowFile.fault(403, '项目文件列表含私密字段');
    return { ok: true, ...res, ...(sub && { subdir: sub }) };
  } catch (e) {
    if (isToolsKind) {
      let safeMsg = '';
      try { safeMsg = require('../remote/tools.js').scrubSecrets(e.message || '', secretValues); } catch { safeMsg = ''; }
      return {
        ok: false,
        status: e.status || 400,
        error: e.code === 'ENOENT' ? '项目目录不存在' : (e.status && safeMsg && !sensitive(safeMsg) ? safeMsg : '本机无法完成工具请求'),
      };
    }
    return {
      ok: false,
      status: e.status || 400,
      error: e.code === 'ENOENT' ? '项目目录不存在' : (e.status && !sensitive(e.message) ? e.message : '本机无法列出项目文件'),
    };
  }
}
function agent({ dir, token, publicKey, post = transport(token), inspect = capabilities, loginRevision = loginStamp, owner = require('os').homedir(), powerStatus = platform.windows && platform.powerStatus, disk = diskSpace, cleanIdle = sweepIdle, selfCheck = startupChecks, inspectIsolation = examine, inspectBox = linuxBox.probe, hostPlatform = process.platform, gatewayService, leaseFactory, gatewaySync, planTransport = planConnection, runJob = executeJob, loginDevice = require('./node-executor.js').deviceLogin, power = hostPlatform === 'win32' && platform.windows && runJob === executeJob && platform.jobPower, verifyProject = require('./node-work.js').verifyProject, privateText = () => false, registrationCurrent = () => true, now = Date.now, modelRefreshMs = 10 * 60e3, readRunCounters, gatewayStatus, freeProbe, codeBins = null, codeCliCaps = null, codeSpawn, codeExecFileSync, codeKillTree, codeAcpRetryDelay, codeAcpTimeout, codeAcpMaxTimeout, codeGitBin, agyUpdateRun = runJob === executeJob ? require('./node-executor.js').run : null }) {
  const checksRunning = new Map();
  const toolsChecksPending = new Map();
  let toolsCheckChain = Promise.resolve();
  const listCache = require('../remote/actions.js').createFileCache({ now });
  const active = new Map(), abort = new AbortController();
  const statusFile = path.join(dir, 'node-status.json');
  const state = { lastSeen: 0, ...readJson(statusFile, {}), online: false, running: [] };
  delete state.updateReady;
  state.runtimePid = process.pid;
  state.codeVersion = require('../remote/node-code.js').codeVersion();
  state.logs ||= [];
  state.authBlocks ||= {};
  let authGeneration = 0;
  const blocked = id => Object.keys(state.authBlocks[id] || {});
  function remaining(id) {
    const slots = state.checks[id]?.accounts?.map(a => a.slot) ||
      (capsOf(id).accounts.homeEnv === 'CODEX_HOME' ? require('./win-box/job-home.js').codexSlots(owner) : []);
    return slots.filter(slot => !blocked(id).includes(slot));
  }
  function reportedLogin(id) {
    return blocked(id).length ? remaining(id).length > 0 : state.checks[id]?.loggedIn;
  }
  function invalidate(s, result) {
    if (!s.budget || s.gateway || result.failure?.kind !== 'auth') return;
    const slot = result.runSlot || s.accountSlot || 'default';
    const explicit = !!s.accountSlot || slot !== 'default' || process.env.VPSC_EDITION === 'loop';
    (state.authBlocks[s.executor] ||= {})[slot] = { explicit, stamp: loginRevision(dir, s.executor, slot, explicit, owner) };
    state.checks[s.executor].loggedIn = reportedLogin(s.executor);
    hello = false; authGeneration++; save();
  }
  async function inspectPublic(config, profile) {
    const checks = await inspect(config, dir, profile);
    return Object.fromEntries(configFile.ids.filter(id => checks[id]).map(id => {
      const { installed, loggedIn, version, models, modelCaps, accounts } = checks[id];
      const list = Array.isArray(models) && models.filter(m => protection.safeModel(m) && !sensitive(m));
      const caps = list?.length ? sanitizeModelCaps(modelCaps, list) : {};
      const report = reportedCaps(id, checks[id].caps, m => protection.safeModel(m) && !sensitive(m));
      return [id, { ...(report && { caps: report }), installed: !!installed, loggedIn: !!loggedIn, ...(proto.cliVersion(version) && { version: proto.cliVersion(version) }), ...(accounts && { accounts: require('./node-accounts.js').publicAccounts(accounts, sensitive) }), ...(list?.length && { models: list }), ...(Object.keys(caps).length && { modelCaps: caps }) }];
    }));
  }
  async function recheckLogins() {
    for (const [id, slots] of Object.entries(state.authBlocks)) for (const [slot, record] of Object.entries(slots)) {
      const stamp = loginRevision(dir, id, slot, record.explicit, owner);
      if (stamp === 'unreadable' || record.stamp === stamp) continue;
      const checks = await inspectPublic(cfg, { id, slot, explicit: record.explicit });
      if (slots[slot] !== record) continue;
      if (checks[id]?.loggedIn) {
        delete slots[slot]; Object.assign(state.checks[id] ||= {}, checks[id]); hello = false; authGeneration++;
      } else record.stamp = stamp;
      save();
    }
  }
  let cfg, checked, stamp, hello = false, delay = 1000, flushed = false, closing = false;
  let leaseMs, leaseUntil, advertisedRules, modelsAt = 0, advertisedModels = '', controlErrorSummary = false, controlFreeHealth = false, controlShotRepair = false, controlAct = false;
  let loginTask, proxyChecks = [];
  let diskRefresh;
  let lastSweep = -Infinity, lastRefSweep = -Infinity;
  const diskMinimum = configFile.minimumDisk;
  let pendingFreeHealth = null, freeHealthChecking = false;
  const save = () => writeJson(statusFile, state);
  const { supervise, nodeLeases } = require('../remote/node-gateway.js');
  const { usesGateway, adminHeaders, request } = require('../remote/flow-gateway.js');
  let leases, recovery, peer, peerPort, exchanging;
  const gateway = gatewayService || supervise(dir, { changed(status) {
    state.gateway = status; state.gatewayPid = process.pid; hello = false; save();
    recoverLeases().catch(() => log('节点网关回收待重试'));
  } });
  const port = () => gateway.port?.() || gateway.status().port || 0;
  const gwCall = gatewaySync || ((method, body) => request(method, '/_vpsc/sync', adminHeaders(gateway.dir), body, port()));
  const log = text => { if (sensitive(text)) return; state.logs = [...state.logs.slice(-49), { at: Date.now(), text }]; save(); };
  // N2 ⑦：没装 Git 的电脑，开起来就在后台把回环自带的 Git 备好（只下一次），好了重新自检，首屏提示随之消失。
  configFile.useOwnGit(dir);
  let gitPreparing = false;
  const hasGit = () => { try { configFile.gitBinary(); return true; } catch { return false; } };
  // 不管是开机这次还是派单时下好的，下好了都重新自检，首屏的「没能备好 Git」随之消失
  const offGit = require('./git-tool.js').onReady(() => { gitPreparing = false; checked = null; hello = false; });
  if (hostPlatform === 'win32' && process.env.VPSC_EDITION === 'loop' && !hasGit()) {
    gitPreparing = true;
    // 等 agent() 这一轮同步代码跑完再开始：log 要用的 sensitive 等在后面才定义（12-14 走查：开机就报 Cannot access 'sensitive' before initialization）
    setImmediate(() => require('./git-tool.js').ready({ dataDir: dir, log: (t) => log('Git：' + t) }).catch(() => false)
      .then(() => { gitPreparing = false; checked = null; hello = false; }));
  }
  const sensitive = text => privateText(text) || proxyChecks.some(check => check(text)) || (token && text.includes(token)) ||
    [...active.values()].some(j => j.gatewaySensitive?.(text) || j.alias && text.includes(j.alias) || j.signature && text.includes(j.signature));
  const codeSessions = createNodeCodeSessions({
    dir, owner, hostPlatform, post, abortSignal: abort.signal,
    getConfig: () => cfg, sensitive, log,
    executionMode() {
      if (boxBroken() || !cfg.enabled) throw Error('本机拒绝：节点已停用或沙箱检测没通过');
      return unattended() ? 'bwrap' : 'window';
    },
    publicKey,
    onNeedFlush: () => { if (!closing) void codeSessions.flush().catch(() => { /* 下次定时器补发 */ }); },
    codeBins, codeCliCaps, codeSpawn, codeExecFileSync, codeKillTree,
    codeAcpRetryDelay, codeAcpTimeout, codeAcpMaxTimeout, gitBin: codeGitBin, now,
    // 终端互切开窗口：只在本机节点（这台电脑就是用户自己的桌面）、不隔离账号时；别的节点只回命令，不往别人桌面上弹窗
    canWindow: () => hostPlatform === 'win32' && cfg?.name === 'local-pc' && !isolated(),
  });
  async function sharePlans(port, rows) {
    try {
      if (!peer || peerPort !== port) { peer = planTransport(gateway.dir, port); peerPort = port; }
      const reply = await peer('plan-sync', { v: 1, planSync: rows }, abort.signal);
      await gwCall('POST', reply.planSync);
    } catch {
      peer = null;
      await gwCall('POST', { offline: true }).catch(() => {});
    }
  }
  async function recoverLeases() {
    if (!port() || closing) return;
    leases ||= (leaseFactory || nodeLeases)({ dir: gateway.dir, port, now, loopback: hostPlatform !== 'linux',
      log(receipt, text) {
        log(text);
        const j = active.get(receipt.id);
        if (j?.key.attempt === receipt.attempt) j.events.push({ kind: 'log', text, at: now() });
      } });
    recovery ||= Promise.resolve(leases.recover()).finally(() => { recovery = null; });
    await recovery;
  }
  function stop() {
    closing = true; abort.abort(); offGit();
    for (const item of checksRunning.values()) item.controller.abort();
    for (const j of active.values()) j.abort.abort();
    const codeStop = Promise.resolve(codeSessions.stop()).catch(() => { /* 忽略 Code 会话停机清理异常 */ });
    Promise.allSettled([...[...active.values()].map(j => j.task), ...codeSessions.tasks(), codeStop]).then(() => gateway.stop());
    // 派单收尾照旧在后台（CM-B 之前 stop 不等派单）；调用方只等 Code 会话停干净（进程已杀）
    return Promise.allSettled([...codeSessions.tasks(), codeStop]).then(() => {});
  }
  function readConfig() {
    if (!registrationCurrent()) { stop(); return; }
    const version = configFile.revision(dir);
    if (!cfg || stamp !== version) {
      cfg = configFile.read(dir);
      proxyChecks = cfg.isolation === 'bwrap' ? [] : configFile.ids.flatMap(id => {
        const urls = configFile.executorProxyUrls(cfg, id);
        return (urls.length ? urls : ['']).map(u => configFile.proxyGuard(configFile.proxyEnv(u, process.env)));
      }).filter(Boolean);
      stamp = version; hello = false;
      if (!cfg.enabled) stop();
    }
  }
  async function checkExecutors() {
    while (!closing && checked !== cfg) {
      const snapshot = cfg;
      if (hostPlatform === 'win32' && snapshot.isolation === 'account' && state.isolation) {
        delete state.isolation;
        save();
      }
      const checks = await inspectPublic(snapshot);
      const health = hostPlatform === 'win32' && snapshot.isolation === 'account' &&
        !['setup', 'undo'].includes(account.changing(dir)) ? await inspectIsolation(dir, snapshot, checks) : null;
      // Linux：每次重新登记前空跑一次沙箱，检测不过就不报沙箱、也不接单（见 boxBroken）。
      const box = hostPlatform === 'linux' && snapshot.isolation === 'bwrap' ? await inspectBox() : null;
      // 还在下回环自带的 Git 时报「正在准备」，不叫新手自己去装
      const issues = (await selfCheck(checks, health)).map(id => id === 'git' && gitPreparing ? 'git-preparing' : id);
      readConfig();
      if (cfg === snapshot) {
        state.issues = issues;
        state.checks = checks;
        for (const id of Object.keys(state.authBlocks)) if (blocked(id).length && checks[id])
          checks[id].loggedIn = remaining(id).length > 0;
        checked = snapshot;
        if (hostPlatform === 'win32') {
          state.isolation = { pid: process.pid, revision: stamp, health };
          save();
        } else if (box || state.isolation) {
          state.isolation = box && { pid: process.pid, revision: stamp, box };
          if (box && !box.ok) log('沙箱检测没通过：' + box.reason);
          save();
        }
      }
    }
  }
  function isolated() {
    if (hostPlatform === 'linux') return checked === cfg && cfg.isolation === 'bwrap' && state.isolation?.box?.ok === true;
    return checked === cfg && account.passed(cfg, state.isolation?.health, hostPlatform) && account.changing(dir) === 'ready';
  }
  function runnable(id) {
    return state.checks[id]?.installed && !(hostPlatform === 'win32' && isolated() && account.toolFailed(state.isolation?.health, id));
  }
  // 设了沙箱却没检测通过：宁可不跑，也不在节点账户下裸跑执行者。
  const boxBroken = () => !isolated() && (hostPlatform === 'linux' && cfg.isolation === 'bwrap' ||
    hostPlatform === 'win32' && cfg.isolation === 'account' && process.env.VPSC_EDITION === 'loop');
  // 每单沙箱的 Linux 节点跟 VPS 一样直接接单，不要窗口逐单签名（12-02 用户定）。
  const unattended = () => hostPlatform === 'linux' && isolated();
  const { sampler, interval: sampleInterval } = require('../remote/platform/run-sampler.js');
  const { slots, providerIds, peakReport, validEffective } = require('../remote/run-slots.js');
  const { cachedSlotStatus, slotStatus } = require('../remote/flow-gateway.js');
  const sampleRun = sampler(readRunCounters, now);
  const readGateway = cachedSlotStatus(gatewayStatus || (() => slotStatus({ dir: gateway.dir, port: port() })), now);
  const executing = () => [...active.values()].filter(j => !j.finished && !j.settling);
  const deferred = new Map();
  let slotGateway, queuedDemand = 0;
  function effective(active, queued, spec) {
    const sample = sampleRun(active.length);
    // 「自动」（concurrency 0）就是按空闲内存 / CPU / 排队随时收放，不看单独的负载开关
    const useResources = cfg.concurrency === 0 || (typeof cfg.autoResources === 'boolean' ? cfg.autoResources : unattended());
    const resources = useResources && { ...sample, reserveGiB: cfg.memReserveGiB, perJobGiB: cfg.memPerJobGiB };
    const result = slots({ cap: configFile.capOf(cfg), running: active.length, queued, auto: cfg.autoConcurrency, resources,
      gateway: spec && { state: slotGateway, job: spec, active: active.map(j => j.routeJob) } });
    return { ...result, memFree: sample.memFree, cpu: sample.cpu };
  }
  function running() { return [...active.values()].filter(j => !j.discard).map(j => j.key); }
  function release(j) {
    if (j.finished && j.discard && active.get(j.key.id) === j) {
      active.delete(j.key.id); state.running = running(); save();
    }
  }
  function send(j) {
    if (j.discard) { release(j); return; }
    if (!j.sending) j.sending = deliver(j).finally(() => { j.sending = null; release(j); });
    return j.sending;
  }
  async function deliver(j) {
    const deadline = leaseUntil;
    try {
      while (j.events.length || j.events.dropped) {
        const items = j.events.batch();
        await post('events', { v: 1, ...j.key, items }, abort.signal);
        j.events.ack(items.length);
      }
      if (!j.result || j.discard || closing) return;
      // 旧控制台逐项校验模板回执。只在发送时降级，保留本机记录，重连或补交也按当前握手处理。
      let result = j.result;
      if (!controlShotRepair && result.recipe) {
        const { takes, takeNames, needsLogin, ...recipe } = result.recipe;
        if (takes) recipe.notes = [...(recipe.notes || []).slice(0, 9), '要按镜头补片，请先更新控制台。'];
        result = { ...result, recipe };
        if (needsLogin) result.error = (result.error || '固定做法没做成。') + '请先更新控制台，再登录后重做。';
      }
      await post(j.route, result, abort.signal);
      if (j.result.runUsage) protection.acknowledged(dir, j.key.id);
      if (j.result.gateway) leases?.acknowledge([j.key], [j.result]);
      j.discard = true;
      log('已交回 ' + j.key.id);
    } catch (e) {
      if (e.status === 409) {
        // 租约可能已过。保留缓冲和执行者，由下一次 poll 认回或明确返回 obsolete / cancel。
        if (j.route === 'result' && !j.abort.signal.aborted && Date.now() > deadline) return;
        j.events.clear(); j.abort.abort();
        // 取消中的事件可能先于 poll 返回 409；仍需尝试交取消回执。
        if (j.result && !j.cancelAck && j.route === 'result') {
          const { redResults, gateway } = j.result;
          j.result = { ...failure(j.key, '已取消', 'cancelled'), ...(redResults && { redResults }), ...(gateway && { gateway }) };
          j.cancelAck = true;
        } else if (j.result) j.discard = true;
      } else if (e.status === 400) {
        j.discard = true; j.abort.abort(); log('控制面拒收了节点消息');
      }
    }
  }
  function failure(key, error, status = 'failed') {
    return { v: 1, ...key, status, error, rounds: 0, answer: '', files: [], verifies: [] };
  }
  async function perform(j, s, apply) {
    const config = cfg;
    try {
      if (apply) {
        const result = await applyJob(dir, s, config, j.abort.signal, { log });
        // 已进入写索引、提交的阶段就以 Git 的最终结果为准。
        if (!result.ok && j.abort.signal.aborted) {
          j.route = 'result';
          return failure(j.key, '已取消', 'cancelled');
        }
        if (sensitive(JSON.stringify(result))) throw Error('本机拒绝：输出含私密字段');
        return result;
      }
      if (boxBroken()) throw Error('本机拒绝：沙箱检测没通过');
      const project = accept(dir, publicKey, s, config, Date.now(), hostPlatform, { unattended: unattended() });
      const signed = s;
      const stopped = s.budget && protection.stoppedResult(dir, s, project);
      if (stopped) {
        if (stopped.sha256) remember(dir, s, project, stopped);
        return stopped;
      }
      if (diskMinimum(config)) {
        const reading = await disk(dir, diskMinimum(config));
        if (reading && reading.free < reading.minimum) throw Error('本机拒绝：副本所在盘空间不足');
      }
      // 纯配方仍要过上面的项目、批准、验收和沙箱检查，但不准备登录，也不能回退到 AI。
      const excludedSlots = s.recipe?.templateOnly ? [] : blocked(s.executor);
      if (!s.gateway && excludedSlots.includes(s.accountSlot || 'default')) {
        const slot = s.switching?.account && remaining(s.executor)[0];
        if (!slot) throw Error('本机拒绝：执行者登录过期');
        s = { ...s, accountSlot: slot };
      }
      if (!s.recipe?.templateOnly && (!runnable(s.executor) || !reportedLogin(s.executor) && !(usesGateway(s) && s.gateway))) throw Error('本机拒绝：执行者未通过检测');
      const emit = item => {
        if (item.kind === 'act' && !controlAct) return;
        if (sensitive(JSON.stringify(item))) return;
        // 共享起点验收时，命令可能在这单加入前就已启动。
        const at = item.verifyBase === 'running' && Number.isSafeInteger(item.at) ? item.at : Date.now();
        j.events.push({ ...item, at });
        if (item.kind === 'status' && item.status === 'settling') {
          j.settling = true;
          if (link) j.gatewayFinish ||= leases.finish(s);
          void send(j);
          return j.gatewayFinish;
        }
      };
      if (s.taint === true && !isolated()) throw Error('本机拒绝：外部来源的单只在有沙箱的节点跑');
      const linux = hostPlatform === 'linux';
      let link;
      if (usesGateway(s)) {
        if (!leases || (linux || config.isolation === 'account') && !isolated()) throw Error('本机拒绝：本机网关尚未就绪');
        link = await leases.start(s, j.abort.signal);
        if (!link || j.abort.signal.aborted) throw Error('本机拒绝：网关签发已取消');
        j.alias = link.alias; j.gatewaySensitive = link.sensitive;
      }
      let after = -1;
      const nextTurn = async signal => {
        for (;;) {
          const reply = await post('board-turn', { v: 1, ...j.key, after }, signal);
          if (!reply.waiting) {
            const next = reply.spec;
            if (!next) return '';
            if (!proto.sameBoardRun(signed, next, after) ||
                !cfg.projects.some(p => p.id === project.id && p.path === project.path) || next.taint && !unattended())
              throw Error('本机拒绝：插话与当前运行不符');
            accept(dir, publicKey, next, cfg, now(), hostPlatform, { unattended: unattended() });
            after = next.board.index;
            return next.prompt;
          }
          await sleep(1000, undefined, { signal });
        }
      };
      const run = awake => {
        if (power && hostPlatform === 'win32') j.sleepSample = sleepSample(now, awake);
        j.project = project;
        const onPreview = preview => { j.preview = preview; }; // 跑单中预览从这单的工作副本读（fileCheck live）
        return runJob({ dir, onPreview, nextTurn: s.board ? nextTurn : undefined, spec: s, project, config, gateway: link, accountMode: !linux && isolated() && !account.UNBOXED.has(s.executor),
          bwrapMode: linux && isolated(), clock: { ...protection.systemClock, awake }, models: state.checks[s.executor]?.models || [], modelCaps: state.checks[s.executor]?.modelCaps || {}, errorSummary: controlErrorSummary, excludedSlots, privateText: sensitive, owner, emit, signal: j.abort.signal, log });
      };
      const result = power ? await withJobPower(config, power, run) : await run(protection.systemClock.awake);
      if (result.checkpoints) result.checkpoints = result.checkpoints.map(row => {
        const { patch, delta, ...meta } = row;
        const unsafe = value => sensitive(value.toString()) || sensitive(value.toString('utf16le'));
        if (sensitive(JSON.stringify(meta)) || [patch, delta].some(b64 => b64 && unsafe(Buffer.from(b64, 'base64')))) {
          const { dropRound, secretRound } = require('../remote/flow-view.js');
          return dropRound(row, secretRound);
        }
        return row;
      });
      if (sensitive(JSON.stringify(result)) || result.patch && sensitive(Buffer.from(result.patch, 'base64').toString()))
        throw Error('本机拒绝：输出含私密字段');
      proto.checkResult(result);
      invalidate(s, result);
      if (s.budget && !(closing && j.abort.signal.aborted && result.status === 'cancelled')) protection.rememberResult(dir, signed, project, result);
      if (result.sha256) remember(dir, s, project, result);
      return result;
    } catch (e) {
      const msg = /^本机拒绝：/.test(e.message) && !sensitive(e.message) ? e.message : '本机拒绝：本机执行检查失败';
      return apply ? { v: 1, ...j.key, ok: false, conflict: true, error: msg } : failure(j.key, msg);
    }
  }
  function start(s, apply) {
    if (closing || typeof s?.id !== 'string' || !/^[\w.-]{1,40}$/.test(s.id) ||
        !Number.isSafeInteger(s.attempt) || s.attempt < 1 || active.has(s.id)) return;
    // 控制面收到 result 即可派下一单，前一单的 HTTP 回执可能还在路上。
    const busy = executing();
    if (!apply && busy.length >= effective(busy, 1, s).n) {
      deferred.set(s.id, { id: s.id, attempt: s.attempt });
      return;
    }
    if (busy.length >= configFile.capOf(cfg)) return;
    const key = { id: s.id, attempt: s.attempt };
    const j = { key, abort: new AbortController(), route: apply ? 'applied' : 'result', events: createEventQueue(), signature: s.approval?.signature };
    if (!apply && usesGateway(s)) j.routeJob = { executor: s.executor, model: s.model, gateway: s.gateway };
    active.set(s.id, j); state.running = running(); save();
    j.task = perform(j, s, apply).then(async result => {
      if (!apply && usesGateway(s) && leases) {
        const usage = await (j.gatewayFinish || leases.finish(s));
        if (usage) result.gateway = usage;
      }
      j.finished = true; j.result = result;
      if (!apply && result.rounds > 0) {
        const day = new Date().toLocaleDateString();
        state.today = (state.day === day ? state.today || 0 : 0) + 1; state.day = day;
      }
      return send(j);
    });
  }
  let refreshing;
  const modelsStamp = checks => JSON.stringify(configFile.ids.map(id => [id, checks?.[id]?.version, checks?.[id]?.models || [], checks?.[id]?.modelCaps || {}, checks?.[id]?.accounts, checks?.[id]?.caps]));
  async function refreshInventory(config, generation) {
    const refreshed = await inspectPublic(config);
    if (closing || cfg !== config || generation !== authGeneration) return;
    modelsAt = now();
    for (const id of Object.keys(state.authBlocks)) if (blocked(id).length && refreshed[id])
      refreshed[id].loggedIn = remaining(id).length > 0;
    if (modelsStamp(refreshed) !== advertisedModels) {
      state.checks = refreshed;
      hello = false;
      save();
    }
  }
  // 项目地图（N1 ①）：大文件夹在后台扫，认出的子项目写回 node.json，下次登记就带上。不挡领单。
  let mapping = null, locksRecovered = false;
  const mapsAt = {};
  function refreshMaps() {
    if (mapping || closing) return;
    const due = cfg.projects.filter(p => !p.parent && now() - (mapsAt[p.id] || 0) >= MAP_EVERY);
    if (!due.length) return;
    mapping = (async () => {
      for (const p of due) {
        mapsAt[p.id] = now();
        try {
          const m = await projectMap.build(p.path, { dir, id: p.id });
          if (closing || projectMap.sameChildren(projectMap.syncChildren(cfg.projects, p, m), cfg.projects)) continue;
          configFile.update(dir, current => {
            const parent = current.projects.find(x => x.id === p.id && !x.parent);
            const next = parent && projectMap.syncChildren(current.projects, parent, m);
            return !next || projectMap.sameChildren(next, current.projects) ? {} : { projects: next };
          }, process.env.VPSC_EDITION === 'loop');
          if (m) log(`认出「${p.label}」里有 ${m.places.length} 个子项目，派单会自动分到具体的那一个`);
        } catch (e) { log('整理「' + p.label + '」的项目地图失败，稍后重试：' + e.message); }
      }
    })().finally(() => { mapping = null; });
  }
  async function pollOnce(refreshDemand = false) {
    readConfig();
    if (closing) return;
    if (!locksRecovered && !active.size) {
      // 上次跑视频单时中途退出：原片的只读锁还在，先解开
      locksRecovered = true;
      try { const n = require('./node-hybrid.js').recover(dir); if (n) log(`解开了上次没解的原片只读（${n} 单）`); } catch { log('原片只读解除失败，下次启动再试'); }
      // N2 ④-2：AI 用的自带 node / npm 目录（Code 会话不经 runJob，这里先备好）
      require('./exec-tools.js').prepare(dir).catch(e => log('回环自带的 node / npm 没备好：' + e.message));
    }
    refreshMaps();
    if (cfg.isolation === 'bwrap' && !active.size && !checksRunning.size && now() - lastSweep >= 3600000) {
      lastSweep = now();
      state.logs = recentLogs(state.logs, lastSweep);
      save();
      await cleanIdle(dir, lastSweep).catch(() => log('过期副本清理失败，下次空闲时重试'));
    }
    diskRefresh ||= Promise.resolve(disk(dir, diskMinimum(cfg))).then(value => { state.disk = value; }).finally(() => { diskRefresh = null; });
    if (!active.size && !checksRunning.size) await diskRefresh;
    else diskRefresh.catch(() => {});
    const storage = state.disk;
    const limited = hostPlatform === 'win32' && await intake(cfg, powerStatus);
    await recheckLogins();
    gateway.ensure();
    const gw = gateway.status();
    await recoverLeases();
    const groups = gw.state === 'running' && (hostPlatform !== 'linux' || cfg.isolation === 'bwrap') && gateway.routes();
    const projects = cfg.projects.filter(p => ![p.id, p.path, p.label].some(sensitive)).map(p => ({
      ...configFile.helloProject(p, sensitive, !unattended() && configFile.trustedStart(cfg, p)),
      // 自动接力也按项目选执行者。受限的文件夹在没有节点标签时同样要上报允许名单。
      ...(Array.isArray(p.executors) && (unattended() && cfg.tags?.length || !configFile.ids.every(id => p.executors.includes(id))) &&
        { allowedExecutors: [...new Set(p.executors)] })
    }));
    const rulesStamp = JSON.stringify([groups, projects.map(p => [p.redlinesError || p.redlines?.sha256, p.verifySuggest || [], p.trusted, p.allowedExecutors])]);
    if (rulesStamp !== advertisedRules) hello = false;
    if (hello && modelRefreshMs > 0 && now() - modelsAt >= modelRefreshMs) {
      refreshing ||= refreshInventory(cfg, authGeneration).finally(() => { refreshing = null; });
      // 多账号的额度探测可能比租约还长。在跑单或检查继续 poll，刷新完成再登记。
      if (active.size || checksRunning.size) refreshing.catch(() => {});
      else await refreshing;
    }
    // 补报排队数仍属同一次领单，沿用这次登记。收到单后依旧按最新本机设置复核。
    if (!hello && !refreshDemand) {
      await checkExecutors();
      if (closing) return;
      const advertised = cfg, generation = authGeneration;
      const hasRoutes = Object.keys(groups || {}).length > 0;
      const executors = configFile.ids.filter(id => {
        const caps = capsOf(id);
        return runnable(id) && (reportedLogin(id) || hasRoutes && caps.gateway && !caps.loginRequired);
      }).map(id => {
        const { models, modelCaps, accounts, caps } = state.checks[id];
        const unavailableSlots = blocked(id);
        return { id, ...(caps && { caps }), ...(accounts && { accounts: accounts.filter(a => !unavailableSlots.includes(a.slot)) }), ...(unavailableSlots.length && { unavailableSlots }), ...(models?.length && { models }), ...(modelCaps && Object.keys(modelCaps).length && { modelCaps }) };
      });
      const versions = Object.fromEntries(configFile.ids.filter(id => state.checks[id]?.version).map(id => [id, state.checks[id].version]));
      let communityPlugins = {};
      try { communityPlugins = require('../remote/tools.js').communityPluginsByTool(owner); } catch { communityPlugins = {}; /* 工具配置读不了不影响登记 */ }
      let codeCaps = null;
      try { codeCaps = await codeSessions.probeCaps(); } catch { codeCaps = null; /* 探测 Code 能力失败不影响节点登记 */ }
      const welcome = await post('hello', { v: 1, node: cfg.name, version: process.version, ...(unattended() && cfg.tags?.length && { tags: cfg.tags.filter(tag => !sensitive(tag)) }), ...(Object.keys(versions).length && { executorVersions: versions }), ...(unattended() && configFile.ids.some(id => capsOf(id).deviceLogin && state.checks[id]?.installed) && { deviceLogin: true }), ...(storage && { disk: storage }), ...(state.codeVersion && { codeVersion: state.codeVersion }), ...(unattended() && { canUpdate: true, browserLogin: true }), ...(Array.isArray(state.issues) && { issues: state.issues }), platform: hostPlatform, concurrency: configFile.capOf(cfg),
        ...(groups && { gateway: groups }), verifyChecks: true, handoff: true, boardTurns: true, accountSlots: true, lockCheck: true, revertCheck: true, viewCheck: true, fileCheck: true, fileEdit: true, fileList: true, toolsCheck: true, toolsQuarantine:true, ...(hostPlatform === 'linux' && isolated() && unattended() && {toolsProbe:true}), ...(Object.keys(communityPlugins).length && { communityPlugins }), protection: true, redoPrompt: true, errorSummary: true, codeSession: true, codeImages: true, codeSnapshot: true, codeWriteGate: true, codeTerminal: true, jobRevertFile: true, outputDrop: true, chainInputs: true, recipes: true, shotRepair: true, ...(codeCaps && { codeCaps }), requiresApproval: !unattended(), ...(isolated() && { sandboxed: hostPlatform === 'linux' ? 'bwrap' : 'account' }), executors: boxBroken() ? [] : executors, projects }, abort.signal);
      advertisedRules = rulesStamp; advertisedModels = modelsStamp(state.checks); modelsAt = now(); leaseMs = welcome.leaseMs;
      controlErrorSummary = welcome.errorSummary === true; controlFreeHealth = welcome.freeHealth === true;
      controlShotRepair = welcome.shotRepair === true;
      controlAct = welcome.actEvents === true; // 旧控制面不认 act 事件（整批 400、这一单会被丢掉）：它没说认就不发
      hello = cfg === advertised && generation === authGeneration;
      if (!hello) return;
    }
    const ocCheck = state.checks?.opencode;
    const ocBin = cfg.executors?.opencode?.bin;
    const ocFree = (ocCheck?.models || []).filter(id => isFreeModel('opencode', id));
    if (!freeHealthChecking && ocCheck?.installed && ocBin && ocFree.length && !active.size) {
      const fhFile = path.join(dir, 'free-health.json');
      const last = readJson(fhFile, {});
      if (freeHealthMod.shouldRun(last, now())) {
        freeHealthChecking = true;
        try {
          const probeFn = freeProbe || ((id, tok) => probeFreeModel(ocBin, dir, id, tok, { standalone: hostPlatform === 'win32', home: owner }));
          const out = await freeHealthMod.runFreeHealth({ list: ocFree, probe: probeFn, now, last });
          if (out && out.results.length) {
            const report = { at: out.at, results: out.results };
            writeJson(fhFile, report);
            if (out.anyOk) freeHealthMod.applyLocalCooldown(path.join(dir, 'node-cooldown.json'), report, now());
            pendingFreeHealth = report;
          }
        } catch { /* 免费模型体检失败不阻塞主循环 */ }
        finally { freeHealthChecking = false; }
      }
    }
    let reply;
    const pollAt = Date.now();
    const settlements = leases?.receipts();
    const sync = gw.state === 'running' ? await gwCall('GET').catch(() => null) : null;
    const planPort = gateway.planControlPort?.();
    if (planPort && sync?.length && !exchanging)
      exchanging = sharePlans(planPort, sync).finally(() => { exchanging = null; });
    const fhPayload = controlFreeHealth && pendingFreeHealth ? pendingFreeHealth : undefined;
    const samples = new Map();
    const reporting = running().map(key => {
      const sample = active.get(key.id)?.sleepSample?.();
      if (sample) samples.set(key.id, sample);
      return sample?.suspendedMs ? { ...key, suspendedMs: sample.suspendedMs } : key;
    });
    slotGateway = groups ? await readGateway(true) : null;
    const busy = executing(), room = effective(busy, queuedDemand);
    const ids = providerIds(groups);
    const prices = peakReport(slotGateway, groups, ids);
    proto.checkPeakReport(prices, ids.length);
    const gatewayLimits = slotGateway && (cfg.autoConcurrency !== false || prices.gatewayPeaks) && ids.map(id => {
      const p = slotGateway.providers[id];
      return { limit: p ? p.limit : 0, longOnly: !!p?.longOnly };
    });
    const codeRunning = codeSessions.running();
    try { reply = await post('poll', { v: 1, ...(now() - lastRefSweep >= 864e5 && { pruneRefs: true }), nodeTime: now(), effective: room, queued: queuedDemand, ...prices, ...(gatewayLimits && { gatewayLimits }),
      ...(deferred.size && { deferred: [...deferred.values()] }), ...(limited && { intake: limited }), ...(storage && { disk: storage }), ...(Array.isArray(state.issues) && { issues: state.issues }), ...(checksRunning.size && { checking: [...checksRunning.keys()] }), ...(codeRunning.length && { codeRunning }), running: reporting, ...(settlements?.length && { settlements }),
      ...(fhPayload && { freeHealth: fhPayload }), ...(!planPort && sync?.length && { planSync: sync }) }, abort.signal); }
    catch (e) {
      if (e.status !== 409 || !Array.isArray(e.obsolete) || !e.obsolete.length) throw e;
      const obsolete = [];
      for (const key of e.obsolete) {
        const j = active.get(key.id);
        if (j && j.key.attempt === key.attempt) {
          j.discard = true; j.events.clear(); j.abort.abort(); obsolete.push(j.task);
        }
      }
      await Promise.allSettled(obsolete);
      return;
    }
    // 先把停止信号送到本机所有对应进程，再做可能费时的引用清理、配置检查和回执。
    if (Array.isArray(reply.codeCancel) && reply.codeCancel.length) {
      codeSessions.cancelTurns(reply.codeCancel);
    }
    const missingStops = [];
    for (const c of reply.cancel) {
      proto.checkStop(c);
      const j = active.get(c.id);
      if (j?.key.attempt === c.attempt) j.abort.abort(c.reason);
      else missingStops.push(c);
    }
    if (Array.isArray(reply.retainedJobs) && reply.retainedJobs.every(id => typeof id === 'string')) {
      try { await require('./node-apply.js').pruneJobs(dir, cfg, reply.retainedJobs); lastRefSweep = now(); }
      catch { log('隐藏引用清理未完成'); lastRefSweep = now() - 864e5 + 3600000; }
    }
    queuedDemand = Number.isSafeInteger(reply.queued) && reply.queued >= 0 ? reply.queued : configFile.capOf(cfg);
    deferred.clear();
    for (const sample of samples.values()) sample.ack();
    if (fhPayload && pendingFreeHealth === fhPayload) pendingFreeHealth = null;
    leases?.acknowledge(reply.settled, settlements);
    if (!planPort && reply.planSync) await gwCall('POST', reply.planSync).catch(() => {});
    leaseUntil = pollAt + leaseMs;
    // poll 最多等待 25 秒，在这期间本机窗口可能撤下项目、切换执行者或关闭节点。
    readConfig();
    if (closing) return;
    if (!hello) await checkExecutors();
    if (closing) return;
    state.lastSeen = Date.now(); if (!state.online) log('已连上控制面'); state.online = true;
    for (const c of missingStops) {
      await post('result', failure({ id: c.id, attempt: c.attempt }, '已取消', 'cancelled'), abort.signal);
    }
    for (const s of reply.apply) {
      // 服务端可在收到 result 后立即唤醒 poll，HTTP 回执此时可能仍在路上。
      const previous = active.get(s.id);
      if (previous?.finished && previous.key.attempt === s.attempt && previous.route === 'result') {
        previous.discard = true; release(previous);
      }
      start(s, true);
    }
    if (unattended() && typeof reply.updateId === 'string' && /^[a-f0-9-]{36}$/.test(reply.updateId) &&
        !active.size && !checksRunning.size && !codeSessions.hasActive() && !loginTask && !reply.jobs.length && !reply.apply.length) {
      state.updateReady = reply.updateId;
      if (save()) await post('update-ready', { v: 1, updateId: reply.updateId }, abort.signal);
    } else delete state.updateReady;
    const browser = reply.browserLogin;
    if (unattended() && browser && /^[a-f0-9-]{36}$/.test(browser.id) && configFile.ids.includes(browser.executor) &&
        proto.safeSlot(browser.slot)) {
      const ok = cfg.executors[browser.executor]?.bin && writeJson(path.join(dir, 'browser-login.json'), {
        id: browser.id, executor: browser.executor, slot: browser.slot, until: Date.now() + 90000 });
      await post('login-status', { v: 1, id: browser.id, status: ok ? 'starting' : 'failed' }, abort.signal);
    }
    if (typeof reply.loginId === 'string' && /^[a-f0-9-]{36}$/.test(reply.loginId) && unattended() && !loginTask && cfg.executors.codex.bin) {
      const id = reply.loginId;
      proto.devicePublic(reply.loginPublic);
      const report = data => post('login-status', { v: 1, id, ...data }, abort.signal);
      loginTask = (async () => {
        await report({ status: 'starting' });
        let delivery;
        const ok = await loginDevice(cfg.executors.codex.bin, dir, abort.signal, code => {
          const sealed = require('./node-executor.js').sealDeviceCode(reply.loginPublic, code);
          delivery = report({ sealed }).catch(() => {});
        }).catch(() => false);
        await delivery;
        if (ok) { checked = null; hello = false; }
        await report({ status: ok ? 'done' : 'failed' });
      })().catch(() => {}).finally(() => { loginTask = null; });
    }
    if (cfg.autoConcurrency !== false && reply.jobs.some(s => s && usesGateway(s))) {
      slotGateway = gateway.status().state === 'running' ? await readGateway() : null;
    }
    const display = effective(executing(), reply.jobs.length);
    state.effective = validEffective(reply.effective) ? reply.effective : display;
    for (const s of reply.jobs) start(s, false);
    await handleChecks(reply.verifyChecks || []);
    for (const spec of reply.revertChecks || []) {
      const result = await revertJob(dir, spec, cfg);
      if (result.error && sensitive(result.error)) result.error = '节点撤销失败';
      await post('revert-check', result, abort.signal);
    }
    for (const drop of reply.outputDrops || []) {
      const result = await require('./node-hybrid.js').dropOutputs(dir, cfg, drop);
      if (result.error && sensitive(result.error)) result.error = '删输出失败';
      await post('output-drop', result, abort.signal);
    }
    for (const check of reply.fileChecks || []) {
      const result = await fileCheck(dir, cfg, check, active, sensitive);
      await post('file-check', { id: check.id, ...result }, abort.signal);
    }
    for (const check of reply.fileEdits || []) {
      const result = await fileEdit(dir, cfg, check, sensitive, { publicKey, now, unattended: unattended() });
      await post('file-edit', { id: check.id, ...result }, abort.signal);
    }
    for (const check of reply.viewChecks || []) {
      let result;
      try {
        const project = cfg.projects.find(p => p.id === check.project);
        if (!project) throw Error('本机拒绝：项目未登记');
        const root = configFile.projectRoot(project.path, dir);
        const view = await require('../remote/flow-view.js').readView(root, check.scope, check.sha, {
          bin: configFile.gitBinary(), env: configFile.cleanEnv(), sensitive,
        });
        if (sensitive(JSON.stringify(view))) throw Error('项目差异含私密字段');
        result = { ok: true, view };
      } catch (e) { result = { ok: false, error: e.code === 'ENOENT' ? '项目目录不存在' : sensitive(e.message) ? '节点查看差异失败' : e.message }; }
      await post('view-check', { id: check.id, ...result }, abort.signal);
    }
    for (const check of reply.listChecks || []) {
      const checkOpts = { probeEnabled:hostPlatform==='linux' && isolated() && unattended(), requiresApproval: !unattended(), publicKey, hostPlatform, now, signal: abort.signal };
      if (['tools-check','tools-probe','tools-quarantine'].includes(check.kind)) {
        // 批注 6：异步执行，不堵轮询心跳，同一时间只跑一个
        if (toolsChecksPending.has(check.id)) continue;
        toolsChecksPending.set(check.id, true);
        toolsCheckChain = toolsCheckChain.then(async () => {
          if (closing) return;
          const result = await listCheck(dir, cfg, check, sensitive, listCache, owner, checkOpts);
          if (check.kind === 'tools-quarantine' && result.result?.count) hello = false;
          if (!closing) await post('file-list', { v: 1, id: check.id, ...result }, abort.signal).catch(() => {});
        }).catch(() => {}).finally(() => { toolsChecksPending.delete(check.id); });
        continue;
      }
      const result = await listCheck(dir, cfg, check, sensitive, listCache, owner, checkOpts);
      if (check.kind === 'tools-apply' && result.ok) hello = false;
      await post('file-list', { v: 1, id: check.id, ...result }, abort.signal);
    }
    for (const check of reply.lockChecks || []) {
      const project = cfg.projects.find(p => p.id === check.project);
      let missing = null;
      try { missing = await missingLock(project, dir, check.lock, abort.signal); }
      catch { /* 项目已撤下或不能读取时，控制面拒绝派单 */ }
      await post('lock-check', { v: 1, id: check.id, missing }, abort.signal);
    }
    if (Array.isArray(reply.codeDecisions) && reply.codeDecisions.length) {
      codeSessions.applyDecisions(reply.codeDecisions);
    }
    if (Array.isArray(reply.codeTurns) && reply.codeTurns.length) {
      for (const spec of reply.codeTurns) codeSessions.startTurn(spec, cfg);
    }
    for (const req of reply.codeReads || []) {
      const result = await codeSessions.handleRead(req, cfg);
      await post('code-read', result, abort.signal);
    }
    save();
    return reply.refreshDemand === true;
  }
  async function step() {
    // 等待期间新增的排队需求，让节点按当前样本重新报数再领单。
    if (await pollOnce() && !closing) await pollOnce(true);
  }
  async function handleChecks(requests) {
    for (const [id, item] of checksRunning) if (!requests.some(r => r.id === id) || item.config !== cfg) {
      item.controller.abort();
      if (item.done) checksRunning.delete(id);
    }
    for (const request of requests) {
      if (!/^[a-f0-9-]{36}$/.test(request.id) || !(Number.isSafeInteger(request.limitMs) && request.limitMs > 0 && request.limitMs <= 1800000)) continue;
      let item = checksRunning.get(request.id);
      if (!item && !checksRunning.size && !active.size) {
        item = { controller: new AbortController(), config: cfg };
        checksRunning.set(request.id, item);
        const project = cfg.projects.find(p => p.id === request.project);
        item.task = Promise.resolve().then(() => {
          if (!cfg.enabled || !project || boxBroken() || cfg.isolation !== 'off' && !isolated() ||
              request.requireBwrap && !unattended()) throw Error();
          return verifyProject({ dir, request, project, resourceLimits: cfg.resourceLimits, signal: item.controller.signal,
            bwrapMode: hostPlatform === 'linux' && isolated(), accountMode: hostPlatform === 'win32' && isolated() });
        }).catch(() => ({})).then(result => { item.done = true; item.result = result; return sendCheck(request.id, item); });
      } else if (item?.done) await sendCheck(request.id, item);
    }
  }
  async function sendCheck(id, item) {
    if (closing || item.sending) return;
    item.sending = true;
    try {
      const result = item.result;
      await post('verify-check', { v: 1, id, ...(Number.isSafeInteger(result?.code) ? { code: result.code } :
        result?.timedOut === true ? { timedOut: true } : {}) }, abort.signal);
      checksRunning.delete(id);
    } catch { /* 下次 poll 仍要求这一项时重交退出码。 */ }
    finally { item.sending = false; }
  }
  async function flush() {
    if (closing) return;
    readConfig();
    if (flushed || closing) return;
    flushed = true;
    try { await Promise.all([...[...active.values()].map(send), codeSessions.flush()]); }
    finally { flushed = false; }
  }
  // 反重力不自己更新了（见 agy-update.js），节点空闲时代它更新。
  const agyUpdate = agyUpdateRun && require('./agy-update.js').keeper({ dir, run: agyUpdateRun, log, signal: abort.signal,
    bin: () => (cfg?.enabled && cfg.executors?.agy?.bin) || '',
    idle: () => !executing().length && !checksRunning.size && !codeSessions.hasActive(),
    env: () => {
      const env = require('./node-executor.js').executorEnv('agy', dir, undefined, owner);
      for (const k of Object.keys(env)) if (configFile.proxyName.test(k)) delete env[k];
      return Object.assign(env, configFile.proxyEnv(cfg.executors.agy.proxy, process.env));
    } });
  async function loop() {
    const agyTimer = agyUpdate && setInterval(() => agyUpdate.tick().catch(() => {}), 60e3);
    const sampling = setInterval(() => sampleRun(executing().length), sampleInterval);
    const timer = setInterval(() => flush().catch(() => { log('节点配置读取失败'); stop(); }), 1000);
    const codeFlushTimer = setInterval(() => {
      if (codeSessions.hasActive()) codeSessions.flush().catch(() => { /* 下次重试 */ });
    }, 250);
    try {
      while (!closing) {
        try { await step(); delay = 1000; }
        catch (e) {
          if (closing) break;
          if (state.online || delay === 1000) log('隧道断开，等待重连');
          if (gateway.status().state === 'running') await gwCall('POST', { offline: true }).catch(() => {});
          state.online = false; save(); hello = false; checked = null;
          await sleep(delay, undefined, { signal: abort.signal }).catch(() => {}); delay = nextDelay(delay);
        }
      }
    } finally {
      clearInterval(sampling); clearInterval(timer); clearInterval(codeFlushTimer); clearInterval(agyTimer); stop();
      await Promise.allSettled([...active.values(), ...checksRunning.values()].map(j => j.task).concat(codeSessions.tasks()));
      gateway.stop(); delete state.gateway; delete state.gatewayPid;
      state.online = false; state.running = []; save();
    }
  }
  return { step, loop, flush, stop, running, codeSessions };
}
async function main(dir, port) {
  const release = lock(dir); if (!release) return;
  try {
    if (!configFile.read(dir).enabled) return;
    const tokenFile = path.join(dir, 'node.token'), registration = fs.statSync(tokenFile);
    const token = readSecret(dir, 'node.token', false);
    // Linux 执行节点由窗口远程登记，本机没有窗口签名钥匙：只能当沙箱节点直接接单，要签名的单一律拒。
    const signer = process.platform === 'win32' || fs.existsSync(path.join(dir, 'window-signing.key')) ? windowSigner(dir, false)
      : { publicKey: null, privateText: () => false };
    await sweep(dir);
    const worker = agent({ dir, token, publicKey: signer.publicKey, privateText: signer.privateText, post: transport(token, port),
      registrationCurrent() {
        const current = fs.statSync(tokenFile, { throwIfNoEntry: false });
        return current?.ino === registration.ino && current.mtimeMs === registration.mtimeMs;
      } });
    process.once('SIGTERM', worker.stop); process.once('SIGINT', worker.stop);
    if (process.send) {
      process.once('disconnect', worker.stop);
      if (!process.connected) worker.stop();
    }
    await worker.loop();
  } finally { release(); }
}
if (require.main === module) main(process.argv[2], Number(process.argv[3]) || 17690).catch(() => { process.exitCode = 1; });
module.exports = { fileCheck, fileEdit, listCheck, sleepSample, recentLogs, intake, startupChecks, agent, lock, alive, pidOf, nextDelay, transport, capabilities, loginStamp };
