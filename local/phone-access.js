'use strict';
// 只在回环本机控制面加载。握手只列可用项，电脑端对其余接口一律拒绝。
const tiers = Object.freeze(Object.fromEntries(Object.entries(require('../remote/phone-tiers.js'))
  .filter(([, value]) => value === 'view' || value === 'act')));
const byAction = new Set(Object.keys(tiers).filter(k => k.includes('#')).map(k => k.split('#')[0]));
const needsAction = (method, path) => byAction.has(method + ' ' + path);
const FOLDER = '这个文件夹还不能直接开跑，请先在电脑上允许 AI 在这里干活。';
const CODE_FOLDER = '这一步要到电脑上做，请先在电脑上允许一次这个文件夹。';
const codeNames = { claude: 'Claude', codex: 'Codex', agy: '反重力' };
function pcOnly(reason, usable, requested) {
  // 403 仍只发固定文案。会话、分发和回执三处都按执行者编号重建这句，不透传原始错误和路径。
  if (Array.isArray(usable) && usable.length && usable.length <= Object.keys(codeNames).length &&
      usable.every(id => typeof id === 'string' && Object.hasOwn(codeNames, id)) &&
      typeof requested === 'string' && Object.hasOwn(codeNames, requested) && !usable.includes(requested)) {
    const names = usable.map(id => codeNames[id]).join('、');
    const error = '这个文件夹在手机上暂时只能用 ' + names + '。换成 ' + names + '，或到电脑上用 ' + codeNames[requested] + ' 在这里开一次。';
    return [403, { code: 'pc_only', error, usable }];
  }
  return [403, { code: 'pc_only', error: [FOLDER, CODE_FOLDER, BROWSER].includes(reason) ? reason : '这一步要到电脑上做' }];
}
const revoked = () => [401, { code: 'revoked', error: '这台手机的配对已失效，请在电脑上重新扫码。' }];

// 浏览器扫码配对的手机（审计 C4-1）：网页由云端下发，云端被攻破就能换掉页面、用这台手机的密钥发任意指令。
// 所以只给「看 + 批 test / build 这类检查命令 + 停下 / 拒绝」：派写单、批准合入、Code 会话的新建 / 发送 / 批准都回电脑。
// 是不是 App 只看电脑生成二维码时记下的标记（remote/phone-relay.js 的 app），不信手机自报。
const BROWSER = '这台手机按浏览器方式配对（以前配的也算），只能看单子、批 test / build 这类检查。这一步请回电脑确认；用回环 App 的话，在电脑上点「用回环 App 扫码」重新配一次就能在手机上做。';
const BROWSER_NOTE = '这台手机按浏览器方式配对（以前配的也算），批准要回电脑；用回环 App 的话，在电脑上点「用回环 App 扫码」重新配一次就能在手机上批';
const BROWSER_PC = new Set([
  'POST /flow/action#approve', 'POST /flow/action#rework', 'POST /flow/action#restore',
  'POST /flow/action#shot-retry', 'POST /flow/action#shot-accept',
  'POST /flow/code/session#create', 'POST /flow/code/session#send', 'POST /flow/code/session#queue-send',
  'POST /flow/code/session#set', 'POST /flow/code/session#answer',
  'POST /flow/code/session#plan-execute', 'POST /flow/code/session#plan-revise',
  'POST /flow/code/revert#revert-turn', 'POST /flow/code/revert#revert-file', 'POST /flow/code/revert#rewind',
  'POST /flow/code/revert#rewind-undo', 'POST /flow/code/revert#rewind-check',
]);
// 浏览器手机能批的 Code 命令：用户 12-15 放开的 npm / pnpm / yarn 的 test / build / lint / typecheck 和 node --test。
// 只认整条命令，路径参数另由 Code 的手机规则（phoneBlock）核对。
const CHECK_CMD = /^(?:(?:npm|pnpm|yarn) (?:run )?(?:test|build|lint|typecheck)|node --test(?: [\w./-]+)*)$/;
const checkCommand = card => card?.kind === 'execute' && typeof card.command === 'string' &&
  CHECK_CMD.test(card.command.trim()) && !card.command.trim().split(/ +/).slice(2).some(a => a.startsWith('-'));
