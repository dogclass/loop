#!/usr/bin/env node
'use strict';
// ============================================================================
// Claude Code 钩子（UserPromptSubmit）：用户每发一条消息，把「上次以来」工作流的新进展附给 Claude。
//   - 终端里的 claude 和工作台（CloudCLI）都读各账号的 settings.json，所以两边都生效
//   - 直接读 ~/.config/vpsc/flow/jobs.json（不走 HTTP，控制台服务没起也不卡）
//   - 游标按会话、账号、对话和项目隔离，新会话第一条只报在跑和等批准的
//   - 没有新进展就什么都不输出，不占 Claude 的上下文
//   - 这个 Claude 账号额度紧（≥70% 或照速度一小时内用完）时再附一行「你的额度」，数据来自 quota-watch.js 写的 quota-now.json
// 注册见 ops.js flowLink（和工作流 MCP 一起开关）。
// ============================================================================
const fs = require('fs');
const bjt = require('./time.js'); // 北京时间格式化（VPS 系统时区不一定是北京）
const os = require('os');
const path = require('path');

const DIR = path.join(os.homedir(), '.config', 'vpsc', 'flow');
const { summary } = require('./flow-ledger.js');
const { readJson, writeJson } = require('./jsonfile.js');
const SEEN = path.join(DIR, 'seen');
const LIVE = new Set(['queued', 'preparing', 'running', 'verifying', 'settling']);
const ST = { batched: '已合批', queued: '排队中', preparing: '准备中', running: '在干活', verifying: '跑验收', settling: '结算中', applied: '已应用到真目录', awaiting: '等用户批准', done: '完成（只读 / 没改文件）', failed: '失败', rejected: '用户拒绝了', cancelled: '已取消', conflict: '补丁合不进去' };
const FROM = { claude: '', page: '控制台派的', schedule: '定时' };
const QUOTA_NOW = path.join(os.homedir(), '.config', 'vpsc', 'quota-now.json');

// 当前这个 Claude 用的是哪个账号：CLAUDE_CONFIG_DIR=~/.claude-<名字>，没设就是默认账号
function mySlot() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (!dir) return 'default';
  // 与 agent.slotPaths 一致。仅凭末段同名无法判断账号，陌生目录也不回退到默认号。
  if (!path.isAbsolute(dir) || path.dirname(path.resolve(dir)) !== path.resolve(os.homedir())) return '';
  const name = path.basename(dir);
  if (name === '.claude') return 'default';
  const slot = /^\.claude-([\w-]{1,40})$/.exec(name)?.[1];
  return slot && !['default', 'test', 'tmp', 'code-ui'].includes(slot) ? slot : '';
}
// 交接本没有项目和账号归属。只提醒有交接，由用户决定是否主动查看。
function handoffLine(now) {
  const notes = readJson(path.join(DIR, 'handoff.json'), []);
  return Array.isArray(notes) && notes.some(n => n?.t > now - 48 * 3600e3) ? '【交接】有近期全局留言，仅在用户要求时查看。' : '';
}
function projectPath(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return '';
  try {
    const real = fs.realpathSync(cwd);
    return fs.statSync(real).isDirectory() ? real : '';
  } catch { return ''; }
}
function quotaLine(now, slot) {
  if (!slot) return '';
  const flags = require('./features.js').enabled();
  if (!flags.accounts || !flags.acctPick || !flags.quotaProbe) return '';
  let q; try { q = JSON.parse(fs.readFileSync(QUOTA_NOW, 'utf8')); } catch { return ''; }
  if (!q || now - q.at > 20 * 60e3) return ''; // 太旧的不报
  const me = q.claude && q.claude[slot];
  if (!me || !Array.isArray(me.wins)) return '';
  const hm = bjt.hhmm;
  const tight = me.wins.filter((w) => w.pct >= 70 || (w.eta && w.eta - now <= 60 * 60e3));
  if (!tight.length) return '';
  const parts = tight.map((w) => `${w.w === '5h' ? '5 小时' : '本周'}已用 ${w.pct}%` + (w.resets ? `（约 ${hm(w.resets)} 恢复）` : '') + (w.eta ? `，照最近速度约 ${hm(w.eta)} 用完` : ''));
  const alt = me.alt && me.alt.length ? `用户能切的账号：${me.alt.map((a) => `${a.slot}（剩 ${a.left}%）`).join('、')}。` : '';
  return `【你的额度】${parts.join('；')}。${alt}按规矩：先把手上要派的单派出去，再用 flow 的 handoff 工具（action=note）留一段交接（派了哪些单、各自要审什么、下一步做什么）；别自己切号、别调 claude 命令，用户收到提醒会自己切。`;
}

