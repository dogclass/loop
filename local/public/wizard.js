'use strict';
// 发行版搭建向导：左边步骤列表，右边当前步骤的选项和 VPS 输出
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function api(p, body) {
  if (globalThis.LoopPhone || document.documentElement?.dataset?.phone === '1' ||
      !/^(?:127\.0\.0\.1|localhost|vpsc-[a-f0-9]{32}\.localhost)$/.test(location.hostname) ||
      !p.startsWith('/api/setup/')) throw Error('请从本机程序打开搭建向导。');
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(p, { ...opts, mode: 'same-origin', redirect: 'error' }); // guard:ok 发行版向导未加载主界面，只访问本机同源 /api/setup/ 接口，禁止重定向
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'HTTP ' + r.status); e.code = j.code; throw e; }
  return j;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem('vpsc-wz-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('vpsc-wz-' + k, JSON.stringify(v)); } catch { /* 无痕模式等 */ } },
};

let INFO = null;
let cur = null;                 // 当前看的步骤
let logJob = null, logFrom = 0; // 日志框正在显示的任务
let pollTimer = null;
let runAll = false;
const failed = {};              // 本次打开页面后失败过的步骤
const reason = new URLSearchParams(location.search).get('reason');
const skipKey = () => 'skip-' + (INFO && INFO.session ? INFO.session.host : '');
let skip = {};

const STATUS_TEXT = { done: '已完成', todo: '待做', update: '有新版', unknown: '未知', run: '进行中', fail: '失败', skip: '已跳过' };
const STATUS_BADGE = { done: 'ok', update: 'warn', run: 'run', fail: 'off', todo: '', skip: '' };

function stepState(s) {
  const j = INFO.job;
  if (j && !j.done && j.step === s.id) return 'run';
  if (failed[s.id] && s.status !== 'done') return 'fail';
  if (skip[s.id] && s.status !== 'done') return 'skip';
  return s.status;
}
const steps = () => INFO.steps.filter((s) => s.id !== 'selftest' || location.hash === '#selftest');
const running = () => INFO.job && !INFO.job.done;

// ------------------------------------------------------------------ 渲染
function render() {
  const s = INFO.session, p = s.probe || {};
  $('#top-host').textContent = `${s.label && s.label !== s.host ? s.label + ' · ' : ''}${s.loginUser}@${s.host}${s.port !== 22 ? ':' + s.port : ''}`;
  const warns = [...INFO.compat];
  if (reason === 'update') warns.unshift({ level: 'warn', text: 'VPS 上的控制台服务端是旧版本：重新运行「控制台服务」一步即可更新（约 1 分钟）。也可以先 <button class="link" id="btn-force">暂不更新，直接进入</button>。', html: true });
  $('#warns').innerHTML = warns.map((w) => `<div class="${w.level}">${w.html ? w.text : esc(w.text)}</div>`).join('');
  const fb = $('#btn-force'); if (fb) fb.onclick = enter;

  const kv = [
    ['系统', p.osName], ['架构', p.arch], ['CPU / 内存', `${p.cpus} 核 / ${(p.memMB / 1024).toFixed(1)} GB${p.swapMB ? `（swap ${(p.swapMB / 1024).toFixed(1)} GB）` : ''}`],
    ['磁盘剩余', p.diskFreeGB + ' GB'], ['登录身份', `${s.loginUser}${p.isRoot ? '（root）' : p.sudoNoPass ? '（免密 sudo）' : p.sudoGroup ? '（可 sudo）' : '（无 sudo）'}`],
    ['已确认的主机指纹', s.fingerprint],
    ['工作账号', `${s.workUser}${p.wuExists ? '' : '（待新建）'}`],
  ];
  $('#srv-kv').innerHTML = kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');

  const list = steps();
  $('#steps').innerHTML = list.map((st, i) => {
    const x = stepState(st);
    return `<li data-id="${st.id}" class="${x} ${cur === st.id ? 'cur' : ''}"><span class="num">${x === 'done' ? '✓' : x === 'fail' ? '!' : i + 1}</span>
      <div class="tt"><b>${esc(st.title)}</b><span>${STATUS_TEXT[x] || x}${st.optional ? ' · 可选' : ''}</span></div></li>`;
  }).join('');
  const need = list.filter((st) => !skip[st.id]);
  const done = need.filter((st) => st.status === 'done').length;
  $('#sum-text').textContent = `已完成 ${done} / ${need.length} 步${list.length > need.length ? `（跳过 ${list.length - need.length} 步）` : ''}`;
  $('#sum-bar').style.width = (need.length ? (done / need.length) * 100 : 0) + '%';
  const left = need.filter((st) => st.status !== 'done');
  $('#btn-all').disabled = running() || !left.length || INFO.compat.some((w) => w.level === 'bad');
  $('#btn-all').textContent = runAll ? '一键搭建进行中…' : left.length ? `一键搭建剩下的 ${left.length} 步` : '全部完成';

  const ready = list.find((st) => st.id === 'console').status === 'done' && list.find((st) => st.id === 'account').status === 'done';
  $('#finish').hidden = !ready || running();
  renderStep();
}

