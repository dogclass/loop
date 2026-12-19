'use strict';
const { capsOf } = require('./executor-caps.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const proto = require('./node-proto.js');
const { cutSegment, syncSegment } = require('./node-output.js');
const { inside, privateDir, privateRead, privateWrite } = require('./platform/index.js');
const { readJson, writeJson } = require('./jsonfile.js');

const { dispatchError } = proto;
const { slots: runSlots, providerIds, gatewayJob, choices, details } = require('./run-slots.js');
const traces = require('./gateway-trace.js');
const { usesGateway, routeMap } = require('./flow-gateway.js');

const weights = ['prefer', 'normal', 'less', 'manual'];
const LEASE = 90000, POLL = 25000, CODE_POLL_MS = 3000, APPROVAL_WAIT = 864e5;
const executing = j => ['preparing', 'running', 'verifying'].includes(j.status);
const running = j => executing(j) || j.status === 'settling';
const remote = j => Boolean(j?.node && j.node !== 'vps');
const fault = (message, status = 400) => Object.assign(Error(message), { status });
const stale = () => fault('attempt 已失效', 409);
// Code 会话安全撤回的节点动作：只有这几类出错时才透传回滚结果等结构化字段、才允许 500
const CODE_REWIND_KINDS = new Set(['rewind-preview', 'rewind-prepare', 'rewind-apply', 'rewind-inspect', 'rewind-undo', 'rewind-ref-promote', 'rewind-ref-discard']);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const key = j => ({ id: j.id, attempt: j.nodeAttempt });
const validName = name => typeof name === 'string' && /^[\w.-]{1,40}$/.test(name) && !['.', '..', 'vps'].includes(name);

// 节点发来的最近一步（相对时间）→ 单子上的 act（控制面时间）：at 最近一步、seen 最近有输出、alive 最近一次报「进程还在」
function actFrom(prev = {}, a, t) {
  const step = a.step ? { step: a.step, kind: a.kind || '', at: t - (a.stepAgo || 0) } : prev.step ? { step: prev.step, kind: prev.kind, at: prev.at } : {};
  return { ...step, tools: a.tools ?? prev.tools ?? 0, files: a.files ?? prev.files ?? 0, seen: t - (a.quietMs || 0),
    ...(a.alive ? { alive: t } : prev.alive && { alive: prev.alive }), ...(a.busy !== undefined && { busy: a.busy }), ...(a.blind && { blind: true }) };
}
module.exports = function nodes({ dir, catalogIds, onNominate, onListNominations, onReport, onNodeRemove, jobs, local, onlyNode, localName = 'vps', nodeWeights = () => ({}), setWeight, edition, prepareAccount, nodeIdleWindow, nodePriceWindow, priceScheduling, nodeSensitive, isMerging = () => false, releaseAccount, onSettling, turnPrompt, resolvePending, makeSpec, startNotice, budgetNotice, finish, applySpec, applied, reportRevert, onRestore, onFreeHealth, notifyNode, referenceVersions = () => ({}), badVersions = () => ({}), offlineMinutes = () => 10, listTimeoutMs = 20000, log, save, beat, storePatch, storeTrace = (id, trace) => traces.store(dir, id, trace), now = Date.now }) {
  const root = path.join(dir, 'nodes');
  const sessions = new Map(), pending = new Map(), waiters = new Map();
  const tokens = new Map(), lockChecks = new Map();
  const fileEdits = new Map(); // 就地微调（2e ③ I4）
  const fileChecks = new Map(), listChecks = new Map(), viewChecks = new Map(), revertChecks = new Map();
  const verifyChecks = new Map(), logins = new Map(), codeReads = new Map();
  let codeBridge = null;
  function setCodeBridge(bridge) { codeBridge = bridge; }
  const started = now();
  const presence = require('./node-presence.js').track(path.join(dir, 'flow'), now);
  function scheduling(name) {
    const config = nodeWeights();
    return { ...presence.describe(name, name === onlyNode || name === localName),
      weight: Object.hasOwn(config, name) ? config[name] : 'normal' };
  }
  const center = require('./gateway-sync.js').coordinator(dir, now, {
    gatewayDir: onlyNode ? require('./platform/index.js').nodeGatewayDir(dir) : dir,
    demand(name, provider, groups) {
      const assigned = jobs().filter(j => {
        if (j.node !== name || !usesGateway(j)) return false;
        const ref = j.model.slice(5);
        return ref.startsWith('group/') ? groups[ref.slice(6)]?.some(r => r.startsWith(provider + '/'))
          : ref.startsWith(provider + '/');
      });
      return { active: assigned.filter(executing).length, waiting: assigned.some(j => j.status === 'queued') };
    },
  });
  function names() {
    let registered = [];
    try {
      if (fs.lstatSync(root).isDirectory()) {
        registered = fs.readdirSync(root).filter(n => n.endsWith('.token') && validName(n.slice(0, -6))).map(n => n.slice(0, -6));
      }
    } catch { /* 节点目录不存在或不可读 */ }
    if (onlyNode) registered = registered.filter(name => name === onlyNode);
    const present = new Set(registered);
    for (const name of tokens.keys()) if (!present.has(name)) tokens.delete(name);
    return registered;
  }
  function token(name) {
    if (!validName(name)) return '';
    try {
      const file = path.join(root, name + '.token');
      if (fs.lstatSync(root).isDirectory()) {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && inside(file, root)) {
          const { mtimeMs, ctimeMs, size, ino } = stat, cached = tokens.get(name);
          if (cached && (!onlyNode || cached.ctimeMs === ctimeMs) && cached.mtimeMs === mtimeMs && cached.size === size && cached.ino === ino) return cached.secret;
          const content = (onlyNode ? privateRead(file) : fs.readFileSync(file, 'utf8')).trim();
          const secret = /^[a-f0-9]{64}$/.test(content) ? content : '';
          tokens.set(name, { mtimeMs, ctimeMs, size, ino, secret });
          return secret;
        }
      }
    } catch { /* 撤销或不可读的令牌立即失效 */ }
    tokens.delete(name);
    return '';
  }
  function identify(value, equal) {
    if (!value) return null;
    return names().find(name => { const s = token(name); return s && equal(s, value); }) || null;
  }
  function containsSecret(text) {
    return names().some(n => { const secret = token(n); return secret && text.includes(secret); });
  }
  function redactSecrets(text) {
    let out = String(text ?? '');
    for (const n of names()) {
      const secret = token(n);
      if (secret && out.includes(secret)) out = out.split(secret).join('[已打码]');
    }
    return out;
  }
  function wake(name) { waiters.get(name)?.(); }
  function online(name) {
    const session = sessions.get(name);
    return Boolean(session && now() - session.lastSeen <= LEASE);
  }
  function savedSession(name) {
    const info = validName(name) && readJson(path.join(root, name + '.json'), null);
    // 旧的免签登记不能在本机模式下恢复，等真正的节点重新 hello。
    if (onlyNode && (name !== onlyNode || info?.requiresApproval !== true || info?.sandboxed && !(edition === 'loop' && info.sandboxed === 'account'))) return null;
    return info;
  }
  const controlVersion = require('./node-code.js').codeVersion();
  function describe(name) {
    const info = sessions.get(name) || savedSession(name) || {};
    return { name, ...scheduling(name), online: online(name), ...(info.effective && { effective: info.effective }), ...(info.canUpdate && { canUpdate: true }), ...(info.tags?.length && { tags: info.tags }), ...(info.executorVersions && { executorVersions: info.executorVersions, versionIssues: proto.versionIssues(info.executorVersions, referenceVersions(), badVersions()) }), ...(Number.isSafeInteger(info.clockOffsetMs) && { clockOffsetMs: info.clockOffsetMs }), ...(info.browserLogin && { browserLogin: true }), ...(info.deviceLogin && { deviceLogin: true }), ...(info.disk && { disk: info.disk }), ...(info.codeVersion && { codeVersion: info.codeVersion, codeMismatch: Boolean(controlVersion && info.codeVersion !== controlVersion) }), ...(Array.isArray(info.issues) && { issues: info.issues }), ...(info.verifyChecks && { verifyChecks: true }), ...(info.handoff && { handoff: true }), ...(info.boardTurns && { boardTurns: true }), ...(info.fileCheck && { fileCheck: true }), ...(info.fileEdit && { fileEdit: true }), ...(info.fileList && { fileList: true }), ...(info.toolsProbe && { toolsProbe:true }), ...(info.toolsQuarantine && { toolsQuarantine:true }), ...(info.toolsCheck && { toolsCheck: true }), ...(info.communityPlugins && { communityPlugins: info.communityPlugins }), ...(info.viewCheck && { viewCheck: true }), ...(info.revertCheck && { revertCheck: true }), ...(info.lockCheck && { lockCheck: true }), ...(info.protection && { protection: true }), ...(info.redoPrompt && { redoPrompt: true }), ...(info.errorSummary && { errorSummary: true }), ...(info.codeSession && { codeSession: true }), ...(info.codeImages && { codeImages: true }), ...(info.codeSnapshot && { codeSnapshot: true }), ...(info.codeWriteGate && { codeWriteGate: true }), ...(info.codeSafeRewind2 && { codeSafeRewind2: true }), ...(info.codeTerminal && { codeTerminal: true }), ...(info.jobRevertFile && { jobRevertFile: true }), ...(info.outputDrop && { outputDrop: true }), ...(info.chainInputs && { chainInputs: true }), ...(info.shotRepair && { shotRepair: true }), ...(info.recipes && { recipes: true }), ...(info.codeCaps && { codeCaps: info.codeCaps }), ...(info.gateway && { gateway: info.gateway }), ...(info.accountSlots && { accountSlots: true }), lastSeen: info.lastSeen || 0, platform: info.platform || '', version: info.version || '',
      ...(['account', 'bwrap'].includes(info.sandboxed) && { sandboxed: info.sandboxed }), projects: info.projects || [], executors: info.executors || [], concurrency: info.concurrency || 1, requiresApproval: !!info.requiresApproval };
  }
  function peaksForJob(j) {
    const info = sessions.get(j.node);
    if (!info?.gatewayPeaks) return [];
    const sensitive = nodeSensitive(j, info);
    const route = routeMap(info.gateway, sensitive, j.pick?.level).get(j.model.slice(5));
    const tables = info.gatewayPeaks[route?.group];
    if (!tables?.length) return [];
    const slots = info.gatewayPeakSlots?.[route.group];
    if (!slots) return tables;
    if (!info.slotGateway) return [];
    const allowed = new Set(choices(info.slotGateway, gatewayJob(j, sensitive)));
    const ids = providerIds(info.gateway);
    return tables.filter((_, i) => allowed.has(ids[slots[i]]));
  }
  function owner(name) {
    return validName(name) && readJson(path.join(root, name + '.owner'), null);
  }
  const proofFile = j => path.join(root, j.node + '-' + digest(j.id) + '.approval');
  // N1 ④ 允许开跑只问一次：节点报这个文件夹已允许（记录在那台电脑上，节点开跑时自己再核对）就不停下来等。
  // 外部来源、敏感目录、放行过敏感目录插件的单照旧逐单问
  function trustedStart(j, info) {
    if (!info?.requiresApproval || j.taint || j.sensitiveToolsBlock || j.allowCommunitySensitive) return false;
    const project = info.projects?.find(p => p.id === j.project);
    const top = project?.parent ? info.projects.find(p => p.id === project.parent) : project;
    if (top?.trusted !== true) return false;
    try { return !nodeSensitive(j, info); } catch { return false; }
  }
  function hold(j) {
    if (j.startHash) fs.rmSync(proofFile(j), { force: true });
    delete j.startHash;
    j.status = 'awaiting-start'; j.startWaitAt = now();
    return startNotice(j);
  }
  function turnView(j) {
    if (!executing(j) || !j.turnWaiting) return;
    const item = j.joinInbox?.find(c => c.index === j.turnWaiting.index);
    if (item) return turnSpec(j, item);
  }
  function turnSpec(j, item) {
    // 首轮哈希已绑定补丁。追加消息只在同一工作副本运行，不能再传整份补丁。
    const spec = makeSpec({ ...j, carry: undefined }, [], true);
    if (!spec.board) return; // 重新 hello 后可能已关闭续接。
    return { ...spec, board: { ...spec.board, root: j.turnRoot, index: item.index }, prompt: turnPrompt(j, item.text) };
  }
  function approve(j, b) {
    if (owner(j.node) !== b.windowProof.key) throw fault('请在登记节点的窗口允许开跑', 403);
    const turn = turnView(j);
    if (turn) {
      if (now() - j.turnWaiting.at >= APPROVAL_WAIT) throw fault('插话批准已超时');
      if (proto.specHash(turn) !== b.specHash) throw fault('插话已变化，请重新核对');
      if (!writeJson(proofFile(j) + '.turn', b.windowProof)) throw fault('插话批准保存失败', 500);
      return;
    }
    if (j.sensitiveToolsBlock) throw fault('请先确认允许本单在敏感目录使用社区插件');
    if (j.status !== 'awaiting-start' || now() - j.startWaitAt >= APPROVAL_WAIT) throw fault('这单没有在等允许开跑');
    if (proto.specHash(makeSpec(j)) !== b.specHash) throw fault('任务内容已经改变，请刷新后核对');
    const { key, at, nonce, signature } = b.windowProof;
    if (!writeJson(proofFile(j), { key, at, nonce, signature })) throw fault('批准保存失败', 500);
    j.startHash = b.specHash;
    j.status = 'queued';
    if (!save()) { delete j.startHash; fs.rmSync(proofFile(j), { force: true }); j.status = 'awaiting-start'; throw fault('批准保存失败', 500); }
    wake(j.node);
  }
  function list() {
    return [local(), ...names().filter(n => token(n)).map(describe)].filter(Boolean).map(n => {
      const own = jobs().filter(j => (j.node || 'vps') === n.name);
      return { ...n, ...(!n.presence && scheduling(n.name)), running: own.filter(j => executing(j) || (j.status === 'applying' && j.applyLeaseAt && now() - j.applyLeaseAt <= LEASE)).length, queued: own.filter(j => j.status === 'queued').length };
    });
  }
  function pickTagged(tag, project, executor) {
    proto.checkTags([tag]);
    const matching = list().filter(n => n.platform === 'linux' && n.sandboxed === 'bwrap' && n.online &&
      !reservation(n.name) && n.tags?.includes(tag) && n.projects.some(p => p.id === project && (!p.allowedExecutors || p.allowedExecutors.includes(executor))) && n.executors.some(e => e.id === executor) &&
      !(n.disk && n.disk.free < n.disk.minimum));
    const available = matching.filter(n => n.weight !== 'manual');
    if (matching.length && !available.length) throw fault('匹配的节点都设了仅手动');
    const load = n => (n.running + n.queued) / n.concurrency;
    available.sort((a,b) => Number(a.running >= a.concurrency) - Number(b.running >= b.concurrency) ||
      weights.indexOf(a.weight) - weights.indexOf(b.weight) || Number(a.oftenOffline) - Number(b.oftenOffline) ||
      load(a) - load(b) || a.name.localeCompare(b.name));
    if (!available.length) throw fault('没有匹配此标签、项目和执行者的在线沙箱节点');
    return available[0].name;
  }
  function target(name, project, executor, subdir, templateOnly = false) {
    if (!token(name)) throw fault('node 未登记');
    const info = describe(name);
    if (!info.projects.some(p => p.id === project)) throw fault('project 不在节点的项目列表中');
    if (!(templateOnly && info.recipes) && !info.executors.some(e => e.id === executor)) throw fault('executor 不在节点的执行者列表中');
    proto.subdir(subdir);
    return templateOnly ? { id: executor } : info.executors.find(e => e.id === executor);
  }
  const canRun = (j, info) => j.recipe?.templateOnly ? info.recipes : info.executors.some(e => e.id === j.executor);
  // 节点只查登记项目的 HEAD。等回执期间不占执行槽，也不创建运行记录。
  async function missingLock(name, project, lock) {
    if (!online(name) || !sessions.get(name)?.lockCheck) throw fault('节点无法核对锁定的验收文件，请检查连接和节点版本');
    const id = crypto.randomUUID();
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点核对锁定的验收文件超时')), 20000);
        lockChecks.set(id, { name, request: { id, project, lock }, resolve, reject });
        wake(name);
      });
    } finally { clearTimeout(timer); lockChecks.delete(id); }
  }
  function requireReviewNode(name, revert) {
    if (!online(name)) throw fault('节点 ' + name + ' 不在线，上线后再' + (revert ? '撤销' : '查看'), 409);
    if (!sessions.get(name)?.[revert ? 'revertCheck' : 'viewCheck']) throw fault(revert ? '节点版本太旧，请更新后再撤销' : '节点版本太旧，请更新后再查看', 409);
  }
  async function view(j, scope, sha) {
    requireReviewNode(j.node, false);
    const id = crypto.randomUUID();
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点查看差异超时', 504)), 20000);
        viewChecks.set(id, { name: j.node, request: { id, scope, sha, project: j.project }, resolve, reject });
        wake(j.node);
      });
    } finally { clearTimeout(timer); viewChecks.delete(id); }
  }
  async function file(j, fields) {
    if (!online(j.node)) throw fault('节点不在线，上线后再查看', 409);
    const session = sessions.get(j.node);
    if (!session.fileCheck) throw fault('节点版本太旧，请更新后再预览', 409);
    const project = session.projects.find(p => p.id === j.project);
    if (!project) throw fault('节点项目已撤下', 403);
    const id = crypto.randomUUID();
    const request = { ...fields, id, job: j.id, attempt: j.nodeAttempt, project: j.project, projectPath: project.path };
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点预览文件超时', 504)), 20000);
        fileChecks.set(id, { name: j.node, request, resolve, reject });
        wake(j.node);
      });
    } finally { clearTimeout(timer); fileChecks.delete(id); }
  }
  // 就地微调（2e ③ I4）：节点按自己的合并记录核对后写，回执只带指纹和行数
  async function fileEdit(j, fields) {
    if (!online(j.node)) throw fault('节点不在线，上线后再改', 409);
    const session = sessions.get(j.node);
    if (!session.fileEdit) throw fault('节点版本太旧，更新后才能微调', 409);
    const project = session.projects.find(p => p.id === j.project);
    if (!project) throw fault('节点项目已撤下', 403);
    const id = crypto.randomUUID();
    const request = { ...fields, id, job: j.id, attempt: j.nodeAttempt, project: j.project, projectPath: project.path };
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点保存文件超时', 504)), 20000);
        fileEdits.set(id, { name: j.node, request, resolve, reject });
        wake(j.node);
      });
    } finally { clearTimeout(timer); fileEdits.delete(id); }
  }
  async function fileList(name, projectId, { q = '', limit = 50, kind = 'files', subdir = '' } = {}) {
    if (!token(name)) throw fault('node 未登记');
    if (!online(name)) throw fault('节点 ' + name + ' 不在线，上线后再查看', 409);
    const session = sessions.get(name);
    if (!session?.fileList) throw fault('节点版本太旧，先更新节点', 409);
    const project = session.projects.find(p => p.id === projectId);
    if (!project) throw fault('project 不在节点的项目列表中');
    if (!['files', 'facts'].includes(kind)) throw fault('查询种类无效');
    const cap = limit === undefined || limit === null || limit === '' ? 50 : Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 50));
    const query = String(q || '').slice(0, 200);
    // 会话开在项目子目录：按子目录列（路径相对子目录）。只给文件列表用
    const sub = kind === 'files' && subdir ? String(subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
    if (sub) { try { proto.checkCodeSubdir(sub); } catch { throw fault('子目录无效', 403); } }
    const id = crypto.randomUUID();
    const request = { id, project: projectId, q: query, limit: cap, kind, ...(sub && { subdir: sub }) };
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点列项目文件超时', 504)), listTimeoutMs);
        listChecks.set(id, { name, request, resolve, reject });
        wake(name);
      });
    } finally { clearTimeout(timer); listChecks.delete(id); }
  }
  function supportsCatalogRequest(info, { kind, payload }) {
    if (kind === 'tools-probe') return info.toolsCheck && info.toolsProbe && info.platform === 'linux' &&
      info.sandboxed === 'bwrap' && !info.requiresApproval;
    if (kind === 'tools-quarantine' || kind === 'tools-apply' && payload.action === 'restore')
      return info.toolsCheck && info.toolsQuarantine;
    return true;
  }
  function cancelListChecks(name, shouldCancel) {
    for (const [id, check] of listChecks) {
      if (check.name === name && shouldCancel(check.request)) {
        listChecks.delete(id);
        check.reject(fault('节点登记已变化', 409));
      }
    }
  }
  async function toolsRequest(name, kind, payload = {}) {
    if (!token(name)) throw fault('node 未登记');
    if (!online(name)) throw fault('节点 ' + name + ' 不在线，上线后再操作', 409);
    const session = sessions.get(name);
    if (!session?.toolsCheck) throw fault('节点版本太旧，先更新节点', 409);
    if (kind === 'tools-quarantine' || payload.action === 'restore') {
      if (!session.toolsQuarantine) throw fault('旧节点只支持告警',409);
      if (kind === 'tools-quarantine') require('./tools-quarantine.js').validate(payload);
    }
    if (!supportsCatalogRequest(session, {kind, payload})) throw fault('节点缺少目录操作能力', 409);
    if (kind === 'tools-probe') require('./tools.js').validateCatalogProbe(payload);
    if (!['tools-scan', 'tools-apply', 'tools-check','tools-quarantine','tools-probe'].includes(kind)) throw fault('工具请求种类无效');
    if (payload?.project && !session.projects.some(p => p.id === payload.project)) {
      throw fault('project 不在节点的项目列表中');
    }
    const id = crypto.randomUUID();
    const request = { id, kind, ...(payload?.project && { project: payload.project }), payload };
    // 停用单：节点要自己去核公告（每次请求 8 秒，可能翻页）还可能排在检查后面，给足 60 秒；超时后节点照样会摘，但这边就记不上操作记录了
    const timeoutMs = kind === 'tools-quarantine' ? Math.max(listTimeoutMs, 60000) : ['tools-check','tools-probe'].includes(kind) ? Math.max(listTimeoutMs, 30000) : listTimeoutMs;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点工具操作超时', 504)), timeoutMs);
        listChecks.set(id, { name, request, resolve, reject });
        wake(name);
      });
    } finally { clearTimeout(timer); listChecks.delete(id); }
  }
  async function codeRead(name, fields, timeoutMs = 20000) {
    if (!token(name)) throw fault('node 未登记', 404);
    if (!online(name)) throw fault('节点 ' + name + ' 不在线，上线后再查看', 409);
    const session = sessions.get(name);
    if (!session?.codeSession) throw fault('节点版本太旧，请更新节点', 501);
    const id = crypto.randomUUID();
    const request = { ...fields, id };
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点读取超时', 504)), timeoutMs);
        codeReads.set(id, { name, request, resolve, reject, sent: false });
        wake(name);
      });
    } finally { clearTimeout(timer); codeReads.delete(id); }
  }
  // ② targets：只撤这几项 j.files（改名两头路径都带上）；不给就整单（节点会跳过之前按文件撤掉的）
  async function revert(j, who, targets) {
    requireReviewNode(j.node, true);
    if (targets && !sessions.get(j.node)?.jobRevertFile) throw fault('节点版本太旧，请更新后再按文件撤销', 409);
    const files = targets && [...new Set(targets.flatMap(f => f.from ? [f.from, f.path] : [f.path]))];
    const id = crypto.randomUUID();
    j.reverting = { at: now() };
    const msg = files ? 'Revert "' + j.commitMsg + '"（部分文件）\n\nThis reverts these files of commit ' + j.commit + ':\n' + files.join('\n')
      : 'Revert "' + j.commitMsg + '"\n\nThis reverts commit ' + j.commit + '.';
    const request = { id, job: j.id, attempt: j.nodeAttempt, project: j.project, commit: j.commit,
      sha256: j.appliedHash || j.sha256, msg, ...(files && { files }) };
    j.revertRequest = { request, who };
    if (!save()) { delete j.reverting; delete j.revertRequest; throw fault('撤销请求保存失败', 500); }
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fault('节点撤销超时，请稍后在任务详情刷新', 504)), 60000);
        revertChecks.set(id, { resolve, reject });
        wake(j.node);
      });
    } finally { clearTimeout(timer); revertChecks.delete(id); }
  }
  // 让节点删掉这一单的 输出/<单号>/（视频文件夹「恢复原样」）；下一次轮询带过去
  function dropOutputs(j) {
    if (!describe(j.node).outputDrop) throw fault('这台电脑上的回环版本太旧，请更新后再恢复原样', 409);
    j.outputDrop = { id: crypto.randomUUID(), at: now() };
    if (!save()) { delete j.outputDrop; throw fault('恢复请求保存失败', 500); }
    wake(j.node);
  }
  function checkRegistered(name, project, cmd) {
    const info = describe(name);
    if (!info.verifyChecks) throw fault('节点版本不支持派单前的定时检查');
    const registered = info.projects.find(p => p.id === project);
    if (!registered?.verify?.includes(cmd)) throw fault('检查命令必须在目标节点的项目中登记');
    return registered;
  }
  async function verifyProject(name, project, subdir, verify, limitMs, shouldStop, requireBwrap = false) {
    if (!online(name)) return { offline: true };
    const registered = checkRegistered(name, project, verify);
    proto.subdir(subdir);
    const id = crypto.randomUUID(), request = { id, project, projectPath: registered.path, subdir, verify, limitMs, ...(requireBwrap && { requireBwrap }) };
    let timer, yielding;
    try {
      return await new Promise(resolve => {
        timer = setTimeout(() => resolve({ timedOut: true }), limitMs + POLL);
        if (shouldStop) yielding = setInterval(() => { if (shouldStop()) resolve({ yielded: true }); }, 1000);
        verifyChecks.set(id, { name, request, resolve }); wake(name);
      });
    } finally { clearInterval(yielding); clearTimeout(timer); verifyChecks.delete(id); wake(name); }
  }
  function waited(j) {
    if (online(j.node)) return;
    const { oftenOffline } = scheduling(j.node);
    if (j.waitNode && (!oftenOffline || j.waitOftenOffline)) return;
    j.waitNode = true;
    if (oftenOffline) j.waitOftenOffline = true;
    else delete j.waitOftenOffline;
    log(j, oftenOffline ? '等 ' + j.node + ' 上线（常离线机器，上线后自动开跑）' : '等节点 ' + j.node + ' 上线');
  }
  function terminal(j, status, error) {
    return finish(j, { v: 1, ...key(j), status, error, answer: j.answer || '', verifies: [], files: [], rounds: j.round || 0 });
  }
  async function rejectExternal(j, info) {
    if (!j.taint || !['queued', 'awaiting-start'].includes(j.status)) return false;
    const error = dispatchError(j.taint, { ...info, name: j.node }, edition);
    if (!error) return false;
    await terminal(j, 'failed', error.message);
    save();
    return true;
  }
  async function lose(j) {
    if (pending.has(j.id) || !running(j) && !(j.status === 'applying' && j.cancelRequested)) return;
    const attempt = j.nodeAttempt++;
    if (j.status === 'applying' && j.cancelRequested) { await applied(j, { cancelled: true }); return; }
    if (j.stopReason === 'handoff') { await terminal(j, 'failed', '中途交棒时节点失联，未收到快照'); return; }
    if (j.cancelRequested || j.exam) { await terminal(j, 'cancelled', j.exam ? '重考单失联，不重派' : '已取消'); return; }
    j.nodeLosses = (j.nodeLosses || 0) + 1;
    if (j.nodeLosses >= 3) { await terminal(j, 'failed', '失联次数太多'); save(); return; }
    j.lost = { attempt, at: now(), node: j.node, status: j.status, startHash: j.startHash, answer: j.answer, sid: j.sid, tok: j.tok, segs: j.segs };
    if (j.status === 'settling') j.settledAt = now();
    j.status = 'queued'; j.queuedAt = j.lost.at; j.answer = ''; delete j.sid; delete j.tok; delete j.segs;
    log(j, `节点 ${j.node} 失联，单子回到排队（第 ${j.nodeAttempt} 次）`); waited(j); save(); wake(j.node);
  }
  function recover(j) {
    const lost = j.lost;
    const previous = { nodeAttempt: j.nodeAttempt, leaseAt: j.leaseAt, waitNode: j.waitNode, log: j.log, upd: j.upd };
    Object.assign(j, { nodeAttempt: lost.attempt, status: lost.status, answer: lost.answer, sid: lost.sid,
      tok: lost.tok, segs: lost.segs, leaseAt: now(), waitNode: false });
    j.nodeLosses--;
    delete j.lost;
    log(j, `节点 ${j.node} 连回来了，接着跑（第 ${j.nodeAttempt} 次）`);
    if (!save()) {
      Object.assign(j, previous, { status: 'queued', answer: '', lost });
      delete j.sid; delete j.tok; delete j.segs; j.nodeLosses++;
      throw fault('节点认回记录保存失败', 500);
    }
  }
  const updateFile = name => path.join(root, name + '.updating');
  function reservation(name) {
    const record = readJson(updateFile(name), null);
    return record && record.until > now() ? record : null;
  }
  async function register(b) {
    const name = b.name;
    if (onlyNode && name !== onlyNode) throw fault('请选择本机节点');
    if (!validName(name)) throw fault('name 字段无效');
    if (b.action === 'node-weight') {
      if (!token(name) || !weights.includes(b.weight)) throw fault('节点未登记或调度档位无效');
      setWeight(name, b.weight);
      return { name, weight: b.weight };
    }
    if (['update-begin','update-status','update-end'].includes(b.action)) {
      if (!b.windowProof?.key || owner(name) !== b.windowProof.key) throw fault('请在登记窗口更新执行机', 403);
      const current = reservation(name);
      if (b.action === 'update-begin') {
        const info = describe(name);
        if (!controlVersion || !info.online || !info.canUpdate || info.sandboxed !== 'bwrap' || current ||
            logins.get(name)?.until > now() && ['waiting','starting','confirm'].includes(logins.get(name).status) ||
            jobs().some(j => j.node === name && (running(j) || j.status === 'applying'))) throw fault('执行机尚未空闲或不支持此更新');
        const updateId = crypto.randomUUID();
        if (!writeJson(updateFile(name), { updateId, until: now() + 360000 })) throw fault('无法预留更新窗口');
        wake(name);
        return { updateId, version: controlVersion };
      }
      if (!current || b.updateId !== current.updateId) throw fault('更新窗口已失效');
      if (b.action === 'update-status') return { ready: current.ready === true };
      fs.unlinkSync(updateFile(name)); wake(name); return { ok: true };
    }
    if (['login-codex', 'login-status', 'login-browser'].includes(b.action)) {
      const info = sessions.get(name);
      if (!b.windowProof?.key || owner(name) !== b.windowProof.key || !online(name) || !(b.action === 'login-codex' ? info?.deviceLogin : info?.browserLogin || info?.deviceLogin) ||
          info.platform !== 'linux' || info.sandboxed !== 'bwrap') throw fault('请在登记窗口为在线执行机登录');
      const current = logins.get(name);
      if (reservation(name)) throw fault('执行机正在更新');
      if (b.action === 'login-status') {
        if (!current || current.until <= now()) return { status: 'expired' };
        return { status: current.status, ...(current.sealed && { sealed: current.sealed }) };
      }
      if (b.action === 'login-browser') {
        const slot = b.slot ?? 'default';
        if (!info.browserLogin || !capsOf(b.executor).nodeAdapter || !proto.safeSlot(slot) ||
            slot !== 'default' && !['CODEX_HOME', 'CLAUDE_CONFIG_DIR'].includes(capsOf(b.executor).accounts.homeEnv)) throw fault('执行者或槽位无效'); // 节点浏览器登录只支持 Codex / Claude 分号（同改前）
        if (current?.until > now() && ['waiting','starting','confirm'].includes(current.status)) throw fault('已有登录进行中');
        const browser = { id: crypto.randomUUID(), executor: b.executor, slot };
        logins.set(name, { id: browser.id, browser, until: now() + 90000, status: 'waiting' });
        wake(name); return { id: browser.id };
      }
      proto.devicePublic(b.loginPublic);
      if (current && current.until > now() && ['waiting','starting','confirm'].includes(current.status)) throw fault('已有登录进行中');
      const id = crypto.randomUUID();
      logins.set(name, { id, loginPublic: b.loginPublic, until: now() + 10 * 60000, status: 'waiting' });
      wake(name); return { id };
    }
    const file = path.join(root, name + '.token');
    if (b.action === 'add') {
      privateDir(root);
      if (!fs.lstatSync(root).isDirectory()) throw fault('节点目录无效');
      const secret = crypto.randomBytes(32).toString('hex');
      try { privateWrite(file, secret, { exclusive: true }); } // guard:ok 独占创建节点令牌，只交付一次
      catch (e) { throw fault(e.code === 'EEXIST' ? '节点已经登记' : '节点令牌保存失败'); }
      if (!writeJson(path.join(root, name + '.owner'), b.windowProof?.key || null)) {
        fs.unlinkSync(file); throw fault('节点窗口登记失败');
      }
      tokens.delete(name); presence.register(name);
      return { name, token: secret };
    }
    if (b.action !== 'remove' || !token(name)) throw fault('节点操作或名称无效');
    if (Object.hasOwn(nodeWeights(), name)) setWeight(name, null);
    presence.remove(name);
    fs.rmSync(path.join(root, name + '.tools-inventory.json'), { force: true });
    try { onNodeRemove?.(name); } catch (err) { console.error(err.message); }
    for (const [id, c] of codeReads) if (c.name === name) { codeReads.delete(id); c.reject(fault('节点已移除', 409)); }
    try { await codeBridge?.onDisconnect?.(name, '节点已移除'); } catch (err) { console.error(err.message); }
    cancelListChecks(name, () => true);
    fs.rmSync(path.join(root, name + '.owner'), { force: true }); fs.unlinkSync(file); sessions.delete(name); fs.rmSync(path.join(root, name + '.json'), { force: true }); wake(name);
    tokens.delete(name); logins.delete(name); fs.rmSync(updateFile(name), { force: true });
    fs.rmSync(path.join(root, name + '.offline'), { force: true });
    for (const c of verifyChecks.values()) if (c.name === name) c.resolve({ offline: true });
    for (const j of jobs().filter(j => j.node === name)) {
      if (running(j) || j.cancelRequested && j.status === 'applying') await lose(j);
      if (j.lost) j.lost.revoked = true; // 下次同名登记是新节点。
      if (j.status === 'queued' && !j.waitingPick) waited(j);
    }
    save(); return { ok: true };
  }
  async function notifyConnection(name, info, seen) {
    if (!notifyNode || info?.platform !== 'linux' || info.sandboxed !== 'bwrap') return;
    const file = path.join(root, name + '.offline');
    const minutes = Number(offlineMinutes());
    if (!(minutes > 0)) return;
    if (seen) {
      if (!fs.existsSync(file)) return;
      fs.unlinkSync(file);
    } else {
      if (now() - info.lastSeen <= minutes * 60000 || fs.existsSync(file)) return;
      if (!writeJson(file, true)) return;
    }
    if (!scheduling(name).oftenOffline) await notifyNode(name, seen);
  }
  function lateWait(j, since) {
    const age = now() - since;
    return scheduling(j.node).oftenOffline ? age >= 864e5 : age > 600000;
  }
  function awayNeeds() {
    const counts = new Map();
    for (const j of jobs()) {
      if ((j.status === 'applying' || j.status === 'queued' && !j.waitingPick) && remote(j) && !online(j.node) && scheduling(j.node).oftenOffline)
        counts.set(j.node, (counts.get(j.node) || 0) + 1);
    }
    return Array.from(counts, ([node, count]) => ({ kind: 'node-away', id: node, node, count, title: count + ' 张单等 ' + node + ' 上线' }));
  }
  async function tick() {
    const registered = names();
    presence.tick(registered, localName);
    if (notifyNode) for (const name of registered) await notifyConnection(name, sessions.get(name) || savedSession(name), false);
    // 开跑签名只在受保护的节点目录存放，任务结束后释放。
    for (const j of jobs()) if (j.startHash && !running(j) && j.status !== 'queued') {
      fs.rmSync(proofFile(j), { force: true }); delete j.startHash; save();
    }
    const queued = new Map(), applying = new Map(), late = new Set();
    const assigned = jobs().filter(remote);
    for (const j of assigned) {
      if (j.status === 'awaiting-start' && now() - j.startWaitAt >= APPROVAL_WAIT) {
        j.error = '没人允许开跑，已取消'; log(j, j.error); await terminal(j, 'cancelled', j.error); save();
      }
      if ((running(j) || j.status === 'applying' && j.cancelRequested) && now() - Math.max(j.leaseAt || 0, started) > LEASE) await lose(j);
      if (j.status === 'queued' && !j.waitingPick && !online(j.node)) {
        waited(j);
        queued.set(j.node, (queued.get(j.node) || 0) + 1);
        if (lateWait(j, j.queuedAt || j.createdAt)) late.add(j.node);
      } else if (j.status === 'applying' && !online(j.node)) {
        if (scheduling(j.node).oftenOffline) waited(j);
        if (lateWait(j, j.applyStartedAt ?? j.applyLeaseAt ?? j.leaseAt)) {
          applying.set(j.node, (applying.get(j.node) || 0) + 1);
          late.add(j.node);
        }
      }
    }
    const msg = [...late].map(name => {
      const counts = [];
      if (queued.has(name)) counts.push(queued.get(name) + ' 张单在等开跑');
      if (applying.has(name)) counts.push(applying.get(name) + ' 张单在等合入');
      return `节点 ${name} 离线，${counts.join('，')}`;
    }).join('；');
    if (codeBridge?.onTick) {
      await codeBridge.onTick({ now: now(), started, leaseMs: LEASE, online });
    }
    beat(!msg, msg || '正常');
  }
  function apply(spec, manual) {
    const j = jobs().find(j => j.id === spec.id);
    const previous = { applyLeaseAt: j.applyLeaseAt, applyStartedAt: j.applyStartedAt, status: j.status, commitMsg: j.commitMsg, autoNodeApply: j.autoNodeApply, boardManual: j.boardManual };
    delete j.applyLeaseAt;
    if (j.status === 'settling') j.settledAt = Math.max(now(), j.ranAt || 0);
    j.status = 'applying'; j.applyStartedAt = now(); j.commitMsg = spec.commitMsg; j.autoNodeApply = !manual;
    if (manual && j.ticket) j.boardManual = true;
    if (!save()) { Object.assign(j, previous); throw fault('合入请求保存失败', 500); }
    wake(j.node); return false;
  }
  function dispatch(name, notices, poll) {
    const info = sessions.get(name);
    const own = jobs().filter(j => j.node === name);
    const cancel = own.filter(j => (j.cancelRequested || j.stopReason && info.handoff) && (running(j) || j.status === 'applying'))
      .map(j => ({ ...key(j), ...(j.stopReason && { reason: j.stopReason }) }));
    const maintenance = info.canUpdate && reservation(name);
    if (maintenance) return { v: 1, updateId: maintenance.updateId, jobs: [], apply: [], cancel };
    const leasedApply = j => j.status === 'applying' && j.applyLeaseAt && now() - j.applyLeaseAt <= LEASE;
    const active = own.filter(j => executing(j));
    const occupied = active.length + own.filter(leasedApply).length;
    const forGateway = j => gatewayJob(j, nodeSensitive(j, info));
    const limitGateway = poll.effective && poll.effective.reason !== 'fixed' && info.slotGateway;
    const gatewayActive = limitGateway ? active.filter(usesGateway).map(forGateway) : [];
    const slots = poll.checking?.length ? 0 : Math.max(0, info.concurrency - occupied);
    const applying = own.filter(j => j.status === 'applying' && !j.cancelRequested && !pending.has(j.id) && !leasedApply(j) &&
      info.projects.some(p => p.id === j.project)).slice(0, slots);
    const apply = applying.map(applySpec).filter(Boolean); // flow.js 对原目录对不上的单跳改派单返回 null（该单已判失败），不下发
    const diskLow = info.disk && info.disk.free < info.disk.minimum;
    const queued = own.filter(j => j.status === 'queued' && !j.waitingPick && !j.pendingProject && !j.pendingLock && !j.pendingAccount && !(j.batchUntil > 0) && !isMerging(j.id));
    const room = poll.effective;
    const ceiling = Math.min(info.concurrency, room?.n ?? info.concurrency);
    if (room) {
      const demand = runSlots({ cap: ceiling, running: occupied + apply.length, queued: queued.length, auto: room.reason !== 'fixed' });
      info.effective = demand.reason === 'queue' ? { ...room, ...demand } : { ...room, n: ceiling };
    }
    const incoming = Math.max(0, Math.min(slots, ceiling - occupied) - apply.length);
    const pauseNew = diskLow || info.intake === 'battery';
    const available = pauseNew ? 0 : info.intake === 'interactive' ? Math.min(incoming, Math.max(0, 1 - occupied - apply.length)) : incoming;
    let gatewayWait = false;
    const specs = [], claimed = [];
    let remaining = available;
    for (const j of queued) {
      const price = nodePriceWindow?.(j);
      if (!remaining || price === null) continue;
      if (limitGateway && usesGateway(j)) {
        const busy = occupied + apply.length + specs.length;
        const decision = runSlots({ cap: ceiling, running: busy, queued: remaining,
          gateway: { state: info.slotGateway, job: forGateway(j), active: gatewayActive } });
        if (busy >= decision.n) {
          gatewayWait = true;
          if (!j.log?.trimEnd().endsWith(decision.detail)) log(j, decision.detail);
          continue;
        }
      }
      const window = j.idle && nodeIdleWindow(j, price);
      if (j.idle && !window) {
        // 夜间准备或签名后才轮到本单。让出账号，下个可用窗口重新核对额度和签名。
        releaseAccount(j);
        delete j.useAcc;
        if (j.startHash) { fs.rmSync(proofFile(j), { force: true }); delete j.startHash; }
        j.pendingAccount = true;
        j.holdUntil = now() + 60000;
        save(); continue;
      }
      remaining--;
      try {
        if (!info.projects.some(p => p.id === j.project)) throw Error(`节点 ${name} 上已没有项目 ${j.project}`);
        if (!canRun(j, info)) throw Error('节点上已没有这个执行者');
        const blocked = dispatchError(j.taint, { ...info, name }, edition);
        if (blocked) throw blocked;
        if (j.useAcc && !info.accountSlots) throw Error('节点版本无法执行指定账号的单');
        const spec = makeSpec(j);
        if (spec.lock?.length && !info.lockCheck) throw Error('节点版本不支持锁定验收文件');
        const unavailable = info.executors.find(e => e.id === j.executor)?.unavailableSlots;
        if (!spec.recipe?.templateOnly && !spec.gateway && unavailable?.includes(j.useAcc || (j.account !== 'auto' && j.account) || 'default') && !spec.switching?.account)
          throw Error('节点上的指定账号登录过期');
        if ((info.requiresApproval || j.startWaitAt) && !(trustedStart(j, info) && !j.startHash)) {
          const proof = j.startHash && readJson(proofFile(j), null);
          if (!proof || j.startHash !== proto.specHash(spec) || owner(name) !== proof.key || j.idle && now() - proof.at > 7200000) {
            notices.push(hold(j)); save(); continue;
          }
          spec.approval = proof;
        }
        if (spec.board) {
          j.turnRoot = proto.specHash(spec);
          j.joinOpen = true; delete j.turnWaiting; delete j.joinInbox;
        }
        specs.push(spec);
        if (limitGateway && spec.gateway) gatewayActive.push(spec);
      } catch (e) {
        void terminal(j, 'failed', e.message).catch(() => log(j, '节点派单失败未能回写'));
        continue;
      }
      claimed.push({ j, priorExecMs: j.priorExecMs, nodePriceIdle: j.nodePriceIdle, idle: j.idle, lost: j.lost, startedAt: j.startedAt, leaseAt: j.leaseAt, waitNode: j.waitNode });
      if (window?.priced) j.nodePriceIdle = true;
      if (window) { j.idle = false; log(j, window.priced ? window.why : '闲时单开跑：' + window.why); }
      delete j.lost;
      if (j.nodeAttempt > 1 && j.execMs !== undefined) j.priorExecMs = j.execMs;
      delete j.verifyBaseAt; delete j.verifyBaseSkipped;
      j.status = 'preparing'; j.startedAt = j.leaseAt = now(); j.waitNode = false;
    }
    for (const j of applying) j.applyLeaseAt = now();
    if ((specs.length || applying.length) && !save()) {
      for (const j of applying) delete j.applyLeaseAt;
      for (const { j, ...previous } of claimed) Object.assign(j, previous, { status: 'queued' });
      throw fault('领单记录保存失败', 500);
    }
    if (gatewayWait && remaining > 0 && info.effective) {
      info.effective = { ...info.effective, n: occupied + apply.length + specs.length, reason: 'gateway', detail: details.gateway };
    }
    const file = [...fileChecks.values()].find(c => c.name === name)?.request;
    const edit = [...fileEdits.values()].find(c => c.name === name)?.request;
    const lists = [];
    for (const c of listChecks.values()) {
      if (c.name !== name) continue;
      // tools-check 在节点端异步跑，发过一次后不再重复下发以免打断长轮询心跳
      if (['tools-check','tools-probe','tools-quarantine'].includes(c.request.kind)) {
        if (c.sent) continue;
        c.sent = true;
      }
      lists.push(c.request);
    }
    const views = [...viewChecks.values()].filter(c => c.name === name).map(c => c.request);
    // 请求随任务落盘。窗口超时或控制面重启后仍能重发、接收同一个回执。
    const reverts = own.filter(j => j.revertRequest && j.reverting && info.revertCheck).map(j => j.revertRequest.request);
    const drops = own.filter(j => j.outputDrop && info.outputDrop).slice(0, 20).map(j => ({ id: j.outputDrop.id, job: j.id, project: j.project }));
    const checks = [...lockChecks.values()].filter(c => c.name === name).map(c => c.request);
    const verify = !pauseNew && !occupied && !own.some(j => j.status === 'settling') && !specs.length && !apply.length && [...verifyChecks.values()].find(c => c.name === name)?.request;
    const login = logins.get(name);
    const browserLogin = info.browserLogin && login?.browser && login.status === 'waiting' && login.until > now() && login.browser;
    const loginId = !login?.browser && info.deviceLogin && info.sandboxed === 'bwrap' && login?.status === 'waiting' && login.until > now() && login.id;
    const waiting = queued.filter(j => j.status === 'queued').length;
    const refreshDemand = room?.reason === 'queue' && waiting > poll.queued && ceiling < info.concurrency;
    const codeReply = info.codeSession && codeBridge?.dispatch ? (codeBridge.dispatch(name, poll.codeRunning || []) || {}) : {};
    const pendingCodeReads = [];
    for (const c of codeReads.values()) {
      if (c.name !== name || c.sent) continue;
      c.sent = true;
      pendingCodeReads.push(c.request);
    }
    return { v: 1, ...(room && { queued: waiting }), ...(refreshDemand && { refreshDemand: true }),
      ...(browserLogin && { browserLogin }), ...(loginId && { loginId, loginPublic: login.loginPublic }), ...(verify && { verifyChecks: [verify] }), jobs: specs, cancel, apply, ...(file && { fileChecks: [file] }), ...(edit && { fileEdits: [edit] }), ...(lists.length && { listChecks: lists }), ...(views.length && { viewChecks: views }), ...(reverts.length && { revertChecks: reverts }), ...(drops.length && { outputDrops: drops }), ...(checks.length && { lockChecks: checks }),
      ...(codeReply.codeTurns?.length && { codeTurns: codeReply.codeTurns }),
      ...(codeReply.codeCancel?.length && { codeCancel: codeReply.codeCancel }),
      ...(codeReply.codeDecisions?.length && { codeDecisions: codeReply.codeDecisions }),
      ...(pendingCodeReads.length && { codeReads: pendingCodeReads }) };
  }
  // 首次上线才有项目红线；锁定文件检查经 poll 往返，不能堵在 hello 上等。
  const checking = new Set();
  function checkPending(j, session) {
    if (checking.has(j.id)) return;
    checking.add(j.id);
    return Promise.resolve(resolvePending(j, session)).catch(async e => {
      if (j.status === 'queued') await terminal(j, 'failed', e.message);
    }).finally(() => { checking.delete(j.id); save(); wake(j.node); });
  }
  function recordGateway(j, gateway, attempt) {
    const { trace, ...usage } = gateway;
    if (trace) {
      // 节点可自行构造 JSON；只接受已公开的家名和模型，防止借字符串列夹带主机名或凭据。
      const catalog = sessions.get(j.node)?.gateway || savedSession(j.node)?.gateway || {};
      const refs = new Set(Object.values(catalog).flat().map(c => c.ref));
      const providers = new Set([...refs].map(ref => ref.split('/')[0]));
      // 结算前路由可能已撤下。保留该次请求的计时、用量和错误，省去无法核实的名称。
      const rows = trace.rows.map(r => {
        if (refs.has(r.provider + '/' + r.model)) return r;
        return { ...r, provider: providers.has(r.provider) ? r.provider : null, model: null };
      });
      storeTrace(j.id, { ...trace, rows });
    }
    if (!gateway.trace && j.gateway && (j.gatewayAttempt !== attempt || j.gateway.requests !== usage.requests)) {
      fs.rmSync(traces.file(dir, j.id), { force: true });
    }
    j.gateway = usage;
    j.gatewayAttempt = attempt;
  }
  // wait 的截止时间和断连由 HTTP 响应的 socket 管理，检查队列和登记唤醒不跨 await。
  async function poll(name, b, wait, authorized) {
    proto.checkPoll(b);
    let session = sessions.get(name);
    if (!session) {
      const saved = savedSession(name);
      if (!saved) throw fault('请先 hello', 409);
      session = { ...saved, reconcile: true }; sessions.set(name, session);
    }
    const at = now();
    presence.seen(name, session.lastSeen >= started ? session.lastSeen : undefined, at, LEASE);
    session.lastSeen = at;
    session.effective = b.effective;
    const ids = providerIds(session.gateway);
    session.gatewayPeaks = b.gatewayPeaks;
    session.gatewayPeakSlots = b.gatewayPeakSlots;
    session.slotGateway = b.gatewayLimits?.length === ids.length ?
      { groups: session.gateway || {}, providers: Object.fromEntries(ids.map((id,i) => [id, b.gatewayLimits[i]])) } : undefined;
    session.intake = b.intake;
    session.disk = b.disk;
    if (Array.isArray(b.issues)) session.issues = b.issues;
    session.clockOffsetMs = b.nodeTime === undefined ? undefined : b.nodeTime - session.lastSeen;
    if (!writeJson(path.join(root, name + '.json'), session)) throw fault('节点心跳保存失败', 500);
    await notifyConnection(name, session, true);
    // 副本已经清扫也能补交用量。只认本节点、本单、已派出的尝试。
    const settled = [];
    for (const r of b.settlements || []) {
      const j = jobs().find(j => j.node === name && j.id === r.id);
      if (j && r.attempt >= (j.gatewayAttempt || 0) && r.attempt <= j.nodeAttempt && require('./flow-gateway.js').usesGateway(j) &&
          (!j.gateway || r.gateway.requests >= j.gateway.requests)) {
        recordGateway(j, r.gateway, r.attempt);
      }
      settled.push({ id: r.id, attempt: r.attempt });
    }
    if (settled.length && !save()) throw fault('网关结算保存失败', 500);
    if (b.freeHealth) onFreeHealth?.(name, b.freeHealth);
    const reported = (j, attempt = j.nodeAttempt) => b.running.find(r => r.id === j.id && r.attempt === attempt);
    const own = jobs().filter(j => j.node === name);
    for (const key of b.deferred || []) {
      const j = own.find(j => j.id === key.id && j.nodeAttempt === key.attempt);
      if (j?.status === 'preparing' && !j.cancelRequested && !reported(j)) {
        const { startedAt, leaseAt } = j;
        const priceIdle = j.nodePriceIdle;
        if (priceIdle) { j.idle = true; delete j.nodePriceIdle; }
        j.status = 'queued'; delete j.leaseAt; delete j.startedAt;
        if (!save()) {
          Object.assign(j, { status: 'preparing', startedAt, leaseAt });
          if (priceIdle) { j.idle = false; j.nodePriceIdle = true; }
          throw fault('暂缓领单记录保存失败', 500);
        }
      }
    }
    for (const j of own) {
      if (await rejectExternal(j, session)) continue;
      if (j.status === 'queued' && j.pendingAccount && !j.pendingProject && !j.pendingLock) {
        if (!(j.holdUntil > now()) || priceScheduling?.(j) && (j.offPeakAt || peaksForJob(j).length)) await prepareAccount(j);
      }
      if (j.status === 'queued' && (j.pendingProject || j.pendingLock)) {
        const check = checkPending(j, session);
        if (!j.pendingLock) await check;
      }
      const lost = j.lost;
      if (!lost || lost.revoked || !remote(j) || lost.node !== name || j.status !== 'queued' || j.cancelRequested ||
          !reported(j, lost.attempt)) continue;
      const suspended = session.platform === 'win32' && session.requiresApproval && j.startHash && !j.taint
        ? reported(j, lost.attempt).suspendedMs || 0 : 0;
      if (now() - lost.at - suspended > 2 * LEASE) continue;
      if ((session.requiresApproval || j.startWaitAt) && !(trustedStart(j, session) && !j.startHash && !lost.startHash) && (!j.startHash || j.startHash !== lost.startHash)) continue;
      recover(j);
    }
    const obsolete = b.running.filter(r => !own.some(j => j.id === r.id && j.nodeAttempt === r.attempt && (running(j) || j.status === 'applying')));
    const reconcile = session.reconcile; session.reconcile = false;
    if (codeBridge?.onPollState) {
      await codeBridge.onPollState(name, b.codeRunning || [], { reconcile, at: now() });
    }
    for (const j of own.filter(j => running(j) || j.status === 'applying')) {
      if (reported(j)) {
        delete j.nodePriceIdle;
        j.leaseAt = now();
        if (j.status === 'applying') j.applyLeaseAt = j.leaseAt;
      } else if (reconcile && j.status === 'applying') {
        delete j.applyLeaseAt;
        if (!j.cancelRequested && !pending.has(j.id) && !session.projects.some(p => p.id === j.project)) {
          await applied(j, { ok: false, conflict: true, error: `节点 ${name} 上已没有项目 ${j.project}` });
          save();
        }
      }
      else if (reconcile && running(j)) await lose(j);
    }
    if (!authorized()) throw fault('节点登记已变化', 401);
    if (sessions.get(name) !== session) throw stale();
    // 免逐单批准的沙箱节点跑的是同一套节点程序，也要拿到清单：否则它把 409 当断线，作废的单也停不下来。
    if (obsolete.length) throw Object.assign(stale(), (session.requiresApproval || session.sandboxed) && {
      obsolete: obsolete.map(({ id, attempt }) => ({ id, attempt })),
    });
    // 确认积分落盘后才领取新单。合账写入失败时，节点可重传同一批增量。
    const planSync = b.planSync?.length && center.exchange(name, b.planSync, name === onlyNode);
    const wrap = reply => Object.assign(reply, b.pruneRefs === true && {
      retainedJobs: jobs().filter(j => j.node === name && (!j.endedAt || now() - j.endedAt <= 30 * 864e5)).map(j => j.id)
    }, session.effective && { effective: session.effective }, settled.length ? { settled } : {}, planSync ? { planSync } : {});
    const notices = [];
    const reply = dispatch(name, notices, b);
    if (!wait || reply.refreshDemand || reply.browserLogin || reply.updateId && !reservation(name)?.ready || reply.loginId || reply.verifyChecks?.some(r => !b.checking?.includes(r.id)) || reply.lockChecks || reply.fileChecks || reply.fileEdits || reply.listChecks || reply.viewChecks || reply.revertChecks || reply.jobs.length || reply.apply.length || reply.cancel.length || reply.codeTurns?.length || reply.codeCancel?.length || reply.codeDecisions?.length || reply.codeReads?.length) {
      await Promise.all(notices);
      return wrap(reply);
    }
    wake(name);
    const hasCodeActive = Boolean((b.codeRunning && b.codeRunning.length) || codeBridge?.hasActive?.(name));
    const pollWaitMs = hasCodeActive ? CODE_POLL_MS : (b.effective ? 15000 : POLL);
    let callback;
    try { await wait(w => { callback = w; waiters.set(name, w); }, pollWaitMs); }
    finally { if (waiters.get(name) === callback) waiters.delete(name); }
    if (!authorized()) { await Promise.all(notices); throw fault('节点登记已变化', 401); }
    if (sessions.get(name) !== session) { await Promise.all(notices); throw stale(); }
    const after = dispatch(name, notices, b);
    await Promise.all(notices);
    return wrap(after);
  }
  function probeStatus(name = '') {
    const registered = !!token(name);
    const info = registered && (sessions.get(name) || savedSession(name));
    return { name, online: registered && online(name), capable: !!(info && supportsCatalogRequest(info, { kind: 'tools-probe' })) };
  }
  function probeNode(name) {
    const status = probeStatus(name);
    if (status.online && status.capable) return name;
  }
  function catalogInventory(node) {
    const registered = node ? (validName(node) && token(node) ? [node] : []) : names();
    return registered.flatMap(name => {
      const saved = readJson(path.join(root, name + '.tools-inventory.json'), []);
      return require('./tools-policy.js').limitInventory(Array.isArray(saved) ? saved : saved.items);
    });
  }
  async function handle(name, route, b, wait, authorized = () => Boolean(token(name))) {
    if (!authorized()) throw fault('节点令牌无效', 401);
    proto.checkErrors(b);
    if (route === '/node/tools-inventory') {
      if (onlyNode) throw fault('仅 VPS 汇总目录版本', 403);
      const file = path.join(root, name + '.tools-inventory.json');
      const saved = readJson(file, {});
      const date = require('./time.js').ymd(now());
      const count = saved.date === date ? saved.count : 0;
      if (count >= require('./tools-policy.js').params.reportsPerDay) throw fault('今天的目录版本上报次数已用完', 429);
      const rows = proto.checkCatalogInventory(b);
      const ids = catalogIds();
      const items = rows.filter(row => ids.has(row.id));
      if (!writeJson(file, { date, count: count + 1, items })) throw fault('版本上报保存失败', 500);
      return { ok: true };
    }
    if (route === '/node/tools-nominate') {
      if (onlyNode || !onNominate) throw fault('仅上游目录控制面接受节点提名', 403);
      const parsed = proto.checkCatalogNominate(b);
      return onNominate(name, parsed);
    }
    if (route === '/node/tools-nominations') {
      if (onlyNode || !onListNominations) throw fault('仅上游目录控制面提供节点提名查询', 403);
      return onListNominations(name);
    }
    if (route === '/node/tools-report') {
      if (onlyNode || !onReport) throw fault('仅上游目录控制面接受问题上报', 403);
      const parsed = proto.checkCatalogReport(b);
      return onReport(name, parsed);
    }
    if (route === '/node/plan-sync') {
      if (onlyNode || b?.v !== proto.V || Object.keys(b).some(k => !['v','planSync'].includes(k))) throw fault('套餐同步字段无效');
      const planSync = center.exchange(name, b.planSync);
      if (planSync.offline) throw fault('节点没有已授权的合账套餐', 403);
      return { planSync };
    }
    if (route === '/node/hello') {
      proto.checkHello(b);
      if (onlyNode && (b.node !== onlyNode || !b.requiresApproval || b.sandboxed && !(edition === 'loop' && b.sandboxed === 'account'))) throw fault('本机节点需要逐单窗口批准');
      if (b.node !== name) throw fault('node 身份不匹配', 403);
      const versions = { ...b.executorVersions };
      for (const e of b.executors) {
        if (capsOf(e.id).nodeAdapter && e.caps?.version && !Object.hasOwn(versions, e.id)) versions[e.id] = e.caps.version;
      }
      const info = { ...(b.browserLogin === true && { browserLogin: true }), ...(b.canUpdate === true && b.platform === 'linux' && b.sandboxed === 'bwrap' && { canUpdate: true }), ...(b.tags?.length && { tags: b.tags }), ...((b.executorVersions || Object.keys(versions).length) && { executorVersions: versions }), ...(b.deviceLogin === true && { deviceLogin: true }), ...(b.disk && { disk: b.disk }), ...(b.codeVersion && { codeVersion: b.codeVersion }), ...(Array.isArray(b.issues) && { issues: b.issues }), ...(b.verifyChecks === true && { verifyChecks: true }), ...(b.handoff === true && { handoff: true }), ...(b.boardTurns === true && { boardTurns: true }), ...(b.protection && { protection: true }), ...(b.redoPrompt && { redoPrompt: true }), ...(b.errorSummary && { errorSummary: true }), ...(b.codeSession === true && { codeSession: true }), ...(b.codeImages === true && { codeImages: true }), ...(b.codeSnapshot === true && { codeSnapshot: true }), ...(b.codeWriteGate === true && { codeWriteGate: true }), ...(b.codeSafeRewind2 === true && { codeSafeRewind2: true }), ...(b.codeTerminal === true && { codeTerminal: true }), ...(b.jobRevertFile === true && { jobRevertFile: true }), ...(b.outputDrop === true && { outputDrop: true }), ...(b.chainInputs === true && { chainInputs: true }), ...(b.shotRepair === true && { shotRepair: true }), ...(b.recipes === true && { recipes: true }), ...(b.codeCaps && { codeCaps: b.codeCaps }), ...(b.gateway && { gateway: b.gateway }), ...(b.accountSlots === true && { accountSlots: true }), lockCheck: b.lockCheck === true, revertCheck: b.revertCheck === true, viewCheck: b.viewCheck === true, fileCheck: b.fileCheck === true, fileEdit: b.fileEdit === true, fileList: b.fileList === true, toolsCheck: b.toolsCheck === true, toolsProbe: b.toolsProbe === true, toolsQuarantine:b.toolsQuarantine === true, ...(b.communityPlugins && { communityPlugins: b.communityPlugins }), ...(b.sandboxed && { sandboxed: b.sandboxed }), platform: b.platform, version: b.version, concurrency: b.concurrency, requiresApproval: b.requiresApproval,
        executors: b.executors.map(({ id, caps, models = caps?.models, modelCaps, accounts, unavailableSlots }) => ({ id, ...(caps && { caps }), ...(accounts && { accounts }), ...(models && { models }), ...(modelCaps && { modelCaps }), ...(unavailableSlots && { unavailableSlots }) })),
        projects: b.projects.map(({ id, label, path, parent, kind, summary, redlines, redlinesError, verifySuggest, verify, allowedExecutors, trusted }) => ({ id, label, path, ...(trusted === true && { trusted: true }), ...(parent && { parent, kind, ...(summary && { summary }) }), ...(allowedExecutors && { allowedExecutors }), ...(verify && { verify }), ...(redlines && { redlines }), ...(redlinesError && { redlinesError }), ...(verifySuggest && { verifySuggest }) })), lastSeen: now() };
      if (!writeJson(path.join(root, name + '.json'), info)) throw fault('节点登记保存失败', 500);
      for (const c of verifyChecks.values()) if (c.name === name && (!info.verifyChecks ||
          !info.projects.find(p => p.id === c.request.project && p.path === c.request.projectPath)?.verify?.includes(c.request.verify) ||
          c.request.requireBwrap && info.sandboxed !== 'bwrap')) c.resolve({ error: '节点登记已变化' });
      cancelListChecks(name, request => !supportsCatalogRequest(info, request));
      presence.seen(name, sessions.get(name)?.lastSeen, info.lastSeen, LEASE);
      sessions.set(name, { ...info, reconcile: true }); wake(name);
      await notifyConnection(name, info, true);
      for (const j of jobs().filter(j => j.node === name && ['queued', 'awaiting-start'].includes(j.status))) {
        if (j.status === 'awaiting-start' && !j.turnWaiting && trustedStart(j, info)) {
          fs.rmSync(proofFile(j), { force: true }); delete j.startHash; delete j.startWaitAt;
          j.status = 'queued'; log(j, '这个文件夹已允许在 ' + name + ' 上直接开跑，不用再等'); save();
        }
        if (await rejectExternal(j, info) || j.status !== 'queued' || j.waitingPick && !j.pendingProject && !j.pendingLock) continue;
        if (j.project && !info.projects.some(p => p.id === j.project)) await terminal(j, 'failed', `节点 ${name} 上已没有项目 ${j.project}`);
        else if (!canRun(j, info)) await terminal(j, 'failed', '节点上已没有这个执行者');
        else if (j.pendingProject || j.pendingLock) {
          const check = checkPending(j, info);
          if (!j.pendingLock) await check;
        } else if (info.requiresApproval && !j.startHash && !j.pendingAccount && !(j.batchUntil > 0) && !trustedStart(j, info)) { const notice = hold(j); save(); await notice; }
      }
      return { v: 1, leaseMs: LEASE, pollMs: POLL, errorSummary: true, freeHealth: true, actEvents: true, ...(info.shotRepair && { shotRepair: true }) };
    }
    if (route === '/node/poll') return poll(name, b, wait, authorized);
    if (route === '/node/update-ready') {
      const current = reservation(name);
      if (!current || current.updateId !== b.updateId || b.v !== 1 || !sessions.get(name)?.canUpdate) throw stale();
      if (!current.ready && !writeJson(updateFile(name), { ...current, ready: true })) throw fault('更新确认保存失败');
      return { ok: true };
    }
    if (route === '/node/login-status') {
      const login = logins.get(name);
      if (!login || b.v !== 1 || login.id !== b.id || login.until <= now() || !['waiting','starting','confirm'].includes(login.status)) throw stale();
      if (b.code !== undefined) throw fault('设备确认格式无效');
      if (['starting','done','failed'].includes(b.status) && b.sealed === undefined) {
        login.status = b.status; delete login.sealed;
      } else if (login.loginPublic && typeof b.sealed === 'string' && /^[A-Za-z0-9+/]{342}==$/.test(b.sealed)) {
        login.status = 'confirm'; login.sealed = b.sealed;
      } else throw fault('设备确认格式无效');
      return { ok: true };
    }
    if (route === '/node/verify-check') {
      const c = verifyChecks.get(b.id);
      if (c?.name === name && b.v === proto.V) {
        if (Number.isSafeInteger(b.code)) c.resolve({ code: b.code, out: '' });
        else if (b.timedOut === true) c.resolve({ timedOut: true });
        else if (b.yielded === true) c.resolve({ yielded: true });
        else c.resolve({ error: '节点验收检查失败' });
      }
      return { ok: true };
    }
    if (route === '/node/board-turn') {
      const j = jobs().find(j => j.node === name && j.id === b.id && j.nodeAttempt === b.attempt);
      if (!j || b.v !== 1 || !executing(j) || j.cancelRequested || !j.turnRoot || !Number.isSafeInteger(b.after)) throw stale();
      const blocked = dispatchError(j.taint, describe(name), edition);
      if (blocked) throw blocked;
      const item = j.joinInbox?.find(c => c.index > b.after);
      const spec = item && turnSpec(j, item);
      if (!spec) {
        j.joinOpen = false; delete j.turnWaiting;
        if (!save()) throw fault('插话状态保存失败', 500);
        return {};
      }
      if (describe(name).requiresApproval || j.startHash) {
        if (j.turnWaiting?.index !== item.index || !Number.isFinite(j.turnWaiting?.at)) {
          fs.rmSync(proofFile(j) + '.turn', { force: true });
          j.turnWaiting = { index: item.index, at: now() }; save();
        }
        const proof = readJson(proofFile(j) + '.turn', null);
        if (!proof || proof.key !== owner(name)) {
          if (now() - j.turnWaiting.at >= APPROVAL_WAIT) throw fault('插话批准已超时');
          return { waiting: true };
        }
        spec.approval = proof;
      }
      return { spec };
    }
    // N1 ②：节点删完这一单的 输出/<单号>/ 回报
    if (route === '/node/output-drop') {
      const j = jobs().find(j => j.node === name && j.outputDrop && j.outputDrop.id === b.id);
      if (j && typeof b.id === 'string') {
        if (typeof b.ok !== 'boolean' || b.error !== undefined && typeof b.error !== 'string') throw fault('节点回执格式无效');
        delete j.outputDrop;
        if (b.ok) { j.outputsDropped = now(); log(j, '已删掉这一单的输出 输出/' + j.id + '/，恢复原样完成'); }
        else log(j, '删输出失败：' + String(b.error || '').slice(0, 300) + '。可以再点一次恢复原样，或自己删 输出/' + j.id + '/');
        if (!save()) throw fault('保存失败', 500);
        // 恢复已经做成并存盘了，后面的拼接记账出错只记日志，不能让窗口那边等到超时还以为没恢复。
        if (b.ok) try { await onRestore?.(j); } catch (err) { console.error('恢复原样后的拼接记账失败：' + err.message); }
      }
      return { ok: true };
    }
    if (route === '/node/revert-check') {
      const j = jobs().find(j => j.node === name && j.reverting && j.revertRequest?.request.id === b.id);
      if (j && typeof b.id === 'string') {
        const c = revertChecks.get(b.id);
        if (typeof b.ok !== 'boolean' || b.ok && (typeof b.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(b.commit))) throw fault('节点撤销回执格式无效');
        // ② 按文件撤销的回执带 files（这次撤掉的 git 路径）和 all（是否已全撤完）；不带就是整单
        if (b.ok && (b.files !== undefined || b.all !== undefined) && (!Array.isArray(b.files) || b.files.length > 1000 || b.files.some(p => typeof p !== 'string') || typeof b.all !== 'boolean')) throw fault('节点撤销回执格式无效');
        const { revertRequest, reverting } = j;
        const prev = { reverted: j.reverted, revertedFiles: j.revertedFiles, fileReverts: j.fileReverts };
        delete j.revertRequest; delete j.reverting;
        let how;
        if (b.ok && Array.isArray(b.files)) {
          const got = new Set(b.files);
          const names = (j.files || []).filter(f => got.has(f.path) || f.from && got.has(f.from)).map(f => f.path);
          how = names.length + ' 个文件：新建了撤销提交 ' + b.commit.slice(0, 8);
          j.revertedFiles = [...new Set([...(j.revertedFiles || []), ...names])];
          j.fileReverts = [...(j.fileReverts || []), { at: now(), files: names, how, commit: b.commit }];
          if (b.all) j.reverted = { at: now(), how, commit: b.commit };
        } else if (b.ok) {
          how = '新建了撤销提交 ' + b.commit.slice(0, 8);
          j.reverted = { at: now(), how, commit: b.commit };
        }
        if (!save()) {
          Object.assign(j, prev);
          for (const k of Object.keys(prev)) if (prev[k] === undefined) delete j[k];
          Object.assign(j, { revertRequest, reverting }); throw fault('撤销回执保存失败', 500);
        }
        if (b.ok) {
          if (j.reverted) {
            await reportRevert(j, revertRequest.who);
            try { await onRestore?.(j); } catch (err) { console.error('撤销后的拼接记账失败：' + err.message); }
          }
          else log(j, `${revertRequest.who}撤销了 ${j.fileReverts.at(-1).files.join('、') || '（节点没认出文件）'}：${how}`);
          c?.resolve(how);
        } else {
          const reason = require('./flow-private-output.js').sanitizeError(b.error) || '节点撤销失败';
          log(j, reason); c?.reject(fault(reason));
        }
      }
      return { ok: true };
    }
    if (route === '/node/file-edit') {
      const c = fileEdits.get(b.id);
      if (c?.name === name) {
        if (b.ok !== true) c.reject(fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点保存失败',
          [400,403,404,409,413,500].includes(b.status) ? b.status : 400));
        else c.resolve(b.file);
      }
      return { ok: true };
    }
    if (route === '/node/file-check') {
      const c = fileChecks.get(b.id);
      if (c?.name === name) {
        if (containsSecret(JSON.stringify(b))) c.reject(fault('文件含私密字段，不预览', 403));
        else if (b.ok !== true) c.reject(fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点预览失败',
          [400,403,404,409,413].includes(b.status) ? b.status : 400));
        else c.resolve(c.request.list ? b.files : b.file);
      }
      return { ok: true };
    }
    if (route === '/node/file-list') {
      const c = listChecks.get(b.id);
      if (c?.name === name) {
        try {
          if (containsSecret(JSON.stringify(b))) throw fault('项目文件列表含私密字段', 403);
          if (b.ok !== true) throw fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点列项目文件失败',
            [400, 403, 404, 409, 501].includes(b.status) ? b.status : 400);
          const res = proto.checkFileList(b, c.request.kind, c.request.limit);
          const sub = c.request.subdir;
          // 旧节点不认 subdir、照项目根列：这里只留子目录下的、去掉前缀，路径仍对得上会话
          if (sub && b.subdir !== sub && Array.isArray(res.files)) {
            const pre = sub + '/';
            res.files = res.files.filter(f => f.path.startsWith(pre)).map(f => ({ ...f, path: f.path.slice(pre.length) }));
            res.total = res.files.length;
          }
          c.resolve(res);
        } catch (e) { c.reject(e); }
      }
      return { ok: true };
    }
    if (route === '/node/view-check') {
      const c = viewChecks.get(b.id);
      if (c?.name === name) {
        try {
          if (b.ok !== true) throw fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点查看差异失败');
          c.resolve(proto.checkView(b.view, c.request.scope));
        } catch (e) { c.reject(e); }
      }
      return { ok: true };
    }
    if (route === '/node/lock-check') {
      const c = lockChecks.get(b.id);
      if (c?.name === name) {
        if (b.missing === '' || c.request.lock.includes(b.missing)) c.resolve(b.missing);
        else c.reject(fault('节点无法核对锁定的验收文件'));
      }
      return { ok: true };
    }
    if (route === '/node/code-context') {
      proto.checkCodeContext(b);
      if (!codeBridge?.onContext) throw fault('控制面未启用 Code 会话', 501);
      return await codeBridge.onContext(name, b);
    }
    if (route === '/node/code-image') {
      proto.checkCodeImageReq(b);
      if (!codeBridge?.onImage) throw fault('控制面未启用 Code 会话', 501);
      return await codeBridge.onImage(name, b);
    }
    if (route === '/node/code-read') {
      proto.checkCodeReadResult(b);
      const c = codeReads.get(b.id);
      if (c?.name === name) {
        if (containsSecret(JSON.stringify(b))) c.reject(fault('内容含私密字段，拒绝返回', 403));
        else if (b.ok !== true && !CODE_REWIND_KINDS.has(c.request?.kind) && c.request?.kind !== 'revert-turn') {
          c.reject(fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点读取失败',
            [400, 403, 404, 409, 413, 501].includes(b.status) ? b.status : 400));
        } else if (b.ok !== true && c.request?.kind === 'revert-turn') {
          // 按轮撤销只多透传 409 的完整冲突清单，状态码与其他字段和基线一致
          const err = fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点读取失败',
            [400, 403, 404, 409, 413, 501].includes(b.status) ? b.status : 400);
          if (Array.isArray(b.data?.conflicts)) {
            const list = b.data.conflicts.filter((x) => typeof x === 'string');
            err.conflicts = list.slice(0, 500);
            err.conflictsTotal = Number.isSafeInteger(b.data.conflictsTotal) ? Math.max(b.data.conflictsTotal, list.length) : list.length;
          }
          c.reject(err);
        } else if (b.ok !== true) {
          // 只有安全撤回这几类请求才带结构化错误字段（回滚结果、存底号等）和 500 状态码
          const err = Object.assign(
            fault(require('./flow-private-output.js').sanitizeError(b.error) || '节点读取失败',
              [400, 403, 404, 409, 413, 500, 501].includes(b.status) ? b.status : 400),
            { fromNode: true },
          );
          if (Array.isArray(b.data?.conflicts)) {
            const list = b.data.conflicts.filter((x) => typeof x === 'string');
            err.conflicts = list.slice(0, 500);
            err.conflictsTotal = Number.isSafeInteger(b.data.conflictsTotal) ? Math.max(b.data.conflictsTotal, list.length) : list.length;
          }
          if (b.data?.rollback && typeof b.data.rollback === 'object' && !Array.isArray(b.data.rollback)) {
            err.rollback = b.data.rollback;
          }
          if (Array.isArray(b.data?.unrolledFiles)) err.unrolledFiles = b.data.unrolledFiles;
          if (typeof b.data?.undoCommit === 'string') err.undoCommit = b.data.undoCommit;
          if (typeof b.data?.tempTag === 'string') err.tempTag = b.data.tempTag;
          if (typeof b.data?.realCwd === 'string') err.realCwd = b.data.realCwd;
          c.reject(err);
        }
        else c.resolve(b.data);
      }
      return { ok: true };
    }
    if (route === '/node/events' && b?.kind === 'code') {
      proto.checkCodeEvents(b);
      if (!codeBridge?.onEvents) throw fault('控制面未启用 Code 会话', 501);
      return await codeBridge.onEvents(name, b);
    }
    if (route === '/node/result' && b?.kind === 'code') {
      proto.checkCodeResult(b);
      if (!codeBridge?.onResult) throw fault('控制面未启用 Code 会话', 501);
      return await codeBridge.onResult(name, b);
    }
    const check = { '/node/events': proto.checkEvents, '/node/applied': proto.checkApplied, '/node/result': proto.checkResult }[route];
    if (!check) throw fault('节点接口不存在', 404);
    const j = jobs().find(j => j.node === name && j.id === b?.id);
    if (j && b.v === proto.V && Number.isSafeInteger(b.attempt) && b.attempt > 0 && b.attempt !== j.nodeAttempt) throw stale();
    try { check(b, route === '/node/result' && j?.startedAt ? Math.max(0, now() - j.startedAt) : undefined); } catch (e) { if (j) log(j, '拒收节点消息：' + e.message); throw e; }
    if (!j || j.nodeAttempt !== b.attempt) throw stale();
    if (route === '/node/applied') {
      // 本机节点可能在取消抵达时已经提交。保留真实提交号，避免误报已取消。
      const committed = j.startWaitAt && b.ok && b.commit;
      if (j.status !== 'applying' || j.cancelRequested && !committed || !j.applyLeaseAt) throw stale();
      if (committed) delete j.cancelRequested;
      delete j.applyLeaseAt;
      await applied(j, b);
      if (!save()) throw fault('合入结果保存失败', 500);
      wake(name); return { ok: true };
    }
    if (route === '/node/events') {
      if (!running(j) || j.cancelRequested || pending.has(j.id)) throw stale();
      for (const i of b.items) {
        if (i.kind === 'budget' && !j.budgetWarned) budgetNotice?.(j, i.usedMs);
        if (i.kind === 'log') log(j, i.text);
        if (i.kind === 'status') {
          if (j.status === 'settling') continue;
          if (i.verifyBase === 'running' && j.mode === 'write' && j.verify)
            j.verifyBaseAt = Math.max(j.startedAt, Math.min(i.at, now()));
          else delete j.verifyBaseAt;
          if (i.verifyBase === 'skipped' && j.verifySource === 'auto') j.verifyBaseSkipped = true;
          // 用轮号去重；旧节点按验收后的 running 事件识别下一轮。
          const last = j.segs?.at(-1);
          const nextRound = i.round ?? (j.status === 'verifying' && last && i.at > last.at ? last.round + 1 : last?.round || 1);
          if (i.status === 'running' && nextRound > (last?.round || 0)) {
            j.round = nextRound;
            cutSegment(j, last ? 'round' : 'start', i.at);
            // 开跑就写一行：不然进度一直停在「等你允许在 X 上跑」（12-16 实例，状态早已是 running）
            delete j.act;
            log(j, `${capsOf(j.executor)?.name || j.executor} 开始在 ${name} 上做${nextRound > 1 ? `（第 ${nextRound} 轮）` : ''}`);
          }
          if (i.execMs !== undefined && i.execMs <= now() - j.startedAt) j.execMs = (j.priorExecMs || 0) + i.execMs;
          if (i.ranAt !== undefined) j.ranAt = i.ranAt;
          j.status = i.status;
          // N2 ③ 模板单的百分比和剩余时间（只在同一状态里有效，换状态就作废）
          if (i.percent !== undefined) j.progress = { status: i.status, percent: i.percent, ...(i.etaSec !== undefined && { etaSec: i.etaSec }), at: now() };
          else if (j.progress && j.progress.status !== i.status) delete j.progress;
          if (i.status === 'settling') {
            await onSettling?.(j);
            wake(name);
          }
        }
        if (i.kind === 'answer' && j.role !== 'impact') j.answer = i.text;
        if (i.kind === 'act' && j.status === 'running') j.act = actFrom(j.act, i.act, now());
        if (i.kind === 'tok') { j.tok = i.tok; syncSegment(j); }
        if (i.kind === 'sid') j.sid = i.sid;
      }
      save(); return { ok: true };
    }
    const hash = b.sha256 || '';
    const bytes = b.patch === undefined ? null : Buffer.from(b.patch, 'base64');
    if (bytes && digest(bytes) !== hash) { log(j, '拒收节点结果：sha256 不符'); throw fault('sha256 不符'); }
    const inflight = pending.get(j.id);
    if (inflight) {
      await inflight;
      if (!authorized()) throw fault('节点登记已变化', 401);
      if (j.nodeAttempt !== b.attempt) throw stale();
    }
    if (j.receipt && j.receipt.attempt === b.attempt && j.receipt.hash === hash && j.receipt.status === b.status) {
      if (!save()) throw fault('结果保存失败', 500);
      return { ok: true, dup: true };
    }
    if (b.handoff && j.stopReason !== 'handoff') throw stale();
    if (j.cancelRequested && b.status !== 'cancelled') throw stale();
    if (b.status === 'cancelled' && j.cancelReceipt === b.attempt) return { ok: true, dup: true };
    if (j.status === 'applying' && j.cancelRequested && b.status === 'cancelled') {
      delete j.applyLeaseAt;
      j.cancelReceipt = b.attempt;
      await applied(j, { cancelled: true }); save(); return { ok: true };
    }
    if (!running(j)) throw stale();
    if (j.mode === 'read' && (bytes || b.files.length || b.checkpoints?.length)) {
      log(j, '拒收节点结果：只读单的 patch 字段无效');
      throw fault('只读单的 patch 字段无效');
    }
    if (bytes && (b.status !== 'cancelled' || b.handoff)) storePatch(j, bytes);
    if (b.gateway && require('./flow-gateway.js').usesGateway(j)) {
      recordGateway(j, b.gateway, b.attempt);
    }
    delete j.turnWaiting; delete j.joinOpen;
    if (j.turnRoot) fs.rmSync(proofFile(j) + '.turn', { force: true });
    j.receipt = { attempt: b.attempt, hash, status: b.status };
    const result = Promise.resolve().then(() => finish(j, b));
    pending.set(j.id, result);
    try { await result; if (!save()) throw fault('结果保存失败', 500); }
    finally { pending.delete(j.id); }
    wake(name); return { ok: true };
  }
  async function http(req, res, route, supplied, equal, privileged, send) {
    const name = privileged ? null : identify(supplied, equal);
    if (!name && !privileged) return send(res, 401, { error: 'bad token' });
    if (!name || !route.startsWith('/node/')) return send(res, 403, { error: '令牌不能访问这个接口' });
    if (route === '/node/tools-nominations') {
      if (req.method !== 'GET') return send(res, 405, { error: '查询提名需要 GET' });
      try {
        const authorized = () => !res.destroyed && equal(token(name), supplied);
        const result = await handle(name, route, {}, null, authorized);
        if (!res.destroyed) send(res, 200, result);
      } catch (e) {
        if (!res.destroyed) send(res, e.status || 400, { error: e.message });
      }
      return;
    }
    if (req.method !== 'POST') return send(res, 405, { error: '节点接口需要 POST' });
    const limit = route === '/node/result' ? 64 << 20 : route === '/node/file-check' || route === '/node/view-check' || route === '/node/code-read' ? 32 << 20 : route === '/node/events' || route === '/node/plan-sync' ? 256 << 10 : 1 << 20;
    try {
      const chunks = []; let size = 0;
      const tooLarge = () => fault('body 超过大小上限');
      if (Number(req.headers['content-length']) > limit) throw tooLarge();
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) throw tooLarge();
        chunks.push(chunk);
      }
      let b;
      try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fault('body JSON 格式无效'); }
      proto.checkErrors(b); // HTTP 路径在扫描整份回执里的凭据之前就截短报错
      if (route === '/node/result' || route === '/node/poll') proto.dropMessageTraces(b, route === '/node/poll', containsSecret);
      if (route === '/node/result' && Array.isArray(b?.checkpoints)) {
        for (const [index, cp] of b.checkpoints.entries()) {
          if (cp && (containsSecret(JSON.stringify(cp)) || ['patch','delta'].some(k =>
            typeof cp[k] === 'string' && containsSecret(Buffer.from(cp[k], 'base64').toString())))) {
            b.checkpoints[index] = { n: cp.n, at: cp.at, files: [], add: 0, del: 0, verify: null, dropped: '含当单凭据原文' };
          }
        }
      }
      if (route !== '/node/file-check' && route !== '/node/code-read' && containsSecret(JSON.stringify(b)) || typeof b?.patch === 'string' && containsSecret(Buffer.from(b.patch, 'base64').toString('utf8')))
        throw fault('节点消息含凭据');
      const authorized = () => !res.destroyed && equal(token(name), supplied);
      const wait = (subscribe, ms) => new Promise(resolve => {
        const end = () => {
          res.off('close', end); res.off('timeout', end);
          res.setTimeout(0); resolve();
        };
        if (res.destroyed) return resolve();
        res.once('close', end); res.setTimeout(ms, end); subscribe(end);
      });
      const result = await handle(name, route, b, wait, authorized);
      if (!res.destroyed) send(res, 200, result);
    } catch (e) {
      req.resume();
      if (!res.destroyed) send(res, e.status || 400, { error: e.message, ...(e.obsolete ? { obsolete: e.obsolete } : {}) });
      if (e.message === 'body 超过大小上限') console.warn('拒收节点消息：body 超过大小上限');
    }
  }
  return { probeNode, probeStatus, isRegistered: name => !!token(name), catalogInventory, flushPresence: presence.flush, awayNeeds, peaksForJob, pickTagged, center, http, turnView, checkRegistered, verifyProject, apply, hold, trustedStart, approve, list, describe, identify, containsSecret, redactSecrets, register, handle, target, missingLock, requireReviewNode, revert, dropOutputs, view, file, fileEdit, fileList, toolsRequest, tick, wake, waited, online, setCodeBridge, codeRead, CODE_POLL_MS };
};
module.exports.remote = remote;
module.exports.validName = validName;