const fail = (reason = '这一步要到电脑上做') => { throw Object.assign(Error(reason), { status: 403, code: 'pc_only' }); };
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x) && !Buffer.isBuffer(x);
const string = x => typeof x === 'string';
const name = x => string(x) && /^[\w.-]{1,80}$/.test(x);
const plain = text => String(text).replaceAll('补丁', '改动').replaceAll('验收', '检查')
  .replaceAll('local-pc', '这台电脑').replaceAll('沙箱', '隔离环境');

function level(method, path, action) {
  if (!string(method) || !/^[A-Z]+$/.test(method) || !string(path) || !/^\/[\w-]+(?:\/[\w-]+)*$/.test(path)) return 'pc';
  let key = method + ' ' + path;
  if (needsAction(method, path)) {
    if (!name(action)) return 'pc';
    key += '#' + action;
  }
  return Object.hasOwn(tiers, key) ? tiers[key] : 'pc';
}
// 握手时发给浏览器手机的清单：上面这些动作降为 pc，界面就不露按钮。真正把门的是下面的 browserBlock。
const browserTiers = Object.freeze(Object.fromEntries(Object.entries(tiers).map(([k, v]) => [k, BROWSER_PC.has(k) ? 'pc' : v])));
// 浏览器手机多一道门。write：这次派单 / 重做是不是写单（由调用方按单子实际模式算）。
function browserBlock(method, path, action, { write = false } = {}) {
  const key = method + ' ' + path + (needsAction(method, path) ? '#' + action : '');
  if (BROWSER_PC.has(key)) return BROWSER;
  if (write && (key === 'POST /flow/jobs' || key === 'POST /flow/action#retry')) return BROWSER;
  return '';
}