// 只读已完整追加的行。轮转后的首行快照带评论时间线，用 seq 补回两次提示之间的状态变化。
function boardProgress(dir, cursor, since, project) {
  const file = path.join(dir, 'events.jsonl');
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return { lines: [], cursor }; throw e; }
  try {
    const { ino, size } = fs.fstatSync(fd);
    const start = cursor?.ino === ino && cursor.offset <= size ? cursor.offset : 0;
    const buf = Buffer.alloc(size - start);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, start + read);
      if (!n) break;
      read += n;
    }
    let seq = cursor?.seq || 0, end = 0;
    const lines = [], first = !cursor && !since, current = new Map(), titles = new Map();
    // 后续状态事件没有 cwd。游标只留本项目的单号，轮转快照重新确定归属。
    const ids = new Set(cursor?.ids || []);
    function scope(id, cwd) {
      // 建单时已保存真实路径，不能在每次提示时跟随其他目录后来更换的链接。
      if (cwd === project) ids.add(id);
      else ids.delete(id);
    }
    function add(id, key, text) {
      const row = { id, text };
      if (first) current.set(key, row); else lines.push(row);
    }
    function assignment(id, assignee, finished) {
      const key = id + '/master', line = id + ' 指派给主控：请拆子单或指派执行者';
      if (assignee?.kind === 'master' && !finished) {
        add(id, key, line);
      } else if (first) current.delete(key);
    }
    function wakeLine(id, c) {
      if (c.target !== 'master' || c.source !== 'wake') return;
      const line = id + ' 唤醒：' + summary(c.text).replace(/^唤醒（([^）]+)）/, '$1') + '，请处理';
      add(id, id + '/' + c.wakeId, line);
    }
    function entry(id, title, status, c) {
      if (!['review', 'blocked'].includes(status)) { if (first) current.delete(id); return; }
      const reason = c?.type === 'status' ? (c.by === 'person' ? '人工移入' : '主控移入') : summary(c?.text);
      const line = id + ' ' + summary(title) + '：' + (status === 'review' ? '待审' : '卡住') + (reason ? '（' + reason + '）' : '');
      add(id, id, line);
    }
    for (let nl; (nl = buf.indexOf(10, end)) >= 0 && nl < read;) {
      const line = buf.toString('utf8', end, nl); end = nl + 1;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!Number.isSafeInteger(e.seq) || e.seq <= seq) continue;
      if (e.type === 'snapshot') {
        ids.clear();
        const missed = [];
        for (const t of Object.values(e.data?.state?.tickets || {})) {
          scope(t.id, t.cwd);
          if (!ids.has(t.id)) continue;
          titles.set(t.id, t.title);
          if (first || t.assignedSeq > seq && (cursor || t.assignedAt >= since))
            assignment(t.id, t.assignee, ['done', 'cancelled'].includes(t.status));
          if (first) entry(t.id, t.title, t.status, t.comments.filter(c => c.status === t.status).at(-1));
          for (const c of t.comments) {
            if (first && !['done', 'cancelled'].includes(t.status)) wakeLine(t.id, c);
            if (!first && c.seq > seq && (cursor || c.t >= since) && (c.status || c.target === 'master')) missed.push({ ...c, id: t.id, title: c.title || t.title });
          }
        }
        for (const c of missed.sort((a, b) => a.seq - b.seq)) {
          if (c.status) entry(c.id, c.title, c.status, c);
          wakeLine(c.id, c);
        }
      } else {
        if (e.changes && Object.hasOwn(e.changes, 'cwd')) scope(e.id, e.changes.cwd);
        else if (e.fields) scope(e.id, e.fields.cwd);
        if (!ids.has(e.id)) { seq = e.seq; continue; }
        const title = e.fields?.title || e.changes?.title;
        if (!cursor && title) titles.set(e.id, title);
        const status = e.changes?.status;
        const assignee = e.changes?.assignee || e.fields?.assignee;
        if ((assignee || first && ['done', 'cancelled'].includes(status)) && (first || cursor || e.t >= since))
          assignment(e.id, assignee, ['done', 'cancelled'].includes(status));
        if (status && (first || (e.attention || !cursor) && (cursor || e.t >= since)))
          entry(e.id, e.attention?.title || titles.get(e.id), status, { ...e.comment, by: e.by });
        if (first || cursor || e.t >= since) for (const c of e.wakeComments || []) wakeLine(e.id, c);
      }
      seq = e.seq;
    }
    const visible = (first ? [...current.values()] : lines).filter(row => ids.has(row.id)).map(row => row.text);
    return { lines: visible, cursor: { ino, offset: start + end, seq, ids: [...ids] } };
  } finally { fs.closeSync(fd); }
}

