'use strict';
// 十包 ⑩：变更日志 + 月度系统现状说明（不调模型）。验收标准见 docs/acceptance/ten-packages.md「⑩」。
//
// 变更日志：每合并 / 撤销 / 提交一单，往 ~/.config/vpsc/flow/changelog/<项目>.md 追加一行大白话（不写进用户仓库）。
//   来源只有一个：flow.js 的 audit()（自动合并、流程自动合并、批准并合并、撤销、提交都经过它），所以不会漏掉某条合并路径。
//   追加用 O_APPEND（一行一次写），两单同时合并不会互相覆盖；文件被删了，下次写之前或定时检查时从 audit.jsonl 重建。
// 现状说明：每月 1 号（北京时间）生成上个月的 changelog/现状-YYYY-MM.md；那天服务没开，起来后补；过了 3 号还没有，心跳报。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const bjt = require('./time.js');
const { writeText, writeJson, readJson } = require('./jsonfile.js');

// audit 里算「改了真目录」的动作
const MERGE = new Set(['自动合并', '流程自动合并', '批准并合并']);
const REVERT = '撤销已合并的改动', COMMIT = '提交到 git';
const WHO = { auto: '自动合并（没有风险项）', pipe: '流程自动合并', you: '你批准', claude: 'Claude 按你的话批准', client: '脚本批准' };
const EXEC_NAME = { codex: 'Codex', opencode: 'OpenCode', cursor: 'Cursor', grok: 'Grok', agy: '反重力' };

// 这条 audit 是不是真的改了目录（批准了但没合进去的不算）
function kindOf(r) {
  if (!r || r.kind !== 'job') return '';
  if (MERGE.has(r.act)) return r.act === '批准并合并' && !/已合并/.test(r.detail || '') ? '' : 'merge';
  if (r.act === REVERT) return 'revert';
  if (r.act === COMMIT && /提交 \w+/.test(r.detail || '')) return 'commit';
  return '';
}

// 项目 → 文件名：目录名 + 路径指纹（两个同名目录不串）
function fileName(cwd) {
  const base = path.basename(String(cwd || '')).replace(/[^\w.一-龥-]+/g, '_').slice(0, 40) || 'project';
  return `${base}-${crypto.createHash('sha1').update(String(cwd)).digest('hex').slice(0, 6)}.md`;
}
const header = (cwd) => `# ${path.basename(String(cwd))} 变更日志\n\n目录：${cwd}\n由 VPS 控制台工作流自动记（每合并 / 撤销 / 提交一单一行），不在仓库里。\n\n`;

// 一行大白话；j 是那张单（可能已经被清出 jobs.json，就只用 audit 里的）
function entryLine(r, j) {
  const k = kindOf(r); if (!k) return '';
  const when = `${bjt.ymd(r.t)} ${bjt.hhmm(r.t)}`;
  const title = String((j && j.title) || r.title || r.id).replace(/\s+/g, ' ').slice(0, 80);
  if (k === 'commit') return `  - ${when} 提交 ${(/提交 (\w+)/.exec(r.detail) || [])[1]}（${r.id}）\n`;
  if (k === 'revert') return `- ${when} 撤销「${title}」 · ${WHO[r.who] ? WHO[r.who].replace(/批准$|（.*$/, '') : r.who}${r.detail ? ' · ' + String(r.detail).slice(0, 80) : ''}（${r.id}）\n`;
  const parts = [`- ${when} 合并「${title}」`];
  if (j && j.executor) parts.push((EXEC_NAME[j.executor] || j.executor) + (j.model ? ' ' + j.model : ''));
  if (j && j.files && j.files.length) parts.push(`${j.files.length} 个文件`);
  parts.push(WHO[r.who] || r.who || '');
  if (j && j.batchOf) parts.push(`合批 ${j.batchOf.length} 单`);
  return parts.filter(Boolean).join(' · ') + `（${r.id}）${j ? '' : ' ·（从操作记录重建）'}\n`;
}

