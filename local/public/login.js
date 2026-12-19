'use strict';
// 发行版登录页：已保存的服务器一键进入；新服务器用 IP + 用户名 + 密码登录后进搭建向导
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function api(p, body) {
  if (globalThis.LoopPhone || document.documentElement?.dataset?.phone === '1' ||
      !/^(?:127\.0\.0\.1|localhost|vpsc-[a-f0-9]{32}\.localhost)$/.test(location.hostname) ||
      !p.startsWith('/api/setup/') && p !== '/api/state' && p !== '/api/connection') throw Error('请从本机程序打开登录页。');
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(p, { ...opts, mode: 'same-origin', redirect: 'error' }); // guard:ok 发行版登录页未加载主界面，只访问本机同源的搭建、状态和连接接口，禁止重定向
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'HTTP ' + r.status); e.code = j.code; e.data = j; throw e; }
  return j;
}
const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  return s < 90 ? '刚刚' : s < 3600 ? Math.round(s / 60) + ' 分钟前' : s < 86400 ? Math.round(s / 3600) + ' 小时前' : Math.round(s / 86400) + ' 天前';
};
const SRV_IC = '<svg viewBox="0 0 24 24"><path d="M4 3h16a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm1 2v4h14V5zm2 1h2v2H7zM4 13h16a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zm1 2v4h14v-4zm2 1h2v2H7z"/></svg>';

let INFO = null;
let auth = 'password';

function setMsg(text, kind) { const m = $('#msg'); m.textContent = text || ''; m.className = 'msg ' + (kind || ''); }

function render() {
  const i = INFO;
  $('#foot').innerHTML = `版本 ${esc(i.appVersion)} · 服务端 ${esc(i.remoteBuild)}<br>本机数据：${esc(i.dataDir)}`;
  const active = i.active;
  $('#cur-banner').hidden = !active;
  if (active) {
    $('#cur-text').innerHTML = `正在使用 <b>${esc(active.user)}@${esc(active.host)}</b>。换服务器会先断开当前连接。`;
  }
  const list = i.servers;
  $('#saved-sec').hidden = !list.length;
  $('#form-title').textContent = list.length ? '添加 / 重新登录服务器' : '登录服务器';
  $('#srv-list').innerHTML = list.map((p) => `
    <div class="srv" data-id="${esc(p.id)}">
      <div class="ic">${SRV_IC}</div>
      <div style="min-width:0"><b>${esc(p.label || p.host)}</b><div class="sub">${esc(p.user)}@${esc(p.host)}${p.port && p.port !== 22 ? ':' + p.port : ''} · ${p.deployed ? '已部署' : '搭建未完成'}${p.lastUsed ? ' · ' + ago(p.lastUsed) : ''}</div></div>
      <div class="acts">
        <button class="btn primary" data-act="enter">${p.deployed ? '进入' : '继续搭建'}</button>
        <button class="btn sm" data-act="rename" title="改备注名">改名</button>
        <button class="btn sm danger" data-act="remove" title="从列表删掉（不影响服务器）">删除</button>
      </div>
      <div class="msg err" data-err hidden></div>
    </div>`).join('');
}

async function load() {
  const [info, state, { servers }] = await Promise.all([api('/api/setup/info'), api('/api/state').catch(() => ({})), api('/api/setup/servers?view=login')]);
  const active = state.loggedIn && (servers.find((x) => x.id === state.current) || await api('/api/connection'));
  INFO = { ...info, active, servers };
  render();
  // 从向导跳回来要求重新输密码时，表单预填
  const qs = new URLSearchParams(location.search);
  for (const k of ['host', 'port', 'user', 'label']) if (qs.get(k)) $('#f').elements[k].value = qs.get(k);
  if (qs.get('why')) setMsg(qs.get('why'), 'err');
  if (qs.get('host')) $('#f').elements.password.focus();
  const p = servers.find((x) => x.id === qs.get('verify'));
  if (p) {
    const row = [...document.querySelectorAll('.srv')].find((el) => el.dataset.id === p.id);
    const msg = row.querySelector('[data-err]');
    msg.hidden = false; msg.textContent = '正在查看服务器指纹…';
    try { await verifyHost(p.host, p.port); msg.className = 'msg ok'; msg.textContent = '指纹已核对，可以进入这台服务器。'; }
    catch (e) { msg.textContent = e.message; }
  }
}

$('#seg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-auth]'); if (!b) return;
  auth = b.dataset.auth;
  for (const x of $('#seg').children) x.classList.toggle('on', x === b);
  $('#row-pass').hidden = auth !== 'password';
  $('#row-key').hidden = auth !== 'key';
});

$('#f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const body = { host: f.host.value.trim(), port: f.port.value.trim() || 22, user: f.user.value.trim() || 'root', label: f.label.value.trim() };
  if (!body.host) return setMsg('请填服务器地址', 'err');
  const form = e.target;
  form.inert = true;
  setMsg('正在查看服务器指纹…');
  try {
    body.fingerprint = await verifyHost(body.host, body.port);
    if (auth === 'password') {
      if (!f.password.value) return setMsg('指纹已核对，请输入密码再点登录。');
      body.password = f.password.value;
    } else {
      body.keyPath = f.keyPath.value.trim().replace(/^"|"$/g, '');
      if (!body.keyPath) return setMsg('指纹已核对，请填私钥文件路径再点登录。');
      body.password = f.passphrase.value;
      body.adopt = f.adopt.checked;
    }
    setMsg('正在登录并检查服务器…');
    await api('/api/setup/login', body);
    f.password.value = ''; f.passphrase.value = '';
    location.href = '/setup.html';
  } catch (err) {
    setMsg(err.message, 'err');
  } finally { form.inert = false; }
});

$('#srv-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const row = b.closest('.srv'); const id = row.dataset.id;
  const p = INFO.servers.find((x) => x.id === id);
  const err = row.querySelector('[data-err]');
  if (b.dataset.act === 'remove') {
    if (!confirm(`从列表删掉「${p.label || p.host}」？\n服务器上的东西不受影响，以后可以重新登录。`)) return;
    await api('/api/setup/profile/remove', { id }); return load();
  }
  if (b.dataset.act === 'rename') {
    const label = prompt('备注名', p.label || p.host); if (label == null) return;
    await api('/api/setup/profile/rename', { id, label }); return load();
  }
  b.disabled = true; const old = b.textContent; b.textContent = '连接中…'; err.hidden = true;
  try {
    let r;
    try { r = await api('/api/setup/enter', { id }); }
    catch (e) {
      if (e.code !== 'hostkey') throw e;
      await verifyHost(p.host, p.port);
      r = await api('/api/setup/enter', { id });
    }
    location.href = r.go + (r.reason ? '?reason=' + r.reason : '');
  } catch (ex) {
    err.hidden = false; err.className = 'msg err'; err.textContent = ex.message;
    if (ex.code === 'key' || ex.code === 'auth' || ex.code === 'hostkey') {
      const f = $('#f').elements;
      f.host.value = p.host; f.port.value = p.port || 22; f.user.value = p.user; f.label.value = p.label || '';
      f.password.focus();
    }
  } finally { b.disabled = false; b.textContent = old; }
});

load().catch((e) => setMsg('读取失败：' + e.message, 'err'));