// 写入口用正向字段清单，嵌套对象也逐层查。新加的跳过确认、来源、账号、签名等字段不会自动放行。
function fields(b, names, nested = []) {
  return object(b) && Object.keys(b).every(k => names.includes(k) &&
    (nested.includes(k) || ['number', 'string', 'boolean'].includes(typeof b[k]) || b[k] == null));
}
function recipeOK(r) {
  if (!fields(r, ['id', 'files', 'opts', 'subtitle', 'extra', 'latest', 'useInputs'], ['files', 'opts'])) return false;
  const recipe = require('./media-recipes.js').recipeOf(r.id);
  return recipe && Array.isArray(r.files) && r.files.every(string) &&
    fields(r.opts, recipe.options.map(o => o.key)) &&
    Object.entries(r.opts).every(([k, v]) => recipe.options.find(o => o.key === k)?.choices.some(c => c[0] === v));
}
const actionFields = {
  approve: ['sha256', 'ticket', 'ifVersion'], reject: ['note', 'sha256', 'ticket', 'ifVersion'],
  cancel: ['sha256'], retry: ['note'], rework: ['note', 'notes', 'needs_approval'], restore: ['sha256'], ack: [], unack: [],
};
// Code 的 send 必须指定已有会话，不能借第一次发送顺带建会话、切权限或附文件。
const sessionFields = {
  create: ['cwd', 'env', 'executor', 'title', 'model', 'effort'],
  send: ['text', 'model', 'effort', 'messageKey', 'expectUpd'],
  stop: [], 'queue-hold': ['on'], 'queue-move': ['from', 'to', 'expect'],
  'queue-send': ['i', 'expect'], 'queue-take': ['i', 'expect'], unqueue: ['i', 'qid', 'expect'],
  rename: ['title'], pin: ['pinned'], set: ['model', 'effort', 'permMode'],
  approve: ['aid', 'decision', 'reason'], answer: ['qid', 'answers'],
  'plan-execute': ['permMode', 'text'], 'plan-revise': ['text'], 'plan-discard': [],
};
const revertFields = {
  // checkTerminal 只让后端先报「终端还在跑」不撤；停终端（stopTerminal）只许在电脑上，手机这里不放行
  'rewind-preview': ['turn', 'msgN'], 'revert-turn': ['turn', 'expectUpd', 'checkTerminal'],
  'revert-file': ['path', 'turn', 'expectUpd', 'checkTerminal'], rewind: ['msgN', 'turn', 'revertFiles', 'expectUpd'],
  'rewind-undo': ['expectUpd'], 'rewind-check': ['expectUpd'],
};
function codeBodyOK(p, b) {
  const list = p === '/flow/code/session' ? sessionFields : revertFields;
  if (!name(b?.action) || !Object.hasOwn(list, b.action)) return false;
  const create = b.action === 'create';
  if (!fields(b, ['action', 'via', ...(create ? [] : ['id']), ...list[b.action]], ['expect', 'answers'])) return false;
  if (b.via !== undefined && !string(b.via)) return false;
  if (create ? !string(b.cwd) || !b.cwd.trim() || ![undefined, 'local'].includes(b.env) : !name(b.id)) return false;
  for (const k of ['text', 'model', 'effort', 'title', 'executor', 'messageKey', 'permMode', 'path', 'reason'])
    if (b[k] !== undefined && !string(b[k])) return false;
  if (b.revertFiles !== undefined && typeof b.revertFiles !== 'boolean') return false;
  if (b.checkTerminal !== undefined && typeof b.checkTerminal !== 'boolean') return false;
  for (const k of ['i', 'from', 'to', 'turn', 'msgN', 'expectUpd'])
    if (b[k] !== undefined && (!Number.isSafeInteger(b[k]) || b[k] < 0)) return false;
  if (b.action === 'send') return !!b.text?.trim() && (b.messageKey === undefined || !!b.messageKey.trim() && b.messageKey.length <= 120);
  if (b.action === 'queue-hold') return typeof b.on === 'boolean';
  if (b.action === 'pin') return typeof b.pinned === 'boolean';
  if (b.action === 'rename') return string(b.title);
  if (b.action === 'set') return list.set.some(k => b[k] !== undefined);
  if (b.action === 'plan-revise') return !!b.text?.trim();
  if (b.action === 'approve') return name(b.aid) && ['allow', 'allow_session', 'reject'].includes(b.decision);
  if (b.action === 'answer') return name(b.qid) && object(b.answers) && Object.entries(b.answers).every(([key, v]) =>
    !['__proto__', 'constructor', 'prototype'].includes(key) && (string(v) || Array.isArray(v) && v.every(string)));
  if (b.action === 'queue-move' && (b.from === undefined || b.to === undefined)) return false;
  if (['queue-send', 'queue-take'].includes(b.action) && b.i === undefined) return false;
  if (b.action === 'unqueue' && (b.qid === undefined ? b.i === undefined : !name(b.qid))) return false;
  if (b.action === 'revert-file') return !!b.path;
  if (b.action === 'revert-turn') return b.turn > 0;
  if (b.action === 'rewind' || b.action === 'rewind-preview') return b.msgN > 0 || b.turn > 0;
  const e = b.expect;
  return e === undefined || string(e) && !!e || Number.isSafeInteger(e) ||
    fields(e, ['qid', 'messageKey', 't']) && Object.keys(e).length > 0 &&
      (e.qid === undefined || name(e.qid)) && (e.messageKey === undefined || string(e.messageKey)) &&
      (e.t === undefined || Number.isSafeInteger(e.t));
}
function bodyOK(p, b) {
  if (p === '/flow/code/session' || p === '/flow/code/revert') return codeBodyOK(p, b);
  if (p === '/flow/jobs' || p === '/flow/pick-preview') {
    if (!fields(b, ['node', 'project', 'cwd', 'place', 'subdir', 'title', 'prompt', 'executor', 'model', 'effort', 'level',
      'mode', 'needs_approval', 'pre_review', 'retries', 'account', 'resendOf', 'taint', 'recipe', 'via'], ['taint', 'recipe'])) return false;
    return [undefined, 'read', 'write'].includes(b.mode) && [undefined, true].includes(b.needs_approval) &&
      [undefined, '', 'light', 'mid', 'heavy'].includes(b.level) &&
      [undefined, true].includes(b.pre_review) && [undefined, '', 'auto'].includes(b.account) &&
      (b.recipe === undefined || b.mode === 'write' && recipeOK(b.recipe)) && (b.taint === undefined || fields(b.taint, ['why'])) &&
      (b.resendOf === undefined || name(b.resendOf)) &&
      (b.retries === undefined || Number.isInteger(b.retries) && b.retries >= 0 && b.retries <= 3);
  }
  if (p === '/flow/action' && Object.hasOwn(actionFields, b?.action)) {
    if (!fields(b, ['action', 'id', 'via', ...actionFields[b.action]], ['notes']) || !name(b.id)) return false;
    if (b.action === 'approve' && (!string(b.sha256) || !/^[a-f0-9]{64}$/.test(b.sha256))) return false;
    if (b.needs_approval !== undefined && b.needs_approval !== true) return false;
    return b.notes === undefined || Array.isArray(b.notes) && b.notes.length <= 100 &&
      b.notes.every(n => fields(n, ['file', 'line', 'end', 'code', 'text', 'sha256', 'del']));
  }
  if (p === '/api/media/preview') return fields(b, ['project', 'job', 'path']);
  // 同一单上的镜头操作由分级表逐个放行。只收单号、位置和「定这版 / 不补了 / 撤回」三个标记，不能夹带替换文件、执行者、目录或权限。
  if (p === '/flow/action' && level('POST', p, b?.action) === 'act')
    return name(b.id) && (b.action === 'shot-retry'
      ? fields(b, ['id', 'action', 'via', 'num']) && Number.isSafeInteger(b.num) && b.num > 0
      : b.action === 'shot-accept' && fields(b, ['id', 'action', 'via', 'partial', 'undo', 'dismiss']) &&
        (b.partial === undefined || name(b.partial)) && [undefined, true, false].includes(b.undo) && [undefined, true].includes(b.dismiss));
  return false;
}

