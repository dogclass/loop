// @ts-check
'use strict';
const { capsOf, numericVersion, reportedCaps } = require('./executor-caps.js');
/** @typedef {{v:number,id:string,attempt:number}} Assignment */
/** @typedef {{tier?:'light'|'mid'|'heavy'|'vision',old?:boolean,free?:boolean,efforts?:string[]}} ModelCap */
/** @typedef {{left:number,reset:number,length:number}} QuotaWindow */
/** @typedef {{slot:string,current?:boolean,implicit?:boolean,at?:number,five?:QuotaWindow,week?:QuotaWindow,groups?:Record<string,QuotaWindow>}} AccountQuota */
/** @typedef {{resume?:{supported:boolean},models?:string[],version?:string}} ReportedCaps */
/** @typedef {{id:string,caps?:ReportedCaps,accounts?:AccountQuota[],models?:string[],modelCaps?:Record<string,ModelCap>,unavailableSlots?:string[]}} Executor */
/** @typedef {{id:string,label:string,path:string,allowedExecutors?:string[],verify?:string[],redlines?:{sha256:string,text:string},redlinesError?:string,verifySuggest?:{cmd:string,why:string}[]}} Project */
/** @typedef {{v:number,node:string,version:string,codeVersion?:string,executorVersions?:Record<string,string>,issues?:string[],tags?:string[],disk?:{free:number,minimum:number},canUpdate?:boolean,browserLogin?:boolean,deviceLogin?:boolean,platform:'linux'|'win32'|'darwin',sandboxed?:'account'|'bwrap',executors:Executor[],projects:Project[],concurrency:number,requiresApproval:boolean,gateway?:Record<string,{ref:string, free:boolean}[]>,handoff?:boolean,boardTurns?:boolean,verifyChecks?:boolean,accountSlots?:boolean,protection?:boolean,lockCheck?:boolean,revertCheck?:boolean,viewCheck?:boolean,fileCheck?:boolean,fileEdit?:boolean,fileList?:boolean,toolsCheck?:boolean,toolsQuarantine?:boolean,toolsProbe?:boolean,communityPlugins?:Record<string,string[]>,redoPrompt?:boolean,errorSummary?:boolean,codeSafeRewind?:boolean,codeSafeRewind2?:boolean,shotRepair?:boolean}} Hello */
/** @typedef {{at:number,results:{id:string,ok:boolean,secs:number,why:string}[]}} FreeHealthReport */
/** @typedef {{n:number,reason:string,detail:string,memFree:number|null,cpu:number|null}} Effective */
/** @typedef {{v:number,nodeTime?:number,effective?:Effective,queued?:number,gatewayPeaks?:Record<string,{days:number[],hours:number[][]}[]>,gatewayPeakSlots?:Record<string,number[]>,gatewayLimits?:{limit:number|null,longOnly:boolean}[],deferred?:{id:string,attempt:number}[],intake?:string,disk?:{free:number,minimum:number},issues?:string[],planSync?:object[],settlements?:{id:string,attempt:number,gateway:object}[],freeHealth?:FreeHealthReport,checking?:string[],running:{id:string,attempt:number,suspendedMs?:number}[]}} Poll */
/** @typedef {{at:number,usedMs?:number,kind:'budget'|'log'|'status'|'answer'|'tok'|'sid',text?:string,status?:string,round?:number,tok?:Record<string,number>,sid?:string}} Item */
/** @typedef {Assignment & {items:Item[]}} Events */
/** @typedef {{patch:string,sha256:string}} Patch */
/** @typedef {{key:string,at:number,nonce:string,signature:string}} StartApproval */
/** @typedef {Assignment & {project:string,subdir:string,mode:'read'|'write',executor:string,gateway?:{group:string,sensitive:boolean,long:boolean,mins:number,tokenBudget:number,amountBudget:number|null},model:string,effort:string,account:string,accountSlot?:string,taint?:boolean,prompt:string,board?:{ticket:string,parent?:string,index?:number,root?:string},retryPrompt?:{rules:string,remind:string,impact:string},verify:string,verifySource?:'auto',lock?:string[],redVerify?:string[],redSha256?:string,impactSha256?:string,retries:number,budget?:{mins?:number,tok?:number,amount?:number,hardMs:number,warnMs:number,base?:RunUsage},switching?:{account:boolean,model:boolean,sensitive:boolean,level:string},timeouts:{runMs:number,verifyMs:number,idleMs?:number},carry?:Patch,title:string,approval?:StartApproval}} Spec */
/** @typedef {{code:number,out:string,at:number,base?:{code:number,n:number},newFails?:string[],sandboxSkipped?:number,stillFail?:number,fallback?:boolean}} Verify */
/** @typedef {{st:string,path:string,from?:string,mode?:'120000',add:number,del:number,bin:boolean}} FileChange */
/** @typedef {{ms:number,tokens:number,warned:boolean}} RunUsage */
/** @typedef {Assignment & {handoff?:boolean,gatewayUsageAttempt?:number,runUsage?:RunUsage,runSlot?:string,failure?:{kind:string,until?:number,deactivated?:boolean,summary?:string},gateway?:object,status:'ok'|'failed'|'cancelled',error?:string,answer:string,rounds:number,verifies:Verify[],verifyBase?:{code:number,fails:string[],parsed:boolean,at:number},verifyBaseMs?:number,verifyBaseSkipped?:boolean,redResults?:{cmd:string,rule:string,code:number|null,out:string,sandboxSkipped?:number}[],redChecks?:string[],files:FileChange[],base?:string,sha256?:string,patchSize?:number,patch?:string,tok?:Record<string,number>,sid?:string,carryFailed?:boolean,midErr?:string,partialError?:string,hasTests?:boolean,tok1?:Record<string,number>}} Result */
/** @typedef {Assignment & Patch & {commitMsg:string,base?:string,project?:string}} ApplySpec */
/** @typedef {Assignment & {ok:boolean,commit?:string,conflict?:boolean,error?:string}} Applied */
const V = 1, ACCEPT = Object.freeze([1]);
const safeSlot = slot => typeof slot === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(slot) && !require('./flow-private-output.js').privateOutput(slot);
const idPattern = /^[\w.-]{1,40}$/;
function need(test, field) { if (!test) throw Error(field + ' 字段无效'); }
function obj(x, f) { need(x && typeof x === 'object' && !Array.isArray(x), f); }
function str(x, f, max = Infinity) { need(typeof x === 'string' && x.length <= max, f); }
// 普通任务、合入和各类查询回执的报错在脱敏前截到上限（与 Code 的 errText 一致）。
// 只截不拒：旧节点或长报错的正常回执照样结清；保留结尾（要点通常在最后几行），
// 丢掉被截断的半个词，免得半截凭据躲过打码。
const ERROR_MAX = 8000;
function checkErrors(x) {
  if (!x || typeof x !== 'object') return;
  for (const k of ['error', 'midErr', 'partialError']) {
    if (x[k] === undefined) continue;
    str(x[k], k);
    if (x[k].length > ERROR_MAX) x[k] = x[k].slice(-ERROR_MAX).replace(/^\S*\s?/, '');
  }
}
function num(x, f, min = 0, max = Number.MAX_SAFE_INTEGER) { need(Number.isSafeInteger(x) && x >= min && x <= max, f); }
function bool(x, f) { need(typeof x === 'boolean', f); }
function one(x, f, values) { need(values.includes(x), f); }
function arr(x, f, max = Infinity) { need(Array.isArray(x) && x.length <= max, f); }
function id(x, f) { need(typeof x === 'string' && idPattern.test(x), f); }
/** @param {string} x */
function subdir(x) {
  str(x, 'subdir', 260);
  need(!/^[\\/]|[:\0]/.test(x) && !x.split(/[\\/]/).includes('..'), 'subdir');
}
// JSON.stringify 会悄悄丢函数、转 NaN、调用 toJSON。序列化前先检查整棵数据。
function json(x, field, seen, depth = 0) {
  if (x === null || ['string', 'boolean'].includes(typeof x) || Number.isFinite(x)) return;
  need(typeof x === 'object' && !seen.has(x) && depth < 32, field);
  const array = Array.isArray(x);
  const prototype = Object.getPrototypeOf(x);
  need(prototype === null || (array ? Array.isArray(prototype) : Object.getPrototypeOf(prototype) === null), field);
  need(!prototype || !('toJSON' in prototype), field);
  if (array) need(Object.keys(x).length === x.length, field);
  seen.add(x);
  for (const key of Reflect.ownKeys(x)) {
    if (array && key === 'length') continue;
    const d = Object.getOwnPropertyDescriptor(x, key);
    need(typeof key === 'string' && d?.enumerable && 'value' in d, field);
    if (array) need(typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && Number(key) < x.length, field);
    json(d.value, depth === 0 && typeof key === 'string' && /^[a-zA-Z]{1,20}$/.test(key) ? key : field, seen, depth + 1);
  }
  seen.delete(x);
}
function message(x) {
  obj(x, 'message');
  json(x, 'message', new Set());
  if (!ACCEPT.includes(x.v)) throw Error('节点协议版本 ' + (Number.isSafeInteger(x.v) ? x.v : '(v)') + ' 不支持，请升级节点');
}
function assignment(x) { id(x.id, 'id'); num(x.attempt, 'attempt', 1); }
function tokens(x, field = 'tok') {
  obj(x, field);
  for (const [k, v] of Object.entries(x)) need(/^\w{1,40}$/.test(k) && Number.isFinite(v) && Number(v) >= 0, field);
}
function patch(x) {
  need(typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256), 'sha256');
  str(x.patch, 'patch');
  need(Buffer.from(x.patch, 'base64').toString('base64') === x.patch, 'patch');
}
function fields(x, names, field) {
  obj(x, field);
  need(Object.keys(x).every(k => names.includes(k)), field);
}
const levels = ['light','mid','heavy'];
function gatewayRoutes(x) {
  fields(x, levels, 'gateway');
  for (const list of Object.values(x)) {
    arr(list, 'gateway', 512);
    for (const c of list) {
      fields(c, ['ref','free'], 'gateway');
      need(typeof c.ref === 'string' && /^[\w.-]{1,100}\/[\w./:=,-]{1,150}$/.test(c.ref), 'gateway');
      bool(c.free, 'gateway');
    }
  }
}
// 在通用 JSON 校验之前隔离可选时间线，以免嵌套的无效数值拖累整单。
function dropInvalidTrace(gateway, containsSecret) {
  const field = gateway && Object.getOwnPropertyDescriptor(gateway, 'trace');
  if (!field) return;
  try {
    json(field.value, 'trace', new Set());
    if (require('./gateway-trace.js').valid(field.value) && !containsSecret?.(JSON.stringify(field.value))) return;
  } catch { /* 丢弃整份时间线 */ }
  delete gateway.trace;
}
function dropMessageTraces(x, poll, containsSecret) {
  const value = (o,k) => o && Object.getOwnPropertyDescriptor(o,k)?.value;
  if (!poll) return dropInvalidTrace(value(x, 'gateway'), containsSecret);
  const rows = value(x, 'settlements');
  if (Array.isArray(rows)) for (let i = 0; i < rows.length; i++) dropInvalidTrace(value(value(rows,i),'gateway'), containsSecret);
}
function usage(x) {
  fields(x, ['requests','tokens','amount','providers','switches','trace'], 'gateway');
  for (const k of ['requests','tokens']) num(x[k], 'gateway');
  const value = n => need(Number.isFinite(n) && n >= 0, 'gateway');
  value(x.amount);
  if (x.switches !== undefined) num(x.switches, 'gateway');
  if (x.providers !== undefined) {
    obj(x.providers, 'gateway');
    for (const [key, p] of Object.entries(x.providers)) {
      need(/^[\w.-]{1,100}$/.test(key) && !(key in Object.prototype), 'gateway');
      fields(p, ['requests','amount','points'], 'gateway');
      num(p.requests, 'gateway'); value(p.amount); value(p.points);
    }
  }
}
function checkWindow(w, label) {
  fields(w, ['left','reset','length'], label);
  need(Number.isFinite(w.left) && w.left >= 0 && w.left <= 100, label);
  num(w.reset, label); num(w.length, label, 1);
}
function cliVersion(output) {
  return /^(?:(?:codex(?:-cli)?|opencode|claude(?: code)?|agy(?: version)?)\s+)?v?(\d{1,5}\.\d{1,5}\.\d{1,5})(?: \(Claude Code\))?$/i.exec(String(output).trim())?.[1];
}
function versionIssues(versions, reference, known) {
  return Object.keys(versions).filter(id => {
    if (Array.isArray(known?.[id]) && known[id].includes(versions[id])) return true;
    if (!reference?.[id]) return false;
    const a = versions[id].split('.').map(Number), b = reference[id].split('.').map(Number);
    return a[0] !== b[0] || Math.abs(a[1] - b[1]) >= 3 || a[1] === b[1] && Math.abs(a[2] - b[2]) >= 50;
  });
}
function devicePublic(encoded) {
  try {
    if (typeof encoded === 'string' && encoded.length <= 512) {
      const key = require('crypto').createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength === 2048 &&
          key.asymmetricKeyDetails.publicExponent === 65537n && key.export({ type: 'spki', format: 'der' }).toString('base64') === encoded) return key;
    }
  } catch { /* 只接受窗口为本次请求生成的公开参数。 */ }
  throw Error('设备登录窗口参数无效');
}
function checkTags(tags) {
  arr(tags, 'tags', 12);
  for (const tag of tags) need(typeof tag === 'string' && /^[\p{L}][\p{L}\d_-]{0,23}$/u.test(tag) && !require('./flow-private-output.js').privateOutput(tag), 'tags');
}
function checkDisk(disk) {
  if (disk === undefined) return;
  fields(disk, ['free','minimum'], 'disk');
  num(disk.free, 'disk.free'); num(disk.minimum, 'disk.minimum');
}
function checkIssues(issues) {
  if (issues === undefined) return;
  arr(issues, 'issues', 7);
  for (const issue of issues) one(issue, 'issues', ['runtime','git','git-preparing','compiler','codex','claude','opencode','agy']);
}
const CODE_SESSION_ID_RE = /^cs[a-zA-Z0-9_-]{6,64}$/;
const CODE_EXECUTORS = ['claude', 'agy', 'codex'];
const CODE_PERM_MODES = ['ask', 'auto-edit', 'auto', 'plan'];
function codeSessionId(x, f = 'sessionId') { need(typeof x === 'string' && CODE_SESSION_ID_RE.test(x), f); }
function checkCodeSubdir(x) {
  str(x, 'subdir', 260);
  if (!x) return '';
  // 拒绝绝对路径、盘符、空字节、..、.git 以及百分号编码绕过（%2e / %2f / %5c / %00）
  need(!/^[\\/]|[:\0]/.test(x) && !/%(?:2e|2f|5c|00)/i.test(x), 'subdir');
  const checkSegs = (s) => {
    const segs = s.split(/[\\/]/);
    need(!segs.some(seg => !seg || seg === '.' || seg === '..' || /^\.git$/i.test(seg)), 'subdir');
  };
  checkSegs(x);
  if (/%/.test(x)) {
    let decoded;
    try { decoded = decodeURIComponent(x); } catch { throw Error('subdir 字段无效'); }
    need(!/^[\\/]|[:\0]/.test(decoded), 'subdir');
    checkSegs(decoded);
  }
  return x;
}
function sanitizeCodeCaps(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  json(raw, 'codeCaps', new Set());
  const { privateOutput } = require('./flow-private-output.js');
  const out = {};
  for (const [execId, entry] of Object.entries(raw)) {
    if (!CODE_EXECUTORS.includes(execId) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.available !== 'boolean') continue;
    const permModes = {};
    if (entry.permModes && typeof entry.permModes === 'object' && !Array.isArray(entry.permModes)) {
      for (const m of CODE_PERM_MODES) {
        const cap = entry.permModes[m];
        if (!cap || typeof cap !== 'object' || Array.isArray(cap) || typeof cap.supported !== 'boolean') continue;
        const clean = {
          supported: cap.supported,
          native: typeof cap.native === 'string' ? cap.native.slice(0, 40) : '',
          label: typeof cap.label === 'string' ? cap.label.slice(0, 40) : m,
        };
        if (typeof cap.sandbox === 'string') clean.sandbox = cap.sandbox.slice(0, 40);
        if (typeof cap.sandboxPolicyType === 'string') clean.sandboxPolicyType = cap.sandboxPolicyType.slice(0, 40);
        if (typeof cap.approvalVia === 'string') clean.approvalVia = cap.approvalVia.slice(0, 40);
        if (typeof cap.why === 'string' && !privateOutput(cap.why)) clean.why = cap.why.slice(0, 240);
        permModes[m] = clean;
      }
    }
    const cleanEntry = { available: entry.available, permModes };
    if (typeof entry.unavailableReason === 'string' && !privateOutput(entry.unavailableReason)) {
      cleanEntry.unavailableReason = entry.unavailableReason.slice(0, 240);
    }
    if (typeof entry.nativeTodos === 'boolean') cleanEntry.nativeTodos = entry.nativeTodos;
    if (typeof entry.nativeTodosReason === 'string' && !privateOutput(entry.nativeTodosReason)) {
      cleanEntry.nativeTodosReason = entry.nativeTodosReason.slice(0, 240);
    }
    if (Number.isSafeInteger(entry.defaultToolsCount) && entry.defaultToolsCount >= 0 && entry.defaultToolsCount <= 500) {
      cleanEntry.defaultToolsCount = entry.defaultToolsCount;
    }
    out[execId] = cleanEntry;
  }
  return Object.keys(out).length ? out : null;
}
/** @param {Hello} x */
function checkHello(x) {
  // 和可选 trace 一样，在通用 JSON 检查前隔离扩展字段。其余报文仍走原校验。
  const rows = x && Object.getOwnPropertyDescriptor(x, 'executors')?.value;
  if (Array.isArray(rows)) for (let i = 0; i < rows.length; i++) {
    const row = Object.getOwnPropertyDescriptor(rows, i)?.value;
    if (!row || !Object.hasOwn(row, 'caps')) continue;
    const raw = Object.getOwnPropertyDescriptor(row, 'caps').value;
    let caps;
    try {
      json(raw, 'caps', new Set());
      caps = reportedCaps(Object.getOwnPropertyDescriptor(row, 'id')?.value, raw, m => !require('./flow-private-output.js').privateOutput(m));
    } catch { /* 无效的可选项等同旧节点未上报 */ }
    if (caps) row.caps = caps;
    else delete row.caps;
  }
  if (x && Object.hasOwn(x, 'codeCaps')) {
    const rawCodeCaps = Object.getOwnPropertyDescriptor(x, 'codeCaps')?.value;
    let cleanCaps = null;
    try { cleanCaps = sanitizeCodeCaps(rawCodeCaps); } catch { /* 无效的可选能力表等同未上报 */ }
    if (cleanCaps) x.codeCaps = cleanCaps;
    else delete x.codeCaps;
  }
  message(x); id(x.node, 'node'); str(x.version, 'version', 100); one(x.platform, 'platform', ['linux', 'win32', 'darwin']);
  if (x.gateway !== undefined) gatewayRoutes(x.gateway);
  if (x.sandboxed !== undefined) need(x.platform === 'win32' && x.sandboxed === 'account' || x.platform === 'linux' && x.sandboxed === 'bwrap', 'sandboxed');
  num(x.concurrency, 'concurrency', 1, 10); bool(x.requiresApproval, 'requiresApproval');
  checkDisk(x.disk);
  for (const flag of ['browserLogin', 'deviceLogin', 'canUpdate']) if (x[flag] !== undefined) bool(x[flag], flag);
  if (x.tags !== undefined) checkTags(x.tags);
  if (x.executorVersions !== undefined) {
    fields(x.executorVersions, ['codex','opencode','claude','agy'], 'executorVersions');
    for (const v of Object.values(x.executorVersions)) need(typeof v === 'string' && numericVersion.test(v), 'executorVersions');
  }
  if (x.codeVersion !== undefined) need(typeof x.codeVersion === 'string' && /^[0-9a-f]{64}$/.test(x.codeVersion), 'codeVersion');
  checkIssues(x.issues);
  if (x.protection !== undefined) bool(x.protection, 'protection');
  if (x.handoff !== undefined) bool(x.handoff, 'handoff');
  if (x.boardTurns !== undefined) bool(x.boardTurns, 'boardTurns');
  if (x.verifyChecks !== undefined) bool(x.verifyChecks, 'verifyChecks');
  if (x.accountSlots !== undefined) bool(x.accountSlots, 'accountSlots');
  if (x.revertCheck !== undefined) bool(x.revertCheck, 'revertCheck');
  if (x.fileCheck !== undefined) bool(x.fileCheck, 'fileCheck');
  if (x.fileEdit !== undefined) bool(x.fileEdit, 'fileEdit'); // 就地微调（2e ③ I4）
  if (x.fileList !== undefined) bool(x.fileList, 'fileList');
  for (const k of ['toolsQuarantine','toolsProbe']) if (x[k] !== undefined) bool(x[k], k);
  if (x.toolsCheck !== undefined) bool(x.toolsCheck, 'toolsCheck');
  if (x.communityPlugins !== undefined) {
    obj(x.communityPlugins, 'communityPlugins');
    const entries = Object.entries(x.communityPlugins);
    need(entries.length <= 10, 'communityPlugins');
    for (const [toolId, list] of entries) {
      need(Boolean(capsOf(toolId).tools), 'communityPlugins');
      arr(list, 'communityPlugins', 64);
      for (const n of list) {
        str(n, 'communityPlugins', 80);
        need(/^[A-Za-z0-9._-]{1,80}$/.test(n) && !require('./flow-private-output.js').privateOutput(n), 'communityPlugins');
      }
    }
  }
  if (x.viewCheck !== undefined) bool(x.viewCheck, 'viewCheck');
  if (x.lockCheck !== undefined) bool(x.lockCheck, 'lockCheck');
  if (x.redoPrompt !== undefined) bool(x.redoPrompt, 'redoPrompt');
  if (x.errorSummary !== undefined) bool(x.errorSummary, 'errorSummary');
  if (x.codeSession !== undefined) bool(x.codeSession, 'codeSession');
  if (x.codeImages !== undefined) bool(x.codeImages, 'codeImages');
  // UX-C ①a：节点会话按轮快照 / 撤销 / 分叉 / 独立副本；终端互切；工作流单按文件撤销（②）
  if (x.codeSnapshot !== undefined) bool(x.codeSnapshot, 'codeSnapshot');
  if (x.codeWriteGate !== undefined) bool(x.codeWriteGate, 'codeWriteGate'); // 存底不卡对话 I：轮前快照能挂到写闸门后面（认 spec.snap.gate）
  if (x.codeSafeRewind !== undefined) bool(x.codeSafeRewind, 'codeSafeRewind');
  if (x.codeSafeRewind2 !== undefined) bool(x.codeSafeRewind2, 'codeSafeRewind2');
  if (x.codeTerminal !== undefined) bool(x.codeTerminal, 'codeTerminal');
  if (x.jobRevertFile !== undefined) bool(x.jobRevertFile, 'jobRevertFile');
  if (x.outputDrop !== undefined) bool(x.outputDrop, 'outputDrop');
  if (x.chainInputs !== undefined) bool(x.chainInputs, 'chainInputs'); // N1 ③ 认得 spec.inputs（下游单拿上游输出）
  if (x.shotRepair !== undefined) bool(x.shotRepair, 'shotRepair'); // M1 镜头重做、换片和新版模板回执
  if (x.recipes !== undefined) bool(x.recipes, 'recipes'); // N2 ① 认得 spec.recipe（一键视频模板直接跑 ffmpeg）
  arr(x.executors, 'executors'); arr(x.projects, 'projects');
  for (const e of x.executors) {
    obj(e, 'executors'); id(e.id, 'executors.id');
    if (e.accounts !== undefined) {
      arr(e.accounts, 'accounts', 64);
      for (const row of e.accounts) {
        fields(row, ['slot','at','current','implicit','five','week','groups'], 'accounts');
        need(safeSlot(row.slot), 'slot');
        for (const k of ['current','implicit']) if (row[k] !== undefined) bool(row[k], k);
        if (row.at !== undefined) num(row.at, 'at');
        for (const k of ['five','week']) if (row[k] !== undefined) checkWindow(row[k], k);
        if (row.groups !== undefined) {
          obj(row.groups, 'groups');
          for (const [name, w] of Object.entries(row.groups)) {
            const AI = require('./ai.js'); // 旧版节点报的还是 12-07 前的分组名，照收（挑号对不上就当查不到）
            need(e.id === 'agy' && (name === AI.groupForModel(name) || AI.AGY_LEGACY_GROUPS.has(name)), 'groups');
            checkWindow(w, 'groups');
          }
        }
      }
    }
    if (e.unavailableSlots !== undefined) {
      arr(e.unavailableSlots, 'unavailableSlots', 256);
      e.unavailableSlots.forEach(slot => need(safeSlot(slot), 'unavailableSlots'));
    }
    if (e.models !== undefined) { arr(e.models, 'models'); e.models.forEach(m => str(m, 'models', 200)); }
    if (e.modelCaps !== undefined) {
      obj(e.modelCaps, 'modelCaps');
      const entries = Object.entries(e.modelCaps);
      need(entries.length <= 512, 'modelCaps');
      for (const [mid, cap] of entries) {
        need(typeof mid === 'string' && /^[\w./:=-]{1,200}$/.test(mid) && !(mid in Object.prototype), 'modelCaps');
        fields(cap, ['tier', 'old', 'free', 'efforts'], 'modelCaps');
        if (cap.tier !== undefined) one(cap.tier, 'modelCaps', [...levels, 'vision']);
        if (cap.old !== undefined) bool(cap.old, 'modelCaps');
        if (cap.free !== undefined) bool(cap.free, 'modelCaps');
        if (cap.efforts !== undefined) {
          arr(cap.efforts, 'modelCaps', 10);
          cap.efforts.forEach(ef => one(ef, 'modelCaps', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']));
        }
      }
    }
  }
  for (const p of x.projects) { obj(p, 'projects'); id(p.id, 'projects.id'); str(p.label, 'label', 260); str(p.path, 'path', 260);
    if (p.allowedExecutors !== undefined) {
      arr(p.allowedExecutors, 'allowedExecutors', 4);
      for (const executor of p.allowedExecutors) one(executor, 'allowedExecutors', ['codex', 'claude', 'opencode', 'agy']);
    }
    if (p.redlines !== undefined) {
      obj(p.redlines, 'redlines'); str(p.redlines.text, 'redlines.text');
      need(Buffer.byteLength(p.redlines.text) <= 65536 && require('crypto').createHash('sha256').update(p.redlines.text).digest('hex') === p.redlines.sha256, 'redlines');
    }
    if (p.redlinesError !== undefined) str(p.redlinesError, 'redlinesError', 300);
    if (p.trusted !== undefined) need(p.trusted === true && x.requiresApproval === true, 'projects.trusted');
    // 大文件夹下自动认出的子项目（N1 ①）：父项目必须也在这份清单里、本身不是子项目
    if (p.parent !== undefined) {
      id(p.parent, 'projects.parent'); one(p.kind, 'projects.kind', ['code', 'video', 'docs', 'folder']);
      need(x.projects.some(o => o.id === p.parent && o.parent === undefined), 'projects.parent');
      if (p.summary !== undefined) str(p.summary, 'projects.summary', 200);
    } else need(p.kind === undefined && p.summary === undefined, 'projects.kind');
    if (p.verify !== undefined) {
      arr(p.verify, 'verify', 64);
      for (const cmd of p.verify) {
        str(cmd, 'verify', 500);
        need(cmd.trim() && !require('./flow-private-output.js').privateOutput(cmd), 'verify');
      }
    }
    if (p.verifySuggest !== undefined) {
      arr(p.verifySuggest, 'verifySuggest', 4);
      for (const item of p.verifySuggest) {
        fields(item, ['cmd', 'why'], 'verifySuggest');
        str(item.cmd, 'cmd', 200); need(item.cmd.trim().length > 0, 'cmd');
        str(item.why, 'why', 120);
      }
    }
  }
  for (const list of [x.executors, x.projects]) need(new Set(list.map(e => e.id)).size === list.length, 'id');
  return x;
}
// 错峰是可选能力。格式有一处不符就丢弃整个报告，节点仍能正常续租、领单。
function checkPeakReport(x, limitCount = x.gatewayLimits?.length || 0) {
  if (!Object.hasOwn(x, 'gatewayPeaks') && !Object.hasOwn(x, 'gatewayPeakSlots')) return;
  try {
    const peaks = x.gatewayPeaks, slots = x.gatewayPeakSlots, field = 'gatewayPeaks';
    fields(peaks, levels, field);
    if (slots !== undefined) {
      fields(slots, Object.keys(peaks), field);
      need(Object.keys(slots).length === Object.keys(peaks).length, field);
    }
    for (const [group, list] of Object.entries(peaks)) {
      arr(list, field, 128);
      for (const peak of list) {
        fields(peak, ['days','hours'], field);
        arr(peak.days, field, 7);
        for (const day of peak.days) num(day, field, 1, 7);
        arr(peak.hours, field, 24);
        for (const pair of peak.hours) {
          arr(pair, field, 2); need(pair.length === 2, field);
          num(pair[0], field, 0, 23); num(pair[1], field, pair[0] + 1, 24);
        }
      }
      if (slots !== undefined) {
        const indices = slots[group];
        arr(indices, field, 128);
        need(indices.length === list.length && new Set(indices).size === list.length, field);
        for (const index of indices) num(index, field, 0, Math.min(limitCount, 1536) - 1);
      }
    }
  } catch {
    delete x.gatewayPeaks; delete x.gatewayPeakSlots;
  }
}
/** @param {Poll} x */
function checkPoll(x) {
  dropMessageTraces(x, true);
  try { message(x); }
  catch (e) {
    // 异常嵌套、访问器等也须先通过通用 JSON 检查，不能在检查前读取不可信字段。
    if (!x || !Object.hasOwn(x, 'gatewayPeaks') && !Object.hasOwn(x, 'gatewayPeakSlots')) throw e;
    delete x.gatewayPeaks; delete x.gatewayPeakSlots;
    message(x);
  }
  checkPeakReport(x);
  arr(x.running, 'running'); checkDisk(x.disk); checkIssues(x.issues);
  if (x.effective !== undefined) need(require('./run-slots.js').validEffective(x.effective), 'effective');
  if (x.queued !== undefined) num(x.queued, 'queued');
  if (x.gatewayLimits !== undefined) {
    arr(x.gatewayLimits, 'gatewayLimits', 1536);
    for (const p of x.gatewayLimits) {
      fields(p, ['limit','longOnly'], 'gatewayLimits');
      if (p.limit !== null) num(p.limit, 'gatewayLimits');
      bool(p.longOnly, 'gatewayLimits');
    }
  }
  if (x.deferred !== undefined) {
    arr(x.deferred, 'deferred', 8);
    for (const j of x.deferred) { fields(j, ['id','attempt'], 'deferred'); assignment(j); }
  }
  if (x.intake !== undefined) one(x.intake, 'intake', ['interactive', 'battery']);
  if (x.nodeTime !== undefined) num(x.nodeTime, 'nodeTime');
  if (x.planSync !== undefined) require('./gateway-sync.js').validate(x.planSync);
  if (x.settlements !== undefined) {
    arr(x.settlements, 'settlements', 50);
    for (const r of x.settlements) { fields(r, ['id','attempt','gateway'], 'settlements'); assignment(r); usage(r.gateway); }
  }
  if (x.freeHealth !== undefined) {
    fields(x.freeHealth, ['at', 'results'], 'freeHealth');
    num(x.freeHealth.at, 'freeHealth');
    arr(x.freeHealth.results, 'freeHealth', 12);
    for (const r of x.freeHealth.results) {
      fields(r, ['id', 'ok', 'secs', 'why'], 'freeHealth');
      str(r.id, 'freeHealth', 200); need(r.id.length > 0, 'freeHealth');
      bool(r.ok, 'freeHealth'); num(r.secs, 'freeHealth'); str(r.why, 'freeHealth', 160);
    }
  }
  if (x.checking !== undefined) { arr(x.checking, 'checking', 8); x.checking.forEach(k => id(k, 'checking')); }
  if (x.codeRunning !== undefined) {
    arr(x.codeRunning, 'codeRunning', 16);
    for (const r of x.codeRunning) {
      fields(r, ['sessionId', 'turnN', 'seq', 'waitingId'], 'codeRunning');
      codeSessionId(r.sessionId, 'codeRunning.sessionId');
      num(r.turnN, 'codeRunning.turnN', 1);
      num(r.seq, 'codeRunning.seq', 1);
      if (r.waitingId !== undefined) str(r.waitingId, 'codeRunning.waitingId', 80);
    }
  }
  x.running.forEach(r => { obj(r, 'running'); assignment(r); if (r.suspendedMs !== undefined) num(r.suspendedMs, 'suspendedMs'); }); return x;
}
/** @param {Events} x */
// 节点事件的上限：本机节点（local/node-events.js）按同一份数截断、分批，超了整批 400、节点会丢掉这一单
const EVENT_TEXT_MAX = Object.freeze({ log: 2000, answer: 20000 });
const EVENT_BATCH = Object.freeze({ items: 200, bytes: 256 * 1024 });
const APPROVAL_COMMAND_MAX = 4000;
// 最近一步摘要（exec-act.js）：节点只在控制面握手时说了 actEvents 才发；时间都是相对值（不靠两边时钟一致）
function actItem(a) {
  fields(a, ['step', 'kind', 'tools', 'files', 'stepAgo', 'quietMs', 'alive', 'busy', 'blind'], 'act');
  if (a.step !== undefined) str(a.step, 'act.step', 200);
  if (a.kind !== undefined) need(typeof a.kind === 'string' && /^[a-z]{0,20}$/.test(a.kind), 'act.kind');
  for (const k of ['tools', 'files', 'stepAgo', 'quietMs']) if (a[k] !== undefined) num(a[k], 'act.' + k);
  for (const k of ['alive', 'busy', 'blind']) if (a[k] !== undefined) bool(a[k], 'act.' + k);
}
function checkEvents(x) {
  message(x); assignment(x); arr(x.items, 'items', EVENT_BATCH.items); need(Buffer.byteLength(JSON.stringify(x)) <= EVENT_BATCH.bytes, 'items');
  for (const i of x.items) {
    obj(i, 'items'); num(i.at, 'at'); one(i.kind, 'kind', ['log','status','answer','tok','sid','budget','act']);
    if (i.kind === 'log' || i.kind === 'answer') str(i.text, 'text', EVENT_TEXT_MAX[i.kind]);
    if (i.kind === 'status') {
      one(i.status, 'status', ['preparing','running','verifying','settling']);
      if (i.verifyBase !== undefined) {
        need(i.status === 'preparing', 'verifyBase');
        one(i.verifyBase, 'verifyBase', ['running', 'done', 'skipped']);
      }
      if (i.ranAt !== undefined) num(i.ranAt, 'ranAt');
      if (i.execMs !== undefined) num(i.execMs, 'execMs');
      if (i.round !== undefined) num(i.round, 'round', 1, 4);
      if (i.percent !== undefined) num(i.percent, 'percent', 0, 100); // N2 ③ 模板单读 ffmpeg 进度
      if (i.etaSec !== undefined) num(i.etaSec, 'etaSec', 0, 7 * 86400);
    }
    if (i.kind === 'budget') num(i.usedMs, 'usedMs');
    if (i.kind === 'tok') tokens(i.tok);
    if (i.kind === 'sid') str(i.sid, 'sid', 200);
    if (i.kind === 'act') actItem(i.act);
  }
  return x;
}
function runUsage(u) {
  fields(u, ['ms','tokens','warned'], 'runUsage');
  num(u.ms, 'ms'); num(u.tokens, 'tokens'); bool(u.warned, 'warned');
}
/** @param {Spec} x */
function checkSpec(x) {
  message(x); assignment(x); id(x.project, 'project'); subdir(x.subdir);
  one(x.mode, 'mode', ['read','write']); id(x.executor, 'executor');
  for (const k of ['model','effort','account','prompt','verify','title']) str(x[k], k);
  if (x.verifySource !== undefined) one(x.verifySource, 'verifySource', ['auto']);
  num(x.retries, 'retries', 0, 3); obj(x.timeouts, 'timeouts');
  for (const k of ['runMs','verifyMs']) num(x.timeouts[k], k, 1);
  if (x.timeouts.idleMs !== undefined) num(x.timeouts.idleMs, 'idleMs', 1);
  if (x.board !== undefined) {
    fields(x.board, ['ticket','root','index','parent'], 'board');
    id(x.board.ticket, 'ticket');
    if (x.board.parent !== undefined) id(x.board.parent, 'parent');
    if (x.board.index !== undefined || x.board.root !== undefined) {
      num(x.board.index, 'index'); need(/^[0-9a-f]{64}$/.test(x.board.root), 'root');
    }
  }
  if (x.budget !== undefined) {
    if (x.accountSlot !== undefined) need(safeSlot(x.accountSlot), 'accountSlot');
    const b = x.budget;
    fields(b, ['hardMs','warnMs','mins','tok','amount','base'], 'budget');
    num(b.hardMs, 'hardMs', 1); num(b.warnMs, 'warnMs', 1, b.hardMs);
    if (b.mins !== undefined) num(b.mins, 'mins', 1);
    if (b.tok !== undefined) num(b.tok, 'tok');
    if (b.amount !== undefined) need(Number.isFinite(b.amount) && b.amount > 0, 'amount');
    if (b.base !== undefined) runUsage(b.base);
  }
  if (x.switching !== undefined) {
    fields(x.switching, ['account','model','sensitive','level'], 'switching');
    for (const k of ['account','model','sensitive']) bool(x.switching[k], k);
    one(x.switching.level, 'level', [...levels,'vision']);
  }
  if (x.gateway !== undefined) {
    const g = x.gateway;
    fields(g, ['group','sensitive','long','mins','tokenBudget','amountBudget'], 'gateway');
    need(capsOf(x.executor).gateway && x.model.startsWith('vpsc/'), 'gateway');
    one(g.group, 'gateway', levels); bool(g.long, 'gateway'); bool(g.sensitive, 'gateway');
    num(g.mins, 'gateway', 1); num(g.tokenBudget, 'gateway');
    need(g.amountBudget === null || Number.isFinite(g.amountBudget) && g.amountBudget >= 0, 'gateway');
  }
  if (x.accountSlot !== undefined) need(capsOf(x.executor).accounts.multiSlot && typeof x.accountSlot === 'string' &&
    /^[a-zA-Z0-9_-]{1,40}$/.test(x.accountSlot), 'accountSlot');
  if (x.taint !== undefined) bool(x.taint, 'taint'); // v1 旧 spec 可以省略
  if (x.lock !== undefined) require('./flow-verify.js').lockPaths(x.lock);
  if (x.redVerify !== undefined) { arr(x.redVerify, 'redVerify'); x.redVerify.forEach(c => str(c, 'redVerify', 500)); }
  for (const k of ['redSha256','impactSha256']) if (x[k] !== undefined) need(typeof x[k] === 'string' && /^[a-f0-9]{64}$/.test(x[k]), k);
  if (x.retryPrompt !== undefined) {
    fields(x.retryPrompt, ['rules', 'remind', 'impact'], 'retryPrompt');
    str(x.retryPrompt.rules, 'retryPrompt', 10000);
    str(x.retryPrompt.remind, 'retryPrompt', 10000);
    str(x.retryPrompt.impact, 'retryPrompt', 40000);
  }
  if (x.carry !== undefined) { obj(x.carry, 'carry'); patch(x.carry); if (x.carry.reverse !== undefined) patch(x.carry.reverse); }
  if (x.inputs !== undefined) checkInputs(x.inputs);
  if (x.relayFor !== undefined) { // 非模板镜头接力也要有自己的输出目录
    id(x.relayFor, 'relayFor');
    need(!x.recipe || x.recipe.handoff === true, 'relayFor');
  }
  if (x.shotOf !== undefined) {
    id(x.shotOf, 'shotOf');
    need(!x.recipe && !x.relayFor, 'shotOf');
  }
  if (x.recipe !== undefined) {
    checkRecipe(x.recipe);
    if (x.recipe.templateOnly) need(!x.gateway && !x.accountSlot && !x.board && !x.carry, 'recipe');
    if (x.recipe.refreshTakes) need(!x.inputs && !x.recipe.missing, 'recipe');
    if (x.recipe.id === 'concat' && x.recipe.useInputs) {
      let count = x.recipe.files.length + (x.inputs || []).reduce((n, i) => n + i.files.length, 0);
      for (const c of x.recipe.copies || []) { need(c.at <= count, 'recipe'); count++; }
      need(count <= 200, 'recipe');
      const shots = [...(x.inputs || []), ...(x.recipe.missing || [])];
      need(shots.length <= 20 && new Set(shots.map(s => s.job)).size === shots.length, 'recipe');
    }
  }
  return x;
}
// N2 一键视频模板。missing 是按单号列出的缺片，handoff 直接接力，templateOnly 禁止调用 AI。
// files / subtitle 相对这一单的项目目录；
// opts 只是界面选项的键值（节点上再按模板表过滤一遍）；extra 是用户补的一句话（有它就直接交给 AI 在配方基础上做）
const RECIPE_IDS = ['denoise', 'concat', 'resize', 'subtitle'];
const relFile = (f) => need(typeof f === 'string' && f.length >= 1 && f.length <= 260 && !/^[\\/]|[:\0]/.test(f) && !f.split(/[\\/]/).includes('..'), 'recipe');
// 补片只认窗口生成的文件名，绝不把窗口提交的路径当成本机文件读。
const shotFile = file => typeof file === 'string' && /^补片-[a-f0-9]{32}\.(?:mp4|mov|mkv|avi|wmv|flv|webm|m4v|mts|m2ts|mxf|ts)$/.test(file);
// 自动选片只可能选到最上层的原片或项目「输出」下的视频。回执不能借重拼指定其它文件。
function takeFile(f) {
  relFile(f);
  need(!f.includes('\\') && (!f.includes('/') || f.startsWith('输出/')) && f.split('/').every(n => n && !n.startsWith('.')) &&
    /\.(?:mp4|mov|mkv|avi|wmv|flv|webm|m4v|mts|m2ts|mxf|ts)$/i.test(f), 'recipe');
}
function checkRecipe(r) {
  fields(r, ['id', 'files', 'opts', 'subtitle', 'extra', 'useInputs', 'missing', 'handoff', 'templateOnly', 'latest', 'copies', 'rootOutputs', 'refreshTakes'], 'recipe');
  one(r.id, 'recipe', RECIPE_IDS);
  arr(r.files, 'recipe', 200); r.files.forEach(relFile);
  obj(r.opts, 'recipe'); need(Object.keys(r.opts).length <= 10, 'recipe');
  for (const [k, v] of Object.entries(r.opts)) need(/^\w{1,20}$/.test(k) && typeof v === 'string' && v.length <= 20, 'recipe');
  if (r.subtitle !== undefined) relFile(r.subtitle);
  if (r.extra !== undefined) str(r.extra, 'recipe', 2000);
  if (r.useInputs !== undefined) bool(r.useInputs, 'recipe');
  if (r.handoff !== undefined) bool(r.handoff, 'recipe');
  if (r.templateOnly !== undefined) {
    bool(r.templateOnly, 'recipe');
    need(!r.templateOnly || !r.handoff && !r.extra, 'recipe');
  }
  if (r.rootOutputs !== undefined || r.refreshTakes !== undefined) {
    need(r.id === 'concat' && r.useInputs === true, 'recipe');
    if (r.rootOutputs !== undefined) need(r.rootOutputs === true, 'recipe');
    if (r.refreshTakes !== undefined) need(r.refreshTakes === true && r.files.length && !r.handoff, 'recipe');
    r.files.forEach(takeFile);
  }
  if (r.copies !== undefined) {
    need(r.id === 'concat' && r.useInputs === true, 'recipe');
    arr(r.copies, 'recipe', 200);
    let last = -1;
    for (const c of r.copies) {
      fields(c, ['job', 'file', 'at'], 'recipe');
      need(typeof c.job === 'string' && /^[\w-]{1,40}$/.test(c.job) && c.job === r.copies[0].job && shotFile(c.file), 'recipe');
      num(c.at, 'recipe', last + 1, 199);
      last = c.at;
    }
  }
  if (r.missing !== undefined) {
    need(r.id === 'concat' && r.useInputs === true, 'recipe');
    arr(r.missing, 'recipe', 20);
    for (const m of r.missing) {
      fields(m, ['job', 'title'], 'recipe'); id(m.job, 'recipe'); str(m.title, 'recipe', 60);
    }
  }
  // N2 ⑦ 走查：只说「拼起来」、前面没有单可接 → 节点按「每个镜头最新的一版」自己挑片
  if (r.latest !== undefined) { bool(r.latest, 'recipe'); need(!r.latest || r.id === 'concat' && !r.files.length && r.useInputs === undefined && !r.missing, 'recipe'); }
  need(r.files.length || r.useInputs === true || r.latest === true, 'recipe');
}
// N1 ③ 下游单拿上游输出：[{ job, files }]，files 是相对 输出/<job>/ 的路径；最多 20 单、合计 200 个文件
function checkInputs(list) {
  arr(list, 'inputs'); need(list.length >= 1 && list.length <= 20, 'inputs');
  let total = 0;
  for (const it of list) {
    fields(it, ['job', 'files'], 'inputs'); id(it.job, 'inputs'); arr(it.files, 'inputs');
    total += it.files.length;
    for (const f of it.files) { str(f, 'inputs', 260); need(f && !/^[\\/]|[:\0]/.test(f) && !f.split(/[\\/]/).includes('..'), 'inputs'); }
  }
  need(total >= 1 && total <= 200, 'inputs');
}
// poll.cancel 原有的 id / attempt 不变，只有中途交棒携带原因。
function checkStop(x) {
  assignment(x);
  if (x.reason !== undefined) one(x.reason, 'reason', ['handoff']);
  return x;
}
/** @param {Result} x @param {number} [totalMs] */
function checkResult(x, totalMs) {
  checkErrors(x);
  dropMessageTraces(x, false);
  message(x); assignment(x); one(x.status, 'status', ['ok','failed','cancelled']); str(x.answer, 'answer'); num(x.rounds, 'rounds');
  if (x.handoff !== undefined) { bool(x.handoff, 'handoff'); need(!x.handoff || x.status === 'cancelled', 'handoff'); }
  arr(x.verifies, 'verifies'); arr(x.files, 'files');
  if (x.execMs !== undefined) num(x.execMs, 'execMs', 0, totalMs);
  if (x.ranAt !== undefined) num(x.ranAt, 'ranAt');
  if (x.base !== undefined) need(typeof x.base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x.base), 'base');
  if (x.runUsage !== undefined) runUsage(x.runUsage);
  if (x.gatewayUsageAttempt !== undefined) num(x.gatewayUsageAttempt, 'gatewayUsageAttempt', 1, x.attempt);
  if (x.runSlot !== undefined) need(safeSlot(x.runSlot), 'runSlot');
  if (x.failure !== undefined) {
    fields(x.failure, ['kind','until','deactivated','summary'], 'failure');
    one(x.failure.kind, 'kind', ['budget','infra','codex_quota','agy_quota','pay','free_limit','auth','executor']);
    if (x.failure.until !== undefined) num(x.failure.until, 'until');
    if (x.failure.deactivated !== undefined) bool(x.failure.deactivated, 'deactivated');
    if (x.failure.summary !== undefined) str(x.failure.summary, 'summary', 200);
  }
  if (x.gateway !== undefined) usage(x.gateway);
  // 混合存底（N1 ②）：这一单在 输出/<单号>/ 里的产出，和跑完核对发现被动过的原片
  if (x.outputs !== undefined) {
    arr(x.outputs, 'outputs', 200);
    for (const o of x.outputs) { fields(o, ['path', 'size'], 'outputs'); str(o.path, 'outputs.path', 1024); need(o.path && !/^[\\/]|[:\0]/.test(o.path) && !o.path.split('/').includes('..'), 'outputs.path'); num(o.size, 'outputs.size'); }
  }
  if (x.recipe !== undefined) { // N2 ① 模板单：直接做成了（notes 是给人看的说明）还是交给了 AI
    fields(x.recipe, ['id', 'notes', 'handoff', 'issues', 'joined', 'takes', 'takeNames', 'needsLogin'], 'recipe'); one(x.recipe.id, 'recipe', RECIPE_IDS);
    if (x.recipe.notes !== undefined) { arr(x.recipe.notes, 'recipe', 10); x.recipe.notes.forEach(n => str(n, 'recipe', 300)); }
    if (x.recipe.handoff !== undefined) bool(x.recipe.handoff, 'recipe');
    if (x.recipe.needsLogin !== undefined) {
      bool(x.recipe.needsLogin, 'recipe');
      need(!x.recipe.needsLogin || x.status === 'failed' && !x.recipe.handoff, 'recipe');
    }
    if (x.recipe.takes !== undefined) {
      need(x.recipe.id === 'concat', 'recipe');
      arr(x.recipe.takes, 'recipe', 200); x.recipe.takes.forEach(takeFile);
    }
    if (x.recipe.takeNames !== undefined) {
      arr(x.recipe.takeNames, 'recipe', 200);
      need(x.recipe.takeNames.length === x.recipe.takes?.length, 'recipe');
      for (const name of x.recipe.takeNames) { takeFile(name); need(!name.includes('/'), 'recipe'); }
    }
    if (x.recipe.joined !== undefined) { need(x.recipe.id === 'concat', 'recipe'); num(x.recipe.joined, 'recipe', 0, 200); }
    if (x.recipe.issues !== undefined) {
      need(x.recipe.id === 'concat', 'recipe');
      arr(x.recipe.issues, 'recipe', 220); // 最多 200 个文件和 20 个根本没有成品的上游
      for (const i of x.recipe.issues) {
        fields(i, ['job', 'file', 'reason'], 'recipe');
        if (i.job !== '') id(i.job, 'recipe'); // 手选的文件没有上游单号
        if (i.file !== '') relFile(i.file); // 失败的上游没有文件名
        str(i.reason, 'recipe', 300);
        need((i.job || i.file) && i.reason.trim() && !/[\r\n\0]/.test(i.reason), 'recipe');
      }
    }
  }
  if (x.mediaChanged !== undefined) { arr(x.mediaChanged, 'mediaChanged', 20); x.mediaChanged.forEach(p => str(p, 'mediaChanged', 1024)); }
  if (x.verifyBase !== undefined) {
    const b = x.verifyBase;
    obj(b, 'verifyBase'); num(b.code, 'code', -2147483648); num(b.at, 'at'); bool(b.parsed, 'parsed');
    arr(b.fails, 'fails'); b.fails.forEach(s => str(s, 'fails'));
  }
  if (x.verifyBaseMs !== undefined) num(x.verifyBaseMs, 'verifyBaseMs');
  if (x.verifyBaseSkipped !== undefined) bool(x.verifyBaseSkipped, 'verifyBaseSkipped');
  for (const r of x.verifies) {
    obj(r, 'verifies'); num(r.code, 'code', -2147483648); str(r.out, 'out', 6000); num(r.at, 'at');
    if (r.base !== undefined) { obj(r.base, 'base'); num(r.base.code, 'code', -2147483648); num(r.base.n, 'n'); }
    if (r.newFails !== undefined) { arr(r.newFails, 'newFails', 25); r.newFails.forEach(s => str(s, 'newFails')); }
    if (r.sandboxSkipped !== undefined) num(r.sandboxSkipped, 'sandboxSkipped');
    if (r.stillFail !== undefined) num(r.stillFail, 'stillFail');
    if (r.fallback !== undefined) bool(r.fallback, 'fallback');
  }
  if (x.redResults !== undefined) {
    arr(x.redResults, 'redResults');
    for (const r of x.redResults) {
      obj(r, 'redResults'); str(r.cmd, 'cmd', 500); str(r.rule, 'rule');
      if (r.code !== null) num(r.code, 'code', -2147483648);
      str(r.out, 'out', 3000);
      if (r.sandboxSkipped !== undefined) num(r.sandboxSkipped, 'sandboxSkipped');
    }
  }
  if (x.redChecks !== undefined) { arr(x.redChecks, 'redChecks'); x.redChecks.forEach(s => str(s, 'redChecks')); }
  // 节点按本机真实路径认出的敏感位置（审计 A1-17(2a)），只能是本单改到的文件
  if (x.places !== undefined) {
    arr(x.places, 'places', 200);
    for (const h of x.places) {
      fields(h, ['path', 'kind'], 'places'); str(h.path, 'places', 4096); one(h.kind, 'places', ['conf', 'ssh', 'browser']);
      need(x.files.some(f => f.path === h.path || f.from === h.path), 'places');
    }
  }
  for (const f of x.files) {
    obj(f, 'files'); one(f.st, 'st', ['A','C','D','M','R','T','U','X','B']); str(f.path, 'path'); need(f.path.length, 'path');
    if (f.mode !== undefined) need(f.mode === '120000', 'mode');
    if (f.from !== undefined) str(f.from, 'from'); num(f.add, 'add'); num(f.del, 'del'); bool(f.bin, 'bin');
  }
  if (x.files.length || x.patch !== undefined || x.sha256 !== undefined) patch(x);
  if (x.files.length) need(x.patch?.length, 'patch');
  if (x.patch) need(x.files.length, 'files');
  if (x.patchSize !== undefined) {
    num(x.patchSize, 'patchSize');
    need(x.patchSize === Buffer.byteLength(x.patch || '', 'base64'), 'patchSize');
  }
  if (x.sid !== undefined) str(x.sid, 'sid');
  if (x.carryFailed !== undefined) bool(x.carryFailed, 'carryFailed');
  if (x.tok !== undefined) tokens(x.tok);
  if (x.tok1 !== undefined) tokens(x.tok1, 'tok1');
  if (x.hasTests !== undefined) bool(x.hasTests, 'hasTests');
  if (x.checkpoints !== undefined) {
    arr(x.checkpoints, 'checkpoints', 5);
    let previous = 0;
    for (const cp of x.checkpoints) {
      fields(cp, ['n','at','files','deltaFiles','deltaDropped','add','del','verify','redChecks','sha256','deltaSha256','size','final','dropped','styleHits','patch','delta','answer','verifyOut'], 'checkpoints');
      num(cp.n, 'checkpoints', previous + 1, x.rounds); previous = cp.n; num(cp.at, 'checkpoints');
      arr(cp.files, 'checkpoints');
      if (cp.deltaFiles !== undefined) arr(cp.deltaFiles, 'deltaFiles');
      if (cp.deltaDropped !== undefined) { str(cp.deltaDropped, 'deltaDropped', 100); need(cp.delta === undefined, 'deltaDropped'); }
      for (const f of [...cp.files, ...(cp.deltaFiles || [])]) {
        fields(f, ['st','path','from','mode','add','del','bin'], 'checkpoints');
        if (f.mode !== undefined) need(f.mode === '120000', 'mode');
        one(f.st, 'st', ['A','C','D','M','R','T','U','X','B']); str(f.path, 'path'); need(f.path.length, 'path');
        if (f.from !== undefined) str(f.from, 'from'); num(f.add, 'add'); num(f.del, 'del'); bool(f.bin, 'bin');
      }
      num(cp.add, 'checkpoints'); num(cp.del, 'checkpoints');
      if (cp.verify !== null) {
        fields(cp.verify, ['code','timedOut'], 'checkpoints');
        num(cp.verify.code, 'checkpoints', -2147483648);
        if (cp.verify.timedOut !== undefined) bool(cp.verify.timedOut, 'checkpoints');
      }
      if (cp.redChecks !== undefined) { arr(cp.redChecks, 'checkpoints'); cp.redChecks.forEach(s => str(s, 'checkpoints')); }
      for (const k of ['sha256','deltaSha256']) if (cp[k] !== undefined) need(typeof cp[k] === 'string' && /^[a-f0-9]{64}$/.test(cp[k]), k);
      if (cp.size !== undefined) num(cp.size, 'checkpoints');
      if (cp.final !== undefined) { bool(cp.final, 'checkpoints'); if (cp.final) need(cp.patch === undefined && cp.n === x.rounds, 'checkpoints'); }
      if (cp.dropped !== undefined) { str(cp.dropped, 'checkpoints', 100); need(cp.patch === undefined && cp.delta === undefined, 'checkpoints'); }
      if (cp.styleHits !== undefined) { arr(cp.styleHits, 'checkpoints', 20); cp.styleHits.forEach(s => str(s, 'checkpoints', 400)); }
      for (const k of ['patch','delta']) if (cp[k] !== undefined) {
        str(cp[k], k);
        need(Buffer.from(cp[k], 'base64').toString('base64') === cp[k], k);
      }
      if (cp.answer !== undefined) str(cp.answer, 'checkpoints', 1500);
      if (cp.verifyOut !== undefined) { str(cp.verifyOut, 'checkpoints'); need(cp.verifyOut.split('\n', 21).length <= 20, 'verifyOut'); }
    }
  }
  return x;
}
/** @param {ApplySpec} x */
function checkApplySpec(x) {
  message(x); assignment(x); patch(x); str(x.commitMsg, 'commitMsg');
  if (x.base !== undefined) str(x.base, 'base');
  if (x.project !== undefined) id(x.project, 'project');
  return x;
}
function checkRevertSpec(x) {
  assignment({ id: x.job, attempt: x.attempt }); id(x.project, 'project');
  need(typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256), 'sha256');
  need(typeof x.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x.commit), 'commit');
  str(x.msg, 'msg');
  // ②：只撤其中几个文件（新节点 jobRevertFile 才收到）
  if (x.files !== undefined) {
    arr(x.files, 'files', 500);
    for (const p of x.files) { str(p, 'files', 1024); need(p.length > 0 && !/^[\\/]|[:\0]/.test(p) && !p.split(/[\\/]/).includes('..'), 'files'); }
  }
}
function checkCatalogInventory(body) {
  fields(body, ['v', 'items'], 'tools-inventory');
  need(body.v === V, 'v');
  arr(body.items, 'items', 500);
  for (const row of body.items) {
    fields(row, ['id', 'pin'], 'installed');
    str(row.id, 'id', 120);
    need(/^(?:own:)?[A-Za-z0-9._-]+$/.test(row.id), 'id');
    str(row.pin, 'pin', 80);
    need(/^(?:\d+\.\d+\.\d+|[0-9a-f]{40})$/.test(row.pin), 'pin');
  }
  return require('./tools-policy.js').limitInventory(body.items);
}
function checkCatalogNominate(body) {
  fields(body, ['v', 'url', 'note', 'toPublic'], 'tools-nominate');
  need(body.v === V, 'v');
  const { params } = require('./tools-policy.js');
  str(body.url, 'url', params.nominationUrlChars * 4);
  need(Array.from(body.url).length <= params.nominationUrlChars, 'url');
  if (body.note !== undefined) {
    str(body.note, 'note', params.nominationNoteChars * 4);
    need(Array.from(body.note).length <= params.nominationNoteChars, 'note');
  }
  if (body.toPublic !== undefined) bool(body.toPublic, 'toPublic');
  return { url: body.url, note: body.note ?? '', toPublic: body.toPublic === true };
}
function checkCatalogReport(body) {
  fields(body, ['v', 'id', 'kind', 'note'], 'tools-report');
  need(body.v === V, 'v');
  const { params } = require('./tools-policy.js');
  str(body.id, 'id', 120);
  need(/^(?:own:)?[A-Za-z0-9._-]+$/.test(body.id), 'id');
  one(body.kind, 'kind', ['malicious', 'broken', 'other']);
  str(body.note, 'note', params.reportNoteChars * 4);
  need(Array.from(body.note).length <= params.reportNoteChars, 'note');
  return { id: body.id, kind: body.kind, note: body.note };
}

