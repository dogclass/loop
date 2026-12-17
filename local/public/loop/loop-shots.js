'use strict';
// 拼接单只在这里画补救卡。操作都带原单号和镜头位置，轮询换掉卡片也不会把补片交给另一单。
(() => {
  const desktop = () => !window.LoopPhone && document.documentElement.dataset.phone !== '1';
  const can = action => desktop() || window.LoopPhone?.can('POST', '/flow/action', action);
  const link = (id, text) => '<button type="button" class="btn sm" data-lp-job="' + esc(id) + '">' + text + '</button>';
  const nav = (where, text) => desktop() ? '<button type="button" class="btn sm" data-lp-nav="' + where + '">' + text + '</button>'
    : '<span class="muted">' + (where === 'claude' ? '请到电脑上登录' : '请到电脑上授权') + '</span>';
  const actions = parts => '<div class="lp-shot-actions">' + parts.join('') + '</div>';
  const again = id => can('retry') ? '<button type="button" class="btn sm" data-act="fl-retry" data-id="' + esc(id) + '">重做</button>' : '';
  function button(j, num, action, text, primary = false) {
    if (!can(action) || action === 'shot-file' && (!desktop() || j.node !== 'local-pc')) return '';
    return '<button type="button" class="btn sm' + (primary ? ' primary' : '') + '" data-shot="' + action + '" data-id="' +
      esc(j.id) + '" data-num="' + num + '">' + text + '</button>';
  }

  function render(j) {
    const c = j.concat, list = j.shots, chosen = c?.accepted || c?.dismissed;
    const login = j.recipeRun?.needsLogin && !c?.full && !chosen, later = !chosen && j.deferredExtra;
    let note = '';
    if (login || later) {
      note = '<div class="lp-gap lp-shots">' + (login ? '<strong>登录后可以让 AI 接着做</strong>' : '') +
        (later ? '<p>这次只按固定做法处理。登录后点「重做」，就能一起处理额外要求「' + esc(later) + '」。</p>' : '') +
        actions([nav('claude', '去登录'), ['failed', 'done', 'applied'].includes(j.status) ? again(j.id) : '']) + '</div>';
    }
    if (j.reconcatOf && c && !c.full && !j.outputsDropped && !j.reverted) {
      const text = c.accepted ? '这版部分片已定为成品。' : c.message;
      return note + '<section class="lp-gap lp-shots"><p>' + esc(text) + '</p>' +
        actions([link(j.reconcatOf, c.accepted ? '回原拼接单查看选择' : '回原拼接单补镜头')]) + '</section>';
    }
    if (!list?.length || !c || j.outputsDropped || j.reverted) {
      if (later && !login && j.recipeRun && (!c || j.recipeRun.id !== 'concat')) return (window.LPMedia?.receipt(j) || '') + note;
      return note || undefined;
    }
    const accepted = c.accepted, waiting = list.filter(s => s.reason);
    const heading = c.dismissed ? '已结束补镜头' : accepted ? '已把这版部分片定为成品' : c.full ? '全片已重拼好'
      : c.restored ? '已恢复原样'
      : waiting.length ? '还有 ' + waiting.length + ' 个镜头要补' : '镜头已补齐';
    const parts = [];
    if (c.full) parts.push(link(c.full, '查看全片'));
    else if (c.rejoin && !chosen) parts.push(link(c.rejoin, '查看重拼单'));
    if (!c.full && c.partial && c.partial !== j.id) parts.push(link(c.partial, accepted ? '查看成品' : '查看部分片'));
    if (c.phoneBlock) parts.push('<span class="muted">' + esc(c.phoneBlock) + '</span>');
    else if (!c.full && c.partialBlock) parts.push('<span class="muted">' + esc(c.partialBlock) + '</span>');
    else if (chosen || c.open) parts.push(button(j, 0, 'shot-accept', chosen ? '撤回选择，继续补镜头' : c.partial ? '就用现在这版' : '不补了'));
    if ((c.open || c.restored) && !waiting.length && !c.joining && !c.phoneBlock) {
      if (c.needsLogin) parts.push(nav('claude', '去登录'));
      parts.push(again(j.id));
    }
    const info = c.full || chosen || !waiting.length ? c.message : c.partial
      ? '能用的镜头已经拼成部分片。补齐后会按原顺序重拼。' : '这次没有出片。补齐后会按原顺序重拼。';
    const rows = [];
    if (!chosen && !c.full) list.forEach((s, i) => {
      if (!s.reason) return;
      const num = i + 1, ops = [];
      if (s.action === 'login') ops.push(nav('claude', '去登录'));
      if (s.action === 'authorize') ops.push(nav('settings', '去授权'));
      if (s.working) ops.push(link(s.working, '查看进度'));
      else if (s.phoneBlock || c.phoneBlock) ops.push('<span class="muted">请到电脑上重做</span>');
      else {
        const label = s.action === 'quota' ? '等额度恢复后重做' : '重做这个镜头';
        ops.push(button(j, num, 'shot-retry', label, true));
      }
      ops.push(button(j, num, 'shot-file', s.action === 'file' || s.probe ? '换原片（用我自己的文件）' : '用我自己的文件'));
      if (s.last && s.last !== s.working) ops.push(link(s.last, s.last === s.relay ? '查看接力单' : '查看镜头单'));
      rows.push('<li><strong>镜头 ' + num + (s.working ? ' · 正在补' : '') + '</strong><p class="lp-shot-why">' +
        esc(s.reason) + '</p>' + actions(ops) + '</li>');
    });
    const order = list.map((s, i) => {
      const source = s.file ? '你选的文件' : s.path ? esc(s.path) : link(s.source,
        s.source === s.original ? '原来的镜头' : s.source === s.relay ? 'AI 补的镜头' : '重做的镜头');
      const replace = s.file && !chosen && !s.reason ? button(j, i + 1, 'shot-file', '换一个文件') : '';
      return '<li>' + actions(['镜头 ' + (i + 1), source, s.reason ? '（没做成）' : '', replace]) + '</li>';
    });
    return note + '<section class="lp-gap lp-shots" aria-label="拼接镜头"><strong>' + heading + '</strong><p>' + esc(info) + '</p>' +
      (rows.length ? '<ul>' + rows.join('') + '</ul>' : '') + actions(parts) +
      '<details data-k="shot-order"><summary>查看镜头顺序和来源</summary><ul>' + order.join('') + '</ul></details></section>';
  }

  function pick() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/*,.mkv,.ts,.mxf';
    return new Promise(resolve => {
      input.onchange = () => resolve(input.files?.[0]);
      input.oncancel = () => resolve();
      input.click();
    });
  }
  async function upload(j, num, file) {
    // 只在电脑窗口发送文件流，不经过手机通道，也不把整个视频读进内存或转成 JSON。
    if (!desktop()) throw Error('这一步要到电脑上做');
    const ext = file.name.split('.').pop().toLowerCase();
    const query = new URLSearchParams({ project: j.project, job: j.id, num, ext });
    const res = await (window.LoopPhone ? window.LoopPhone.fetch : fetch)('/api/media/shot?' + query, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
    const result = await res.json();
    if (!res.ok) throw Error(result.error || '没能补上这个镜头，请换一个视频');
    return result;
  }

  const busy = new Set();
  document.addEventListener('click', async e => {
    const b = e.target.closest?.('[data-shot]');
    if (!b || b.disabled) return;
    const { id, shot: action } = b.dataset, num = Number(b.dataset.num);
    const j = FL.detail[id];
    if (!['shot-retry', 'shot-file', 'shot-accept'].includes(action) || !j || j.loadError || busy.has(id) || !can(action)) return;
    if (j.concat?.phoneBlock || action === 'shot-retry' && j.shots?.[num - 1]?.phoneBlock ||
        action === 'shot-accept' && j.concat?.partialBlock) return;
    const origin = flOrigin(id);
    const body = { id, action };
    busy.add(id); b.disabled = true;
    try {
      let result, message;
      if (action === 'shot-file') {
        if (!desktop() || j.node !== 'local-pc') return;
        const file = await pick();
        if (!file || !origin.valid()) return;
        toast('正在检查视频，检查通过后会复制到本单，原文件不会动。');
        result = await upload(j, num, file);
        message = '已换好镜头 ' + num;
      } else {
        if (action === 'shot-accept') {
          body.undo = Boolean(j.concat.accepted || j.concat.dismissed);
          if (j.concat.partial) body.partial = j.concat.partial;
          else if (!body.undo) body.dismiss = true;
          message = body.undo ? '可以继续补镜头了' : body.dismiss ? '已结束补镜头' : '已把部分片定为成品';
        } else {
          body.num = num;
          message = '已安排重做镜头 ' + num;
        }
        if (!origin.valid()) return;
        result = await vps('/flow/action', { method: 'POST', body });
      }
      if (!flResultId(result)) return;
      toast(message, 'ok');
      await Promise.all([loadFlowJob(id), fwLoad()]);
      if (origin.here()) window.LPT?.repaint();
    } catch (err) { toast(friendlyErr(err), 'err'); }
    finally { busy.delete(id); b.disabled = false; }
  });
  window.LPShots = { render };
})();
