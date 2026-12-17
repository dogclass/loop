#!/usr/bin/env node
'use strict';
// ============================================================================
// vc —— 在本机命令行里直接用 VPS / 回环工作流
//
//   vc                      接入 VPS 上的 tmux 会话 main（没有就新建）
//   vc sh [会话名]           接入/新建指定 tmux 会话
//   vc cc [账号] [目录]       用指定账号在 VPS 上开 Claude（默认 default、~/work），会话名 cli-<账号>
//   vc acct                 列出 Claude 账号槽位
//   vc usage                各账号余量
//   vc run <命令...>         在 VPS 上执行一条命令并返回输出
//   vc ui                   打开图形界面
//
// 其余工作流动作命令全部从 GET /flow/actions 的 surfaces.vc 动态生成（见 vc help）。
// ============================================================================
const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 固定用 Windows 自带的 OpenSSH：它能用 Windows 的 ssh-agent（私钥加了口令也不用每次输）；
// 从 Git Bash 启动时 PATH 里排前面的是 Git 的 ssh，它读不到那个 agent
const SSH_BIN = (() => {
  const w = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'OpenSSH', 'ssh.exe');
  return process.platform === 'win32' && fs.existsSync(w) ? w : 'ssh';
})();

const ROOT = path.resolve(__dirname, '..');
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ENDS = new Set(['done', 'applied', 'awaiting', 'rejected', 'failed', 'cancelled', 'conflict']);
const KIND_LABEL = {
  panel: '查看与诊断',
  job: '任务与派单',
  draft: '起草与辅助',
  chat: '主控对话',
  nav: '页面跳转',
  ui: '界面操作',
};
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function loadConfig(root = ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')); }
  catch { return {}; /* 未配 config.json 时允许走本机回环或默认端口 */ }
}

function defaultLoopState() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const dataDir = process.env.VPSC_DATA || path.join(appData, require('../remote/features.js').loopBrand.data);
  return path.join(dataDir, 'state');
}