function renderStep() {
  const st = INFO.steps.find((x) => x.id === cur);
  if (!st) return;
  const x = stepState(st);
  $('#sc-title').textContent = st.title;
  $('#sc-badge').textContent = STATUS_TEXT[x] || x;
  $('#sc-badge').className = 'badge ' + (STATUS_BADGE[x] || '');
  $('#sc-desc').textContent = st.desc;
  if ($('#sc-opts').dataset.for !== cur) { $('#sc-opts').innerHTML = optsHtml(st); $('#sc-opts').dataset.for = cur; bindOpts(); }
  const w = stepWarn(st);
  $('#sc-warn').innerHTML = w.map((t) => `<div class="${t.level}">${t.html ? t.text : esc(t.text)}</div>`).join('');
  const blocked = w.some((t) => t.block);
  $('#btn-run').disabled = running() || blocked || INFO.compat.some((t) => t.level === 'bad');
  $('#btn-run').textContent = x === 'run' ? '进行中…' : st.status === 'done' ? '重新运行' : st.status === 'update' ? '更新' : '开始这一步';
  $('#btn-skip').hidden = !st.optional || st.status === 'done';
  $('#btn-skip').textContent = skip[st.id] ? '不跳过' : '跳过这一步';
  const nxt = nextStep(cur);
  $('#btn-next').hidden = !nxt || running();
}

function nextStep(id) {
  const list = steps();
  const i = list.findIndex((s) => s.id === id);
  return list.slice(i + 1).find((s) => s.status !== 'done' && !skip[s.id]) || null;
}

function stepWarn(st) {
  const out = [];
  const s = INFO.session, p = s.probe || {};
  if (st.admin && !INFO.admin.ok && !(st.id === 'account' && s.workUser === s.loginUser)) {
    const q = new URLSearchParams({ host: s.host, port: s.port, user: p.isRoot ? 'root' : s.loginUser, label: s.label || '', why: INFO.admin.why });
    out.push({ level: 'warn', block: true, html: true, text: `${esc(INFO.admin.why)} <a class="link" href="/login.html?${q}">去重新登录 →</a>` });
  }
  if (st.id === 'account' && !INFO.admin.ok && s.workUser === s.loginUser) out.push({ level: 'warn', text: '没有管理员权限：只会把登录密钥装进这个账号，开不了 linger（断开 SSH 后服务可能会停）。' });
  if (st.id === 'console' && INFO.steps.find((x) => x.id === 'account').status !== 'done') out.push({ level: 'warn', block: true, text: '先完成「工作账号与密钥」。' });
  if (st.id === 'console' && INFO.steps.find((x) => x.id === 'base').status !== 'done') out.push({ level: 'warn', text: '「系统组件」还没装：网页终端等可能不可用。' });
  if (st.id === 'console' && INFO.steps.find((x) => x.id === 'desktop').status !== 'done') out.push({ level: 'warn', text: '没装「远程桌面」：控制台里的远程桌面页会用不了（以后随时可以回来装）。' });
  if (st.id === 'harden' && INFO.steps.find((x) => x.id === 'account').status !== 'done') out.push({ level: 'warn', block: true, text: '先完成「工作账号与密钥」。' });
  return out;
}