function checkFileList(x, kind = 'files', limit = 200) {
  const { isPrivatePath, normalizeRelPath } = require('./actions.js');
  const { privateOutput } = require('./flow-private-output.js');
  if (kind === 'facts') {
    obj(x.facts, 'facts');
    const f = x.facts;
    // 只认约定的键：节点多塞的字段不往下传（下游会把 scripts / engines 整个拼进提示词）
    fields(f, ['topLevel', 'pkg', 'readme', 'existingDocs', 'exists', 'languages', 'verifySuggest', 'git'], 'facts');
    need(Buffer.byteLength(JSON.stringify(f)) <= 128 * 1024, 'facts');
    need(!privateOutput(JSON.stringify(f)), 'facts');
    arr(f.topLevel, 'facts.topLevel', 80);
    for (const name of f.topLevel) {
      str(name, 'facts.topLevel', 260);
      need(name.length > 0 && !isPrivatePath(name.replace(/\/$/, '')), 'facts.topLevel');
    }
    if (f.pkg !== null && f.pkg !== undefined) {
      fields(f.pkg, ['name', 'description', 'scripts', 'engines', 'dependencies', 'devDependencies'], 'facts.pkg');
      if (f.pkg.name !== undefined) str(f.pkg.name, 'facts.pkg.name', 100);
      if (f.pkg.description !== undefined) str(f.pkg.description, 'facts.pkg.description', 300);
      if (f.pkg.scripts !== undefined) {
        obj(f.pkg.scripts, 'facts.pkg.scripts');
        need(Object.keys(f.pkg.scripts).length <= 30, 'facts.pkg.scripts');
        for (const [k, v] of Object.entries(f.pkg.scripts)) { need(k.length <= 60, 'facts.pkg.scripts'); str(v, 'facts.pkg.scripts', 200); }
      }
      if (f.pkg.engines !== undefined) {
        obj(f.pkg.engines, 'facts.pkg.engines');
        need(Object.keys(f.pkg.engines).length <= 10, 'facts.pkg.engines');
        for (const [k, v] of Object.entries(f.pkg.engines)) { need(k.length <= 40, 'facts.pkg.engines'); str(v, 'facts.pkg.engines', 60); }
      }
      for (const dk of ['dependencies', 'devDependencies']) {
        if (f.pkg[dk] !== undefined) {
          arr(f.pkg[dk], 'facts.pkg.' + dk, 60);
          for (const d of f.pkg[dk]) str(d, 'facts.pkg.' + dk, 120);
        }
      }
    }
    str(f.readme, 'facts.readme', 8000);
    arr(f.existingDocs, 'facts.existingDocs', 10);
    for (const d of f.existingDocs) {
      fields(d, ['file', 'lines'], 'facts.existingDocs');
      one(d.file, 'facts.existingDocs.file', ['AGENTS.md', 'CLAUDE.md', '.cursorrules']);
      num(d.lines, 'facts.existingDocs.lines');
    }
    bool(f.exists, 'facts.exists');
    arr(f.languages, 'facts.languages', 20);
    for (const l of f.languages) {
      fields(l, ['lang', 'ext', 'count'], 'facts.languages');
      str(l.lang, 'facts.languages.lang', 40);
      str(l.ext, 'facts.languages.ext', 20);
      num(l.count, 'facts.languages.count', 1);
    }
    arr(f.verifySuggest, 'facts.verifySuggest', 4);
    for (const item of f.verifySuggest) {
      fields(item, ['cmd', 'why'], 'facts.verifySuggest');
      str(item.cmd, 'facts.verifySuggest.cmd', 200);
      need(item.cmd.trim().length > 0, 'facts.verifySuggest.cmd');
      str(item.why, 'facts.verifySuggest.why', 120);
    }
    if (f.git !== undefined) {
      fields(f.git, ['isRepo', 'dirty', 'githubRepo', 'hasOrigin'], 'facts.git');
      bool(f.git.isRepo, 'facts.git.isRepo');
      bool(f.git.dirty, 'facts.git.dirty');
      str(f.git.githubRepo, 'facts.git.githubRepo', 150);
      bool(f.git.hasOrigin, 'facts.git.hasOrigin');
    }
    return { facts: f };
  }
  if (kind === 'tools-quarantine') {
    fields(x.result,['count'],'result');
    num(x.result.count,'count',0,500);
    return {result:{count:x.result.count}};
  }
  if (kind === 'tools-scan') {
    obj(x.tools, 'tools');
    const t = x.tools;
    fields(t, ['items', 'off', 'accounts', 'errors','quarantines'], 'tools');
    if (t.quarantines !== undefined) {
      arr(t.quarantines,'quarantines',500);
      for (const row of t.quarantines) {
        fields(row,['id','key','name','kind','pin','at','advisory','tool'],'quarantine');
        for (const [k,n] of Object.entries({id:120,key:300,name:120,pin:80,advisory:80})) str(row[k],k,n);
        // 公告号只会是 MAL-2026-17 / GHSA-xxxx-… 这类编号；控制台会把它显示出来，别让节点塞标签进来
        if (row.advisory !== undefined) need(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(row.advisory),'advisory');
        num(row.at,'at'); one(row.kind,'kind',['skill','mcp']); need(Boolean(capsOf(row.tool).tools),'tool');
      }
    }
    const serialized = JSON.stringify(t);
    need(Buffer.byteLength(serialized) <= 256 * 1024, 'tools');
    need(!privateOutput(serialized), 'tools');
    arr(t.items, 'tools.items', 500);
    // off：回环替你停用、挪进备份区的条目（扫描时的公开字段），和 items 同一套校验
    if (t.off !== undefined) arr(t.off, 'tools.off', 500);
    for (const it of [...t.items, ...(t.off || [])]) {
      fields(it, ['key', 'kind', 'name', 'dirName', 'transport', 'command', 'args', 'url', 'envKeys', 'envCount', 'source', 'pin', 'commit', 'repo', 'subdir', 'origin', 'trust', 'claudeOnly', 'hash', 'disabled'], 'tools.items');
      str(it.key, 'tools.items.key', 300);
      one(it.kind, 'tools.items.kind', ['mcp', 'skill', 'plugin']);
      str(it.name, 'tools.items.name', 120);
      if (it.dirName !== undefined) str(it.dirName, 'tools.items.dirName', 120);
      if (it.transport !== null) one(it.transport, 'tools.items.transport', ['stdio', 'http']);
      str(it.command, 'tools.items.command', 300);
      arr(it.args, 'tools.items.args', 64);
      for (const a of it.args) str(a, 'tools.items.args', 300);
      str(it.url, 'tools.items.url', 500);
      arr(it.envKeys, 'tools.items.envKeys', 64);
      for (const ek of it.envKeys) str(ek, 'tools.items.envKeys', 120);
      num(it.envCount, 'tools.items.envCount', 0, 64);
      fields(it.source, ['tool', 'scope', 'file', 'slot', 'project', 'readonly'], 'tools.items.source');
      need(Boolean(capsOf(it.source.tool).tools), 'tools.items.source.tool');
      one(it.source.scope, 'tools.items.source.scope', ['user', 'project']);
      str(it.source.file, 'tools.items.source.file', 500);
      if (it.source.slot !== undefined) need(safeSlot(it.source.slot), 'tools.items.source.slot');
      if (it.source.project !== undefined) str(it.source.project, 'tools.items.source.project', 500);
      if (it.source.readonly !== undefined) bool(it.source.readonly, 'tools.items.source.readonly');
      str(it.pin, 'tools.items.pin', 80);
      if (it.commit !== undefined) str(it.commit, 'tools.items.commit', 64);
      if (it.repo !== undefined) str(it.repo, 'tools.items.repo', 160);
      if (it.subdir !== undefined) str(it.subdir, 'tools.items.subdir', 300);
      one(it.origin, 'tools.items.origin', ['vpsc', 'manual']);
      if (it.trust !== undefined) one(it.trust, 'tools.items.trust', ['official', 'registry', 'community', 'local']);
      if (it.claudeOnly !== undefined) bool(it.claudeOnly, 'tools.items.claudeOnly');
      if (it.hash !== undefined) str(it.hash, 'tools.items.hash', 80);
      if (it.disabled !== undefined) bool(it.disabled, 'tools.items.disabled');
    }
    obj(t.accounts, 'tools.accounts');
    for (const [toolId, slots] of Object.entries(t.accounts)) {
      need(Boolean(capsOf(toolId).tools), 'tools.accounts');
      arr(slots, 'tools.accounts', 64);
      for (const s of slots) need(safeSlot(s), 'tools.accounts');
    }
    obj(t.errors, 'tools.errors');
    for (const [toolId, msg] of Object.entries(t.errors)) {
      need(Boolean(capsOf(toolId).tools), 'tools.errors');
      str(msg, 'tools.errors', 400);
    }
    return { tools: t };
  }
  if (kind === 'tools-apply') {
    obj(x.result, 'result');
    const r = x.result;
    fields(r, ['ok', 'applied', 'skipped', 'conflicts', 'errors'], 'result');
    const serialized = JSON.stringify(r);
    need(Buffer.byteLength(serialized) <= 256 * 1024, 'result');
    need(!privateOutput(serialized), 'result');
    bool(r.ok, 'result.ok');
    for (const listKey of ['applied', 'skipped', 'conflicts', 'errors']) {
      arr(r[listKey], 'result.' + listKey, 64);
      for (const row of r[listKey]) {
        fields(row, ['tool', 'kind', 'name', 'slot', 'slots', 'status', 'code', 'why', 'error'], 'result.' + listKey);
        need(Boolean(capsOf(row.tool).tools), 'result.tool');
        if (row.kind !== undefined) one(row.kind, 'result.kind', ['mcp', 'skill']);
        if (row.name !== undefined) str(row.name, 'result.name', 120);
        if (row.slot !== undefined) need(safeSlot(row.slot), 'result.slot');
        if (row.slots !== undefined) { arr(row.slots, 'result.slots', 64); for (const s of row.slots) need(safeSlot(s), 'result.slots'); }
        if (row.status !== undefined) one(row.status, 'result.status', ['ok', 'na', 'conflict', 'error', 'login']);
        if (row.code !== undefined) num(row.code, 'result.code', 100, 599);
        if (row.why !== undefined) str(row.why, 'result.why', 300);
        if (row.error !== undefined) str(row.error, 'result.error', 300);
      }
    }
    return { result: r };
  }
  if (kind === 'tools-check' || kind === 'tools-probe') {
    obj(x.check, 'check');
    const c = x.check;
    fields(c, ['ok', 'status', 'tools', 'toolCount', 'why', 'error', 'httpStatus', 'timedOut', 'checkedAt'], 'check');
    const serialized = JSON.stringify(c);
    need(Buffer.byteLength(serialized) <= 64 * 1024, 'check');
    need(!privateOutput(serialized), 'check');
    bool(c.ok, 'check.ok');
    one(c.status, 'check.status', ['ok', 'login', 'error']);
    if (c.tools !== undefined) {
      arr(c.tools, 'check.tools', 500);
      for (const n of c.tools) str(n, 'check.tools', 120);
    }
    if (c.toolCount !== undefined) num(c.toolCount, 'check.toolCount', 0, 500);
    if (c.why !== undefined) str(c.why, 'check.why', 300);
    if (c.error !== undefined) str(c.error, 'check.error', 300);
    if (c.httpStatus !== undefined) num(c.httpStatus, 'check.httpStatus', 100, 599);
    if (c.timedOut !== undefined) bool(c.timedOut, 'check.timedOut');
    if (c.checkedAt !== undefined) num(c.checkedAt, 'check.checkedAt');
    return { check: c };
  }
  need(kind === 'files', 'kind');
  arr(x.files, 'files', Math.min(200, Math.max(1, limit)));
  for (const row of x.files) {
    fields(row, ['path', 'score'], 'files');
    str(row.path, 'files.path', 1024);
    need(normalizeRelPath(row.path) === row.path && !isPrivatePath(row.path), 'files.path');
    num(row.score, 'files.score', 0, 4);
  }
  num(x.total, 'total', x.files.length);
  bool(x.truncated, 'truncated');
  one(x.source, 'source', ['git', 'walk']);
  return { files: x.files.map(r => ({ path: r.path, score: r.score })), total: x.total, truncated: x.truncated, source: x.source };
}
function checkView(x, scope) {
  const { privateOutput } = require('./flow-private-output.js');
  fields(x, ['scope','patch','previewCut','sha256','fileList','commits',...(scope === 'work' ? ['untracked'] : [])], 'view');
  need(x.scope === scope && typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256), 'view');
  str(x.patch, 'patch', 300000); bool(x.previewCut, 'previewCut');
  arr(x.fileList, 'fileList'); arr(x.commits, 'commits', 30);
  for (const f of x.fileList) {
    fields(f, ['st','path','from','bin','add','del'], 'fileList');
    one(f.st, 'st', ['A','C','D','M','R','T','U','X','B']); str(f.path, 'path');
    if (f.from !== undefined) str(f.from, 'from');
    bool(f.bin, 'bin'); num(f.add, 'add'); num(f.del, 'del');
  }
  for (const c of x.commits) {
    fields(c, ['sha','subject','at','author'], 'commits');
    need(typeof c.sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(c.sha), 'sha');
    str(c.subject, 'subject'); str(c.author, 'author'); num(c.at, 'at');
  }
  if (scope === 'work') { arr(x.untracked, 'untracked', 200); for (const p of x.untracked) str(p, 'path'); }
  if (privateOutput(JSON.stringify(x))) throw Error('项目差异含私密字段');
  return x;
}
/** @param {Applied} x */
function checkApplied(x) {
  message(x); assignment(x); bool(x.ok, 'ok');
  if (x.conflict !== undefined) bool(x.conflict, 'conflict');
  if (x.commit !== undefined) need(typeof x.commit === 'string' && /^[a-f0-9]{7,64}$/.test(x.commit), 'commit');
  checkErrors(x);
  return x;
}
/** @param {string} verify @param {number} code @param {string} out */
function fixPrompt(verify, code, out) {
  return `验收命令 \`${verify}\` 没通过（退出码 ${code}），输出最后部分：\n\`\`\`\n${out.slice(-3000)}\n\`\`\`\n请修好，让它通过。`;
}
// 审批窗口和执行节点重建同一对象。传输元数据和补丁字节不属于批准内容。
function startFields(s) {
  const { id, project, subdir, mode, executor, model, effort, prompt, verify, retries } = s;
  const { runMs, verifyMs } = s.timeouts;
  // verifySource 只影响起点验收等多久。和旧节点一样签验收命令和原定时限。
  // taint 只在为 true 时进签名：普通单的签名哈希与升级前一致，外部单改动 taint 仍会签名不符
  return { id, project, subdir, mode, executor, model, effort, prompt, verify, retries, ...(s.accountSlot && { accountSlot: s.accountSlot }), ...(s.taint === true ? { taint: true } : {}),
    ...(s.board && { board: s.board }), ...(s.gateway && { gateway: s.gateway }), ...(s.lock?.length && { lock: s.lock }),
    ...(s.relayFor && { relayFor: s.relayFor }), ...(s.shotOf && { shotOf: s.shotOf }),
    ...(s.redVerify !== undefined ? { redVerify: s.redVerify } : {}), ...(s.redSha256 ? { redSha256: s.redSha256 } : {}),
    ...(s.impactSha256 ? { impactSha256: s.impactSha256 } : {}), ...(s.inputs?.length && { inputs: s.inputs }), ...(s.recipe && { recipe: s.recipe }), ...(s.retryPrompt && { retryPrompt: s.retryPrompt }), ...(s.budget && { budget: s.budget }), ...(s.switching && { switching: s.switching }),
    timeouts: { runMs, verifyMs, ...(s.timeouts.idleMs && { idleMs: s.timeouts.idleMs }) }, carry: s.carry ? { sha256: s.carry.sha256, ...(s.carry.reverse && { reverseSha256: s.carry.reverse.sha256 }) } : null };
}
function accountHome(owner, tool, slot) {
  need(capsOf(tool).accounts.multiSlot && typeof slot === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(slot), 'accountSlot');
  if (capsOf(tool).accounts.homeEnv === 'profile-dir') return slot === 'default' ? owner : require('path').join(owner, '.agy-homes', slot);
  return require('path').join(owner, '.' + tool + (slot === 'default' ? '' : '-' + slot));
}
function specHash(s) {
  return require('crypto').createHash('sha256').update(JSON.stringify(startFields(s))).digest('hex');
}