function defaultSshRunner(cfg) {
  const key = String(cfg.identityFile || '~/.ssh/id_ed25519').replace(/^~(?=[\\/]|$)/, os.homedir());
  const target = `${cfg.user || 'dev'}@${cfg.host || '127.0.0.1'}`;
  return function ssh(remoteCmd, { tty = false, capture = false } = {}) {
    const args = ['-F', 'none', '-i', key, '-p', String(cfg.port || 22),
      '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
      ...(tty ? ['-t'] : ['-T']), target, remoteCmd];
    const r = spawnSync(SSH_BIN, args, { stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8' });
    if (capture) {
      if (r.status !== 0 && !r.stdout) throw new Error('SSH 连接失败（退出码 ' + (r.status ?? 1) + '）');
      return r.stdout || '';
    }
    return { status: r.status ?? 1 };
  };
}

async function probeLocalConsole(deps = {}, cfg = {}) {
  const { readToken, existingInstance } = deps.callerAuth || require('../local/caller-auth.js');
  const fetchFn = deps.fetch || globalThis.fetch;
  const candidates = deps.consoles || [
    { edition: 'personal', port: Number(deps.personalPort || cfg.uiPort || 3900), stateDir: deps.personalState || path.join(deps.root || ROOT, '.state'), prefix: '/api/vps' },
    { edition: 'loop', port: Number(deps.loopPort || 3920), stateDir: deps.loopState || defaultLoopState(), prefix: '/api' },
  ];
  for (const c of candidates) {
    try {
      const token = readToken(c.stateDir);
      await existingInstance(c.port, c.edition, token);
      const base = `http://127.0.0.1:${c.port}${c.prefix}`;
      return {
        edition: c.edition,
        port: c.port,
        base,
        async request(method, subPath, body) {
          const res = await fetchFn(base + subPath, {
            method,
            headers: { 'x-vpsc-caller': token, ...(body ? { 'content-type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            redirect: 'error',
            signal: AbortSignal.timeout(30000),
          });
          const text = await res.text();
          let data = {};
          try { data = text ? JSON.parse(text) : {}; } catch { /* 非 JSON 响应 */ }
          return { status: res.status, data };
        },
      };
    } catch { /* 当前候选未启动或令牌不匹配，继续试下一个 */ }
  }
  return null;
}

function resolveFlagName(rawFlag, props) {
  if (Object.hasOwn(props, rawFlag)) return rawFlag;
  const snake = rawFlag.replace(/-/g, '_');
  if (Object.hasOwn(props, snake)) return snake;
  const camel = rawFlag.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  if (Object.hasOwn(props, camel)) return camel;
  return null;
}

function coerceValue(val, spec, label) {
  if (spec?.type === 'integer') {
    const n = Number(val);
    if (!Number.isSafeInteger(n)) throw Object.assign(new Error(`参数 ${label} 需要整数`), { exitCode: 2 });
    return n;
  }
  if (spec?.type === 'number') {
    const n = Number(val);
    if (!Number.isFinite(n)) throw Object.assign(new Error(`参数 ${label} 需要数字`), { exitCode: 2 });
    return n;
  }
  return String(val);
}

function parseActionArgs(action, rawArgs) {
  const props = action.args || {};
  const positionalKeys = Object.entries(props).filter(([, spec]) => spec?.type !== 'boolean').map(([k]) => k);
  const args = {};
  let json = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i];
    if (tok === '--json') { json = true; continue; }
    if (tok.startsWith('--') && tok.length > 2) {
      const eq = tok.indexOf('=');
      const rawName = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const key = resolveFlagName(rawName, props);
      if (!key) throw Object.assign(new Error(`未知参数 --${rawName}`), { exitCode: 2 });
      const spec = props[key];
      if (spec?.type === 'boolean') {
        if (eq >= 0) args[key] = tok.slice(eq + 1) !== 'false';
        else if (i + 1 < rawArgs.length && (rawArgs[i + 1] === 'true' || rawArgs[i + 1] === 'false')) args[key] = rawArgs[++i] === 'true';
        else args[key] = true;
      } else {
        const val = eq >= 0 ? tok.slice(eq + 1) : rawArgs[++i];
        if (val === undefined) throw Object.assign(new Error(`参数 --${rawName} 需要值`), { exitCode: 2 });
        args[key] = coerceValue(val, spec, '--' + rawName);
      }
      continue;
    }
    const nextKey = positionalKeys.find(k => !Object.hasOwn(args, k));
    if (!nextKey) throw Object.assign(new Error(`多余的参数：${tok}`), { exitCode: 2 });
    args[nextKey] = coerceValue(tok, props[nextKey], nextKey);
  }
  for (const [k, spec] of Object.entries(props)) {
    if (!spec?.required) continue;
    if (k === 'target' && (args.cwd || args.project)) continue;
    if (args[k] === undefined || args[k] === '') {
      const usageHint = `用法：vc ${action.surfaces.vc}${action.argHint ? ' ' + action.argHint : ''}`;
      throw Object.assign(new Error(`缺少参数 <${k}>（${usageHint}）`), { exitCode: 2 });
    }
  }
  return { args, json };
}

function extractWindowTarget(rawArgs, parsedArgs) {
  if (parsedArgs?.id) return parsedArgs.id;
  if (parsedArgs?.job) return parsedArgs.job;
  for (const tok of rawArgs) {
    if (tok !== '--json' && !tok.startsWith('--')) return tok;
  }
  return '';
}

function formatHelp(actions) {
  const lines = [
    'vc —— 在本机命令行里直接用 VPS / 回环工作流',
    '',
    '基础命令：',
    '  vc                      接入 VPS 上的 tmux 会话 main（没有就新建）',
    '  vc sh [会话名]           接入/新建指定 tmux 会话',
    '  vc cc [账号] [目录]       用指定账号在 VPS 上开 Claude',
    '  vc acct                 列出 Claude 账号槽位',
    '  vc usage                各账号余量',
    '  vc run <命令...>         在 VPS 上执行一条命令并返回输出',
    '  vc ui                   打开图形界面',
    '  vc help                 显示本帮助',
  ];
  const vcActions = (actions || []).filter(a => a.surfaces && a.surfaces.vc);
  const groups = new Map();
  for (const a of vcActions) {
    if (!groups.has(a.kind)) groups.set(a.kind, []);
    groups.get(a.kind).push(a);
  }
  for (const [kind, list] of groups) {
    lines.push('', (KIND_LABEL[kind] || kind) + '：');
    for (const a of list) {
      const spec = ('vc ' + a.surfaces.vc + (a.argHint ? ' ' + a.argHint : '')).padEnd(38);
      lines.push('  ' + spec + ' ' + a.title + (a.auth === 'window' ? '（仅窗口）' : ''));
    }
  }
  lines.push('', '通用选项：--json 原样输出 JSON');
  return lines.join('\n');
}

function formatHuman(action, data, args = {}) {
  if (!data || typeof data !== 'object') return String(data ?? '');
  if (action.id === 'status') {
    if (data.scope === 'job') {
      return `${data.id}「${data.title || ''}」状态：${data.status} · 节点：${data.node} · ${data.executor}${data.model ? '/' + data.model : ''} · 已用 ${data.elapsedSecs}s · 第 ${data.round} 轮`;
    }
    if (data.scope === 'chat') {
      return `对话 ${data.id} · 主控：${data.master}（${data.account}）· 上下文：${data.ctxPct}% · 花费：$${Number(data.cost || 0).toFixed(4)}`;
    }
    return `在跑 ${data.running} · 等批准 ${data.awaiting} · 排队 ${data.queued} · 在线节点 ${data.nodesOnline}/${data.nodesTotal} · 今日网关花费 ¥${Number(data.gatewayToday || 0).toFixed(2)}`;
  }
  if (action.id === 'cost') {
    if (data.scope === 'job') return `任务 ${data.id} 花费：${data.cost ?? '未知'}${data.tok ? ` · tokens in=${data.tok.in || 0} out=${data.tok.out || 0}` : ''}`;
    if (data.scope === 'chat') return `对话 ${data.id} 花费：$${Number(data.cost || 0).toFixed(4)}（${data.turns} 轮）`;
    return (data.weeks || []).map(w => w.text || JSON.stringify(w)).join('\n') || '暂无周用量记录';
  }
  if (action.id === 'project-files' || Array.isArray(data.files)) {
    const rows = (data.files || []).map(f => f.path);
    return (rows.length ? rows.join('\n') : '（没有匹配的文件）')
      + `\n共 ${data.total ?? rows.length} 个文件（来源：${data.source || 'unknown'}${data.truncated ? '，已达上限截断' : ''}）`;
  }
  if (action.id === 'jobs' || Array.isArray(data.jobs)) {
    const list = data.jobs || [];
    if (!list.length) return '没有任务';
    return list.map(j => `${j.id}  ${(j.status || '').padEnd(10)}  ${j.executor || ''}${j.model ? '/' + j.model : ''}  ${j.title || ''}`).join('\n');
  }
  if (action.id === 'job') {
    const lines = [`${data.id}「${data.title || ''}」· ${data.executor || ''}${data.model ? '/' + data.model : ''} · 状态：${data.status}`];
    if (data.fileList?.length) lines.push('改动文件：' + data.fileList.map(f => `${f.st} ${f.path}`).join('、'));
    if (data.verify) lines.push(`验收 \`${data.verify}\`：${data.verifyResult ? (data.verifyResult.code === 0 ? '通过' : '退出码 ' + data.verifyResult.code) : '未运行'}`);
    if (data.answer) lines.push('', args.full ? String(data.answer) : String(data.answer).slice(0, 1800));
    return lines.join('\n');
  }
  if (action.id === 'doctor' && Array.isArray(data.checks)) {
    return data.checks.map(c => `${c.ok ? '[OK]  ' : '[FAIL]'} [${c.area}] ${c.item}: ${c.detail}${!c.ok && c.fix ? '\n       修复：' + c.fix : ''}`).join('\n');
  }
  if (typeof data.draft === 'string') {
    return data.draft + (data.file ? `\n\n（草稿：${data.file}${data.exists ? '，仓库已存在同名文件未覆盖' : ''}）` : '');
  }
  if (typeof data.answer === 'string' && action.id === 'btw') {
    return data.answer + (data.model ? `\n（${data.model}）` : '');
  }
  if (data.empty === true) return data.message || '没有未提交的改动';
  if (data.nothing === true) return '没有失败的 CI 任务或新的 PR 评论';
  if (data.id && data.status) return `${data.id}  ${data.status}  ${data.executor || ''}  ${data.title || ''}`;
  return JSON.stringify(data, null, 2);
}

async function runUsage(local, ssh, out) {
  let accounts, usages = {};
  if (local) {
    const r = await local.request('GET', '/accounts');
    if (r.status >= 400) throw new Error(r.data?.error || 'HTTP ' + r.status);
    accounts = r.data.accounts;
    for (const a of accounts) usages[a.slot] = (await local.request('GET', `/usage?slot=${a.slot}`)).data;
  } else {
    const raw = ssh(`T=$(cat ~/.config/vpsc/token); A=$(curl -s -H "x-vpsc-token: $T" 127.0.0.1:7690/accounts); echo "$A";
      for s in $(echo "$A" | grep -o '"slot":"[^"]*"' | cut -d'"' -f4); do printf '@@%s ' "$s"; curl -s -H "x-vpsc-token: $T" "127.0.0.1:7690/usage?slot=$s"; echo; done`, { capture: true });
    const lines = raw.trim().split('\n');
    accounts = JSON.parse(lines[0]).accounts;
    for (const l of lines.slice(1)) { const m = l.match(/^@@(\S+) (.*)$/); if (m) usages[m[1]] = JSON.parse(m[2]); }
  }
  const LABEL = { session: '5 小时', weekly_all: '本周', weekly_opus: '本周 Opus', weekly_sonnet: '本周 Sonnet' };
  const bar = (p) => { const n = Math.round(Math.min(100, p) / 5); return '█'.repeat(n) + '░'.repeat(20 - n); };
  for (const a of accounts) {
    out.log(`\n${a.slot}  ${a.email || '(未登录)'}  ${a.subscription || ''}`);
    const u = usages[a.slot];
    if (!u || u.error) { out.log('  ' + (u ? u.error : '无数据')); continue; }
    for (const l of u.data.limits || []) {
      const reset = l.resets_at ? new Date(l.resets_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 重置' : '';
      out.log(`  ${(LABEL[l.kind] || l.kind).padEnd(8)} ${bar(l.percent)} ${String(Math.round(l.percent)).padStart(3)}%  ${reset}`);
    }
  }
}

async function waitJobDone(local, jobId, out, deps = {}) {
  const sleep = deps.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  let stopped = false;
  const onSigint = () => { stopped = true; };
  process.once('SIGINT', onSigint);
  let currentId = jobId;
  try {
    while (!stopped) {
      const r = await local.request('GET', '/flow/job?id=' + encodeURIComponent(currentId));
      if (r.status >= 400) throw new Error(r.data?.error || 'HTTP ' + r.status);
      const j = r.data;
      if (j.status === 'batched' && j.batchedInto) { currentId = j.batchedInto; continue; }
      if (j.cascadeNext && j.cascadeNext !== 'pending') { currentId = j.cascadeNext; continue; }
      if (ENDS.has(j.status) && !j.cascadeNext) return j;
      await sleep(deps.pollMs || 2000);
    }
    out.err(`已停止等待（任务 ${currentId} 仍在后台继续运行）`);
    return null;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

async function runVc(argv, deps = {}) {
  const cfg = deps.cfg || loadConfig(deps.root || ROOT);
  const ssh = deps.ssh || defaultSshRunner(cfg);
  const out = {
    log: deps.log || ((s) => console.log(s)),
    err: deps.err || ((s) => console.error(s)),
  };
  const [cmd = 'sh', ...rest] = argv;

  if (cmd === 'sh') {
    const name = rest[0] || 'main';
    if (!NAME_RE.test(name)) { out.err('会话名只能用字母、数字、- 和 _'); return 2; }
    const r = ssh(`tmux new-session -A -s ${name}`, { tty: true });
    return r?.status ?? 0;
  }
  if (cmd === 'cc') {
    const slot = rest[0] || 'default';
    if (!NAME_RE.test(slot)) { out.err('账号名只能用字母、数字、- 和 _'); return 2; }
    const dir = rest[1] || cfg.workDir || '~/work';
    const r = ssh(`~/vps-console/term.sh claude cli-${slot} ${slot} ${sq(dir)}`, { tty: true });
    return r?.status ?? 0;
  }
  if (cmd === 'acct') {
    const r = ssh('~/bin/cc -l');
    return r?.status ?? 0;
  }
  if (cmd === 'run') {
    if (!rest.length) { out.err('用法：vc run <命令...>'); return 2; }
    const r = ssh(rest.join(' '));
    return r?.status ?? 0;
  }
  if (cmd === 'ui') {
    const sp = deps.spawn || spawn;
    sp(process.execPath, [path.join(deps.root || ROOT, 'local', 'server.js'), '--open'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    out.log('已启动图形界面');
    return 0;
  }

  const local = await probeLocalConsole(deps, cfg);
  if (cmd === 'usage') {
    try { await runUsage(local, ssh, out); return 0; }
    catch (e) { out.err(e.message); return 1; }
  }

  let actions;
  if (local) {
    const r = await local.request('GET', '/flow/actions');
    if (r.status === 200 && Array.isArray(r.data?.actions)) actions = r.data.actions;
  }
  if (!actions) {
    actions = require('../remote/actions.js').list({ source: 'client' });
  }

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    out.log(formatHelp(actions));
    return 0;
  }

  const action = actions.find(a => a.surfaces && a.surfaces.vc === cmd);
  if (!action) {
    out.err(`未知命令 ${cmd}，用 vc help 看用法`);
    return 2;
  }

  // 只认窗口的动作：vc 不发请求、不走 ssh，直接提示并退出码 3
  if (action.auth === 'window') {
    let parsedForId = null;
    try { parsedForId = parseActionArgs(action, rest).args; } catch { /* 参数未齐也优先提示窗口限制 */ }
    const targetId = extractWindowTarget(rest, parsedForId);
    out.err('这一步只能在窗口里点' + (targetId ? '：' + targetId : ''));
    return 3;
  }

  let parsed;
  try { parsed = parseActionArgs(action, rest); }
  catch (e) { out.err(e.message); return e.exitCode || 2; }

  const { args, json: wantJson } = parsed;
  const jobId = args.job || args.id || '';
  const actBody = {
    action: action.id,
    args,
    ...(jobId && { job: jobId }),
    ...(args.chat && { chat: args.chat }),
    ...(args.node && { node: args.node }),
    ...(args.project && { project: args.project }),
    ...(args.cwd && { cwd: args.cwd }),
  };

  let status, data;
  if (local) {
    try { ({ status, data } = await local.request('POST', '/flow/act', actBody)); }
    catch (e) { out.err(e.message); return 1; }
  } else {
    const isReadonly = Boolean(action.readonly || action.kind === 'panel');
    if (!isReadonly) {
      out.err('先开控制台');
      return 1;
    }
    try {
      const payload = sq(JSON.stringify(actBody));
      const raw = ssh(`T=$(cat ~/.config/vpsc/token); curl -s -w '\\n%{http_code}' -H "x-vpsc-token: $T" -H "content-type: application/json" -d ${payload} http://127.0.0.1:7690/flow/act`, { capture: true });
      const idx = raw.trimEnd().lastIndexOf('\n');
      const bodyStr = idx >= 0 ? raw.slice(0, idx) : raw;
      status = idx >= 0 ? Number(raw.slice(idx + 1).trim()) || 500 : 200;
      data = bodyStr.trim() ? JSON.parse(bodyStr) : {};
    } catch (e) {
      out.err(e.message);
      return 1;
    }
  }

  if (status >= 400) {
    out.err(data?.error || data?.why || ('请求失败（HTTP ' + status + '）'));
    return 1;
  }

  if (args.wait && local && data?.id) {
    try {
      const finalJob = await waitJobDone(local, data.id, out, deps);
      if (finalJob) data = finalJob;
    } catch (e) {
      out.err(e.message);
      return 1;
    }
  }

  out.log(wantJson ? JSON.stringify(data) : formatHuman(action, data, args));
  return 0;
}

if (require.main === module) {
  runVc(process.argv.slice(2)).then(
    (code) => { if (code) process.exitCode = code; },
    (e) => { console.error(e.message); process.exitCode = 1; }
  );
}

module.exports = { runVc, parseActionArgs, formatHelp, probeLocalConsole };
