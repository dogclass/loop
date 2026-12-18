'use strict';
// 两版设置共用。回环重绘设置时把同一个面板移回卡片，避免重绘覆盖尚未确认的开关。
(() => {
  const panel = document.getElementById('plugin-panel');
  if (!panel) return;
  const warning = '停用后，验收先行流程将不再检查锁定的测试文件，执行者可以修改这些测试。';
  let rows = [], seq = 0, saving = false;
  function mailStatus(p) {
    const m = p.mail;
    if (!m.configured) return '请先在电脑上保存邮箱设置。';
    if (!p.enabled) return '设置已保存，启用后开始只读收信。';
    if (m.checking) return '正在检查邮箱…';
    if (!m.lastAt) return '等待首次检查';
    const when = t => new Date(t).toLocaleString();
    return '上次检查 ' + when(m.lastAt) + ' · ' + (m.lastError || '检查 ' + m.received + ' 封，符合条件 ' + m.matched + ' 封') +
      (m.nextAt ? ' · ' + (m.lastError ? '下次重试 ' : '下次检查 ') + when(m.nextAt) : '');
  }
  function mailbox(p, n) {
    if (!p.mail) return '';
    const m = p.mail, s = m.settings || {};
    const status = `<div class="row wrap"><span class="small grow${m.lastError ? ' bad' : ''}" data-mail-status="${n}">${esc(mailStatus(p))}</span>
      <button class="btn sm" type="button" data-mail-refresh="${n}">刷新状态</button></div>`;
    if (window.LoopPhone) return status;
    return status + `<details${m.configured ? '' : ' open'}><summary>邮箱设置</summary>
      <p class="small">只读 IMAP，使用 TLS 和 993 端口。密码只保存在收信端（VPS 版在 VPS，回环版在本机）。</p>
      <p class="small">首次从最早的邮件开始，每次最多检查 50 封。两项过滤词需同时满足，修改后只对尚未检查的信生效。</p>
      <form data-mail="${n}" method="post" autocomplete="off">
        <label class="field">IMAP 主机<input name="host" required placeholder="imap.example.com" value="${esc(s.host || '')}"></label>
        <label class="field">账号<input name="account" required value="${esc(s.account || '')}"></label>
        <label class="field">密码或授权码<input name="imapPassword" type="password" autocomplete="new-password"${m.configured ? ' placeholder="留空保留原密码，换主机或账号须重填"' : ' required'}></label>
        <label class="field">文件夹<input name="folder" value="${esc(s.folder || 'INBOX')}"></label>
        <label class="field">发件人包含（可选）<input name="from" value="${esc(s.from || '')}"></label>
        <label class="field">主题包含（可选）<input name="subject" value="${esc(s.subject || '')}"></label>
        <label class="field">检查间隔（分钟）<input name="intervalMinutes" type="number" min="1" step="1" required value="${esc(String(s.intervalMinutes || 5))}"></label>
        <button class="btn sm primary" type="submit"${saving ? ' disabled' : ''}>保存邮箱设置</button>
      </form></details>`;
  }
  function draw(list) {
    rows = list;
    panel.innerHTML = list.map((p, n) => {
      const type = p.type === 'verifier' ? '验证器' : p.type === 'signal' ? '信号接入器' : '未知类型';
      const signature = p.signed ? '签名有效' : p.reason?.includes('未签名') ? '未签名' : '签名未通过';
      const off = window.LoopPhone || p.reason || !p.signed || saving || p.mail && !p.mail.configured && !p.enabled;
      return `<div class="lps-field">
        <div class="row wrap"><b class="grow">${esc(p.name)}</b>
          <label class="chk"><input type="checkbox" role="switch" data-plugin="${n}" aria-label="启用${esc(p.name)}"${p.enabled ? ' checked' : ''}${off ? ' disabled' : ''}> ${p.enabled ? '已启用' : '已停用'}</label></div>
        <p class="small">${esc(p.version || '未知版本')} · ${type} · ${signature}</p>
        ${p.reason ? '<p class="small bad">无法加载：' + esc(p.reason) + '</p>' : ''}
        ${mailbox(p, n)}
        ${p.id === 'loop.test-lock' && p.runtime === 'builtin' && !p.enabled ? '<p class="small">当前不检查锁定的测试文件。</p>' : ''}
      </div>`;
    }).join('') || '<p class="small">没有可显示的插件。</p>';
  }
  panel.onclick = async e => {
    const n = e.target.dataset.mailRefresh, p = rows[n];
    if (!p?.mail || saving) return;
    const request = ++seq;
    try {
      const { list } = await vps('/flow/plugins');
      if (request !== seq) return;
      const updated = list.find(row => row.id === p.id && row.version === p.version);
      if (!updated?.mail || updated.enabled !== p.enabled) return draw(list);
      // 只刷新状态，保留尚未提交的输入。
      const status = panel.querySelector('[data-mail-status="' + n + '"]');
      status.textContent = mailStatus(updated);
      status.classList.toggle('bad', Boolean(updated.mail.lastError));
    } catch (err) { toast(friendlyErr(err), 'err'); }
  };
  panel.onsubmit = async e => {
    e.preventDefault();
    const form = e.target, p = rows[form.dataset.mail];
    if (!p?.mail || saving || window.LoopPhone) return;
    const values = Object.fromEntries(new FormData(form));
    values.intervalMinutes = Number(values.intervalMinutes);
    form.elements.imapPassword.value = '';
    saving = panel.inert = true;
    ++seq;
    try {
      const body = { action: 'plugin-mail', id: p.id, version: p.version, values };
      const { list } = await vps('/flow/plugins', { method: 'POST', body });
      saving = false;
      draw(list);
      toast('邮箱设置已保存', 'ok');
    } catch (err) { toast(friendlyErr(err), 'err'); }
    finally { saving = panel.inert = false; }
  };
  async function load() {
    if (saving) return;
    const request = ++seq;
    panel.textContent = '正在读取…';
    try {
      const { list } = await vps('/flow/plugins');
      if (request === seq) draw(list);
    } catch (e) { if (request === seq) panel.textContent = friendlyErr(e); }
  }
  panel.addEventListener('change', async e => {
    const input = e.target, p = rows[input.dataset.plugin];
    if (!p || input.disabled || saving || window.LoopPhone || p.reason || !p.signed) return;
    const enabled = input.checked;
    input.checked = p.enabled;
    saving = true;
    let refresh = false;
    ++seq;
    draw(rows);
    try {
      if (!enabled && p.id === 'loop.test-lock' && !await ask('停用验收测试锁？', { text: warning, ok: '停用' })) return;
      const body = { action: enabled ? 'plugin-enable' : 'plugin-disable', id: p.id, version: p.version };
      const result = await vps('/flow/plugins', { method: 'POST', body });
      rows = result.list;
    } catch (err) { refresh = true; toast(friendlyErr(err), 'err'); }
    finally {
      saving = false;
      if (refresh) await load(); // 清单失效或被换版时展示重新校验后的原因
      else draw(rows);
    }
  });
  window.pluginSettings = { panel, load };
})();