const monthKey = (t) => bjt.ymd(t).slice(0, 7);
function prevMonth(key) { const [y, m] = key.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; }
const inMonth = (t, key) => monthKey(t) === key;

// 月度现状说明正文（纯函数）。s：{ month, audits, jobs, scheds, executors, auth, ledger, beats, now }
function monthReport(s) {
  const L = [`# 系统现状说明 · ${s.month}`, '', `${bjt.ymd(s.now)} ${bjt.hhmm(s.now)} 生成，机器按记录统计，不调模型。`, ''];
  const byId = new Map((s.jobs || []).map((j) => [j.id, j]));
  const per = new Map();
  for (const r of s.audits || []) {
    if (!inMonth(r.t, s.month)) continue;
    const k = kindOf(r); if (!k || k === 'commit') continue;
    const cwd = r.cwd || (byId.get(r.id) || {}).cwd || '（不知道哪个项目：记录早于 11-28）';
    const x = per.get(cwd) || { merge: 0, revert: 0, auto: 0 };
    x[k]++; if (k === 'merge' && (r.who === 'auto' || r.who === 'pipe')) x.auto++;
    per.set(cwd, x);
  }
  L.push('## 各项目这个月合并了什么', '');
  if (!per.size) L.push('这个月没有合并。');
  else {
    L.push('| 项目 | 合并 | 其中自动合并 | 撤销 |', '|---|---|---|---|');
    for (const [cwd, x] of [...per].sort((a, b) => b[1].merge - a[1].merge)) L.push(`| ${cwd.replace(/^\/home\/[^/]+/, '~')} | ${x.merge} | ${x.auto} | ${x.revert} |`);
    L.push('', '每条明细在 ~/.config/vpsc/flow/changelog/ 下对应项目的文件里。');
  }
  L.push('', '## 开着的定时任务', '');
  const on = (s.scheds || []).filter((x) => x.on);
  L.push(...(on.length ? on.map((x) => `- 「${x.title}」${x.whenText ? ' · ' + x.whenText : ''}${x.fails ? ` · 连续失败 ${x.fails} 次` : ''}`) : ['没有。']));
  L.push('', '## 执行者和账号', '');
  for (const e of s.executors || []) L.push(`- ${e.name}：${!e.installed ? '没装' : e.authBad ? '登录有问题（控制台「需要你处理」里有）' : e.loggedIn ? '能用' : '没登录'}`);
  for (const a of s.auth || []) L.push(`  - ${EXEC_NAME[a.ex] || a.ex}${a.acc ? ' · ' + a.acc : ''}：${String(a.msg || '登录过期').slice(0, 80)}`);
  L.push('', '## 问题台账', '');
  if (!s.ledger) L.push('VPS 上没找到台账副本（docs/ledger/open.md）。在本机跑 `node tools/ledger.js status` 看。');
  else L.push(`未处置 ${s.ledger.n} 条（高 ${s.ledger.high}）· 台账副本导出于 ${s.ledger.at}，以 GitHub Issues 为准。`);
  L.push('', '## 机制心跳', '');
  L.push(...((s.beats || []).length ? s.beats.map((b) => `- ${b.name}：${b.why}`) : ['都正常。']));
  return L.join('\n') + '\n';
}