// ------------------------------------------------------------------ 每一步的选项
const chk = (k, label, note, on = true, cls = '') => `<label class="chk ${cls}"><input type="checkbox" data-opt="${k}" ${on ? 'checked' : ''}><span><b>${label}</b>${note ? `<br><span class="small">${note}</span>` : ''}</span></label>`;
function optsHtml(st) {
  const s = INFO.session, p = s.probe || {};
  const saved = store.get('opts-' + st.id, {});
  const on = (k, d) => (k in saved ? saved[k] : d);
  if (st.id === 'account') {
    return `<label class="field">工作账号名<input data-opt="workUser" value="${esc(s.workUser)}" spellcheck="false"></label>
      <p class="small" style="margin:0">${p.isRoot ? 'root 登录时会新建这个普通账号（没有密码，只能用密钥登录）；Claude、桌面、终端都跑在它下面。' : '一般就用登录的这个账号。'}</p>
      ${chk('nopass', '给工作账号开免密 sudo', '勾选后，谁拿到这个账号的密钥，或控制了它运行的程序，都能直接当管理员，读取、修改或删除整台服务器上的文件。保持关闭时，需要管理员权限的维护请用管理员账号做。', false, 'danger-opt')}`;
  }
  if (st.id === 'console') {
    return chk('claude', 'Claude Code', p.claude ? '已安装' : '用官方安装脚本装到 ~/.local/bin', on('claude', true))
      + chk('codex', 'Codex CLI', '工作台里连接 OpenAI Codex 用', on('codex', true))
      + chk('workbench', '工作台（CloudCLI）', '网页版 Claude / Codex 对话界面，占 1.5 GB 磁盘', on('workbench', true));
  }
  if (st.id === 'harden') {
    return chk('updates', '自动安全更新', '装 unattended-upgrades，并立即装完积压的更新（可能要几分钟）', on('updates', true))
      + chk('services', '停用多余服务', 'avahi、cups、ModemManager 这些服务器用不到', on('services', true))
      + chk('recidive', 'fail2ban 惯犯规则', '一天内被封 3 次的 IP 封一周', on('recidive', true))
      + chk('perms', '账号目录收紧到 700', '~/.claude*、~/.codex 里有登录凭证', on('perms', true))
      + chk('bridge', '限制 SSH 远程转发', '只允许「本机桥接」用的 127.0.0.1:17601–17620', on('bridge', true))
      + chk('nopass', '关闭 SSH 密码登录', '<b style="color:var(--bad-text)">之后只能用本机保存的密钥登录</b>。必须先备份密钥；换电脑时用备份恢复。会先验证密钥能登录才执行。', false, 'danger-opt')
      + keyBackupHtml();
  }
  return '';
}
function keyBackupHtml() {
  const b = INFO.keyBackup;
  const st = INFO.keyBackupOk
    ? `<span style="color:var(--ok)">✓ 密钥已备份（${new Date(b.at).toLocaleString('zh-CN')}${b.protected ? '，有口令' : '，没设口令'}）</span>`
    : '<b style="color:var(--warn-text)">当前密钥还没备份</b>：关闭密码登录前必须备份。';
  return `<div class="keybk"><div class="small">${st}</div>
    <div class="row wrap"><input type="password" id="bk-p1" placeholder="备份口令（至少 6 位，可留空）" autocomplete="new-password"><input type="password" id="bk-p2" placeholder="再输一次" autocomplete="new-password">
    <button class="btn sm" type="button" id="btn-keybk">${INFO.keyBackupOk ? '再备份一份' : '备份密钥'}</button></div>
    <div class="small">存到「文档」里的「VPS控制台密钥备份」文件夹，带恢复说明。口令忘了备份就用不了。</div></div>`;
}
async function backupKey() {
  const p1 = $('#bk-p1').value, p2 = $('#bk-p2').value;
  if (p1 !== p2) { $('#sc-msg').textContent = '两次输入的口令不一样'; $('#sc-msg').className = 'msg err'; return; }
  try {
    const r = await api('/api/setup/key/export', { passphrase: p1 });
    const np = $('#sc-opts [data-opt="nopass"]'), was = np && np.checked;
    INFO = r.info; render();
    if (was) { const n2 = $('#sc-opts [data-opt="nopass"]'); if (n2) n2.checked = true; }
    $('#sc-msg').textContent = '已备份到 ' + r.dir + '（已打开文件夹），建议再拷一份到 U 盘'; $('#sc-msg').className = 'msg ok';
  } catch (e) { $('#sc-msg').textContent = e.message; $('#sc-msg').className = 'msg err'; }
}
function bindOpts() {
  const bk = $('#btn-keybk'); if (bk) bk.addEventListener('click', backupKey);
  const wu = $('#sc-opts [data-opt="workUser"]');
  if (wu) wu.addEventListener('change', async () => {
    try { INFO = await api('/api/setup/workuser', { workUser: wu.value.trim() }); render(); } catch (e) { $('#sc-msg').textContent = e.message; $('#sc-msg').className = 'msg err'; }
  });
  for (const c of document.querySelectorAll('#sc-opts input[type=checkbox]')) {
    c.addEventListener('change', () => { if (c.dataset.opt !== 'nopass') store.set('opts-' + cur, collectOpts()); });
  }
}
function collectOpts() {
  const o = {};
  for (const el of document.querySelectorAll('#sc-opts [data-opt]')) o[el.dataset.opt] = el.type === 'checkbox' ? el.checked : el.value.trim();
  return o;
}