function trusted({ nodes, allowed, roots }, target, j) {
  const { executor } = j; // 这里只对文件夹的允许名单，不按执行者名字分支
  return target.online && target.name === j.node && name(j.project) && target.projects.some(p => p.id === j.project &&
    (!roots || roots.get(p.id) === p.path) &&
    (!executor || !p.allowedExecutors || p.allowedExecutors.includes(executor)) && allowed(p.id, p.path, executor)) &&
    nodes.trustedStart(j, target);
}
function checkProject(scope, job, reason = FOLDER) {
  if (!trusted(scope, scope.nodes.describe(scope.node), job)) fail(reason);
}
function authorize(p, method, q, b, scope) {
  const { nodes, node, destination, jobs, retries } = scope;
  if (level(method, p, b?.action) === 'pc') fail();
  if (method === 'GET' || method === 'HEAD') {
    if (b != null || [...q.keys()].some(k => !/^(?:id|job|chat|node|project|cwd|path|since|work|scope|sha|n|seen|tool|executor|env|aid|after|limit|q|turn|tree|msgN|status|label|hours|weeks|delta)$/.test(k))) fail();
    if (p.startsWith('/api/media/')) checkProject(scope, { node, project: q.get('project') }, '这一步要到电脑上做');
    return;
  }
  if (!bodyOK(p, b) || q.toString()) fail();
  if (p.startsWith('/flow/code/')) {
    const { via, ...data } = b; // vps() 自动加的界面来源不作身份依据，转给会话前去掉
    return data;
  }
  if (p === '/flow/jobs' || p === '/flow/pick-preview') {
    if (!name(b.project) && (!string(b.cwd) || !b.cwd || b.cwd === '~')) fail();
    if (b.resendOf !== undefined) {
      const old = jobs.find(j => j.id === b.resendOf);
      if (!old || old.mode !== 'write' && b.mode === 'write') fail();
    }
    let dest;
    try {
      require('../remote/node-proto.js').subdir(b.subdir ?? '');
      dest = destination(b);
    } catch { fail(); }
    const info = nodes.describe(node), project = info.projects.find(x => x.id === dest.project);
    const cwd = 'node:' + dest.node + '/' + dest.project;
    if (b.project && b.project !== dest.project || b.cwd && ![project?.path, project?.id, cwd].includes(b.cwd)) fail();
    if (b.place && !info.projects.some(x => x.id === b.place && x.parent === dest.project)) fail();
    if (b.retries > (retries ?? 1)) fail();
    checkProject(scope, { ...dest, cwd });
    return { ...dest, cwd, needs_approval: true, via: '手机' };
  }
  if (p === '/api/media/preview') {
    checkProject(scope, { node, project: b.project });
    return b;
  }
  const j = jobs.find(x => x.id === b.id);
  if (!Object.hasOwn(actionFields, b.action) || ['retry', 'rework', 'restore'].includes(b.action)) {
    if (!j || j.verifySource === 'dispatch') fail();
    checkProject(scope, j);
    if (b.action === 'restore') checkRestore(j, b);
  }
  return { ...b, ...(b.action === 'rework' && { needs_approval: true }), via: '手机' };
}
function checkRestore(j, b) {
  if (j.status === 'applied' && !j.reverted && j.files?.length &&
      (!b.sha256 || b.sha256 !== (j.appliedHash || j.sha256))) fail();
}