// 插话沿用已经开跑的副本和权限。批准窗口展示的执行条件必须与首轮一致。
function sameBoardRun(first, next, after) {
  if (!next.board || !first.board || next.carry || next.attempt !== first.attempt) return false;
  const { root, index, ...board } = next.board;
  if (!Number.isSafeInteger(index) || index <= after || root !== specHash(first)) return false;
  return specHash({ ...next, board, carry: first.carry, prompt: first.prompt }) === root;
}

// 完整来源表。true 表示这条通道本身可信，仍要检查拼入的文字与父单。
// 飞书只接收 cfg.owner 的 p2p/text。将来群聊、转发等必须登记为独立的外部来源。
const sources = {
  ticket: { master: true, page: true, feishu: true, github: false, signal: false, auto: false },
  comment: { console: true, mcp: true, feishu: true, wake: true, github: false, signal: false, client: false, executor: false },
  from: { page: true, claude: true, feishu: true, schedule: true, auto: false, client: false },
  entry: { desktop: true, mcp: true, feishu: true, schedule: true },
};
const knownClean = (table, value) => typeof value === 'string' && Object.hasOwn(table, value) && table[value] === true;
const name = value => typeof value === 'string' && /^[\w-]{1,40}$/.test(value) ? value : '未知';
function sandboxed(nodeDesc) {
  // 低权限账户标记只用于展示。外部单的 Windows 判定沿用第 12 批。
  // 拿不准就当没沙箱：还没报过平台（platform 为空）的远程节点不放行外部单。
  // 远程 Linux 节点要如实报了每单 bubblewrap 才算；没报、报不出（沙箱检测没过）或别的系统都不放行外部单。
  if (nodeDesc?.name === 'vps') return true;
  return nodeDesc?.platform === 'linux' && nodeDesc.sandboxed === 'bwrap';
}