// ------------------------------------------------------------------ 日志
function appendLines(lines) {
  const box = $('#log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const frag = document.createDocumentFragment();
  for (const l of lines) { const d = document.createElement('div'); if (l.c) d.className = l.c; d.textContent = l.t || ' '; frag.appendChild(d); }
  box.appendChild(frag);
  while (box.childElementCount > 3000) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}
async function poll() {
  clearTimeout(pollTimer);
  try {
    const j = await api('/api/setup/job?since=' + logFrom);
    if (!j.job) return;
    if (j.job.id !== logJob) { logJob = j.job.id; logFrom = 0; $('#log').innerHTML = ''; return poll(); }
    if (j.lines.length) appendLines(j.lines);
    logFrom = j.from + j.lines.length;
    if (!j.job.done) { pollTimer = setTimeout(poll, 800); if (!INFO.job || INFO.job.done) { INFO.job = j.job; render(); } return; }
    // 结束：刷新状态
    if (!j.job.ok) failed[j.job.step] = true; else delete failed[j.job.step];
    INFO = await api('/api/setup/info');
    render();
    if (runAll) {
      if (!j.job.ok) { runAll = false; render(); return; }
      const n = steps().find((s) => s.status !== 'done' && !skip[s.id]);
      if (n) { setCur(n.id, true); await run(n.id); } else { runAll = false; render(); }
    }
  } catch (e) { pollTimer = setTimeout(poll, 2000); }
}

// ------------------------------------------------------------------ 动作
function setCur(id, keepLog) {
  cur = id;
  if (!keepLog && (!INFO.job || INFO.job.step !== id)) { $('#log').innerHTML = ''; logJob = null; }
  render();
}
async function run(id) {
  const st = INFO.steps.find((x) => x.id === id);
  if (stepWarn(st).some((w) => w.block)) { runAll = false; render(); return; }
  const opts = id === cur ? collectOpts() : store.get('opts-' + id, {});
  // 旧版缓存可能记着免密 sudo；只有正在查看账号步骤时的勾选才算本次授权。
  if (id === 'account' && id !== cur) opts.nopass = false;
  if (id === 'harden' && opts.nopass && !INFO.keyBackupOk) { runAll = false; $('#sc-msg').textContent = '关闭密码登录前要先备份密钥（下面「备份密钥」）'; $('#sc-msg').className = 'msg err'; return; }
  if (id === 'harden' && opts.nopass && !confirm('确定关闭 SSH 密码登录？\n之后只能用这台电脑上保存的密钥登录这台服务器。\n（换电脑时用「备份密钥」做的备份恢复）')) { runAll = false; return; }
  $('#sc-msg').textContent = '';
  try {
    await api('/api/setup/run', { step: id, opts });
    $('#log').innerHTML = ''; logJob = null; logFrom = 0;
    INFO = await api('/api/setup/info'); render();
    poll();
  } catch (e) { runAll = false; $('#sc-msg').textContent = e.message; $('#sc-msg').className = 'msg err'; render(); }
}
async function enter() {
  try { const r = await api('/api/setup/finish', {}); location.href = r.go; } catch (e) { $('#enter-msg').textContent = e.message; $('#enter-msg').className = 'msg err'; }
}

$('#steps').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (li) setCur(li.dataset.id); });
$('#btn-run').addEventListener('click', () => run(cur));
$('#btn-skip').addEventListener('click', () => { skip[cur] = !skip[cur]; store.set(skipKey(), skip); const n = skip[cur] && nextStep(cur); if (n) setCur(n.id); else render(); });
$('#btn-next').addEventListener('click', () => { const n = nextStep(cur); if (n) setCur(n.id); });
$('#btn-all').addEventListener('click', () => {
  const n = steps().find((s) => s.status !== 'done' && !skip[s.id]);
  if (!n) return;
  runAll = true; setCur(n.id); run(n.id);
});
$('#btn-enter').addEventListener('click', enter);
async function checkWizardHost() {
  const s = INFO.session;
  try {
    const fp = await verifyHost(s.host, s.port);
    if (fp !== s.fingerprint) {
      const q = new URLSearchParams({ host: s.host, port: s.port, user: s.loginUser, label: s.label, why: '新指纹已保存，请重新登录这台服务器。' });
      location.href = '/login.html?' + q;
      return;
    }
    $('#sc-msg').textContent = '服务器指纹和上次确认的一样。'; $('#sc-msg').className = 'msg ok';
  } catch (e) { $('#sc-msg').textContent = e.message; $('#sc-msg').className = 'msg err'; }
}
$('#btn-hostkey').addEventListener('click', checkWizardHost);
$('#btn-reprobe').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try { INFO = await api('/api/setup/reprobe', {}); render(); }
  catch (ex) {
    if (ex.code === 'hostkey') await checkWizardHost();
    else { $('#sc-msg').textContent = ex.message; $('#sc-msg').className = 'msg err'; }
  } finally { e.target.disabled = false; }
});
$('#btn-logout').addEventListener('click', async () => {
  try { await api('/api/setup/logout', {}); location.href = '/login.html'; } catch (e) { $('#sc-msg').textContent = e.message; $('#sc-msg').className = 'msg err'; }
});

(async () => {
  INFO = await api('/api/setup/info');
  if (!INFO.session) { location.href = '/login.html'; return; }
  skip = store.get(skipKey(), {});
  const list = steps();
  const want = new URLSearchParams(location.search).get('step');
  cur = (INFO.job && !INFO.job.done && INFO.job.step)
    || (want && list.some((s) => s.id === want) && want)
    || (reason === 'update' && 'console')
    || (list.find((s) => s.status !== 'done' && !skip[s.id]) || list[list.length - 1]).id;
  render();
  if (INFO.job) poll();
})().catch((e) => { document.body.insertAdjacentHTML('afterbegin', `<div class="warns" style="padding:16px"><div class="bad">读取失败：${esc(e.message)}</div></div>`); });