// 列表和详情都从实际派单取原因。返回副本，不能把手机显示用的字段写进共享的任务 / 看板记录。
async function decorate(p, result, scope) {
  const { jobs, nodes, block } = scope;
  if (!result) return [404, { error: '没有这个功能' }];
  const [status, data] = result;
  if (status === 403 || data?.error === '请到电脑控制台操作') return pcOnly(data?.error, data?.usable, scope.createExecutor);
  if (status !== 200) return data?.error ? [status, { ...data, error: plain(data.error) }] : result;
  if (p === '/flow/nodes') {
    const list = data.list.map(n => ({
      name: n.name, online: n.online, platform: n.platform, running: n.running, queued: n.queued, recipes: n.recipes,
      requiresApproval: n.requiresApproval, concurrency: n.concurrency, version: n.version,
      executors: n.executors.map(({ id, models, modelCaps }) => ({ id, models, modelCaps })),
      projects: n.projects.filter(x => trusted(scope, n, { node: n.name, project: x.id }))
        .map(({ id, label, path, kind, parent, summary, allowedExecutors }) => ({ id, label, path, kind, parent, summary, allowedExecutors, trusted: true })),
    }));
    return [200, { list }];
  }
  if (p === '/flow/code/envs' && Array.isArray(data.list)) {
    const list = data.list.map(env => {
      if (!env.node || !Array.isArray(env.projects)) return env;
      const info = nodes.describe(env.node);
      return { ...env, projects: env.projects.filter(x => trusted(scope, info, { node: env.node, project: x.id })) };
    });
    return [200, { ...data, list }];
  }
  if (p === '/flow/code/caps' && Array.isArray(data.executors))
    return [200, { ...data, executors: data.executors.map(e => ({ ...e, terminal: false })) }];
  if (!['/flow/status', '/flow/job', '/flow/jobs', '/flow/action', '/flow/live', '/flow/summary',
    '/board/needs', '/board/tickets', '/board/ticket'].includes(p)) return result;
  const byId = new Map(jobs.map(j => [j.id, j])), byTicket = new Map();
  for (const j of jobs) if (j.ticket && j.mention == null) byTicket.set(j.ticket, j);
  const reasons = new Map();
  const publicJob = ({ account, ...rest }) => rest;
  async function row(x) {
    if (x.kind === 'code-approve') { // 由 Code 按实际工具调用判定，不能再用同号派单的结果覆盖
      const { checkCmd, ...rest } = x;
      return scope.browser && !rest.phoneBlock && !checkCmd ? { ...rest, phoneBlock: BROWSER_NOTE } : rest;
    }
    const j = byId.get(x.job || x.lastRun?.id || x.id) || byTicket.get(x.id);
    let reason = '';
    if (j && ['awaiting', 'conflict'].includes(j.status)) {
      if (!reasons.has(j.id)) reasons.set(j.id, p === '/flow/job' ? data.phoneBlock || [] : block(j));
      reason = plain((await reasons.get(j.id)).join('；'));
    }
    if (scope.browser && j?.status === 'awaiting') reason = [reason, BROWSER_NOTE].filter(Boolean).join('；');
    return { ...publicJob(x), phoneBlock: reason, ...(x.lastRun && { lastRun: { ...publicJob(x.lastRun), phoneBlock: reason } }) };
  }
  const out = data.id ? await row(data) : { ...data };
  if (out.patchError) out.patchError = plain(out.patchError);
  for (const k of ['needs', 'recent', 'items', 'jobs', 'list', 'runs']) if (Array.isArray(data[k])) {
    out[k] = [];
    for (const x of data[k]) out[k].push(await row(x));
  }
  if (p === '/flow/status') {
    out.verify = {};
    delete out.cooling;
  }
  return [200, out];
}

module.exports = { tiers, browserTiers, needsAction, level, pcOnly, CODE_FOLDER, BROWSER, BROWSER_NOTE, browserBlock, checkCommand,
  revoked, bodyOK, authorize, checkProject, checkRestore, trusted, decorate };