function advanceCursor(cur, saved, now, next) {
  require('./file-update.js').withLock(cur, () => {
    const latest = readJson(cur, 0);
    const at = Math.max(now, (typeof latest === 'number' ? latest : latest.at) || 0);
    const disk = latest?.board;
    // 轮转时 seq 仍全局单调。同 seq / 不同文件优先保留并发方已经推进的代次。
    const newer = !disk || next && (next.seq > disk.seq || next.seq === disk.seq &&
      (next.ino === disk.ino ? next.offset >= disk.offset : disk.ino === saved?.board?.ino));
    const cursor = newer ? next : disk;
    writeJson(cur, cursor ? { at, board: cursor } : at);
  });
}

function main(input) {
  let ev = {};
  try { ev = JSON.parse(input); } catch { return; }
  const project = projectPath(ev?.cwd);
  // 账号是启动主控时记录的，切换 CLAUDE_CONFIG_DIR 后不能沿用旧对话的正文权限。
  const slot = mySlot();
  const session = typeof ev?.session_id === 'string' && ev.session_id.trim();
  const chat = slot && session && process.env.VPSC_FLOW_CHAT_SLOT === slot ? process.env.VPSC_FLOW_CHAT || '' : '';
  const sid = project && slot && session && require('crypto').createHash('sha256')
    .update(JSON.stringify([ev.session_id, slot, chat, project])).digest('hex');
  const jobs = project ? readJson(path.join(DIR, 'jobs.json'), []) : [];
  const now = Date.now();
  const out = (text) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }));
  const cur = sid ? path.join(SEEN, sid) : '';
  const saved = cur ? readJson(cur, 0) : 0;
  const since = (typeof saved === 'number' ? saved : saved?.at) || 0;
  let board = { lines: [], cursor: saved?.board };
  try { if (sid) board = boardProgress(path.join(DIR, '..', 'board'), board.cursor, since, project); }
  catch { /* 看板暂不可读：保留其游标，已有任务和额度提示照常发 */ }
  const extra = [quotaLine(now, slot), sid && !since ? handoffLine(now) : '', ...board.lines].filter(Boolean);
  if (cur) {
    try {
      fs.mkdirSync(SEEN, { recursive: true, mode: 0o700 });
      advanceCursor(cur, saved, now, board.cursor);
    } catch { /* 记不住就下次再报 */ }
  }
  if (!Array.isArray(jobs) || !jobs.length) {
    if (extra.length) out(extra.join('\n'));
    return;
  }
  const upd = (j) => j.upd || j.endedAt || j.createdAt || 0;
  // account 是执行者账号，不能当主控身份。对话派的单只回到该对话，节点目录不与本机同名目录混用。
  const recent = jobs.filter(j => j && typeof j.id === 'string' && /^[\w-]+$/.test(j.id) && upd(j) > now - 7 * 86400e3 && !j.reviewOf &&
    (!j.node || j.node === 'vps') && (!j.chat || j.chat === chat && (!j.chatSlot || j.chatSlot === slot)) && j.cwd === project);
  const pick = since
    ? recent.filter((j) => upd(j) > since)
    : recent.filter((j) => LIVE.has(j.status) || j.status === 'awaiting');
  if (cur && Math.random() < 0.05) prune();
  if (!pick.length) { if (extra.length) out(extra.join('\n')); return; }
  const last = j => summary((String(j.log || '').trim().split('\n').pop() || '').replace(/^\[[\d:]+\] /, '')).slice(0, 120);
  const L = pick.slice(-12).map((j) => {
    const status = ST[j.status] || '状态有变化';
    if (!j.chat || !j.chatSlot) return `- ${j.id}：${status}`;
    const live = LIVE.has(j.status);
    const files = (j.files || []).length;
    return `- ${j.id} ${j.executor}「${summary(j.title)}」${FROM[j.from] ? '（' + FROM[j.from] + '）' : ''}：${status}${j.idle && j.status === 'queued' ? '（闲时单，等闲时再跑）' : ''}`
      + (live ? `；最近：${last(j)}` : '')
      + (j.status === 'awaiting' && j.risk && j.risk.length ? `；原因：${summary(j.risk[0])}` : '')
      + (files && !live ? `；改了 ${files} 个文件` : '')
      + (j.verifyResult && j.verifyResult.code !== 0 && !live ? '；验收没过' : '')
      + (j.review ? (j.review.verdict ? `；预审${j.review.verdict === '通过' ? '通过' : '：' + summary(j.review.verdict)}` : j.review.dropped ? '；预审已取消' : '；预审中') : '')
      + (j.error && (['failed', 'conflict'].includes(j.status) || j.status === 'cancelled' && j.waitFor?.length) ? `；${summary(j.error).slice(0, 120)}` : '');
  });
  const nLive = recent.filter((j) => LIVE.has(j.status)).length;
  const nWait = recent.filter((j) => j.status === 'awaiting').length;
  const head = since ? '【工作流进展】（控制台自动附上：你上次回复以来的变化）' : '【工作流现状】（控制台自动附上）';
  const tail = `现在 ${nLive} 个在跑、${nWait} 个等批准。要细节用 flow 工具的 job_status；用户说批准 / 取消 / 重做时用 control。`;
  out([head, ...L, tail, ...extra].join('\n'));
}

// 7 天没动的会话游标删掉
function prune() {
  try {
    for (const f of fs.readdirSync(SEEN)) {
      const p = path.join(SEEN, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 7 * 86400e3) fs.rmSync(p, { force: true });
    }
  } catch { /* 无所谓 */ }
}

if (require.main === module) {
  let buf = '';
  const deadline = setTimeout(() => process.exit(0), 3000).unref();
  process.stdin.on('data', (d) => { buf += d; if (buf.length > 4 << 20) buf = buf.slice(-1000); });
  // 不清 deadline：它已 unref，正常读完自然退出、stdout 能写完；万一有句柄把进程挂住，3 秒后照样退出，不卡 Claude
  process.stdin.on('end', () => { try { main(buf); } catch { /* 钩子出错不能挡住 Claude */ } });
}
module.exports = { advanceCursor };
