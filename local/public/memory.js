'use strict';
// 两个窗口共用。老的 rules 视图、审批卡片、根因搜索和待办入口都保留。
globalThis.flowMemory = (() => {
  const allowed = () => !globalThis.LoopPhone && flPhoneCan('GET', '/flow/memory');
  const post = (action, id, values) => vps('/flow/memory', { method: 'POST', body: { action, id, values } });
  const dirOption = ':directory';
  let current, next, loading = 0, revision = 0, imported, plan, writing = false;
  function options(data, prompt) {
    const groups = new Map();
    for (const r of data.repos) {
      const key = r.product ? 'group:' + r.product : r.repo;
      if (!groups.has(key)) groups.set(key, { name: r.product || r.name, entries: [] });
      const label = [r.label, rlRepo(r.repo), r.pending && '待过目 ' + r.pending].filter(Boolean).join(' · ');
      groups.get(key).entries.push(`<option value="${esc(r.repo)}" title="${esc(r.repo)}">${esc(label)}</option>`);
    }
    return (prompt ? `<option value="">${prompt}</option>` : '') +
      [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)).map(g =>
        `<optgroup label="${esc(g.name)}">${g.entries.join('')}</optgroup>`).join('') +
      (data.allowDir ? `<option value="${dirOption}">选择其他目录…</option>` : '');
  }
  function lessons(list) {
    const group = (pinned, label) => {
      const rows = list.filter(x => Boolean(x.pinned) === pinned).sort((a, b) => b.t - a.t);
      const entries = rows.map(x => `<article class="rl-item">
        <div class="rl-h"><b>${esc(x.title || '教训')}</b>
          ${x.src === 'import' ? '<span class="badge">导入</span>' : ''}
          ${x.external ? '<span class="badge" title="没有沙箱的执行机不会附带这条教训">外部来源</span>' : ''}
          ${x.kind === 'practice' ? '<span class="badge">好做法</span>' : ''}
          <span class="small muted">${flAgo(x.t)}${x.n > 1 ? ' · ' + esc(x.n) + ' 次' : ''}</span>
          <button class="link" data-act="mem-forget" data-id="${esc(x.id)}" data-fp="${esc(x.fp)}">忘掉</button>
        </div><p class="rl-text">${esc(x.text)}</p>${scope(x)}</article>`).join('');
      return `<h4>${label} <span class="badge">${rows.length}</span></h4>` + (entries || '<p class="muted small">暂无教训。</p>');
    };
    return group(true, '常驻') + group(false, '近期');
  }
  function scope(x) {
    const items = [...(x.files || []), ...(x.scope?.dirs || []), ...(x.scope?.exts || []), x.scope?.platform].filter(Boolean);
    return items.length ? `<div class="small muted">${esc(items.join(' · '))}</div>` : '';
  }
  const lines = items => `<pre class="fl-pre">${esc(items.join('\n'))}</pre>`;
  function redlines(data) {
    const r = data.redlines;
    if (data.redlinesError) return `<p class="notice warn">${esc(data.redlinesError)}</p>`;
    if (!r) return '<p class="muted">还没有红线文件。</p>';
    const checks = [r.checks.noNewDeps && '不加依赖', r.checks.commitZh && '中文提交信息',
      ...Object.entries(r.checks.bom || {}).map(([k, v]) => k + ' BOM ' + ({ always: '必须有', never: '不能有', nonascii: '含非 ASCII 字符时要有' })[v])];
    const labels = { paths: '文件', keywords: '关键词', verify: '验收命令', remind: '提醒', risk: '风险', done: '完成条件' };
    return [...r.remind, ...checks].filter(Boolean).map(s => `<p class="rl-text">${esc(s)}</p>`).join('') +
      r.rules.map(x => `<article class="rl-item"><b>${esc(x.title)}</b> <code>${esc(x.id)}</code>
        ${x.impact ? '<span class="badge">先确认影响面</span>' : ''}
        ${Object.entries(labels).filter(([k]) => x[k]?.length).map(([k, label]) =>
          `<p class="small muted">${label}</p>${lines([].concat(x[k]))}`).join('')}</article>`).join('') ||
      '<p class="muted">红线文件里还没有规则。</p>';
  }
  async function page(repo) {
    if (!allowed() || !$('#mem-page') || writing) return;
    const seq = ++loading, picker = $('#mem-repo'), status = $('#mem-status');
    const fromContext = next && (next.repo || next.node);
    const q = next || (repo ?? current?.repo ?? '');
    next = null;
    closeImport();
    picker.disabled = $('#mem-export').disabled = $('#mem-choose').disabled = true;
    $('#mem-content').hidden = true;
    status.textContent = '正在读取工程记忆…';
    try {
      const params = typeof q === 'string' ? { repo: q } : q;
      const readPage = vps('/flow/memory?' + new URLSearchParams(params)).catch(async e => {
        if (!fromContext || e.status !== 400 || seq !== loading) throw e;
        // 会话目录可能已经移除。仍让用户手选，不能悄悄落到另一个仓库。
        return { ...await vps('/flow/memory'), repo: '', unavailable: true };
      });
      const [data] = await Promise.all([readPage, rlExecutors()]);
      if (seq !== loading) return;
      current = data;
      picker.innerHTML = options(data, data.repo ? '' : '请选择仓库');
      picker.value = data.repo;
      picker.disabled = $('#mem-choose').disabled = !data.allowDir && !data.repos.length;
      $('#mem-export').disabled = !data.repo;
      status.textContent = data.unavailable && data.repos.length ? '找不到当前会话对应的仓库，请重新选择。'
        : !data.repo ? (data.allowDir ? '先选择一个项目目录。' : '还没有项目，请先添加项目。')
        : '只查看所选仓库。导出包含根因原文摘要，分享前请核对。';
      if (!data.repo) return;
      RL.data = data; RL.err = ''; rlRender();
      $('#mem-lessons').innerHTML = lessons(data.lessons);
      $('#mem-verify').innerHTML = '<h4>已保存的验收命令</h4>' + (data.verify.length ? lines(data.verify) : '<p class="muted">还没有保存验收命令。</p>') +
        '<h4>上次锁过的测试</h4>' + (data.locks.length ? lines(data.locks) + '<p class="small muted">派单时勾选才带上这些测试。</p>' : '<p class="muted">还没有登记测试锁。</p>');
      $('#mem-redlines').innerHTML = redlines(data);
      $('#mem-content').hidden = false;
      await rlCauseSearch(data.repo);
    } catch (e) {
      if (seq !== loading) return;
      status.textContent = friendlyErr(e);
      if (current) { picker.disabled = false; picker.value = current.repo; }
    }
  }
  function open(context = {}) {
    if (!allowed()) return;
    next = context.node && context.project ? { node: context.node, project: context.project } : { repo: context.cwd || '' };
    if (globalThis.lpOpenMemory) globalThis.lpOpenMemory();
    else { go('flow'); agView('rules'); }
  }
  async function select(picker, target) {
    const rev = invalidate();
    let repo = picker.value;
    if (repo === dirOption) {
      picker.value = target ? '' : current.repo;
      const choice = await ask('选择仓库目录', { fields: [{ name: 'dir', label: '派单机上的项目目录', placeholder: '~/项目目录', required: true }], ok: '选择' });
      if (!choice?.dir.trim() || rev !== revision) return;
      const d = await vps('/flow/memory?' + new URLSearchParams({ repo: choice.dir.trim() }));
      if (rev !== revision) return;
      repo = d.repo;
      if (target) { picker.innerHTML = options(d, '请选择目标仓库'); picker.value = repo; }
    }
    if (target) $('#mem-preview').disabled = !repo;
    else if (repo) await page(repo);
  }
  async function download() {
    const data = current;
    if (!data?.repo || !allowed()) return;
    const { file, masked } = await post('memory-export', data.repo);
    if (current !== data || !await ask('导出工程记忆', {
      html: `仓库 <b>${esc(file.repo)}</b>，打码了 ${esc(masked)} 处。<br>文件含规矩、教训、命令、测试锁和根因原文摘要。分享前请再次检查。`,
      ok: '下载 JSON',
    })) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
    a.download = 'loop-memory-' + file.repo.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) + '.json';
    document.body.appendChild(a);
    try { a.click(); } finally { a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
  }
  async function forget(b) {
    const item = current.lessons.find(x => x.id === b.dataset.id && x.fp === b.dataset.fp);
    if (!item || !allowed() || !await ask('忘掉这条教训？', {
      html: esc(item.text) + (item.pinned ? '<br><b>对应的常驻规矩也会停用。</b>' : ''), ok: '忘掉',
    })) return;
    await vps('/flow/lessons', { method: 'POST', body: { action: 'lesson-forget', id: item.id, fp: item.fp } });
    await page();
  }

  // 预览只保存服务端返回的内容。换文件、目标或页面时，旧勾选和还在路上的响应一起失效。
  function invalidate() {
    plan = null;
    $('#mem-plan').hidden = true;
    $('#mem-rows').textContent = $('#mem-info').textContent = '';
    $('#mem-preview').disabled = !$('#mem-target').value || $('#mem-target').value === dirOption;
    return ++revision;
  }
  function closeImport() {
    if (writing) return;
    imported = null;
    invalidate();
    $('#mem-name').textContent = '';
    $('#mem-import').hidden = true;
  }
  async function read(file) {
    if (!file || !allowed() || writing) return;
    closeImport();
    const rev = revision;
    if (file.size > current.limit) throw Error('工程记忆文件过大，最多 768 KiB');
    let json;
    try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())); }
    catch { throw Error('文件读不出，请选 UTF-8 编码的 JSON 文件'); }
    if (rev !== revision) return;
    if (json?.kind !== 'loop.memory') throw Error('请选择工程记忆文件（loop.memory）');
    if (json.v !== 1) throw Error('不支持这个工程记忆文件版本，请使用第 1 版');
    const sections = Object.keys(names);
    if (typeof json.repo !== 'string' || !Number.isSafeInteger(json.exportedAt) ||
        sections.some(k => !Array.isArray(json[k])) || Object.keys(json).some(k => !['v', 'kind', 'repo', 'exportedAt', ...sections].includes(k)))
      throw Error('工程记忆文件格式不对，请选择完整的原始导出文件');
    imported = json;
    $('#mem-name').textContent = file.name;
    $('#mem-target').innerHTML = options(current, '请选择目标仓库');
    $('#mem-target').value = '';
    $('#mem-preview').disabled = true;
    $('#mem-import').hidden = false;
  }
  function describe(kind, x) {
    if (typeof x === 'string') return `<code>${esc(x)}</code>`;
    if (kind === 'rootcause') return jvRootCauses([x], esc, false);
    const rule = kind === 'rules';
    return `<b>${esc(x.title)}</b><p class="rl-text">${esc(x.text)}</p>` +
      (rule ? `<div class="muted small">${esc(RL_FORM[x.form][0])} · ${esc(x.keywords.join('、'))}</div>` +
        (x.verify ? lines([x.verify]) : '') : scope(x));
  }
  const names = { rules: '规矩', lessons: '教训', verify: '验收命令', locks: '测试锁', rootcause: '根因' };
  function column(state, title) {
    const rows = plan.rows.filter(r => r.state === state);
    return `<section><h4>${title} <span class="badge">${rows.length}</span></h4>${rows.map(r =>
      `<article class="mem-choice"><label><input type="checkbox" value="${r.index}" ${state === 'new' ? 'checked' : state === 'same' ? 'disabled' : ''}>${names[r.kind]}</label>
        ${describe(r.kind, r.item)}
        ${state === 'conflict' ? `<h5>${r.inFile ? '文件中的另一项' : '本地已有'}</h5>` + describe(r.kind, r.current) : ''}</article>`).join('')}</section>`;
  }
  function selected() {
    return Array.from($('#mem-rows').querySelectorAll('input:checked:not(:disabled)'), e => Number(e.value));
  }
  function count() {
    const n = selected().length;
    $('#mem-count').textContent = '已选择 ' + n + ' 项';
    $('#mem-apply').disabled = writing || !n;
  }
  async function preview() {
    const id = $('#mem-target').value;
    if (!allowed() || !id || !imported || writing) return;
    const rev = invalidate();
    $('#mem-preview').disabled = true;
    $('#mem-info').textContent = '正在比对…';
    try {
      const data = await post('memory-preview', id, { file: imported });
      if (rev !== revision) return;
      plan = data;
      $('#mem-info').textContent = '从 ' + data.from + ' 导入到 ' + rlRepo(data.repo) + '，打码了 ' + data.masked + ' 处。确认后才写入。';
      $('#mem-rows').innerHTML = column('new', '新增') + column('same', '已有相同') + column('conflict', '冲突');
      $('#mem-plan').hidden = false;
      count();
    } catch (e) { if (rev === revision) $('#mem-info').textContent = friendlyErr(e); }
    finally { if (rev === revision) $('#mem-preview').disabled = false; }
  }
  async function apply() {
    const p = plan, ids = selected();
    if (!p || !allowed() || !ids.length || writing || $('#mem-target').value !== p.repo) return;
    const cmd = ids.map(i => p.rows[i]).find(r => r.kind === 'verify');
    const ok = await ask('确认导入工程记忆？', {
      html: `将 ${ids.length} 项写入 <b>${esc(rlRepo(p.repo))}</b>。导入的规矩还要你另点同意。请只导入可信的文件。` +
        (cmd ? `<br><b>以后派单可能会执行以下命令，请仔细核对。</b>${lines([cmd.item])}` : ''), ok: '确认写入', // guard:ok lines() 整段 esc 后放进 pre
    });
    if (!ok || plan !== p || $('#mem-target').value !== p.repo || String(ids) !== String(selected())) return;
    const controls = ['apply', 'preview', 'target', 'repo', 'choose'].map(k => $('#mem-' + k));
    writing = true;
    controls.forEach(el => { el.disabled = true; });
    try {
      const result = await post('memory-import', p.repo, { token: p.token, selected: ids });
      if (cmd || ids.some(i => p.rows[i].kind === 'locks')) refreshDispatch(p.repo, cmd?.item);
      toast('已导入 ' + result.written + ' 项', 'ok');
    } catch (e) {
      invalidate();
      $('#mem-info').textContent = friendlyErr(e) + ' 请重新预览。';
      return;
    } finally {
      writing = false;
      controls.forEach(el => { el.disabled = false; });
    }
    await page(p.repo);
    fwLoad();
  }
  Object.assign(ACTS, {
    'mem-refresh': () => page(), 'mem-export': download, 'mem-forget': forget,
    'mem-choose': () => $('#mem-file').click(), 'mem-close': closeImport,
    'mem-preview': preview, 'mem-apply': apply,
  });
  document.addEventListener('change', async e => {
    const el = e.target;
    try {
      if (el.id === 'mem-repo' || el.id === 'mem-target') await select(el, el.id === 'mem-target');
      if (el.id === 'mem-file') { const file = el.files[0]; el.value = ''; await read(file); }
      if (el.closest?.('#mem-rows')) count();
    } catch (err) { toast(friendlyErr(err), 'err'); }
  });

  // 派单只读一个小列表。目标改变时立即撤掉旧勾选，轮询重画和迟到的答复不能把它带到另一份项目。
  const requests = new WeakMap();
  function refreshDispatch(repo, cmd) {
    if (cmd && FL.st?.verify) FL.st.verify[repo] = cmd;
    for (const box of [$('#fl-locks'), $('#lp-locks')]) {
      const prior = requests.get(box);
      if (!prior?.key || prior.repo && prior.repo !== repo) continue;
      // 不覆盖手填的命令，也不能让旧勾选套用到新锁。
      if (cmd && box.id === 'fl-locks' && prior.repo === repo && $('#fl-verify').value === prior.verify)
        $('#fl-verify').value = cmd;
      showLocks(box, null);
      showLocks(box, prior.target);
    }
  }
  function targetKey(t) {
    if (!t || t.nodeTag) return '';
    if (t.node && t.project) return String(new URLSearchParams({ node: t.node, project: t.project }));
    return t.cwd && t.cwd !== '~' ? String(new URLSearchParams({ cwd: t.cwd })) : '';
  }
  async function showLocks(box, target, refresh = false) {
    if (!box) return;
    const key = allowed() && targetKey(target);
    const prior = requests.get(box);
    if (key && key === prior?.key && (box.querySelector('input')?.checked || !refresh && prior.at + 30000 > Date.now())) return;
    const request = { key, target, at: Date.now() };
    requests.set(box, request);
    box.hidden = true;
    box.textContent = '';
    if (!key) return;
    try {
      const data = await vps('/flow/memory?locks=1&' + key);
      if (requests.get(box) !== request) return;
      request.repo = data.repo;
      request.verify = data.verify || '';
      if (box.id === 'fl-locks') {
        const field = $('#fl-verify');
        if (field.value === (prior?.key === key ? prior.verify || '' : '')) field.value = request.verify;
      }
      if (!data.locks.length) return;
      request.fields = { lock: data.locks, lockRepo: data.repo };
      box.innerHTML = `<label class="chk"><input type="checkbox" autocomplete="off"> 带上上次锁过的测试</label>
        <details><summary>${data.locks.length} 个路径</summary>${lines(data.locks)}</details>`;
      box.hidden = false;
    } catch { /* 目录可能还没输全，不能因此拦下正常派单 */ }
  }
  function pickLocks(box, target) {
    if (!box) return;
    const request = requests.get(box), input = box.querySelector('input'), checked = Boolean(input?.checked);
    return {
      fields: checked && request?.fields || {},
      same: () => checked ? !!request?.fields && requests.get(box) === request && request.key === targetKey(target) && input.checked
        : !box.querySelector('input')?.checked,
      sent: () => { if (checked) input.checked = false; },
    };
  }
  return { page, open, showLocks, pickLocks };
})();
