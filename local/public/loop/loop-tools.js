'use strict';
// 回环「技能与工具」页：上面是目录（最常用 / 官方注册表 / 搜索 + 贴 GitHub 链接添加），下面是三家对照表
// （行 = MCP 插件或 Skill，列 = Claude / Codex / 反重力）。数据走 /flow/tools、/flow/tools/catalog、/flow/tools/inspect。
// 密钥只在安装那一次请求里经过，页面不存、不回显；怎么显示、怎么说的纯函数在 loop-ux.js（LPUX.toolCell 等）。
(() => {
  if (!document.documentElement.hasAttribute('data-loop') || !window.LPT || !window.LPUX) return;
  const U = window.LPUX, TOOLS = Object.keys(U.TOOL_NAMES), LOCAL = 'local-pc';
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const $id = (x) => document.getElementById(x);
  const svg = (p, w = 18) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const I = {
    plug: svg('<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>'),
    book: svg('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M8 7h8M8 11h6"/>'),
    web: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
    stack: svg('<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>'),
    refresh: svg('<path d="M20 11a8 8 0 0 0-14.6-3.5L4 9M4 4v5h5M4 13a8 8 0 0 0 14.6 3.5L20 15M20 20v-5h-5"/>', 16),
    x: svg('<path d="M18 6 6 18M6 6l12 12"/>', 18),
    right: svg('<path d="m9 6 6 6-6 6"/>', 14),
    check: svg('<path d="m5 12 5 5 9-10"/>', 14),
    plus: svg('<path d="M12 5v14M5 12h14"/>', 14),
  };
  const TL = { node: get('lptl.node', null), request: 0, target: null, data: null, err: '', at: 0, loading: false, cat: null, catNote: '', catAt: 0, catLoading: false,
    tab: 'top', q: '', kind: 'all', more: false, gh: '', ghBusy: false, busy: '', html: '',
    // ⑥b 目录（服务端回包带 taxonomy 时才启用；旧服务端照旧三栏）：f = 当前筛选，items = 已读到的这一页（「更多」往后接）
    v2: false, tax: [], counts: {}, f: { cat: get('lptl.cat', 'top'), kind: 'all', side: get('lptl.side', 'official'), sort: get('lptl.sort', 'default'), offset: 0, scope: 'all' },
    items: [], total: 0, ratingNote: '', seq: 0, more2: false, chg: null, chgBusy: false };
  const fe = (e) => (typeof friendlyErr === 'function' ? friendlyErr(e) : e.message);
  const nodeOnly = () => typeof FL !== 'object' || !FL.st || FL.st.localExec === false;

  // ---- 机器：本机 / 执行机 / VPS（回环个人版只有本机，就不出切换） ----
  function machines() {
    const L = ((typeof FL === 'object' && FL.nodes) || []).filter((n) => n.name !== 'vps').map((n) => ({ v: n.name, name: n.name === LOCAL ? '本机' : n.name, off: n.online === false }));
    return nodeOnly() ? L : [{ v: '', name: 'VPS' }, ...L];
  }
  const changed = '电脑已切换或暂时连不上，请刷新并重新选好电脑再操作。';
  function curNode() {
    const list = machines();
    if (TL.node == null && list.length) TL.node = list.some(m => m.v === LOCAL) ? LOCAL : list[0].v;
    return list.some(m => m.v === TL.node) ? TL.node : null;
  }
  const machName = () => machines().find(x => x.v === curNode())?.name || '未选电脑';
  const isRemote = () => curNode() !== LOCAL;
  // 切换、失联或重新连上都换对象。即使很快切回同名电脑，之前的表和确认框也不能再用。
  function syncMachine() {
    const node = curNode(), off = machines().find(m => m.v === node)?.off;
    if (TL.target && TL.target.node === node && TL.target.off === off) return false;
    TL.target = { node, off }; TL.request++; TL.loading = false; TL.at = 0; TL.data = null; TL.busy = '';
    TL.err = node === null ? (TL.node ? '找不到原来选的电脑「' + TL.node + '」，请刷新或选择另一台。' : '还没读到电脑列表，请稍后刷新。')
      : off ? '这台电脑离线了。等它重新连上后点刷新。' : '';
    return true;
  }
  const same = target => Boolean(target && target === TL.target && target.node !== null && !target.off
    && machines().some(m => m.v === target.node && !m.off) && curNode() === target.node);
  const usable = target => same(target) && TL.data && !TL.err;
  const guard = target => { if (usable(target)) return true; toast(TL.err || '请先刷新并核对这台电脑的工具列表。', 'err'); return false; };
  const projects = () => { const n = curNode() || LOCAL; return [...(($id('fl-target') || {}).options || [])].filter((o) => o.value.startsWith(n + '/') && !/不可用/.test(o.textContent)).map((o) => ({ id: o.value.slice(n.length + 1), name: o.textContent.split(' · ').pop() })); };
  const rows = () => (same(TL.target) && TL.data?.matrix) || [];
  const rowOf = (key) => rows().find((r) => r.key === key);

  async function load(force) {
    syncMachine();
    const target = TL.target;
    if (!same(target)) { repaint(); return; }
    if (!force && (TL.loading || TL.data && Date.now() - TL.at < 30e3)) return;
    const request = ++TL.request;
    TL.loading = true;
    try {
      const data = await vps('/flow/tools' + (target.node ? '?node=' + encodeURIComponent(target.node) : ''));
      if (request !== TL.request || !same(target)) return;
      if (!Array.isArray(data?.matrix) || data.node !== (target.node || 'vps')) throw Error('没法核对这份列表来自哪台电脑，请重新读取。');
      TL.data = data; TL.err = '';
    } catch (e) { if (request === TL.request && same(target)) TL.err = fe(e); }
    finally {
      if (request === TL.request) { TL.loading = false; TL.at = Date.now(); repaint(); }
    }
  }
  // 出品方头像：控制面每天刷新时缓存了一份就用它，没有的（或控制面还是旧版）照旧自己连 GitHub
  async function loadIcons() {
    if (TL.icBusy || Date.now() - (TL.icAt || 0) < 600e3) return;
    TL.icBusy = true;
    try {
      const r = await vps('/flow/tools/catalog/icons' + (TL.icV ? '?v=' + encodeURIComponent(TL.icV) : ''));
      if (r && !r.same && r.icons) { TL.icons = r.icons; TL.icV = r.version || ''; repaint(); }
    } catch { /* 取不到不提示：图标照旧能显示 */ }
    finally { TL.icBusy = false; TL.icAt = Date.now(); }
  }
  async function loadCat(force) {
    if (TL.catLoading || (!force && TL.cat && Date.now() - TL.catAt < 600e3)) return;
    TL.catLoading = true; loadIcons();
    try {
      const r = await vps('/flow/tools/catalog' + (force ? '?force=1' : ''));
      TL.cat = r.items || []; TL.catNote = r.notice || ''; TL.upstream = r.upstream === true; // 目录是从上游拉的：这边不是维护者，不给下架入口
      TL.probe = r.probeNode && typeof r.probeNode === 'object' ? r.probeNode : null; // 只有维护目录的控制面会回这个字段
      TL.refresh = r.refresh && typeof r.refresh === 'object' ? r.refresh : null; // 同上：有它才给「立即刷新」
      if (TL.refresh && TL.refresh.running) watchRefresh();
      TL.sync = typeof r.upstream === 'boolean' ? { upstream: r.upstream, pulledAt: r.pulledAt, scanPending: r.scanPending } : null; // 本机控制面才回：目录跟不跟 VPS 走
      if (Array.isArray(r.taxonomy) && r.taxonomy.length) { TL.v2 = true; TL.tax = r.taxonomy; TL.counts = r.counts || {}; TL.countsAll = r.countsAll || null; }
    } catch (e) { if (!TL.cat) TL.cat = []; TL.catNote = '目录读不到：' + fe(e); }
    finally { TL.catLoading = false; TL.catAt = Date.now(); }
    if (TL.v2) { loadPolicy(); loadNomCount(); return loadV2(false); }
    repaint();
  }
  // ⑥b：按当前分类 / 种类 / 官方社区 / 排序 / 搜索读一页；append = 「更多」接在后面。后到的旧回包丢掉
  async function loadV2(append) {
    const seq = ++TL.seq, f = TL.f, q = TL.q.trim();
    if (!append) f.offset = 0;
    const qs = f.cat === 'top' && !q ? 'top=1' : U.catQuery({ ...f, cat: f.cat === 'top' || f.cat === 'all' ? '' : f.cat, q, ...(scoped() && { side: '' }) }); // 自己加的都算社区一侧，看「团队 / 我的」时不再分官方社区
    TL.more2 = true; repaint();
    try {
      const r = await vps('/flow/tools/catalog?' + qs);
      if (seq !== TL.seq) return;
      const got = r.items || [];
      TL.items = append ? [...TL.items, ...got] : got;
      TL.total = Number(r.total) || TL.items.length; TL.ratingNote = r.ratingNote || '';
      if (r.counts) { TL.counts = r.counts; TL.countsAll = r.countsAll || null; }
      const seen = new Map((TL.cat || []).map((x) => [String(x.id || x.name), x])); // 对照表的「升级」、添加按钮都从 TL.cat 找
      for (const x of got) seen.set(String(x.id || x.name), x);
      TL.cat = [...seen.values()]; TL.catNote = r.notice || '';
    } catch (e) { if (seq === TL.seq) TL.catNote = '目录读不到：' + fe(e); }
    finally { if (seq === TL.seq) { TL.more2 = false; repaint(); } }
  }
  // 立即刷新：点了以后服务端在后台跑几分钟，这边每 15 秒问一次状态，跑完重读目录和最近更新
  function watchRefresh() {
    clearTimeout(TL.refT);
    TL.refT = setTimeout(async () => {
      let r = null;
      try { r = (await vps('/flow/tools/catalog?limit=1')).refresh || null; } catch { /* 下一拍再问 */ }
      if (!r || r.running) { if (r) TL.refresh = r; return watchRefresh(); }
      TL.refresh = r;
      if (r.last && r.last.ok === false) toast('目录刷新没跑完：' + (r.last.error || '原因不明'), 'err');
      else if (!r.last) toast('这一轮刷新中断了（服务重启过），需要的话再点一次', 'err'); // 重启后状态是空的，不能当成跑完
      else toast('目录刷新完了', 'ok');
      loadCat(true); if (TL.chg) loadChanges();
    }, 15000);
  }
  async function refreshNow() {
    if (!(await ask('现在就刷新目录吗？', { text: '按收录标准把目录里每一条重查一遍，一般要几分钟，期间目录照常能用。平时每天凌晨 3 点自动刷新一次。', ok: '立即刷新' }))) return;
    try { await post({ action: 'catalog-refresh', id: 'all' }); TL.refresh = { ...TL.refresh, running: true }; repaint(); watchRefresh(); toast('已开始刷新，跑完会提示', 'ok'); }
    catch (e) { toast(fe(e), 'err'); }
  }
  const fmtAt = (t) => new Date(t).toLocaleDateString() + ' ' + (typeof fcTime === 'function' ? fcTime(t) : new Date(t).toLocaleTimeString());
  // 回环没接 VPS 公共目录时：一次性的接法。登记要在 VPS 控制台窗口里点（节点令牌只能那边发），这里只讲步骤
  function syncHowto() {
    ask('让回环跟着 VPS 的目录走', { ok: '知道了', cancel: '关闭', html: '接上以后，目录跟着 VPS 每天凌晨 3 点的刷新走，本机每 6 小时同步一次；「立即刷新」在 VPS 控制台窗口的「服务器」页。<br><br>'
      + '1. 在 VPS 控制台窗口的「AI」页点「本机节点设置」，在「远程执行节点」里给回环起一个单独的节点名，点「登记远程节点」，保存生成的登记文件。<br>'
      + '2. 把登记文件改名为 <code>plan-node.json</code>，放进回环的网关目录 <code>%APPDATA%\\VPSCLoop\\control\\gateway\\</code>（用复制，别用剪切：复制进去才继承这个目录「只给自己可读」的权限；含节点令牌，原件随后删掉）。<br>'
      + '3. 在同一目录的 <code>gateway.json</code> 里加一项 <code>"planControlPort": 17690</code>，重启回环。<br><br>'
      + '之后要 VPS 控制台开着（隧道连着），回环才同步得到。' });
  }
  async function loadChanges() {
    if (TL.chgBusy) return;
    TL.chgBusy = true; repaint();
    try { const r = await vps('/flow/tools/catalog/changes?limit=10'); TL.chg = Array.isArray(r) ? r : r.changes || []; }
    catch (e) { TL.chg = []; toast('最近更新读不到：' + fe(e), 'err'); }
    // 手动下架的清单：旧服务端没有这个接口，读不到就当没有
    try { const o = TL.upstream || !TL.pol ? [] : await vps('/flow/tools/catalog/overrides'); TL.ovr = Array.isArray(o) ? o : o.items || []; } catch { TL.ovr = []; }
    TL.chgBusy = false; repaint();
  }
  // ⑥c：收录标准，按三组列出来；每条带编号，体检没过时说的就是这个编号
  // ---- ⑥c 提名 / 自家目录 / 待审 / 问题上报（服务端有 /flow/tools/nominations 才启用） ----
  const scoped = () => TL.nomOn && (TL.f.scope === 'own' || TL.f.scope === 'team');
  const keeper = () => !TL.upstream && !nodeOnly(); // 这台控制面自己维护公共目录：能同意提名、看上报
  async function loadNomCount() {
    try { TL.nomCount = U.nomCounts(await vps('/flow/tools/nominations?count=1')); TL.nomOn = true; }
    catch { TL.nomOn = false; }
    repaint();
  }
  async function loadNomBox(box) {
    TL.nomBox = box; TL.nomBusy = true; repaint();
    try { const r = await vps('/flow/tools/nominations?box=' + box); if (TL.nomBox === box) TL.nomList = Array.isArray(r) ? r : r.items || []; }
    catch (e) { TL.nomList = []; toast('读不到：' + fe(e), 'err'); }
    finally { TL.nomBusy = false; repaint(); }
  }
  const nomRefresh = () => { loadNomCount(); if (TL.nomBox) loadNomBox(TL.nomBox); };
  const checksHtml = (checks, onlyBad) => { const L = U.checkRows(checks).filter((c) => !onlyBad || !c.ok); return L.length ? `<ul class="lptl-chk">${L.map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? I.check : I.x}<code>${esc(c.rule)}</code><span>${esc(c.detail || (c.ok ? '通过' : '没过'))}</span></li>`).join('')}</ul>` : ''; };
  const nomBadge = (n) => { const [k, t, tip] = U.nomState(n); return `<em class="lptl-b ${k}">${esc(t)}</em>${tip ? `<small>${esc(tip)}</small>` : ''}`; };
  function nomRow(n) {
    const box = TL.nomBox, name = esc(n.title || String(n.url || n.entryId || n.id).replace(/^https?:\/\/github\.com\//, ''));
    if (box === 'reports') {
      const kind = (U.REPORT_KINDS.find((k) => k[0] === n.kind) || [])[1] || '其他';
      return `<div class="lptl-nomi${n.seen ? ' seen' : ''}"><b>${name}<em class="lptl-b ${n.kind === 'malicious' ? 'warn' : 'dim'}">${esc(kind)}</em></b>${n.note ? `<span>${esc(n.note)}</span>` : ''}<small>${n.from ? '来自 ' + esc(n.from === 'owner' ? '这台控制面' : n.from) : ''}</small>
        <span class="lptl-noma"><button type="button" class="lpsc-link" data-tl="nom-item" data-id="${esc(n.entryId || '')}">看这一条</button>${n.seen ? '' : `<button type="button" class="lpsc-link" data-tl="nom-seen" data-id="${esc(n.id)}">已看</button>`}</span></div>`;
    }
    if (box === 'review') {
      return `<div class="lptl-nomi"><b>${name}${n.nominators > 1 ? `<em class="lptl-b dim">${n.nominators} 人提名</em>` : ''}</b><small>${esc(n.url || '')}</small>${n.note ? `<span>备注：${esc(n.note)}</span>` : ''}
        <details><summary>${esc(U.checkSummary(n.checks) || '体检结果')}</summary>${checksHtml(n.checks)}</details>
        <span class="lptl-noma"><button type="button" class="lpsc-soft" data-tl="nom-ok" data-id="${esc(n.id)}" data-title="${name}">收进公共目录</button><button type="button" class="lpsc-link" data-tl="nom-no" data-id="${esc(n.id)}" data-title="${name}">不收</button></span></div>`;
    }
    return `<div class="lptl-nomi"><b>${name}</b><span class="lptl-noms">${nomBadge(n)}</span><small>${esc(n.url || '')}</small>${n.status === 'failed' ? checksHtml(n.checks, true) : ''}
      ${U.nomOpenId(n) ? `<span class="lptl-noma"><button type="button" class="lpsc-link" data-tl="nom-item" data-id="${esc(U.nomOpenId(n))}">安装</button>${n.status === 'approved' || !n.entryId ? '' : `<button type="button" class="lpsc-link" data-tl="own-rm" data-id="${esc(n.entryId)}" data-title="${name}">从我的目录拿掉</button>`}</span>` : ''}</div>`;
  }
  function nomHtml() {
    const c = TL.nomCount || {}, k = keeper();
    const tab = (v, label, n) => `<button type="button" role="tab" aria-selected="${TL.nomBox === v}" data-tl="nom-box" data-v="${v}">${label}${n ? `<small>${n}</small>` : ''}</button>`;
    const empty = { mine: '还没提名过。贴一个 GitHub 仓库链接，点「体检后加入目录」。', review: '没有等你看的提名。', reports: '没有人上报问题。' }[TL.nomBox];
    return `<div class="lptl-nom"><div class="lpsc-tabs" role="tablist" aria-label="提名">${tab('mine', '我的提名', c.mine)}${k || c.review ? tab('review', '待审提名', c.review) : ''}${k || c.reports ? tab('reports', '问题上报', c.reports) : ''}</div>
      ${!TL.nomBox ? '' : TL.nomBusy ? '<p class="lpsc-none">正在读…</p>' : (TL.nomList || []).length ? TL.nomList.map(nomRow).join('') : `<p class="lpsc-none">${empty}</p>`}</div>`;
  }
  // 提名：贴链接 → 体检（异步，几十秒到几分钟）→ 过了进我的目录；勾了公共的再等维护者点头
  function openNominate(url) {
    const where = TL.upstream ? '体检在目录维护者那边跑，会把这个链接和备注发过去。' : nodeOnly() ? '只在这台电脑上查仓库和安全公告，没法在沙箱里试跑，条目会标「没试跑过」。' : '';
    const canPublic = TL.upstream || !nodeOnly();
    const d = dialog('体检后加入目录', `${dlgHead('体检后加入目录')}
      <p class="lptl-desc">按<button type="button" class="lpsc-link" data-f="policy">收录标准</button>逐条检查这个仓库，过了就进「我的」目录，以后每天复查。</p>
      <div class="lptl-nf"><label class="lpsc-fl">GitHub 仓库链接<input name="url" value="${esc(url)}" maxlength="300" spellcheck="false" autocomplete="off" placeholder="https://github.com/owner/repo"></label>
        ${canPublic ? `<label class="lpsc-ck"><input type="checkbox" name="pub"> 同时提名到公共目录${keeper() ? '' : '（要目录维护者同意）'}</label>
        <label class="lpsc-fl">备注（选填）<input name="note" maxlength="200" autocomplete="off" placeholder="一句话说它是干什么的、为什么值得收"></label>` : ''}
        ${where ? `<p class="lptl-note">${esc(where)}</p>` : ''}</div>
      <div class="lptl-ns" hidden></div>
      <p class="lpsc-ferr" role="alert" hidden></p>
      <div class="lpsc-ff"><button type="button" class="lpsc-soft" data-f="close">关闭</button><button type="submit" class="lpsc-new">开始体检</button></div>`);
    const f = d.querySelector('form'), err = d.querySelector('.lpsc-ferr'), st = d.querySelector('.lptl-ns'), btn = f.querySelector('[type=submit]');
    let timer = 0, entryId = '';
    d.addEventListener('close', () => clearTimeout(timer));
    d.addEventListener('click', (e) => { if (e.target.closest('[data-f="policy"]')) openPolicy(); });
    const show = (n) => { st.hidden = false; st.innerHTML = `<p class="lptl-noms">${nomBadge(n)}</p>${U.nomDone(n) ? checksHtml(n.checks) : ''}`; };
    async function poll(id, left) {
      let n = null;
      try { const r = await vps('/flow/tools/nominations?box=mine'); n = (Array.isArray(r) ? r : r.items || []).find((x) => x.id === id) || null; } catch { /* 下一轮再看 */ }
      if (!d.isConnected) return;
      if (n) show(n);
      if (n && U.nomDone(n)) {
        nomRefresh(); if (U.nomPassed(n)) loadV2(false);
        entryId = U.nomOpenId(n);
        btn.disabled = !entryId; btn.textContent = entryId ? '现在安装' : n.status === 'failed' ? '体检没过' : '现在装不了'; return;
      }
      if (left <= 0) { btn.textContent = '还在体检'; err.textContent = '还没出结果。可以先关掉，回头在「我的提名」里看。'; err.hidden = false; return; }
      timer = setTimeout(() => poll(id, left - 1), 3000);
    }
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); err.hidden = true;
      if (entryId) { d.close(); return openItem(entryId); }
      const u = f.url.value.trim();
      if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+/.test(u)) { err.textContent = '贴一个 github.com 的仓库链接。'; err.hidden = false; return; }
      btn.disabled = true; btn.textContent = '正在体检…'; d.querySelector('.lptl-nf').hidden = true;
      try {
        const r = await post({ action: 'nominate', url: u, ...(f.pub && f.pub.checked && { toPublic: true }), ...(f.note && f.note.value.trim() && { note: f.note.value.trim() }) });
        const n = r.nomination || r; TL.gh = ''; show(n); poll(n.id, 100);
      } catch (x) { err.textContent = fe(x); err.hidden = false; btn.disabled = false; btn.textContent = '开始体检'; d.querySelector('.lptl-nf').hidden = false; }
    });
  }
  async function openItem(id) {
    const target = TL.target;
    if (!id) return;
    try { const it = await vps('/flow/tools/catalog/item?id=' + encodeURIComponent(id)); if (!guard(target)) return; if (it.kind === 'set') return openSet(id); openInstall(it); }
    catch (e) { toast('这一条读不到：' + fe(e), 'err'); }
  }
  async function nomAct(a, b) {
    const id = b.dataset.id, title = b.dataset.title || '';
    try {
      if (a === 'nom-ok') { if (!(await ask(`把「${title}」收进公共目录吗？`, { text: '所有用这份目录的机器都会看到它，之后每天按收录标准复查。', ok: '收进公共目录' }))) return; await post({ action: 'nomination-approve', id }); toast('已收进公共目录', 'ok'); loadV2(false); }
      else if (a === 'nom-no') { if (!(await ask(`不收「${title}」？`, { text: '提名的人自己的目录里还留着它，只是不进公共目录。', ok: '不收' }))) return; await post({ action: 'nomination-decline', id }); toast('已标成不收', 'ok'); }
      else if (a === 'nom-seen') await post({ action: 'report-seen', id });
      else if (a === 'own-rm') { if (!(await ask(`把「${title}」从我的目录拿掉？`, { text: '已经装上的不受影响，只是目录里不再列它。', ok: '拿掉' }))) return; await post({ action: 'own-remove', id }); toast('已从我的目录拿掉', 'ok'); loadV2(false); }
      nomRefresh();
    } catch (e) { toast(fe(e), 'err'); }
  }

  // 旧服务端没有这个接口：读不到就不显示「收录标准」和下架入口（TL.pol 留空）
  async function loadPolicy() {
    if (TL.polBusy || TL.pol) return;
    TL.polBusy = true;
    try { const p = await vps('/flow/tools/catalog/policy'); if (p && Array.isArray(p.rules)) { TL.pol = p; repaint(); } } catch { /* 旧服务端 */ }
    finally { TL.polBusy = false; }
  }
  function openPolicy() {
    const p = TL.pol; if (!p) return;
    const G = U.policyGroups(p.rules);
    dialog('收录标准', `${dlgHead('收录标准')}
      <p class="lptl-desc">目录里每一条都按下面这些规则自动检查，每天复查一遍。提名的仓库走的也是同一套。${p.version ? `<small>第 ${esc(String(p.version))} 版</small>` : ''}</p>
      <div class="lptl-pol">${G.length ? G.map((g) => `<section><h3>${esc(g.name)}${g.note ? `<small>${esc(g.note)}</small>` : ''}</h3>
        ${g.rules.map((r) => `<div class="lptl-rule"><code>${esc(r.id)}</code><span><b>${esc(r.title || r.id)}${r.level ? `<em class="lptl-b ${/严重/.test(r.level) ? 'warn' : 'dim'}">${esc(r.level)}</em>` : ''}</b>${r.text ? `<span>${esc(r.text)}</span>` : ''}</span></div>`).join('')}</section>`).join('') : '<p class="lpsc-none">这一版没有带规则。</p>'}</div>
      <div class="lpsc-ff"><button type="button" class="lpsc-new" data-f="close">知道了</button></div>`);
  }
  // 试跑机器由维护者指定（节点自己说有沙箱不算数）；只列执行机，VPS 控制面自己和这台电脑不跑别人的代码
  function openProbe() {
    const cur = (TL.probe && TL.probe.name) || '', L = machines().filter((m) => m.v && m.v !== LOCAL);
    const opt = (v, label, note) => `<label class="lpsc-ck"><input type="radio" name="pn" value="${esc(v)}"${v === cur ? ' checked' : ''}> ${esc(label)}${note ? `<small>${esc(note)}</small>` : ''}</label>`;
    const d = dialog('试跑机器', `${dlgHead('新插件在哪台机器上试跑')}
      <p class="lptl-desc">每天刷新时新发现的插件，要先在一台带沙箱的 Linux 机器上真起一次、能列出工具才上架。选一台你信得过的执行机。</p>
      <div class="lptl-pn">${L.map((m) => opt(m.v, m.name, m.off ? '现在不在线' : '')).join('')}${opt('', '先不指定', '新发现的插件留着不上架')}</div>
      ${L.length ? '' : '<p class="lptl-note">还没有登记执行机。</p>'}
      <p class="lpsc-ferr" role="alert" hidden></p>
      <div class="lpsc-ff"><button type="button" class="lpsc-soft" data-f="close">取消</button><button type="submit" class="lpsc-new">保存</button></div>`);
    const f = d.querySelector('form'), err = d.querySelector('.lpsc-ferr');
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); err.hidden = true;
      const id = (f.querySelector('[name=pn]:checked') || {}).value || '';
      const btn = f.querySelector('[type=submit]'); btn.disabled = true;
      try { await vps('/flow/tools', { method: 'POST', body: { action: 'catalog-probe-node', id } }); d.close(); toast(id ? `试跑机器设成「${id}」` : '已取消指定试跑机器', 'ok'); loadCat(true); }
      catch (x) { err.textContent = fe(x); err.hidden = false; btn.disabled = false; }
    });
  }
  async function relist(id, title) {
    if (!(await ask(`把「${title || id}」恢复上架吗？`, { text: '之后它和其他条目一样，每天按收录标准复查。', ok: '恢复上架' }))) return;
    try { await post({ action: 'catalog-relist', id }); toast('已恢复上架', 'ok'); TL.chg = null; await Promise.all([loadChanges(), loadV2(false)]); }
    catch (e) { toast('没恢复成：' + fe(e), 'err'); }
  }
  const repaint = () => { if (window.LPT && LPT.mode === 'tools') paint($id('lp-pg')); };
  function post(body, target) {
    if (body.action.startsWith('tools-')) {
      if (!usable(target)) throw Error(changed);
      if (body.project && !projects().some(p => p.id === body.project)) throw Error('这个文件夹已移除，请重新选择。');
    }
    return vps('/flow/tools', { method: 'POST', body: { ...body, ...(target?.node && { node: target.node }) } });
  }
  // 可信级别由服务端判：它判成「个人仓库」而页面没带确认（比如注册表暂时拉不到，认不出来源）时，问一句再发
  async function postAck(body, target) {
    try { return await post(body, target); } catch (e) {
      if (body.ackCommunity || !/个人仓库/.test(String((e && e.message) || ''))) throw e;
      if (!(await ask('这是个人仓库的插件，继续吗？', { text: '它会在这台机器上运行，能接触你给它的账号。', ok: '继续' }))) throw e;
      return post({ ...body, ackCommunity: true }, target);
    }
  }

  // ---- 画页面 ----
  const trustTag = (t) => (U.TRUST_NAME[t] ? `<em class="lptl-t ${t}">${U.TRUST_NAME[t]}</em>` : '');
  function catHtml() {
    if (!TL.cat) return '<p class="lpsc-none">正在读目录…</p>';
    const all = U.catFilter(TL.cat, TL.tab, TL.q), list = TL.more || TL.q ? all.slice(0, 60) : all.slice(0, 6);
    if (!all.length) return `<p class="lpsc-none">${TL.q ? '目录里没搜到。知道仓库地址的话，贴到下面直接添加。' : TL.tab === 'reg' ? '官方注册表暂时拉不到，先看「最常用」，或者贴 GitHub 链接。' : '目录是空的。'}</p>`;
    return `<div class="lptl-cards">${list.map((it) => {
      const has = U.catInstalled(it, rows());
      return `<div class="lptl-card">${iconHtml(it)}
        <span class="lpsc-tb"><b>${esc(it.title || it.name)}${trustTag(it.trust)}</b><span>${esc(it.description || '')}</span>
        <small>${esc([it.category, it.pin ? '版本 ' + it.pin : '', it.repo].filter(Boolean).join(' · '))}</small></span>
        ${has ? `<span class="lptl-has">${I.check}已装</span>` : `<button type="button" class="lpsc-soft lptl-add" data-tl="add" data-id="${esc(it.id || it.name)}">${I.plus}添加</button>`}</div>`;
    }).join('')}</div>${all.length > list.length ? `<p class="lpsc-more-t"><button type="button" class="lpsc-link" data-tl="more">全部 ${all.length} 个 ${I.right}</button></p>` : ''}`;
  }
  // 图标：出品方的 GitHub 头像（取不到就是首字 + 固定底色），右下角标种类；目录卡片、对照表、套装弹窗都用这一个
  const KIND_IC = { mcp: I.plug, remote: I.web, skill: I.book, set: I.stack };
  function iconHtml(it) {
    const x = U.iconInfo(it, TL.icons);
    return `<span class="lptl-ic ${x.kind}" style="--h:${x.hue}" aria-hidden="true"><b>${esc(x.text)}</b>${x.src ? `<img src="${esc(x.src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}<i class="lptl-ick" title="${U.KIND_NAME[x.kind]}">${KIND_IC[x.kind]}</i></span>`;
  }
  // 对照表的一行没有仓库地址：到目录里按目录 id 或名字找回那一条
  // 已归档、建议换装的行：catalog.id 指的是替换它的那一条，不能拿来给旧包挂上新出品方的头像
  const rowCat = (r) => { const swap = r.catalog && r.catalog.replaceWith; return (!swap && (TL.cat || []).find((x) => (r.catalog && x.id === r.catalog.id) || x.name === r.name)) || {}; };
  const rowIcon = (r) => { const c = rowCat(r); return iconHtml({ ...r, repo: r.repo || c.repo, title: c.title || r.name }); };
  // 头像加载失败（断网、组织没头像）：拿掉图片，露出底下的首字
  document.addEventListener('error', (e) => { const t = e.target; if (t && t.tagName === 'IMG' && t.parentNode && t.parentNode.classList && t.parentNode.classList.contains('lptl-ic')) t.remove(); }, true);

  // ---- ⑥b 目录：左边分类，上面 种类 / 官方社区 / 排序，卡片带徽标；套装点开挑成员 ----
  const catName = (id) => (TL.tax.find((c) => c.id === id) || {}).name || id || '';
  const badgeHtml = (it) => U.catBadges(it).map(([k, t, tip]) => `<em class="lptl-b ${k}"${tip ? ` title="${esc(tip)}"` : ''}>${esc(t)}</em>`).join('');
  function card2(it) {
    const isSet = it.kind === 'set', has = !isSet && U.catInstalled(it, rows());
    const sub = [U.KIND_NAME[U.iconKind(it)], catName(it.cat), isSet ? `${it.memberCount || 0} 个 Skill` : it.pin ? '版本 ' + String(it.pin).slice(0, 12) : '', it.repo].filter(Boolean).join(' · ');
    const btn = isSet ? `<button type="button" class="lpsc-soft lptl-add" data-tl="set" data-id="${esc(it.id)}">挑成员 ${I.right}</button>`
      : has ? `<span class="lptl-has">${I.check}已装</span>` : `<button type="button" class="lpsc-soft lptl-add" data-tl="add" data-id="${esc(it.id || it.name)}">${I.plus}添加</button>`;
    const plain = it.description || (U.toolPlainDesc ? U.toolPlainDesc(it) : '');
    return `<div class="lptl-card">${iconHtml(it)}
      <span class="lpsc-tb"><b>${esc(it.title || it.name)}</b><span class="lptl-bs">${badgeHtml(it)}</span><span>${esc(plain)}</span>${sub ? `<details class="lptl-sub-tech"><summary>技术说明</summary><small>${esc(sub)}</small></details>` : ''}</span>${btn}</div>`;
  }
  function catV2Html() {
    const f = TL.f, searching = Boolean(TL.q.trim()), top = f.cat === 'top' && !searching;
    const n = (cat) => U.catCount(TL.counts, cat, f.kind, top ? '' : f.side, TL.countsAll);
    const rail = (v, label, c) => `<button type="button" role="tab" aria-selected="${!searching && f.cat === v}" data-tl="cat" data-v="${esc(v)}"><span>${esc(label)}</span>${c != null ? `<small>${c}</small>` : ''}</button>`;
    const seg = (key, L) => L.map(([v, t]) => `<button type="button" role="radio" aria-checked="${f[key] === v}" data-tl="f" data-k="${key}" data-v="${v}">${t}</button>`).join('');
    const bar = top ? '' : `<div class="lptl-fbar"><div class="lptl-seg" role="radiogroup" aria-label="种类">${seg('kind', U.CAT_KINDS)}</div>
        ${scoped() ? '' : `<div class="lptl-seg" role="radiogroup" aria-label="官方还是社区">${seg('side', U.CAT_SIDES)}</div>`}
        ${TL.nomOn ? `<div class="lptl-seg" role="radiogroup" aria-label="哪一份目录">${seg('scope', U.CAT_SCOPES)}</div>` : ''}<span class="lp-grow"></span>
        <label class="lptl-sort">排序<select data-tl-sort aria-label="排序">${U.CAT_SORTS.map(([v, t]) => `<option value="${v}"${f.sort === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label></div>
      ${f.sort === 'rating' ? `<p class="lptl-note">${esc(TL.ratingNote || '按公开数据算的口碑分，不是用户评价')}</p>` : ''}`;
    const scene = U.sceneOf ? U.sceneOf(f.cat) : null;
    const title = searching ? `搜「${TL.q.trim()}」` : top ? '最常用' : f.cat === 'all' ? '全部' : scene ? scene[1] : catName(f.cat);
    // O5 按场景找：大众说法，点了按几个现有分类一起列（loop-ux.js CAT_SCENES）
    const scenes = U.CAT_SCENES ? `<div class="lptl-scn" role="group" aria-label="按场景找"><span class="lptl-scn-l">按场景找</span>${U.CAT_SCENES.map(([id, name, cats]) => `<button type="button" data-tl="cat" data-v="scn:${id}" aria-pressed="${!searching && f.cat === 'scn:' + id}" title="${esc(cats.map(catName).join('、'))}">${esc(name)}</button>`).join('')}</div>` : '';
    const list = TL.items.length ? `<div class="lptl-cards">${TL.items.map(card2).join('')}</div>`
      : `<p class="lpsc-none">${TL.more2 ? '正在读…' : searching ? '目录里没搜到。知道仓库地址的话，贴到下面直接添加。' : f.side === 'official' && !top ? '这一类还没有官方出的，切到「社区」看看。' : '这一类还没有。'}</p>`;
    const more = !top && TL.items.length < TL.total ? `<p class="lpsc-more-t"><button type="button" class="lpsc-link" data-tl="more2"${TL.more2 ? ' disabled' : ''}>${TL.more2 ? '正在读…' : `再看 ${Math.min(U.CAT_PAGE, TL.total - TL.items.length)} 个（共 ${TL.total}）`} ${I.right}</button></p>` : '';
    const latest = TL.chg && TL.chg[0];
    const chg = `<details class="lptl-chg"${TL.chg ? ' open' : ''}><summary data-tl="chg">最近更新${latest ? `：${esc(U.changeText(latest))}` : ''}</summary>${!TL.chg ? `<p class="lpsc-none">${TL.chgBusy ? '正在读…' : ''}</p>`
      : TL.chg.length ? TL.chg.map((c) => `<div class="lptl-chgi"><b>${esc(typeof fcTime === 'function' ? new Date(c.at).toLocaleDateString() + ' ' + fcTime(c.at) : String(c.at))}</b><span>${esc(U.changeText(c))}</span>
        ${[...(c.delisted || []).map(U.delistText), ...(c.added || []).slice(0, 8).map((x) => `新增「${x.title}」`), ...(c.upgraded || []).slice(0, 5).map((x) => `「${x.title}」${x.from} → ${x.to}`),
          ...(c.rejected || []).slice(0, 5).map((x) => `没收「${x.title}」${x.reason ? '：' + x.reason : ''}${(x.rules || []).length ? '（' + x.rules.join('、') + '）' : ''}`)]
          .map((t) => `<small>${esc(t)}</small>`).join('')}</div>`).join('') : '<p class="lpsc-none">还没有刷新记录。</p>'}
        ${TL.chg && (TL.ovr || []).length ? `<div class="lptl-chgi lptl-ovr"><b>你手动下架的 ${TL.ovr.length} 条</b>${TL.ovr.map((x) => `<small>「${esc(x.title || x.id)}」${x.reason ? '：' + esc(x.reason) : ''}
          <button type="button" class="lpsc-link" data-tl="relist" data-id="${esc(x.id)}" data-title="${esc(x.title || '')}">恢复上架</button></small>`).join('')}</div>` : ''}</details>
      ${TL.pol ? '<p class="lptl-note lptl-pol-l"><button type="button" class="lpsc-link" data-tl="policy">收录标准</button>：什么样的能进目录、出了问题怎么处理</p>' : ''}
      ${TL.pol && TL.probe && !TL.upstream && !nodeOnly() ? ((p) => `<p class="lptl-note lptl-pol-l${p.warn ? ' lptl-pn-w' : ''}">${esc(p.text)} <button type="button" class="lpsc-link" data-tl="probe">${TL.probe.name ? '换一台' : '指定'}</button></p>`)(U.probeText(TL.probe)) : ''}
      ${TL.pol && TL.refresh && !TL.upstream && !nodeOnly() ? ((p) => `<p class="lptl-note lptl-pol-l${p.warn ? ' lptl-pn-w' : ''}">${esc(p.text)} ${p.running ? '' : '<button type="button" class="lpsc-link" data-tl="refresh-now">立即刷新</button>'}</p>`)(U.refreshText(TL.refresh)) : ''}
      ${((p) => p ? `<p class="lptl-note lptl-pol-l${p.warn ? ' lptl-pn-w' : ''}">${esc(p.text)}${p.howto ? ' <button type="button" class="lpsc-link" data-tl="sync-howto">怎么接</button>' : ''}</p>` : '')(U.syncText(TL.sync, fmtAt))}`;
    return `<div class="lptl-cat2"><nav class="lptl-rail" role="tablist" aria-label="分类">${rail('top', '最常用', null)}${rail('all', '全部', n(''))}
        ${TL.tax.map((c) => rail(c.id, c.name, n(c.id))).join('')}</nav>
      <div class="lptl-cm2">${scenes}<h2 class="lptl-h2">${esc(title)}</h2>${bar}${list}${more}${chg}</div></div>`;
  }
  // 套装：读详情，列成员，挑一个走正常的 Skill 安装（锁同一个提交号）
  async function openSet(id) {
    const target = TL.target;
    let s;
    try { s = await vps('/flow/tools/catalog/item?id=' + encodeURIComponent(id)); } catch (e) { return toast(fe(e), 'err'); }
    if (!guard(target)) return;
    const M = s.members || [];
    const d = dialog('挑要装的 Skill', `${dlgHead(`「${esc(s.title || s.name)}」里有 ${M.length} 个 Skill`, iconHtml({ ...s, kind: 'set' }))}
      ${s.description ? `<p class="lptl-desc">${esc(s.description)}</p>` : ''}<p class="lptl-bs">${badgeHtml(s)}</p>
      <input class="lpsc-q lptl-setq" placeholder="在这 ${M.length} 个里找" aria-label="在套装里找">
      <div class="lptl-pick">${M.map((m, i) => `<button type="button" class="lptl-pk" data-i="${i}" data-s="${esc((m.name + ' ' + (m.descriptionZh || '') + ' ' + (m.description || '')).toLowerCase())}"><span class="lpsc-tb"><b>${esc(m.name)}</b><span>${esc(m.descriptionZh || m.description || '')}</span></span>${I.right}</button>`).join('')}</div>
      <div class="lpsc-ff"><button type="button" class="lpsc-soft" data-f="close">关闭</button></div>`);
    d.querySelector('.lptl-setq').addEventListener('input', (e) => { const q = e.target.value.trim().toLowerCase(); d.querySelectorAll('.lptl-pk').forEach((b) => { b.hidden = Boolean(q) && !b.dataset.s.includes(q); }); });
    d.addEventListener('click', (e) => {
      const b = e.target.closest('.lptl-pk'); if (!b) return;
      const m = M[Number(b.dataset.i)]; d.close(); if (!guard(target)) return;
      openInstall({ kind: 'skill', name: m.name, title: m.name, dirName: m.dirName || m.name, subdir: m.subdir || '', description: m.descriptionZh || m.description || '',
        repo: s.repo, commit: s.commit, pin: s.pin, trust: s.trust, license: s.license, files: m.files });
    });
  }
  function cellHtml(row, t) {
    const v = U.toolCell(row.cells && row.cells[t]), tip = v.tip ? ` title="${esc(v.tip)}"` : '';
    const label = `${U.TOOL_NAMES[t]}：${v.t}`;
    if (v.act === 'sync') return `<button type="button" class="lptl-c can" data-tl="sync" data-key="${esc(row.key)}" data-tool="${t}" aria-label="${esc(label)}"${tip}${TL.busy ? ' disabled' : ''}>${v.t}</button>`;
    if (v.act === 'open') return `<button type="button" class="lptl-c ${v.k}" data-tl="open" data-key="${esc(row.key)}" aria-label="${esc(label)}"${tip}>${v.k === 'ok' ? I.check : ''}${v.t}</button>`;
    return `<span class="lptl-c ${v.k}" aria-label="${esc(label)}"${tip}>${v.t}</span>`;
  }
  function matrixHtml() {
    const d = TL.data;
    if (!d) return TL.err ? '' : '<p class="lpsc-none">正在读这台机器上三家的配置…</p>';
    const all = rows(), n = (k) => all.filter((r) => r.kind === k).length;
    const list = all.filter((r) => TL.kind === 'all' || r.kind === TL.kind).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'mcp' ? -1 : 1) || String(a.name).localeCompare(String(b.name)));
    const tab = (v, label, c) => `<button role="tab" aria-selected="${TL.kind === v}" data-tl="kind" data-v="${v}">${label}<small>${c}</small></button>`;
    const head = `<div class="lptl-row lptl-hd" role="row"><span role="columnheader">这台机器上装了的</span>${TOOLS.map((t) => {
      const acc = (d.accounts && d.accounts[t]) || [], err = d.errors && d.errors[t];
      return `<span role="columnheader" class="lptl-col"${err ? ` title="${esc(err)}"` : ''}><b>${U.TOOL_NAMES[t]}</b><small${err ? ' class="bad"' : ''}>${err ? '读不了' : acc.length > 1 ? acc.length + ' 个号' : ''}</small></span>`;
    }).join('')}</div>`;
    const errs = TOOLS.filter((t) => d.errors && d.errors[t]).map((t) => `<p class="lpsc-err">${U.TOOL_NAMES[t]} 的配置${esc(d.errors[t])}。这一家先不动它，修好配置文件后点刷新。</p>`).join('');
    const body = list.length ? list.map((r) => {
      const c = rowCat(r), desc = U.toolPlainDesc ? U.toolPlainDesc(r, c) : U.toolSub(r), tech = U.toolSub(r);
      return `<div class="lptl-row" role="row">
      <div class="lptl-main-w" role="rowheader"><button type="button" class="lptl-main" data-tl="open" data-key="${esc(r.key)}" title="看详情">
        ${rowIcon(r)}
        <span class="lpsc-tb"><b>${esc(r.name)}${r.trust === 'community' ? trustTag('community') : ''}${(() => { const s = U.rowCatState(r); return s ? `<em class="lptl-b ${s.k}" title="${esc(s.tip || '')}">${esc(s.t)}</em>` : ''; })()}</b><span>${esc(desc)}</span></span></button>
        ${tech && tech !== desc ? `<details class="lptl-sub-tech"><summary>技术说明</summary><small class="mono">${esc(tech)}</small></details>` : ''}</div>
      ${TOOLS.map((t) => `<span role="cell" class="lptl-cw">${cellHtml(r, t)}</span>`).join('')}</div>`;
    }).join('')
      : `<p class="lpsc-none">${all.length ? '这一类还没有。' : '这台机器上三家都还没装插件或 Skill。从上面的目录挑一个，或者贴一个 GitHub 链接。'}</p>`;
    return `<div class="lpsc-bar"><div class="lpsc-tabs" role="tablist">${tab('all', '全部', all.length)}${tab('mcp', '插件', n('mcp'))}${tab('skill', 'Skills', n('skill'))}${n('plugin') ? tab('plugin', 'Claude 插件', n('plugin')) : ''}</div>
      <span class="lp-grow"></span>${TL.err ? `<span class="lptl-stale" title="${esc(TL.err)}">刷新失败，显示的是上一次的</span>` : ''}</div>
      ${errs}<div class="lptl-grid" role="table" aria-label="三家对照表">${head}${body}</div>
      <p class="lpsc-foot">「同步」把别家已有的一条写进这家的配置，写之前自动备份；手装的条目回环只看不删，但能在详情里停用 / 启用。Claude 账号自带的连接器（Gmail、Drive 等）凭据在账号上，搬不到别家。</p>`;
  }
  function paint(el) {
    if (!el) return;
    syncMachine();
    if (!TL.data && !TL.loading && !TL.err) load();
    if (!TL.cat && !TL.catLoading) loadCat();
    const M = machines(), cur = curNode(); TL.machines = JSON.stringify(M);
    const mach = M.length > 1 || cur === null && M.length ? `<div class="lptl-mach" role="radiogroup" aria-label="看哪台机器">${M.map((m) => `<button type="button" role="radio" aria-checked="${m.v === cur}" data-tl="node" data-v="${esc(m.v)}"${m.off ? ' title="这台机器现在不在线"' : ''}>${esc(m.name)}${m.off ? '（离线）' : ''}</button>`).join('')}</div>` : '';
    const html = `<div class="lpsc lptl"><div class="lpsc-top lptl-top"><h1>技能与工具</h1><span class="lp-grow"></span>${mach}
        <button type="button" class="lp-ib" data-tl="refresh" aria-label="刷新" title="重新读一遍配置">${I.refresh}</button></div>
      ${TL.err ? `<p class="lpsc-err" role="status">${esc(TL.err)} <button type="button" class="lpsc-link" data-tl="refresh">重新读取</button></p>` : ''}
      <p class="lpsc-lead">给 AI 装上额外本领（比如查网页、连外部应用、按固定步骤干活），装好后几家 AI 可以共用。</p>
      <details class="lptl-tech"><summary>展开查看技术说明（MCP 插件、Skills 与多端同步）</summary>
        <p>这里统一管理 Claude、Codex、反重力安装的 MCP 插件和 Skills：哪家已装、哪家没装一眼看清，没装的点一下同步过去；新的可以从目录挑选或贴 GitHub 仓库添加。</p>
      </details>
      <section class="lptl-sec" aria-label="目录"><div class="lpsc-bar">${TL.v2 ? '<h2 class="lptl-h2 lptl-h2-top">目录</h2>' : `<div class="lpsc-tabs" role="tablist">
          <button role="tab" aria-selected="${!TL.q && TL.tab === 'top'}" data-tl="tab" data-v="top">最常用</button>
          <button role="tab" aria-selected="${!TL.q && TL.tab === 'reg'}" data-tl="tab" data-v="reg">官方注册表</button></div>`}
        <span class="lp-grow"></span><input id="lptl-q" class="lpsc-q" placeholder="搜目录：名称、用途、仓库" value="${esc(TL.q)}" aria-label="搜索目录"></div>
        ${TL.catNote ? `<p class="lptl-note">${esc(TL.catNote)}${TL.v2 ? '' : '，先用仓库里带的这几条'}。</p>` : ''}${TL.v2 ? catV2Html() : catHtml()}
        <form class="lptl-gh" id="lptl-ghf"><input id="lptl-gh" placeholder="贴 GitHub 仓库链接，例如 https://github.com/owner/repo" value="${esc(TL.gh)}" aria-label="GitHub 仓库链接" spellcheck="false">
          <button type="submit" class="lpsc-soft"${TL.ghBusy ? ' disabled' : ''}>${TL.ghBusy ? '正在看仓库…' : '从 GitHub 添加'}</button>${TL.nomOn ? '<button type="button" class="lpsc-soft" data-tl="nominate" title="按收录标准逐条检查，过了放进「我的」目录，以后每天复查">体检后加入目录</button>' : ''}</form>
        <p class="lptl-note">只读仓库里的说明和清单来判断怎么装，不运行里面的代码。装的时候锁定版本，以后升级要你点。</p>${TL.nomOn ? nomHtml() : ''}</section>
      <section class="lptl-sec" aria-label="对照表">${matrixHtml()}</section></div>`;
    if (html === TL.html && el.firstChild) return;
    const a = document.activeElement, fid = a && (a.id === 'lptl-q' || a.id === 'lptl-gh') ? a.id : '', pos = fid ? a.selectionStart : null;
    TL.html = html; el.innerHTML = html;
    if (fid) { const x = $id(fid); if (x) { x.focus(); if (pos != null) x.setSelectionRange(pos, pos); } }
  }

  // ---- 弹窗 ----
  function dialog(label, inner) {
    const d = document.createElement('dialog');
    d.className = 'lpsc-dlg lptl-dlg'; d.setAttribute('aria-label', label);
    d.innerHTML = `<form method="dialog" class="lpsc-f">${inner}</form>`;
    document.body.append(d);
    d.addEventListener('click', (e) => { if (e.target.closest('[data-f="close"]') || e.target === d) d.close(); });
    d.addEventListener('close', () => d.remove());
    d.showModal();
    // 随手关掉时填了的留成草稿，下次打开同一个框自动填回；密钥框不存（loop-ux.js dlgDraft）
    window.LPUX?.dlgDraft?.(d, 'tools:' + label, { closers: '[data-f="close"]' });
    return d;
  }
  const dlgHead = (title, icon = '') => `<div class="lpsc-fh${icon ? ' lptl-fhi' : ''}">${icon}<h2>${title}</h2><button type="button" class="lp-ib" data-f="close" aria-label="关闭">${I.x}</button></div>`;
  const facts = (L) => `<dl class="lptl-dl">${L.filter(([, v]) => v).map(([k, v, code]) => `<dt>${k}</dt><dd>${code ? `<code>${esc(v)}</code>` : esc(v)}</dd>`).join('')}</dl>`;

  // 装完 / 同步完顺手查一遍能不能起来（只查 MCP；结果记在对照表那一格）
  async function checkAfter(name, tools, target) {
    if (!usable(target)) return;
    const row = rows().find((r) => r.kind === 'mcp' && r.name === name); if (!row) return;
    for (const t of tools) { try { await post({ action: 'tools-check', tool: t, key: row.key }, target); } catch { /* 查不了不算装失败，详情里能再点 */ } }
    if (!same(target)) return;
    await load(true);
    if (!usable(target)) return;
    const bad = tools.filter((t) => { const c = (rowOf(row.key) || row).cells[t]; return c && (c.status === 'login' || (c.check && c.check.ok === false)); });
    if (bad.length) toast(`「${name}」在 ${bad.map((t) => U.TOOL_NAMES[t]).join('、')} 上还起不来，点那一行看原因`, 'err');
  }

  // 添加 / 升级：it 是目录里的一条，或 GitHub 仓库看出来的提议；opt.upgrade 时 opt.to 是现在装着它的几家
  function openInstall(it, opt = {}, target = TL.target) {
    if (!guard(target)) return;
    const isSkill = it.kind === 'skill', community = (it.trust || 'community') === 'community', remote = isRemote(), envKeys = isSkill ? [] : (it.envKeys || []);
    const cmd = isSkill ? '' : it.transport === 'http' ? it.url : [it.command, ...(it.args || [])].join(' ');
    const projs = isSkill || opt.upgrade ? [] : projects(), verb = opt.upgrade ? '升级' : '添加';
    const canReport = TL.nomOn && TL.upstream && !opt.upgrade && it.id && it.channel && it.scope !== 'own'; // 目录是别人维护的：有问题只能上报，改不了
    const adv = U.advisoryText(it), canDelist =TL.pol && !TL.upstream && !opt.upgrade && it.id && it.channel && it.status === 'listed'; // 仓库看出来的提议没有 id / channel
    const d = dialog(`${verb} ${it.title || it.name}`, `${dlgHead(`${verb}「${esc(it.title || it.name)}」`, iconHtml(it))}
      ${it.description ? `<p class="lptl-desc">${esc(it.description)}</p>` : ''}
      ${facts([['来源', it.repo ? 'github.com/' + it.repo : ''], ['版本', it.pin ? `${opt.from ? opt.from + ' → ' : ''}${it.pin}（锁定）` : ''], [it.transport === 'http' ? '地址' : '启动命令', cmd, true],
        ['星标', it.stars ? String(it.stars) : ''], ['最近更新', it.updatedAt ? String(it.updatedAt).slice(0, 10) : ''], ['许可证', it.license || '']])}
      ${adv ? `<p class="lptl-note lptl-adv">${esc(adv)}</p>` : ''}
      ${opt.upgrade ? '' : `<div class="lpsc-fr"><span class="lpsc-fk">装给谁</span><span class="lptl-to">${TOOLS.map((t) => {
        const no = isSkill && t === 'agy';
        return `<label${no ? ' title="反重力没有 Skills"' : ''}><input type="checkbox" name="to" value="${t}"${no ? ' disabled' : ' checked'}> ${U.TOOL_NAMES[t]}</label>`;
      }).join('')}</span></div>`}
      ${projs.length ? `<div class="lpsc-fr"><span class="lpsc-fk">装在哪<small>按项目开只有 Claude 支持：选了项目就只装给 Claude</small></span>
        <select name="project" aria-label="装在哪"><option value="">这台机器上都能用</option>${projs.map((p) => `<option value="${esc(p.id)}">只在 ${esc(p.name)}</option>`).join('')}</select></div>` : ''}
      ${envKeys.length ? `<div class="lptl-env"><div class="lpsc-fk">它要的密钥<small>只写进${esc(machName())}上这几家的配置文件；回环不保存，之后也不会显示出来</small></div>
        ${envKeys.map((k) => `<label class="lpsc-fl"><code>${esc(k)}</code><input type="password" name="env" data-k="${esc(k)}" autocomplete="off" spellcheck="false" placeholder="现在不填也行，之后到那家的配置里补"></label>`).join('')}</div>` : ''}
      ${community ? `<label class="lpsc-ck lptl-warn"><input type="checkbox" name="ackc"> 我知道这是个人仓库：它会在这台机器上运行，能接触我给它的账号</label>` : ''}
      ${remote && envKeys.length ? `<label class="lpsc-ck lptl-warn"><input type="checkbox" name="ackr"> 填了的密钥会写到「${esc(machName())}」那台机器上，我确认</label>` : ''}
      ${canDelist ? `<div class="lptl-del" hidden><label class="lpsc-fl">为什么下架<input name="dreason" maxlength="200" placeholder="写一句，会记进最近更新里" autocomplete="off"></label>
        <button type="button" class="lpsc-soft" data-f="delist-go">确认下架</button></div>` : ''}
      ${canReport ? `<div class="lptl-del lptl-rep" hidden><label class="lpsc-fl">什么问题<select name="rkind">${U.REPORT_KINDS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></label>
        <label class="lpsc-fl">说一下<input name="rnote" maxlength="500" placeholder="只发给目录维护者，不会自动改目录" autocomplete="off"></label>
        <button type="button" class="lpsc-soft" data-f="report-go">发送</button></div>` : ''}
      <p class="lpsc-ferr" role="alert" hidden></p>
      <div class="lpsc-ff">${canReport ? '<button type="button" class="lpsc-link lptl-del-l" data-f="report">上报问题…</button><span class="lp-grow"></span>' : ''}${canDelist ?'<button type="button" class="lpsc-link lptl-del-l" data-f="delist" title="从目录里拿掉，所有用这份目录的机器都不再能装；已经装了的只提醒，不会自动摘">从目录下架…</button><span class="lp-grow"></span>' : ''}<button type="button" class="lpsc-soft" data-f="close">取消</button><button type="submit" class="lpsc-new">${verb}</button></div>`);
    const f = d.querySelector('form'), err = d.querySelector('.lpsc-ferr');
    const fail = (m) => { err.textContent = m; err.hidden = false; };
    if (canReport) d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-f="report"],[data-f="report-go"]'); if (!b) return;
      const box = d.querySelector('.lptl-rep');
      if (b.dataset.f === 'report') { box.hidden = !box.hidden; if (!box.hidden) f.rnote.focus(); return; }
      const note = f.rnote.value.trim(); err.hidden = true;
      if (!note) return fail('说一下是什么问题。');
      b.disabled = true;
      try { await post({ action: 'report', id: it.id, kind: f.rkind.value, note }); d.close(); toast('已发给目录维护者', 'ok'); }
      catch (x) { fail(fe(x)); b.disabled = false; }
    });
    if (canDelist) d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-f="delist"],[data-f="delist-go"]'); if (!b) return;
      const box = d.querySelector('.lptl-del');
      if (b.dataset.f === 'delist') { box.hidden = !box.hidden; if (!box.hidden) f.dreason.focus(); return; }
      const reason = f.dreason.value.trim(); err.hidden = true;
      if (!reason) return fail('写一句下架的原因。');
      b.disabled = true;
      try { await post({ action: 'catalog-delist', id: it.id, reason }); d.close(); toast(`「${it.title || it.name}」已从目录下架`, 'ok'); TL.chg = null; await loadV2(false); }
      catch (x) { fail(fe(x)); b.disabled = false; }
    });
    // 上报 / 下架原因框在安装表单里：回车会隐式提交成「添加」。这两个框里回车改成点各自的「发送 / 确认下架」
    f.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      const go = e.target.name === 'rnote' ? 'report-go' : e.target.name === 'dreason' ? 'delist-go' : '';
      if (!go) return;
      e.preventDefault();
      const b = d.querySelector(`[data-f="${go}"]`); if (b && !b.disabled) b.click();
    });
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); err.hidden = true;
      if (!usable(target)) return fail(changed);
      const project = f.project ? f.project.value : '';
      let to = opt.upgrade ? opt.to : [...f.querySelectorAll('[name=to]:checked')].map((x) => x.value);
      if (project) { if (!to.includes('claude')) return fail('按项目开只有 Claude 支持：勾上 Claude，或者改成「这台机器上都能用」。'); to = ['claude']; }
      if (!to.length) return fail('至少选一家。');
      const env = {}; f.querySelectorAll('[name=env]').forEach((x) => { if (x.value) env[x.dataset.k] = x.value; });
      const hasEnv = Object.keys(env).length > 0;
      if (community && !f.ackc.checked) return fail('这是个人仓库，先勾上面那句确认。');
      if (remote && hasEnv && !f.ackr.checked) return fail(`密钥会写到「${machName()}」上，先勾上面那句确认。`);
      const spec = isSkill ? { kind: 'skill', name: it.name, dirName: it.dirName || it.name, repo: it.repo, commit: it.commit, subdir: it.subdir || '', filePaths: it.files }
        : { kind: 'mcp', name: it.name, transport: it.transport || 'stdio', ...(it.transport === 'http' ? { url: it.url } : { command: it.command, args: it.args }), repo: it.repo }; // 仓库看出来的提议里 url 是仓库地址，只有远程型服务的 url 才是服务地址
      const btn = f.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = '正在写配置…';
      try {
        const r = await postAck({ action: opt.upgrade ? 'tools-upgrade' : 'tools-install', spec, to, ...(hasEnv && { env }), ...(project && { project }), ...(community && { ackCommunity: true }), ...(remote && hasEnv && { ackRemoteSecret: true }) }, target);
        f.querySelectorAll('[name=env]').forEach((x) => { x.value = ''; });
        d.close(); if (!same(target)) return;
        toast(U.toolResultText(r), r.ok ? 'ok' : 'err');
        await load(true);
        if (!isSkill && (r.applied || []).length) checkAfter(it.name, r.applied.map((x) => x.tool), target);
      } catch (x) { fail(fe(x)); btn.disabled = false; btn.textContent = verb; }
    });
  }
  // 一个仓库里有好几个 Skill：先挑要哪几个，再逐个装
  function openSkillPick(p, target) {
    const d = dialog('挑要装的 Skill', `${dlgHead(`「${esc(p.repo)}」里有 ${p.skills.length} 个 Skill`, iconHtml({ kind: 'set', repo: p.repo, title: String(p.repo).split('/').pop() }))}
      <div class="lptl-pick">${p.skills.map((s, i) => `<button type="button" class="lptl-pk" data-i="${i}"><span class="lpsc-tb"><b>${esc(s.name)}</b><span>${esc(s.description || '')}</span></span>${I.right}</button>`).join('')}</div>
      <div class="lpsc-ff"><button type="button" class="lpsc-soft" data-f="close">关闭</button></div>`);
    d.addEventListener('click', (e) => {
      const b = e.target.closest('.lptl-pk'); if (!b) return;
      const s = p.skills[Number(b.dataset.i)]; d.close(); if (!guard(target)) return;
      openInstall({ ...p, ...s, kind: 'skill', title: s.name });
    });
  }
  async function inspect() {
    const target = TL.target; if (!guard(target)) return;
    const url = TL.gh.trim(); if (!url || TL.ghBusy) return;
    TL.ghBusy = true; repaint();
    try {
      const p = await vps('/flow/tools/inspect', { method: 'POST', body: { url } });
      if (!guard(target) || TL.gh.trim() !== url || LPT.mode !== 'tools') return;
      if (!p.ok) toast(p.error || '这个仓库里没看出能装的东西', 'err');
      else if (p.kind === 'skill' && (p.skills || []).length > 1) openSkillPick(p, target);
      else openInstall(p.kind === 'skill' ? { ...p, ...(p.skills || [])[0], kind: 'skill' } : p);
      if (p.ok) TL.gh = '';
    } catch (e) { toast(fe(e), 'err'); }
    finally { TL.ghBusy = false; repaint(); }
  }

  // 一行的详情：命令 / 版本 / 每家的状态、在哪几个号、检查结果；检查、同步、按项目开、升级、移除
  function openRow(key, note) {
    const target = TL.target;
    if (!guard(target)) return;
    const row = rowOf(key); if (!row) return;
    const isSkill = row.kind === 'skill', isPlugin = row.kind === 'plugin', src = U.toolSource(row), up = U.toolUpgrade(row, TL.cat), projs = isSkill || isPlugin ? [] : projects();
    const have = TOOLS.filter((t) => ['have', 'login'].includes((row.cells[t] || {}).status));
    const cs = U.rowCatState(row); // ⑥b：已停用（恶意）/ 已下架 / 不推荐 / 有新版本
    const one = (t) => {
      const c = row.cells[t] || {}, v = U.toolCell(c), has = have.includes(t), off = c.status === 'off', slots = c.slots || [];
      const meta = has ? [slots.length > 1 ? `${slots.length} 个号（${slots.join('、')}）` : slots[0] && slots[0] !== 'default' ? '号：' + slots[0] : '',
        (c.scopes || []).includes('project') ? ((c.scopes || []).includes('user') ? '全局和项目里都有' : '只在项目里') : '', c.pin ? '版本 ' + c.pin : '', c.origin === 'vpsc' ? '回环装的' : '手装的',
        (c.offSlots || []).length ? `停用了 ${c.offSlots.join('、')}` : ''].filter(Boolean).join(' · ') : c.status === 'can' ? '' : (c.why || v.tip);
      // 单条开关：在用的能停，停了的（含停了一部分号的）能开回来
      const sw = (has ? `<button type="button" class="lpsc-soft" data-d="disable" data-tool="${t}">停用</button>` : '')
        + (off || (c.offSlots || []).length ? `<button type="button" class="lpsc-soft" data-d="enable" data-tool="${t}">启用</button>` : '');
      const btns = sw + (has ? (isSkill || isPlugin ? '' : `<button type="button" class="lpsc-soft" data-d="check" data-tool="${t}">检查</button>`)
        + (isSkill && c.conflict ? `<button type="button" class="lpsc-soft" data-d="over" data-tool="${t}">用这家的盖过别家</button>` : '')
        + (c.origin === 'vpsc' ? `<button type="button" class="lpsc-soft lptl-del" data-d="remove" data-tool="${t}">移除</button>` : '')
        : c.status === 'can' && src ? `<button type="button" class="lpsc-new" data-d="sync" data-tool="${t}">同步到这家</button>` : '');
      return `<div class="lptl-tr"><div class="lptl-tn"><b>${U.TOOL_NAMES[t]}</b><span class="lptl-c ${v.act === 'sync' ? 'mute' : v.k}">${v.act === 'sync' ? '还没有' : v.t}</span></div>
        <div class="lptl-tm">${esc(meta)}${has && !isSkill ? `<span class="lptl-chk${c.check ? (c.check.ok ? ' ok' : ' bad') : ''}">${esc(U.checkText(c.check))}</span>` : ''}</div><div class="lptl-tb">${btns}</div></div>`;
    };
    const d = dialog(row.name, `${dlgHead(esc(row.name) + (row.trust === 'community' ? trustTag('community') : ''), rowIcon(row))}
      ${facts([['类型', isSkill ? 'Skill（给执行者看的做事说明）' : isPlugin ? 'Claude 插件（在 Claude Code 里用 /plugin 装的，一包里可能有命令、Skills、MCP）' : row.transport === 'http' ? '远程 MCP 服务' : '本机 MCP 插件'], [row.transport === 'http' ? '地址' : '启动命令', isSkill ? '' : U.toolSub(row), true],
        ['版本', row.pin || ''], ['密钥', row.envCount ? `${row.envCount} 个环境变量：${(row.envKeys || []).join('、')}（值不显示）` : '']])}
      ${cs ? `<div class="lptl-cs ${cs.k}"><b>${esc(cs.t)}</b><span>${esc(cs.tip || '')}</span>${cs.act === 'restore' ? '<button type="button" class="lpsc-soft" data-d="restore">恢复</button>'
        : cs.act === 'swap' ? `<button type="button" class="lpsc-new" data-d="swap">换成「${esc(row.catalog.replaceWith.title || row.catalog.replaceWith.id)}」</button>`
        : cs.act === 'upgrade' && !up ? `<button type="button" class="lpsc-soft" data-d="up2">升级到 ${esc(row.catalog.latestPin)}</button>` : ''}</div>` : ''}
      <div class="lptl-trs">${TOOLS.map(one).join('')}</div>
      ${projs.length && src ? `<div class="lpsc-fr"><span class="lpsc-fk">只在某个项目里开<small>只有 Claude 支持；写进 Claude 自己的配置，不动仓库里的 .mcp.json</small></span>
        <select name="project" aria-label="项目">${projs.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select><button type="button" class="lpsc-soft" data-d="proj">在这个项目里开</button></div>` : ''}
      ${have.some((t) => row.cells[t].origin !== 'vpsc') ? '<p class="lptl-note">手装的条目回环只看不删；要删到那一家自己的配置里删。</p>' : ''}
      <p class="lpsc-ferr${note && note.ok ? ' lptl-okmsg' : ''}" role="status"${note ? '' : ' hidden'}>${note ? esc(note.text) : ''}</p>
      <div class="lpsc-ff">${up ? `<button type="button" class="lpsc-soft" data-d="up">升级到 ${esc(up.pin)}</button>` : ''}<button type="button" class="lpsc-soft" data-f="close">关闭</button></div>`);
    d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-d]'); if (!b || b.disabled) return;
      if (!guard(target)) return;
      const a = b.dataset.d, t = b.dataset.tool, name = U.TOOL_NAMES[t];
      if (a === 'up') { d.close(); return openInstall({ ...up, envKeys: [] }, { upgrade: true, to: have, from: row.pin }); }
      // 升级 / 换装要目录里那一条的全量（升级没在已读的页里时）
      if (a === 'up2' || a === 'swap') {
        const id = a === 'swap' ? row.catalog.replaceWith.id : row.catalog.id;
        let it; try { it = await vps('/flow/tools/catalog/item?id=' + encodeURIComponent(id)); } catch (x) { return toast(fe(x), 'err'); }
        if (!d.open || !guard(target)) return;
        d.close();
        return a === 'up2' ? openInstall({ ...it, envKeys: [] }, { upgrade: true, to: have, from: row.pin }) : openInstall(it); // 换装：装好新的，旧的在这一行里点移除
      }
      if (a === 'restore' && !(await ask(`恢复「${row.name}」？`, { text: `它因为 ${row.quarantine.advisory || '恶意公告'} 被自动停用过。恢复会把停用前备份的配置写回去，确认这条公告是误判再恢复。`, ok: '恢复' }))) return;
      if (a === 'remove' && !(await ask(`从 ${name} 移除「${row.name}」？`, { text: '只删回环装的这一条，配置文件先备份。', ok: '移除' }))) return;
      if (a === 'over' && !(await ask(`用 ${name} 的「${row.name}」盖过别家的？`, { text: '别家同名 Skill 的内容会被换成这一份。', ok: '盖过去' }))) return;
      d.querySelectorAll('[data-d]').forEach((x) => { x.disabled = true; });
      let msg;
      try {
        if (a === 'check') { const r = await post({ action: 'tools-check', tool: t, key: row.key }, target); msg = { ok: Boolean(r.ok), text: `${name}：${U.checkText(r.check)}` }; }
        else if (a === 'enable' || a === 'disable') { const r = await post({ action: 'tools-' + a, key: row.key, to: [t] }, target); msg = { ok: Boolean(r.ok), text: r.ok && (r.applied || []).length ? `已在 ${name} ${a === 'enable' ? '启用' : '停用'}（下次开会话生效）` : U.toolResultText(r) }; }
        else if (a === 'restore') { const r = await post({ action: 'tools-restore', key: row.key }, target); msg = { ok: Boolean(r.ok), text: r.ok ? '已从备份恢复' : U.toolResultText(r) }; }
        else {
          const body = a === 'sync' ? { action: 'tools-sync', key: row.key, from: src, to: [t] }
            : a === 'proj' ? { action: 'tools-sync', key: row.key, from: src, to: ['claude'], project: d.querySelector('[name=project]').value }
            : a === 'over' ? { action: 'tools-sync', key: row.key, from: t, to: have.filter((x) => x !== t), overwrite: true }
            : { action: 'tools-remove', key: row.key, to: [t] };
          const r = await postAck({ ...body, ...(row.trust === 'community' && a !== 'remove' && { ackCommunity: true }) }, target);
          msg = { ok: Boolean(r.ok), text: (a === 'remove' && r.ok ? `已从 ${name} 移除` : U.toolResultText(r)) };
        }
      } catch (x) { msg = { ok: false, text: fe(x) }; }
      if (same(target)) await load(true);
      if (!d.open) return;
      d.close();
      if (usable(target) && rowOf(key)) openRow(key, msg); else toast(msg.text, msg.ok ? 'ok' : 'err');
    });
  }

  // 对照表里直接点「同步」：问一句再写
  async function quickSync(key, t) {
    const target = TL.target;
    if (!guard(target)) return;
    const row = rowOf(key), src = row && U.toolSource(row); if (!row || !src || TL.busy) return;
    const acc = ((TL.data.accounts || {})[t] || []).length;
    const ok = await ask(`把「${row.name}」同步给 ${U.TOOL_NAMES[t]}？`, { text: `照 ${U.TOOL_NAMES[src]} 那一条写进 ${U.TOOL_NAMES[t]} 的配置${acc > 1 ? `（${acc} 个号都写）` : ''}，写之前自动备份。${row.envCount ? '它带的密钥也一起写过去，不经过这个页面。' : ''}${row.trust === 'community' ? '注意：这是个人仓库的插件，会在这台机器上运行。' : ''}`, ok: '同步' });
    if (!ok || !guard(target) || TL.busy) return;
    if (rowOf(key) !== row) return toast('列表已经刷新，请核对后再同步。', 'err');
    TL.busy = key + ':' + t; TL.html = ''; repaint();
    try {
      const r = await postAck({ action: 'tools-sync', key, from: src, to: [t], ...(row.trust === 'community' && { ackCommunity: true }) }, target);
      if (!same(target)) return;
      toast(U.toolResultText(r), r.ok ? 'ok' : 'err');
      TL.busy = ''; await load(true);
      if (row.kind === 'mcp' && (r.applied || []).length) checkAfter(row.name, [t], target);
    } catch (e) { if (!same(target)) return; toast(fe(e), 'err'); TL.busy = ''; TL.html = ''; repaint(); }
  }

  // ---- 操作 ----
  function act(b) {
    const a = b.dataset.tl;
    if (a === 'tab') { TL.tab = b.dataset.v; TL.q = ''; TL.more = false; }
    else if (a === 'kind') TL.kind = b.dataset.v;
    else if (a === 'more') TL.more = true;
    else if (a === 'node') { TL.node = b.dataset.v; put('lptl.node', TL.node); syncMachine(); }
    else if (a === 'refresh') {
      loadCat(true);
      if (!same(TL.target) && typeof loadFlow === 'function') return Promise.resolve(loadFlow()).finally(() => load(true));
      return load(true);
    }
    else if (a === 'add') { const it = (TL.cat || []).find((x) => String(x.id || x.name) === b.dataset.id); if (it) openInstall(it); return; }
    else if (a === 'cat') { TL.f.cat = b.dataset.v; TL.q = ''; put('lptl.cat', TL.f.cat); return loadV2(false); }
    else if (a === 'f') { TL.f[b.dataset.k] = b.dataset.v; if (b.dataset.k === 'side') put('lptl.side', b.dataset.v); return loadV2(false); }
    else if (a === 'more2') { TL.f.offset = TL.items.length; return loadV2(true); }
    else if (a === 'set') return openSet(b.dataset.id);
    else if (a === 'chg') { if (!TL.chg) loadChanges(); else { TL.chg = null; repaint(); } return; }
    else if (a === 'policy') return openPolicy();
    else if (a === 'refresh-now') return refreshNow();
    else if (a === 'sync-howto') return syncHowto();
    else if (a === 'probe') return openProbe();
    else if (a === 'nominate') return openNominate(TL.gh.trim());
    else if (a === 'nom-box') { if (TL.nomBox === b.dataset.v) { TL.nomBox = null; return repaint(); } return loadNomBox(b.dataset.v); }
    else if (a === 'nom-item') return openItem(b.dataset.id);
    else if (['nom-ok', 'nom-no', 'nom-seen', 'own-rm'].includes(a)) return nomAct(a, b);
    else if (a === 'relist') return relist(b.dataset.id, b.dataset.title);
    else if (a === 'open') return openRow(b.dataset.key);
    else if (a === 'sync') return quickSync(b.dataset.key, b.dataset.tool);
    repaint();
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('#page-lp [data-tl]'); if (b && !b.disabled) { e.preventDefault(); act(b); } });
  const onQ = (t) => {
    TL.q = t.value; TL.more = false;
    if (TL.v2) { clearTimeout(TL.qt); TL.qt = setTimeout(() => loadV2(false), 250); return; } // 服务端搜：停 250 毫秒再发
    repaint();
  };
  document.addEventListener('input', (e) => {
    if (e.target.id === 'lptl-q') { if (!e.isComposing) onQ(e.target); } // 输入法组字中重画会把拼音字母直接上屏，等选完字（compositionend）再搜
    else if (e.target.id === 'lptl-gh') TL.gh = e.target.value;
  });
  document.addEventListener('compositionend', (e) => { if (e.target.id === 'lptl-q') onQ(e.target); });
  document.addEventListener('submit', (e) => { if (e.target.id === 'lptl-ghf') { e.preventDefault(); inspect(); } });
  document.addEventListener('change', (e) => { if (e.target.matches && e.target.matches('#page-lp [data-tl-sort]')) { TL.f.sort = e.target.value; put('lptl.sort', TL.f.sort); loadV2(false); } });

  LPT.page('tools', { paint, tick: () => {
    if (syncMachine() || TL.machines !== JSON.stringify(machines())) return repaint();
    if (same(TL.target) && !document.querySelector('dialog[open]') && Date.now() - TL.at > 60e3) load();
  } });
  window.lpTools = { open: () => LPT.showPage('tools'),
    // 测试用：塞一份假数据看画法（不发请求；一小时内不会被刷新盖掉）
    test: (data, cat) => { syncMachine(); TL.data = data; TL.at = Date.now() + 3600e3; TL.err = ''; if (cat) { TL.cat = cat; TL.catAt = Date.now() + 3600e3; TL.catNote = ''; } TL.html = ''; repaint(); } };
})();