// 台账副本：VPS 上没有 gh，读仓库里导出的 open.md（「- #12 【高】…」一行一条）
function readLedger(files) {
  for (const f of files) {
    let t, st; try { t = fs.readFileSync(f, 'utf8'); st = fs.statSync(f); } catch { continue; }
    const items = t.split('\n').filter((l) => /^- #\d+ /.test(l));
    return { n: items.length, high: items.filter((l) => /【高】/.test(l)).length, at: `${bjt.ymd(st.mtimeMs)} ${bjt.hhmm(st.mtimeMs)}`, file: f };
  }
  return null;
}

module.exports = function changelog({ DIR, HOME = os.homedir(), ledgerFiles }) {
  const CL = path.join(DIR, 'changelog');
  const AUDIT = path.join(DIR, 'audit.jsonl');
  const STATE = path.join(CL, 'state.json');
  const fileOf = (cwd) => path.join(CL, fileName(cwd));
  const LEDGER = ledgerFiles || ['work/vps-sec', 'work/vps-console', 'vps-console-repo'].map((d) => path.join(HOME, d, 'docs/ledger/open.md'));

  function readAudits() {
    let t = ''; try { t = fs.readFileSync(AUDIT, 'utf8'); } catch { return []; }
    const out = [];
    for (const l of t.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* 写到一半的行 */ } }
    return out;
  }
  function mkdir() { fs.mkdirSync(CL, { recursive: true, mode: 0o700 }); }
  // 新文件先写表头：'wx' 只有一个能建成，同时来的两单不会写两遍表头
  function openFile(cwd) {
    const f = fileOf(cwd); mkdir();
    try { const fd = fs.openSync(f, 'wx', 0o600); fs.writeSync(fd, header(cwd)); fs.closeSync(fd); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    return f;
  }
  // 从操作记录重建一个项目的日志（文件被删了）。jobs 用来补 cwd（11-28 之前的记录没带）和标题、执行者
  function rebuild(cwd, jobs = []) {
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const lines = readAudits().filter((r) => kindOf(r) && (r.cwd || (byId.get(r.id) || {}).cwd) === cwd).map((r) => entryLine(r, byId.get(r.id)));
    mkdir();
    if (!writeText(fileOf(cwd), header(cwd) + lines.join(''))) throw new Error('变更日志没写进去（磁盘满或没权限）');
    return lines.length;
  }
  // audit() 每记一条就调一次（在写 audit.jsonl 之前，重建时不会把这条重复算进去）
  function onAudit(r, j, jobs) {
    if (!kindOf(r)) return false;
    const cwd = r.cwd || (j && j.cwd); if (!cwd) return false;
    if (!fs.existsSync(fileOf(cwd))) rebuild(cwd, jobs);
    fs.appendFileSync(openFile(cwd), entryLine(r, j), { mode: 0o600 });
    return true;
  }
  // 定时检查：哪个项目有合并记录但日志文件没了 → 重建
  function ensure(jobs = []) {
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const cwds = new Set(readAudits().filter(kindOf).map((r) => r.cwd || (byId.get(r.id) || {}).cwd).filter(Boolean));
    const done = [];
    for (const cwd of cwds) if (!fs.existsSync(fileOf(cwd))) { rebuild(cwd, jobs); done.push(cwd); }
    return done;
  }

  // 月度说明：哪个月该有、还没有（功能上线那个月之前的不补）
  function since(now) {
    const st = readJson(STATE, {});
    if (!st.since) { mkdir(); st.since = monthKey(now); writeJson(STATE, st); }
    return st.since;
  }
  const reportFile = (month) => path.join(CL, `现状-${month}.md`);
  function missing(now = Date.now()) {
    const want = prevMonth(monthKey(now));
    return want >= since(now) && !fs.existsSync(reportFile(want)) ? want : '';
  }
  // ctx()：{ jobs, scheds, executors, auth, beats }，生成时才取
  function monthly(ctx, now = Date.now()) {
    const month = missing(now); if (!month) return '';
    const c = ctx();
    const text = monthReport({ month, now, audits: readAudits(), ledger: readLedger(LEDGER), ...c });
    mkdir();
    if (!writeText(reportFile(month), text)) throw new Error('现状说明没写进去（磁盘满或没权限）');
    return reportFile(month);
  }
  return { onAudit, rebuild, ensure, monthly, missing, fileOf, reportFile, dir: CL };
};
Object.assign(module.exports, { kindOf, fileName, entryLine, monthReport, readLedger, prevMonth, monthKey });