function externalText(job, { parents = [], ticket, comments = [] } = {}) {
  const parent = parents.find(p => p?.taint);
  if (parent) return { why: '继承自 ' + parent.id };
  if (job.taint?.why) return { why: String(job.taint.why).slice(0, 200) };
  if (ticket) {
    const prefix = '看板单 ' + ticket.id;
    if (ticket.importRepo || !knownClean(sources.ticket, ticket.source)) {
      const origin = ticket.source === 'github' || ticket.importRepo ? 'GitHub Issue' + (ticket.issue?.number ? ' #' + ticket.issue.number : '') :
        ticket.source === 'signal' ? '云端信号 ' + name(ticket.signal?.source) : name(ticket.source);
      return { why: prefix + ' 来自 ' + origin };
    }
    for (const c of comments) {
      if (c.taint) return { why: prefix + ' 的评论带外部文字：' + c.taint.why };
      if (c.source === 'github' && c.trusted === true || c.source === 'executor' && c.taint === false) continue;
      if (!knownClean(sources.comment, c.source)) return { why: prefix + ' 的评论来自 ' + name(c.source) };
    }
  }
  if (job.issueRepo) return { why: '来自 GitHub Issue ' + job.issueRepo + ' #' + job.issueNumber };
  if (!knownClean(sources.from, job.from)) return { why: '派单来源 ' + name(job.from) };
  if (job.entry !== undefined && !knownClean(sources.entry, job.entry)) return { why: '派单入口 ' + name(job.entry) };
}

function dispatchError(taint, nodeDesc, edition = process.env.VPSC_EDITION) {
  if (!taint || sandboxed(nodeDesc)) return;
  if (edition === 'loop') {
    const why = '外部来源：' + taint.why + '。本机版只接你自己派的单';
    return Object.assign(Error(why), { boardReason: why });
  }
  const node = nodeDesc.name;
  return Object.assign(Error('外部来源的单不能派到没有沙箱的节点 ' + node + '：' + taint.why + '。请改派到 VPS'),
    { boardReason: '外部来源的单不能在 ' + node + ' 上跑，请改派到 VPS' });
}

const SNAP_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function checkCodeTurnSpec(x) {
  // 分叉会话跑在节点的独立副本里：只给副本编号，路径节点自己拼
  if (x.forkId !== undefined) need(typeof x.forkId === 'string' && /^cs[\w-]{8,80}$/.test(x.forkId), 'forkId');
  if (x.snap !== undefined) {
    fields(x.snap, ['base', 'prev', 'gate'], 'snap');
    if (x.snap.base !== undefined) bool(x.snap.base, 'snap.base');
    if (x.snap.gate !== undefined) bool(x.snap.gate, 'snap.gate');
    if (x.snap.prev !== undefined) need(typeof x.snap.prev === 'string' && SNAP_SHA.test(x.snap.prev), 'snap.prev');
  }
  fields(x, ['sessionId', 'turnN', 'seq', 'project', 'subdir', 'refProjects', 'executor', 'model', 'effort', 'slot', 'permMode', 'prompt', 'sid', 'expectResume', 'sessionAllows', 'todos', 'images', 'snap', 'forkId', 'windowProof'], 'codeTurn');
  // 图片只带引用，节点照 aid 走 /node/code-image 下载，sha256 核对
  if (x.images !== undefined) {
    arr(x.images, 'images', 1000);
    for (const im of x.images) {
      fields(im, ['aid', 'name', 'mime', 'size', 'sha256'], 'images');
      need(typeof im.aid === 'string' && /^im-[0-9a-f]{16}$/.test(im.aid), 'images.aid');
      str(im.name, 'images.name', 120);
      one(im.mime, 'images.mime', ['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
      num(im.size, 'images.size', 1); need(im.size <= 5 * 1024 * 1024, 'images.size');
      need(typeof im.sha256 === 'string' && /^[0-9a-f]{64}$/.test(im.sha256), 'images.sha256');
    }
  }
  codeSessionId(x.sessionId, 'sessionId');
  num(x.turnN, 'turnN', 1);
  num(x.seq, 'seq', 1);
  id(x.project, 'project');
  checkCodeSubdir(x.subdir || '');
  if (x.refProjects !== undefined) {
    arr(x.refProjects, 'refProjects', 16);
    for (const rp of x.refProjects) id(rp, 'refProjects');
  }
  one(x.executor, 'executor', CODE_EXECUTORS);
  if (x.model !== undefined) str(x.model, 'model', 100);
  if (x.effort !== undefined) str(x.effort, 'effort', 20);
  if (x.slot !== undefined) need(x.slot === '' || safeSlot(x.slot), 'slot');
  one(x.permMode, 'permMode', CODE_PERM_MODES);
  str(x.prompt, 'prompt', 100000);
  if (x.sid !== undefined) str(x.sid, 'sid', 200);
  if (x.expectResume !== undefined) bool(x.expectResume, 'expectResume');
  if (x.sessionAllows !== undefined) {
    arr(x.sessionAllows, 'sessionAllows', 128);
    for (const k of x.sessionAllows) str(k, 'sessionAllows', 120);
  }
  if (x.todos !== undefined) {
    arr(x.todos, 'todos', 200);
    for (const item of x.todos) {
      fields(item, ['id', 'subject', 'activeForm', 'status'], 'todos');
      str(item.id, 'todos.id', 80);
      str(item.subject, 'todos.subject', 300);
      str(item.activeForm, 'todos.activeForm', 300);
      str(item.status, 'todos.status', 40);
    }
  }
  return x;
}
function checkCodeContextPatch(patch, field = 'patch') {
  fields(patch, ['ctx', 'ctxMax', 'ctxUpdatedAt', 'ctxBreakdown', 'ctxBreakdownSource', 'ctxBreakdownReason', 'ctxByType', 'ctxMcpTools', 'fallbackUsed', 'fallbackMax'], field);
  if (patch.ctxMcpTools !== undefined && patch.ctxMcpTools !== null) {
    arr(patch.ctxMcpTools, field + '.ctxMcpTools', 300);
    for (const row of patch.ctxMcpTools) {
      fields(row, ['tool', 'server', 'tokens'], field + '.ctxMcpTools');
      need(row.tool !== undefined || row.server !== undefined, 'ctxMcpTools');
      if (row.tool !== undefined) str(row.tool, 'tool', 160);
      if (row.server !== undefined) str(row.server, 'server', 120);
      num(row.tokens, 'tokens');
    }
  }
  for (const k of ['ctx', 'ctxMax', 'ctxUpdatedAt', 'fallbackUsed', 'fallbackMax']) {
    if (patch[k] !== undefined && patch[k] !== null) num(patch[k], field + '.' + k);
  }
  if (patch.ctxBreakdown !== undefined && patch.ctxBreakdown !== null) {
    arr(patch.ctxBreakdown, field + '.ctxBreakdown', 32);
    for (const row of patch.ctxBreakdown) {
      fields(row, ['id', 'label', 'tokens', 'pct'], field + '.ctxBreakdown');
      str(row.id, 'id', 40); str(row.label, 'label', 80); num(row.tokens, 'tokens');
      if (row.pct !== undefined) need(Number.isFinite(row.pct) && row.pct >= 0 && row.pct <= 100, 'pct');
    }
  }
  if (patch.ctxBreakdownSource !== undefined && patch.ctxBreakdownSource !== null) {
    one(patch.ctxBreakdownSource, 'ctxBreakdownSource', ['cli-estimate']);
  }
  if (patch.ctxBreakdownReason !== undefined && patch.ctxBreakdownReason !== null) {
    str(patch.ctxBreakdownReason, 'ctxBreakdownReason', 200);
  }
  if (patch.ctxByType !== undefined && patch.ctxByType !== null) {
    fields(patch.ctxByType, ['input', 'cacheRead', 'cacheWrite', 'output', 'thinking'], field + '.ctxByType');
    for (const v of Object.values(patch.ctxByType)) num(v, 'ctxByType');
  }
  return patch;
}
function checkCodeEvents(x) {
  message(x);
  fields(x, ['v', 'kind', 'sessionId', 'turnN', 'seq', 'items'], 'codeEvents');
  need(x.kind === 'code', 'kind');
  codeSessionId(x.sessionId, 'sessionId');
  num(x.turnN, 'turnN', 1);
  num(x.seq, 'seq', 1);
  arr(x.items, 'items', 200);
  need(Buffer.byteLength(JSON.stringify(x)) <= 256 * 1024, 'items');
  const OPS = ['sid', 'model', 'init', 'activity', 'text', 'sys', 'step_start', 'step_end', 'todos', 'context', 'approval', 'approval_done', 'question', 'question_done', 'allow_session'];
  for (const i of x.items) {
    obj(i, 'items');
    num(i.evSeq, 'evSeq', 1);
    num(i.at, 'at');
    one(i.op, 'op', OPS);
    if (i.op === 'sid') str(i.sid, 'sid', 200);
    if (i.op === 'model') str(i.model, 'model', 100);
    if (i.op === 'init') {
      obj(i.init, 'init');
      if (i.init.tools !== undefined) { arr(i.init.tools, 'init.tools', 500); i.init.tools.forEach(t => str(t, 'init.tools', 120)); }
      if (i.init.mcpServers !== undefined) {
        arr(i.init.mcpServers, 'init.mcpServers', 100);
        for (const m of i.init.mcpServers) { fields(m, ['name', 'status', 'ok'], 'init.mcpServers'); str(m.name, 'name', 120); str(m.status, 'status', 60); bool(m.ok, 'ok'); }
      }
      if (i.init.skills !== undefined) {
        arr(i.init.skills, 'init.skills', 500);
        for (const sk of i.init.skills) { fields(sk, ['name', 'desc'], 'init.skills'); str(sk.name, 'name', 120); if (sk.desc !== undefined) str(sk.desc, 'desc', 200); }
      }
      if (i.init.commands !== undefined) {
        arr(i.init.commands, 'init.commands', 400);
        for (const c of i.init.commands) { fields(c, ['name', 'desc', 'src'], 'init.commands'); str(c.name, 'name', 120); if (c.desc !== undefined) str(c.desc, 'desc', 200); one(c.src, 'src', ['cli', 'skill', 'plugin', 'mcp', 'file']); }
      }
      if (i.init.termCommands !== undefined) { arr(i.init.termCommands, 'init.termCommands', 100); i.init.termCommands.forEach((t) => str(t, 'init.termCommands', 120)); }
      if (i.init.plugins !== undefined) { arr(i.init.plugins, 'init.plugins', 100); i.init.plugins.forEach((t) => str(t, 'init.plugins', 120)); }
    }
    if (i.op === 'activity') {
      str(i.state, 'state', 40); str(i.label, 'label', 80);
      if (i.detail !== undefined) str(i.detail, 'detail', 240);
    }
    if (i.op === 'text') {
      str(i.text, 'text', 100000);
      if (i.model !== undefined) str(i.model, 'model', 100);
    }
    if (i.op === 'sys') {
      str(i.text, 'text', 8000);
      if (i.err !== undefined) bool(i.err, 'err');
      if (i.gitWarning !== undefined) bool(i.gitWarning, 'gitWarning');
      if (i.contextLost !== undefined) bool(i.contextLost, 'contextLost');
    }
    if (i.op === 'step_start') {
      obj(i.step, 'step');
      if (i.step.id !== undefined) str(i.step.id, 'step.id', 120);
      if (i.step.parent !== undefined) str(i.step.parent, 'step.parent', 120);
      str(i.step.toolName, 'step.toolName', 120);
      if (i.step.title !== undefined) str(i.step.title, 'step.title', 200);
      if (i.step.file !== undefined) str(i.step.file, 'step.file', 400);
      if (i.step.command !== undefined) str(i.step.command, 'step.command', 400);
      if (i.step.input !== undefined) str(i.step.input, 'step.input', 1500);
      if (i.step.range !== undefined) { obj(i.step.range, 'step.range'); num(i.step.range.from, 'step.range.from', 1); if (i.step.range.to !== undefined) num(i.step.range.to, 'step.range.to', 1); }
      if (i.step.background !== undefined) bool(i.step.background, 'step.background');
    }
    if (i.op === 'step_end') {
      str(i.stepId, 'stepId', 120);
      one(i.status, 'status', ['done', 'error']);
      if (i.output !== undefined) str(i.output, 'output', 3200);
    }
    if (i.op === 'todos') {
      arr(i.todos, 'todos', 200);
      for (const td of i.todos) {
        fields(td, ['id', 'subject', 'activeForm', 'status'], 'todos');
        str(td.id, 'id', 80); str(td.subject, 'subject', 300); str(td.activeForm, 'activeForm', 300); str(td.status, 'status', 40);
      }
    }
    if (i.op === 'context') {
      checkCodeContextPatch(i.patch, 'context');
    }
    if (i.op === 'approval') {
      fields(i.approval, ['aid', 'turnN', 'tool', 'kind', 'title', 'detail', 'command', 'file', 'background', 'disableSandbox', 'unverified', 'phoneOnceOnly', 'options', 'createdAt'], 'approval');
      str(i.approval.aid, 'aid', 80); num(i.approval.turnN, 'turnN', 1);
      str(i.approval.tool, 'tool', 120); str(i.approval.kind, 'kind', 40);
      str(i.approval.title, 'title', 240); str(i.approval.detail, 'detail', 600);
      if (i.approval.command !== undefined) str(i.approval.command, 'command', APPROVAL_COMMAND_MAX);
      if (i.approval.file !== undefined) str(i.approval.file, 'file', 360);
      if (i.approval.background !== undefined) bool(i.approval.background, 'background');
      if (i.approval.disableSandbox !== undefined) bool(i.approval.disableSandbox, 'disableSandbox');
      if (i.approval.unverified !== undefined) bool(i.approval.unverified, 'unverified');
      if (i.approval.phoneOnceOnly !== undefined) bool(i.approval.phoneOnceOnly, 'phoneOnceOnly');
      arr(i.approval.options, 'options', 4);
      for (const opt of i.approval.options) one(opt, 'options', ['allow', 'allow_session', 'reject']);
      num(i.approval.createdAt, 'createdAt');
    }
    if (i.op === 'approval_done') str(i.aid, 'aid', 80);
    if (i.op === 'question') {
      fields(i.question, ['qid', 'turnN', 'questions', 'createdAt'], 'question');
      str(i.question.qid, 'qid', 80); num(i.question.turnN, 'turnN', 1); num(i.question.createdAt, 'createdAt');
      arr(i.question.questions, 'questions', 20);
      for (const q of i.question.questions) {
        fields(q, ['id', 'header', 'question', 'multiSelect', 'options'], 'question');
        str(q.id, 'id', 80); str(q.header, 'header', 100); str(q.question, 'question', 1200); bool(q.multiSelect, 'multiSelect');
        arr(q.options, 'options', 20);
        for (const o of q.options) { fields(o, ['label', 'description'], 'option'); str(o.label, 'label', 240); str(o.description, 'description', 360); }
      }
    }
    if (i.op === 'question_done') {
      str(i.qid, 'qid', 80);
      if (i.cancelled !== undefined) bool(i.cancelled, 'cancelled');
      if (i.answers !== undefined) obj(i.answers, 'answers');
    }
    if (i.op === 'allow_session') str(i.key, 'key', 120);
  }
  return x;
}
function checkCodeResult(x) {
  message(x);
  fields(x, ['v', 'kind', 'sessionId', 'turnN', 'seq', 'status', 'sid', 'model', 'contextLost', 'cost', 'tok', 'errText', 'changedFiles', 'context', 'snap', 'turnId'], 'codeResult');
  need(x.kind === 'code', 'kind');
  codeSessionId(x.sessionId, 'sessionId');
  num(x.turnN, 'turnN', 1);
  num(x.seq, 'seq', 1);
  one(x.status, 'status', ['completed', 'failed', 'stopped']);
  if (x.sid !== undefined) str(x.sid, 'sid', 200);
  if (x.model !== undefined) str(x.model, 'model', 100);
  if (x.contextLost !== undefined) bool(x.contextLost, 'contextLost');
  if (x.cost !== undefined) need(Number.isFinite(x.cost) && x.cost >= 0, 'cost');
  if (x.tok !== undefined && x.tok !== null) tokens(x.tok);
  if (x.errText !== undefined) str(x.errText, 'errText', 8000);
  if (x.changedFiles !== undefined) {
    arr(x.changedFiles, 'changedFiles', 2000);
    for (const f of x.changedFiles) {
      fields(f, ['st', 'path', 'from', 'add', 'del', 'bin'], 'changedFiles');
      one(f.st, 'st', ['A','C','D','M','R','T','U','X','B']); str(f.path, 'path', 1024); need(f.path.length > 0, 'path');
      if (f.from !== undefined) str(f.from, 'from', 1024);
      num(f.add, 'add'); num(f.del, 'del'); bool(f.bin, 'bin');
    }
  }
  if (x.context !== undefined && x.context !== null) checkCodeContextPatch(x.context, 'context');
  if (x.snap !== undefined) {
    fields(x.snap, ['isGit', 'base', 'start', 'end', 'noSnap', 'noSnapText', 'noHook'], 'snap');
    // 写闸门那一轮没拍成轮前快照（不能一键恢复）：原因编号 + 大白话；noHook = Claude 钩子没生效过
    if (x.snap.noSnap !== undefined) need(typeof x.snap.noSnap === 'string' && /^[a-z]{1,20}$/.test(x.snap.noSnap), 'snap.noSnap');
    if (x.snap.noSnapText !== undefined) str(x.snap.noSnapText, 'snap.noSnapText', 300);
    if (x.snap.noHook !== undefined) bool(x.snap.noHook, 'snap.noHook');
    bool(x.snap.isGit, 'snap.isGit');
    for (const k of ['base', 'start', 'end']) if (x.snap[k] !== undefined) need(typeof x.snap[k] === 'string' && SNAP_SHA.test(x.snap[k]), 'snap.' + k);
  }
  if (x.turnId !== undefined) need(typeof x.turnId === 'string' && /^[\w-]{1,200}$/.test(x.turnId), 'turnId');
  return x;
}
function checkCodeImageReq(x) {
  message(x);
  fields(x, ['v', 'sessionId', 'turnN', 'seq', 'aid'], 'codeImage');
  codeSessionId(x.sessionId, 'sessionId');
  num(x.turnN, 'turnN', 1);
  num(x.seq, 'seq', 1);
  need(typeof x.aid === 'string' && /^im-[0-9a-f]{16}$/.test(x.aid), 'aid');
}
function checkCodeContext(x) {
  message(x);
  fields(x, ['v', 'sessionId', 'turnN', 'seq', 'sid', 'patch'], 'codeContext');
  codeSessionId(x.sessionId, 'sessionId');
  num(x.turnN, 'turnN', 1);
  num(x.seq, 'seq', 1);
  str(x.sid, 'sid', 200);
  checkCodeContextPatch(x.patch, 'patch');
  return x;
}
function checkCodeReadResult(x) {
  message(x);
  fields(x, ['v', 'id', 'ok', 'status', 'error', 'data'], 'codeRead');
  str(x.id, 'id', 80);
  bool(x.ok, 'ok');
  if (x.status !== undefined) num(x.status, 'status', 100, 599);
  if (x.error !== undefined) str(x.error, 'error', 400);
  if (x.data !== undefined && x.data !== null) obj(x.data, 'data');
  return x;
}

module.exports = { checkErrors, shotFile, checkRecipe, checkCatalogInventory, checkCatalogNominate, checkCatalogReport, dropMessageTraces, devicePublic, checkTags, cliVersion, versionIssues, safeSlot, gatewayRoutes, usage, accountHome, externalText, sandboxed, dispatchError, startFields, specHash, sameBoardRun, V, ACCEPT, checkHello, checkPeakReport, checkPoll, checkEvents, checkSpec, checkResult, checkStop, checkApplySpec, checkRevertSpec, checkFileList, checkView, checkApplied, fixPrompt, subdir, checkCodeSubdir, checkCodeTurnSpec, checkCodeEvents, checkCodeResult, checkCodeContext, checkCodeImageReq, checkCodeReadResult, sanitizeCodeCaps, EVENT_TEXT_MAX, EVENT_BATCH, APPROVAL_COMMAND_MAX };
