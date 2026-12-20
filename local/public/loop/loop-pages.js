'use strict';
// 回环：AI 账号、设置两页（设计稿 docs/loop-ui-mock/mock.html 的 accounts() / settings()）。只在回环版加载，跟在 loop-task.js 后面。
// AI 账号：画进 #page-claude。接管 ai.js 的全局函数 localAccountPage（go('claude')、登录完、移除完都调它），所以登录 / 移除照用 ai.js 的流程。
// 设置：画进 #page-settings，外壳的 pageHook 每次进设置页调 LPP.settings()。
// 数据全走已有接口，不加后端：/accounts、/usage、/ai/*、/flow/status（冷却）、/flow/account-rank（下一单挑谁）、/api/local-node（本机节点）。
(() => {
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const ic = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24">${d}</svg>`;
  const I = {
    plus: ic('<path d="M5 12h14M12 5v14"/>'),
    more: ic('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'),
    refresh: ic('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>'),
    shield: ic('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'),
  };
  const enc = encodeURIComponent;
  const err = (e) => (typeof friendlyErr === 'function' ? friendlyErr(e) : e.message);
  const p2 = (x) => String(x).padStart(2, '0');
  // 重置时刻：今天的只写时分，别的天加月 / 日
  const hm = (ts) => { const d = new Date(ts); if (isNaN(d)) return ''; const same = d.toDateString() === new Date().toDateString();
    return (same ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
  const fmtN = (n) => (typeof fmtTok === 'function' ? fmtTok(n) : String(n));
  const picking = () => Boolean(S.features?.acctPick && S.features?.quotaProbe && S.features?.accounts);

  // =================================================================== AI 账号
  const SUBS = [
    { tool: 'claude', name: 'Claude', use: '主控对话和写单（本机官方 claude，用你自己登录的号）' },
    { tool: 'codex', name: 'Codex', use: '写单、只读分析（本机官方 codex）' },
    { tool: 'agy', name: '反重力', use: '写单（Antigravity 命令行）' },
  ];
  // 按量的三家：key 都在 OpenCode 自己的登录里（后端 remote/opencode-auth.js 只读），派给它们 = OpenCode + 对应模型
  const PAYG = [
    { id: 'deepseek', key: 'deepseek', name: 'DeepSeek', oc: 'DeepSeek', use: '小改、只读分析' },
    { id: 'zhipuai', key: 'zhipu', name: 'GLM', oc: 'Zhipu AI', use: '复核和备用执行（智谱国内站）' },
    { id: 'moonshotai-cn', key: 'kimi', name: 'Kimi', oc: 'Moonshot AI (China)', use: '长文档的单（Moonshot 国内站）' },
  ];
  const BERR = { no_key: '读不到 key', invalid_key: 'key 无效或已停用：在 OpenCode 里重新登录', timeout: '查余额超时，稍后刷新',
    network_error: '连不上对方接口，稍后刷新', provider_error: '对方接口出错，稍后刷新', invalid_response: '对方返回的格式看不懂' };
  const CL_LIMIT = { session: '5 小时', weekly_all: '本周', weekly_opus: '本周 · Opus', weekly_sonnet: '本周 · Sonnet' };
  const QERR = {
    not_logged_in: '还没登录',
    token_expired: '登录过期了：打开一次官方程序它会自己续期，再点「刷新额度」',
    token_invalid: '登录失效了（可能在别处退出了）：点右边「⋯」重新登录',
    network: '连不上官方接口，稍后再刷新',
    rate_limited: '官方接口限流了，先停一会儿',
    custom_endpoint: '配了自定义接口地址，不查官方额度',
  };
  const A = { gen: 0, keys: null, keyBusy: '', checks: {}, checking: new Set(), installing: new Set(), installErr: {}, logins: new Set(), lists: {}, q: {}, cool: new Map(), next: {}, ex: [], stats: null, menu: '', usage: get('lp.usage', 'codex'), at: 0, nodeCfg: null, ipProbe: {}, ipBusy: new Set() };

  // 三家额度统一成 [{ name, used, reset }]（used 是已用百分比）
  function wins(tool, q) {
    if (!q) return null;
    if (q.error) return { err: (QERR[q.error] || '额度查询失败：' + (q.detail || q.error)) + (q.retryAt ? '，' + new Date(q.retryAt).toTimeString().slice(0, 5) + ' 后再查' : q.error === 'custom_endpoint' && q.detail ? '（' + q.detail + '）' : '') };
    const d = q.data || {};
    let w = [];
    if (tool === 'claude') {
      if (d.limits && d.limits.length) w = d.limits.map((l) => ({ name: CL_LIMIT[l.kind] || l.kind, used: l.percent, reset: l.resets_at }));
      else w = [['five_hour', '5 小时'], ['seven_day', '本周'], ['seven_day_opus', '本周 · Opus'], ['seven_day_sonnet', '本周 · Sonnet']]
        .filter(([k]) => d[k]).map(([k, name]) => ({ name, used: d[k].utilization, reset: d[k].resets_at }));
    } else if (tool === 'agy') {
      // 每家（Gemini / Claude·GPT）一个 5 小时窗口 + 一个周窗口；旧版节点只报一个数
      for (const g of d.groups || []) {
        if (!g.five && !g.week) { w.push({ name: g.name, used: g.percent, reset: g.resetsAt }); continue; }
        if (g.five) w.push({ name: g.name + ' · 5 小时', used: g.five.percent, reset: g.five.resetsAt });
        if (g.week) w.push({ name: g.name + ' · 本周', used: g.week.percent, reset: g.week.resetsAt });
      }
    }
    else {
      if (d.five_hour) w.push({ name: '5 小时', used: d.five_hour.percent, reset: d.five_hour.resetsAt });
      if (d.weekly) w.push({ name: '本周', used: d.weekly.percent, reset: d.weekly.resetsAt });
    }
    for (const x of w) {
      const value = typeof x.used === 'number' || (typeof x.used === 'string' && x.used.trim()) ? Number(x.used) : NaN;
      x.left = Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(100 - value) : null;
    }
    return { w, plan: d.plan || '', reached: d.reached || '', at: q.at, cached: q.cached };
  }
  window.lpQuotaWins = wins; // 主页模型旁的额度小圆环用同一套换算（loop-task.js）

  async function load(force) {
    const gen = ++A.gen, f = force ? '&force=1' : '';
    const safe = (pr) => pr.catch((e) => ({ failed: err(e) }));
    const pg = safe(vps('/ai/accounts?tool=opencode' + (force ? '&fresh=1' : '')));
    const [cl, cx, ag, st, node] = await Promise.all([safe(vps('/accounts')), safe(vps('/ai/accounts?tool=codex')), safe(vps('/ai/accounts?tool=agy')), safe(vps('/flow/status')),
      typeof nodeApi === 'function' ? safe(nodeApi()) : null]);
    if (gen !== A.gen) return;
    A.lists = { claude: cl, codex: cx, agy: ag };
    // 刷新时保留上次查到的额度直到新结果回来（不闪「额度未知」），只丢掉已经不在 / 没登录的账号
    const live = new Set(SUBS.flatMap(({ tool }) => (A.lists[tool]?.accounts || []).filter((x) => x.loggedIn).map((x) => tool + ':' + x.slot)));
    for (const k of Object.keys(A.q || {})) if (!live.has(k)) delete A.q[k];
    A.q ||= {}; A.next ||= {};
    A.localOnly = st.localExec === false; A.checks = node?.checks || {}; A.nodeCfg = node?.config || A.nodeCfg; ocSet(node?.opencodeDl);
    // 手动检测比后台上报快一拍，只在这次检测的刷新中优先，不能盖住下次刷新。
    if (!A.checking.size) A.fresh = {};
    A.cool = new Map((st.cooling || []).map((c) => [c.key, c]));
    A.ex = st.executors || [];
    paint();
    await Promise.all(['claude', 'codex', 'agy'].map((t) => (typeof loadAccountDedupe === 'function' ? safe(loadAccountDedupe(t)) : null)));
    if (gen !== A.gen) return;
    paint();
    const jobs = [pg.then(result => {
      if (gen !== A.gen) return;
      A.payg = result; paint();
      if (force && typeof flLoadPayg === 'function') flLoadPayg(true);
    })];
    // 自带 Key（本机节点存的，只回尾号）
    if (typeof nodeApi === 'function') jobs.push(safe(nodeApi({ action: 'payg-keys' })).then(r => { if (gen === A.gen) { A.keys = r; paint(); } }));
    if (S.features?.quotaProbe) for (const { tool } of SUBS) for (const a of (A.lists[tool].accounts || []).filter((x) => x.loggedIn)) {
      const k = tool + ':' + a.slot;
      jobs.push(vps(tool === 'claude' ? `/usage?slot=${enc(a.slot)}${f}` : `/ai/quota?tool=${tool}&slot=${enc(a.slot)}${f}`)
        .catch((e) => ({ error: 'query_failed', detail: err(e) })).then((q) => { if (gen === A.gen) { A.q[k] = wins(tool, q); paint(); } }));
    }
    if (picking()) for (const tool of ['codex', 'claude']) {
      jobs.push(vps('/flow/account-rank?executor=' + tool).then((r) => { if (gen === A.gen) { A.next[tool] = r; paint(); } }).catch(() => { if (gen === A.gen) delete A.next[tool]; }));
    }
    if (S.features?.usageLocal) jobs.push(loadStats(gen));
    await Promise.all(jobs);
    if (gen === A.gen) { A.at = Date.now(); paint(); }
  }
  async function loadStats(gen = A.gen) {
    const usage = A.usage, tzo = -new Date().getTimezoneOffset();
    try { const s = await vps(`/ai/stats?tool=${usage}&range=today&slot=all&tzo=${tzo}`); if (gen === A.gen && usage === A.usage) A.stats = { tool: usage, ...s }; }
    catch (e) { if (gen === A.gen && usage === A.usage) A.stats = { tool: usage, failed: err(e) }; }
    paint();
  }

  // ---- 多账号独立出口（展示脱敏 host:port、出口体检结果与冲突警示） ----
  const slotProxyLabel = (tool, slot) => A.nodeCfg?.executors?.[tool]?.slotProxiesLabels?.[slot] || '';
  const defaultProxyLabel = (tool) => A.nodeCfg?.executors?.[tool]?.proxyLabel || '';
  const shortPort = (label) => (/^(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i.test(label) ? ':' + RegExp.$1 : label);
  function ipPill(tool, slot) {
    if (!ownKeys()) return '';
    const k = tool + ':' + slot;
    if (A.ipBusy.has(k) || A.ipBusy.has(tool)) return '<span class="lp-pill">测 IP…</span>';
    const p = A.ipProbe[k], lbl = slotProxyLabel(tool, slot);
    if (p) {
      if (p.ok && p.duplicateWith?.length) {
        return `<span class="lp-pill bad" title="${esc(`与账号 ${p.duplicateWith.join('、')} 出口 IP 相同（${p.ip}），存在串号风险`)}">⚠ 共用 IP · ${esc(p.ip)}</span>`;
      }
      if (p.ok && p.regionWarn) {
        return `<span class="lp-pill warn" title="${esc(`${p.regionWarn}${p.org ? ' · ' + p.org : ''}`)}">⚠ ${esc(p.country)} · ${esc(p.ip)}</span>`;
      }
      if (p.ok) {
        const tip = [p.label ? '代理 ' + p.label : '', p.country, p.city, p.org, p.latencyMs ? p.latencyMs + 'ms' : ''].filter(Boolean).join(' · ');
        return `<span class="lp-pill pos" title="${esc(tip)}">${esc(p.country ? `${p.country} · ${p.ip}` : p.ip)}</span>`;
      }
      if (p.unconfigured) return `<span class="lp-pill warn" title="${esc(p.error || '未绑定专属出口')}">未隔离</span>`;
      return `<span class="lp-pill bad" title="${esc(p.error || '专属代理离线')}">出口离线</span>`;
    }
    if (lbl) return `<span class="lp-pill" title="${esc(`专属出口 ${lbl}（离线时自动拦截防漏 IP）`)}">出口 ${esc(shortPort(lbl))}</span>`;
    return '';
  }

  // ---- 画 ----
  const meter = (x) => x.left === null ? `<div class="lpa-ql"><span>${esc(x.name)}</span><span>额度未知</span></div>` : `<div class="lpa-mq"${x.reset ? ` title="${esc(fmtReset(x.reset))}"` : ''}><div class="lpa-ql"><span>${esc(x.name)}</span><span>剩 <b>${x.left}%</b>${x.reset ? ' · ' + esc(hm(x.reset)) + ' 重置' : ''}</span></div>
    <div class="lpa-meter"><i class="${x.left <= 15 ? 'low' : ''}" style="width:${x.left}%"></i></div></div>`;
  function menuItems(tool, a) {
    const k = tool + ':' + a.slot, cool = A.cool.get(k), out = [];
    if (a.loggedIn) out.push(['relogin', '重新登录']);
    if (ownKeys()) {
      out.push(['browser-login', '隔离窗口登录', '独立 Chrome 配置目录 + 安全 DoH / 防 WebRTC 泄露 + 绑定专属代理，防网页串号']);
      out.push(['slot-proxy', slotProxyLabel(tool, a.slot) ? '修改专属代理…' : '绑定专属代理…', '为该账号指定独立出口，端口离线时自动拦截（Fail-Closed）']);
      out.push(['probe-ip', '核验出口 IP', '经该账号专属代理实测出口 IP 与地区']);
    }
    if (!a.current) out.push(['current', '设为当前', '本机终端默认用这个号']);
    if (a.loggedIn && picking() && ['claude', 'codex', 'agy'].includes(tool) && !cool) out.push(['exhausted', '标记额度用完', tool === 'agy' ? '5 小时内自动挑号不挑它（派单撞上额度会按报错里的恢复时间自动标）' : '到这个号 5 小时窗口重置前，自动挑号不挑它']);
    if (cool) out.push(['uncool', '取消「用完」标记']);
    if (typeof accountDedupeOf === 'function' && accountDedupeOf(tool, a.slot)?.removable) out.push(['remove', '移除…']);
    return out;
  }
  function menu(tool, a) {
    const k = tool + ':' + a.slot, items = menuItems(tool, a);
    if (!items.length) return '';
    const open = A.menu === k;
    return `<span class="lpa-mw"><button class="lp-ib lpa-more" data-lpa="menu" data-k="${esc(k)}" aria-haspopup="menu" aria-expanded="${open}" aria-label="${esc(a.slot)} 的更多操作">${I.more}</button>${open
      ? `<div class="lpa-pop" role="menu">${items.map(([act, label, title]) => `<button role="menuitem" data-lpa="${act}" data-k="${esc(k)}"${title ? ` title="${esc(title)}"` : ''}>${label}</button>`).join('')}</div>` : ''}</span>`;
  }
  const skel = (kind, label) => (window.LPUX?.skel ? window.LPUX.skel(kind, label) : `<p class="lpa-note">${esc(label || '读取中…')}</p>`);
  function row(tool, a) {
    const k = tool + ':' + a.slot, cool = A.cool.get(k), q = A.q[k], next = A.next[tool];
    const mail = a.email ? `<span class="muted em">${esc(pvMail(a.email))}</span>` : '';
    const dup = typeof duplicateBadge === 'function' ? duplicateBadge(tool, a.slot).replace('class="badge"', 'class="lp-pill warn"') : '';
    const ip = ipPill(tool, a.slot);
    if (!a.loggedIn) return `<div class="lpa-ar out"><span class="mono">${esc(a.slot)}</span><span class="muted">${esc(a.issue || '未登录')}</span>${ip}${dup}
      <button class="btn sm" data-lpa="login" data-k="${esc(k)}">${I.plus}登录</button>${menu(tool, a)}</div>`;
    const plan = (q && q.plan) || a.plan || a.subscription || '';
    const isNext = next && next.slot === a.slot && (next.ranked || []).some((r) => r.slot === a.slot && r.eligible);
    const pills = (plan ? `<span class="lp-pill">${esc(plan)}</span>` : '') + (a.current ? '<span class="lp-pill">当前</span>' : '') +
      (cool ? '<span class="lp-pill warn">标了用完</span>' : isNext ? '<span class="lp-pill pos" title="派单没指定账号时，下一单会用这个号">下一单挑它</span>' : '') + ip + dup;
    const bars = !S.features?.quotaProbe ? '<div class="lpa-note">这个版本不查额度</div>' : !q ? skel('account', '额度读取中…')
      : q.err ? `<div class="lpa-note bad">${esc(q.err)}</div>` : q.w.length ? q.w.map(meter).join('') : '<div class="lpa-note">接口没有返回额度</div>';
    const why = cool ? `${cool.why && !/窗口标记/.test(cool.why) ? esc(cool.why.slice(0, 60)) : '你标了用完'}，${esc(hm(cool.until))} 前不挑`
      : q && q.reached ? '已触顶：' + esc(q.reached) : q && q.at ? `更新于 ${esc(hm(q.at))}${q.cached ? '（缓存）' : ''}${tool === 'agy' && q.w.length ? ' · 按模型家族各算' : ''}` : '';
    return `<div class="lpa-ar"><div class="lpa-arh"><span class="mono">${esc(a.slot)}</span>${pills}${mail}${menu(tool, a)}</div>
      <div class="lpa-mm">${bars}</div>${why ? `<div class="lpa-ast">${cool ? '<span class="lp-dot wait"></span>' : ''}${why}</div>` : ''}</div>`;
  }
  // N1 ① 大文件夹：子项目不单列，挂在它下面一行说认出了哪些（派单时自动分过去）
  function kidsLine(all, p) {
    const kids = all.filter((x) => x.parent === p.id);
    if (!kids.length) return '';
    const KIND = { code: '代码', video: '视频', docs: '文档', folder: '文件夹' };
    return `<span class="muted lps-kids" title="${esc(kids.map((k) => k.label + '（' + (KIND[k.kind] || '') + (k.summary ? ' · ' + k.summary : '') + '）').join('\n'))}">认出 ${kids.length} 个子项目：${esc(kids.slice(0, 4).map((k) => k.label).join('、'))}${kids.length > 4 ? ' 等' : ''}，派单会自动分过去</span>`;
  }
  // 没装命令行时怎么装（N3 C 单，12-16 按各家官方文档核对）：ps = Windows PowerShell 一行官方安装脚本（不用先装 Node.js），npm = 后备
  //   Claude Code：https://code.claude.com/docs/en/setup（irm https://claude.ai/install.ps1 | iex；npm 包 @anthropic-ai/claude-code）
  //   Codex：https://github.com/openai/codex README（Windows 一行脚本；npm 包 @openai/codex）
  //   反重力命令行：https://antigravity.google/docs/cli/getting-started（Windows PowerShell 一行脚本）
  //   OpenCode：https://opencode.ai/docs（12-16 核对：npm 包 @opencode/cli；Windows 不支持包管理器，另给官方 zip）。回环 Windows 上要 2.x（带 --standalone），
  //   1.x 的 opencode-ai 不能用；回环本机默认自动下载 2.4.3（local/opencode-tool.js），手动装收在「高级 / 我想自己装」
  const INSTALL = {
    claude: { ps: 'irm https://claude.ai/install.ps1 | iex', cmd: 'npm install -g @anthropic-ai/claude-code', url: 'https://code.claude.com/docs/en/setup', doc: 'Claude Code 官方安装说明' },
    codex: { ps: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"', cmd: 'npm install -g @openai/codex', url: 'https://github.com/openai/codex', doc: 'Codex 官方说明' },
    agy: { ps: 'irm https://antigravity.google/cli/install.ps1 | iex', url: 'https://antigravity.google/docs/cli/getting-started', doc: 'Antigravity 命令行官方安装说明' },
    opencode: { cmd: 'npm install -g @opencode/cli', url: 'https://opencode.ai/docs', doc: 'OpenCode 官方说明' },
  };
  const instLine = (c) => `<div class="lpa-inst"><code class="mono">${esc(c)}</code><button class="btn sm" data-lpa="copy" data-t="${esc(c)}" aria-label="复制安装命令">复制</button></div>`;
  // /accounts 没有 installed。本机只上报能用的执行者，因此缺项也要有安装入口。
  function installed(tool) {
    if (tool === 'opencode' && A.ocDl?.state === 'ready') return true; // 回环刚下好：节点重新检测前也算装好了
    const ex = A.ex.find(e => e.id === tool);
    // 账号页有时只找到了登录用的启动脚本。能否在本机做任务以程序检测为准。
    return A.fresh?.[tool] ?? A.checks[tool]?.installed ?? A.lists[tool]?.installed ?? ex?.installed
      ?? (A.localOnly && !ex ? false : undefined);
  }

  // 本机检测也能认出在官方程序里登录的号。还在读、读失败都不能当成零账号。
  function needsGuide() {
    if (!A.payg) return false;
    if ((A.keys?.providers || []).some((k) => k.hasKey)) return false; // 已经填了自带 Key：卡片上会写「还差一步」，不再问先选哪家
    return [...SUBS.map(p => p.tool), 'opencode'].every(tool => {
      if (installed(tool) === false) return true;
      const list = tool === 'opencode' ? A.payg.providers : A.lists[tool]?.accounts;
      return Array.isArray(list) && !list.some(a => a.loggedIn) && !A.checks[tool]?.loggedIn && !A.ex.some(e => e.id === tool && e.loggedIn);
    });
  }
  const guideClosed = () => A.guideClosed ?? (get('lp.accountGuideClosed', '') === '1');
  // A.guide = 'todo'：新手清单第 2 步跳过来，高亮还没就绪的卡片（ready 由各卡片自己算）
  const guided = (group, ready) => A.guide === group ? ` data-guided="${group}" tabindex="-1"`
    : A.guide === 'todo' && ready === false ? ' data-guided="todo" tabindex="-1"' : '';
  const subReady = (p) => installed(p.tool) !== false && ((A.lists[p.tool]?.accounts || []).some((a) => a.loggedIn) || Boolean(A.checks[p.tool]?.loggedIn));
  function accountGuide(closed) {
    if (closed) return '<button type="button" class="btn sm lpa-guide-open" data-lpa="guide-toggle" aria-expanded="false">帮我选账号</button>';
    return `<section class="lpa-guide" aria-labelledby="lpa-guide-title">
      <div><h2 id="lpa-guide-title">先选哪家？</h2><button type="button" class="btn sm ghost" data-lpa="guide-toggle" aria-expanded="true">收起</button></div>
      <div><button type="button" data-lpa="guide" data-k="payg" aria-pressed="${A.guide === 'payg'}">想最快用上，国内直连、按量充钱<small>DeepSeek / 智谱 / Kimi</small></button>
        <button type="button" data-lpa="guide" data-k="subs" aria-pressed="${A.guide === 'subs'}">我本来就有 Claude / Codex / 反重力账号<small>选你用过的那家，装好程序就能登录</small></button></div>
    </section>`;
  }
  async function recheck(tool) {
    if (A.checking.has(tool)) return;
    A.checking.add(tool); paint();
    try {
      const result = await nodeApi({ action: 'check', executor: tool });
      if (typeof result?.installed !== 'boolean') throw Error('没读到检测结果，请重试。');
      (A.fresh ||= {})[tool] = result.installed;
      dispatchEvent(new Event('lp:acct'));
      toast(result.installed ? '检测到了。请核对下方账号，没登录的点「登录」。' : '还没检测到。已经装好的话，点「填写程序位置」再试。', result.installed ? 'ok' : 'warn');
      await load(true);
    } finally { A.checking.delete(tool); paint(); }
  }
  // N2 ④-1 Claude 一键装：官方原生安装，不用先装 Node.js；装不上说清原因，npm 方法收进「后备」
  async function install(tool) {
    if (A.installing.has(tool)) return;
    A.installing.add(tool); delete A.installErr[tool]; paint();
    try {
      const r = await nodeApi({ action: 'install', executor: tool });
      if (r?.installed) {
        (A.fresh ||= {})[tool] = true;
        dispatchEvent(new Event('lp:acct'));
        toast('Claude 装好了。点「登录」登上你的账号。', 'ok');
        await load(true);
      } else A.installErr[tool] = r?.error || '没装成功，请重试';
    } catch (e) { A.installErr[tool] = err(e); }
    finally { A.installing.delete(tool); paint(); }
  }
  function installHelp(tool, card = tool) {
    const x = INSTALL[tool]; if (!x) return '';
    const npm = x.cmd ? `<p class="lpa-note">打开「终端」（Windows 开始菜单里搜 PowerShell），粘贴下面这条命令回车。要先装好 Node.js（nodejs.org 下载 LTS 版，一路下一步）。</p>${instLine(x.cmd)}` : '';
    let cmd = x.ps ? `<p class="lpa-note">打开「终端」（Windows 开始菜单里搜 PowerShell），粘贴下面这条官方安装命令回车，不用先装 Node.js。</p>${instLine(x.ps)}
      ${npm ? `<details class="lpa-how" data-help="npm-${card}"><summary>后备：用 npm 装（要先装 Node.js）</summary>${npm}</details>` : ''}` : npm;
    if (tool === 'claude' && /Windows/.test(navigator.userAgent)) { // 装在打开这个窗口的这台电脑上
      const busy = A.installing.has(tool), bad = A.installErr[tool];
      cmd = `<p class="lpa-note">点下面的按钮用官方安装程序装好，不用先装 Node.js，也不用管理员权限。要下载一百多 MB，网络慢时要等几分钟。</p>
      <div><button class="btn primary sm" data-lpa="install" data-tool="claude"${busy ? ' disabled' : ''}>${busy ? '正在安装 Claude…' : '一键安装 Claude'}</button></div>
      ${bad ? `<p class="lpa-note bad" role="alert">${esc(bad)}</p>` : ''}
      <details class="lpa-how" data-help="npm-${card}"${bad ? ' open' : ''}><summary>后备：自己在终端里装</summary>
        <p class="lpa-note">打开「终端」（开始菜单里搜 PowerShell），粘贴这条官方安装命令回车，不用先装 Node.js：</p>${instLine(x.ps)}
        <p class="lpa-note">已经装了 Node.js 的，也可以用 npm 装：</p>${instLine(x.cmd)}</details>`;
    }
    return `${cmd}<p class="lpa-note"><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.doc)}</a></p>
      <div><button class="btn sm" data-lpa="detect" data-tool="${tool}"${A.checking.has(tool) ? ' disabled' : ''}>${A.checking.has(tool) ? '正在检测…' : '装好了，重新检测'}</button></div>
      <details class="lpa-how" data-help="bin-${card}"><summary>装好了还没检测到？</summary>
        <p class="lpa-note">在 Windows 上，找到刚安装的官方程序（${tool}.exe），右键复制文件路径。${x.cmd ? '用上面命令安装的，可以在 PowerShell 输入 npm root -g，打开显示的文件夹再搜索程序名。' : ''}</p>
        <p class="lpa-note">点下面的按钮，把完整路径粘贴到选中的框里，带引号也可以。点「检测」，看到「检测通过」就点下方的「保存设置」，再回「AI 账号」登录。</p>
        <button class="btn sm" data-lpa="locate" data-tool="${tool}">填写程序位置</button></details>`;
  }
  function subCard(p) {
    const L = A.lists[p.tool] || {}, list = L.accounts || [];
    const add = `<button class="lp-ib lpa-add" data-lpa="add" data-tool="${p.tool}" aria-label="给 ${p.name} 加一个账号" title="加一个账号">${I.plus}</button>`;
    let body;
    if (installed(p.tool) === false) body = `<p class="lpa-note">这台电脑还没检测到 ${p.name} 的命令行。</p>${installHelp(p.tool)}`;
    else if (L.failed) body = `<p class="lpa-note bad">读取失败：${esc(L.failed)}。请点「刷新额度」重试。</p>`;
    else if (L.notice) body = `<p class="lpa-note">${esc(L.notice)}</p><div><button class="btn sm" data-lpa="login" data-k="${p.tool}:default">打开默认账号登录</button></div>`;
    else if (!list.length) body = A.at || L.accounts ? '<p class="lpa-note">还没有账号，点右上角 + 加一个。</p>' : skel('account', '读取中…');
    else body = list.map((a) => row(p.tool, a)).join('');
    const n = list.filter((a) => a.loggedIn).length, usable = L.accounts && !(installed(p.tool) === false || L.notice || L.failed);
    const loggedSlots = list.filter((a) => a.loggedIn);
    const unisolated = ownKeys() && usable && loggedSlots.length >= 2 ? loggedSlots.filter((a) => !slotProxyLabel(p.tool, a.slot)).length : 0;
    const dupIp = ownKeys() && usable && list.some((a) => A.ipProbe[p.tool + ':' + a.slot]?.duplicateWith?.length);
    const ipWarn = dupIp
      ? `<div class="lpa-ipwarn bad"><span>检测到多个账号实际出口 IP 相同，请核对 Clash 端口映射避免串号</span><button class="btn sm" data-lpa="probe-all" data-tool="${p.tool}">重新体检</button></div>`
      : unisolated > 0
        ? `<div class="lpa-ipwarn"><span>已登录 ${n} 个号，其中 ${unisolated} 个未绑定独立出口，轮换共用 IP 易触发风控</span><button class="btn sm" data-lpa="ip-wizard" data-tool="${p.tool}">配置独立 IP</button></div>`
        : '';
    const probeBtn = ownKeys() && usable && list.length
      ? `<button class="btn sm ghost lpa-ipbtn" data-lpa="probe-all" data-tool="${p.tool}" title="检测这一家所有账号的实际出口 IP 并排查冲突"${A.ipBusy.has(p.tool) ? ' disabled' : ''}>${A.ipBusy.has(p.tool) ? '体检中…' : '体检 IP'}</button>`
      : '';
    return `<section class="lpa-pc" aria-label="${p.name}"${guided('subs', subReady(p))}><div class="lpa-pch"><h2>${p.name}</h2><span class="muted">${usable && list.length ? `${n}/${list.length} 已登录` : ''}</span><span class="lpa-pch-r">${probeBtn}${usable ? add : ''}</span></div>
      <div class="lpa-pcu">用于${esc(p.use)}</div>${ipWarn}${body}</section>`;
  }
  function paygBalance(b) {
    if (!b) return '';
    if (b.message) return `${esc(b.message)}${b.consoleUrl ? ` · <a href="${esc(b.consoleUrl)}" target="_blank" rel="noopener">打开控制台</a>` : ''}`;
    if (b.error) return `<span class="bad">${esc(BERR[b.error] || '查不到余额')}</span>`;
    const granted = Number(b.granted) > 0 ? `，含赠送 <span class="mono">${esc(b.granted)}</span>` : '';
    return `余额 <b class="mono">${b.currency === 'USD' ? '$' : '¥'}${esc(b.total)}</b>${granted}${b.available === false ? ' · <span class="bad">已不能用，去充值</span>' : ''}`;
  }
  // ---- 按量 API / 自带 Key（N3 C 单 · O2）：Key 存在本机节点（local/payg-keys.js），页面只拿尾号 ----
  const ownKeys = () => typeof nodeApi === 'function';
  const keyOf = (kid) => (A.keys?.providers || []).find((x) => x.id === kid);
  function keyBlock(kid) {
    if (!ownKeys()) return '';
    if (!A.keys) return skel('inline', '读取自带 Key…');
    if (A.keys.failed) return `<p class="lpa-note bad">没读到自带 Key：${esc(A.keys.failed)}</p>`;
    const k = keyOf(kid), busy = A.keyBusy === kid, dis = A.keyBusy ? ' disabled' : '';
    if (k?.handWritten) return '<p class="lpa-note">这一家已在「设置 → 高级 → 按量 API」里手写配置，在那边改。</p>';
    if (!k?.hasKey) return `<div class="lpa-key"><button class="btn sm${installed('opencode') === false || kid === 'custom' ? ' primary' : ''}" data-lpa="key-fill" data-k="${kid}"${dis}>已有 API Key？直接填</button>
      ${k?.keyErr ? `<span class="bad">${esc(k.keyErr)}</span>` : ''}</div>`;
    const t = k.test;
    return `<div class="lpa-key"><div class="lpa-arh"><span class="lp-pill pos">自带 Key · 尾号 <span class="mono">${esc(k.tail)}</span></span>
        <span class="lpa-pay${t && !t.ok ? ' bad' : ''}" role="status">${busy ? '处理中…' : t ? esc(t.text) : ''}</span></div>
      <div class="lpa-key-b"><button class="btn sm" data-lpa="key-test" data-k="${kid}"${dis}>测试连通</button><button class="btn sm ghost" data-lpa="key-fill" data-k="${kid}"${dis}>换 Key</button><button class="btn sm ghost" data-lpa="key-del" data-k="${kid}"${dis}>删除</button></div></div>`;
  }
  // ---- OpenCode 第一次用到时自动下载（本机回环 Windows，local/opencode-tool.js）：下载中每 1.5 秒问一次进度 ----
  let ocTimer = 0;
  const ocBusy = (d) => ['queued', 'downloading', 'unpacking'].includes(d?.state);
  function ocSet(d) {
    const was = A.ocDl?.state;
    A.ocDl = d && typeof d === 'object' ? d : null;
    clearTimeout(ocTimer);
    if (ocBusy(A.ocDl)) ocTimer = setTimeout(ocPoll, 1500);
    if (was && was !== 'ready' && A.ocDl?.state === 'ready') {
      toast('OpenCode 下载好了，填了 Key 的几家可以派单了。', 'ok');
      dispatchEvent(new Event('lp:acct'));
      setTimeout(() => load(true), 1500); // 等节点重新检测一下再刷新
    }
  }
  async function ocPoll() {
    try { const node = await nodeApi(); ocSet(node?.opencodeDl); paint(); } catch { ocTimer = setTimeout(ocPoll, 5000); }
  }
  async function ocStart(cancel) {
    try { ocSet(await nodeApi({ action: 'opencode-dl', ...(cancel && { cancel: true }) })); } catch (e) { toast(err(e), 'err'); }
    paint();
  }
  const ocMB = (n) => Math.max(1, Math.round((n || 0) / 1048576));
  const ocAuto = () => Boolean(ownKeys() && A.ocDl?.supported);
  // 「首次使用会自动下载」：按钮 / 进度 / 失败说明；手动装收进「高级 / 我想自己装」
  function ocDlBlock(card) {
    const d = A.ocDl, mine = `<details class="lpa-how" data-help="oc-own-${card}"><summary>高级 / 我想自己装</summary>${installHelp('opencode', card)}</details>`;
    let body;
    if (ocBusy(d)) {
      const txt = d.state === 'unpacking' ? '下载好了，正在解开…' : d.state === 'queued' ? '准备下载…' : `正在下载 OpenCode… ${ocMB(d.got)} / ${ocMB(d.size)} MB`;
      body = `<div class="lpa-dl"><progress max="${d.size || 1}" value="${d.state === 'unpacking' ? d.size || 1 : d.got || 0}" aria-label="OpenCode 下载进度"></progress>
        <span class="muted" role="status">${txt}</span>${d.state === 'unpacking' ? '' : '<button class="btn sm ghost" data-lpa="oc-dl-stop">暂停</button>'}</div>`;
    } else if (d.state === 'error') {
      body = `<p class="lpa-note bad" role="alert">${esc(d.err)}</p><div><button class="btn sm primary" data-lpa="oc-dl">重试</button> <button class="btn sm" data-lpa="detect" data-tool="opencode">重新检测</button></div>`;
    } else {
      const paused = d.state === 'paused' && d.got > 0;
      body = `<div class="lpa-dl"><button class="btn sm primary" data-lpa="oc-dl">${paused ? '继续下载' : '现在下载'}</button>
        <span class="muted">${paused ? `已暂停，下了 ${ocMB(d.got)} MB，接着往下下` : '官方程序，下载一次就行，不用装 Node.js'}</span></div>`;
    }
    return body + mine;
  }
  const ocTitle = () => `首次使用会自动下载 OpenCode（约 ${ocMB(A.ocDl?.size)} MB）`;
  // 填了 Key 但还没有 OpenCode：派单要靠它跑。能自动下载就给按钮和进度，否则照旧给安装说明
  const ocStep = (card) => ocAuto()
    ? `<div class="lpa-next"><b>${ocTitle()}</b><span class="muted">回环用它来执行任务，Key 已经存好。</span>${ocDlBlock(card)}</div>`
    : `<div class="lpa-next"><b>还差一步：装 OpenCode</b><span class="muted">回环用它来执行任务，Key 已经存好，装完点「装好了，重新检测」。</span>
      <details class="lpa-how" data-help="oc-${card}" open><summary>怎么装 OpenCode</summary>${installHelp('opencode', card)}</details></div>`;
  // 还没填 Key、也没有 OpenCode：说一句填了 Key 会自动下载
  const ocHint = (card) => ocAuto()
    ? `<p class="lpa-note">${ocTitle()}，填好 Key 就开始。</p><details class="lpa-how" data-help="oc-own-${card}"><summary>高级 / 我想自己装</summary>${installHelp('opencode', card)}</details>`
    : `<details class="lpa-how" data-help="${card}"><summary>怎么装 OpenCode</summary>${installHelp('opencode', card)}</details>`;
  function paygReady(p) {
    const r = (A.payg?.providers || []).find((x) => x.provider === p.id);
    return installed('opencode') !== false && (Boolean(r?.loggedIn) || Boolean(keyOf(p.key)?.hasKey));
  }
  function paygCard(p) {
    const r = (A.payg?.providers || []).find((x) => x.provider === p.id);
    const noOc = installed('opencode') === false, own = keyOf(p.key)?.hasKey;
    const st = noOc ? (own ? '' : '<span class="lp-pill">没检测到 OpenCode</span>') : !r ? '' : r.loggedIn ? '<span class="lp-pill pos">已登录</span>' : own ? '' : '<span class="lp-pill warn">未登录</span>';
    let info;
    if (noOc) info = own ? '' : ownKeys() ? `有这家的 API Key 就直接填在下面；${ocAuto() ? '' : '派单前再装 OpenCode。'}` : '按量 API 经 OpenCode 接入，先装好它再回来登录。';
    else if (!r) info = A.payg ? `<span class="bad">没读到登录状态，请刷新。${esc(A.payg.failed || '')}</span>` : skel('inline', '读取中…');
    else if (!r.loggedIn) info = own ? '' : `在 OpenCode 的登录列表里选「${esc(p.oc)}」，把服务商给你的 API 密钥粘贴到 OpenCode 的窗口里${ownKeys() ? '；或者直接在下面填 Key' : ''}。`;
    else info = paygBalance(r.balance);
    const models = r && r.loggedIn ? `<div class="lpa-mdl">派单默认 <span class="mono">${esc(r.defaultModel)}</span>${r.models?.length > 1 ? `，可换 ${r.models.slice(1).map((m) => `<span class="mono">${esc(m)}</span>`).join('、')}` : ''}</div>` : '';
    const btn = noOc || !r ? '' : `<button class="btn sm" data-lpa="payg-login" data-tool="${p.id}">${r.loggedIn ? '换密钥' : '在 OpenCode 里登录'}</button>`;
    const head = st || info ? `<div class="lpa-arh">${st}<span class="lpa-pay">${info}</span></div>` : '';
    return `<section class="lpa-pc" aria-label="${p.name}"${guided('payg', paygReady(p))}><div class="lpa-pch"><h2>${p.name}</h2><span class="muted">按量计费</span>${btn}</div>
      ${A.guide === 'payg' && p === PAYG[0] ? '<p class="lpa-guide-tip">充几块钱就能跑几十次，不用海外网络</p>' : ''}
      <div class="lpa-pcu">用于${esc(p.use)}</div>
      <div class="lpa-ar">${head}${models}${keyBlock(p.key)}${noOc ? own ? ocStep(p.id) : ocHint(p.id) : ''}</div></section>`;
  }
  function customCard() {
    if (!ownKeys()) return '';
    const k = keyOf('custom'), noOc = installed('opencode') === false;
    return `<section class="lpa-pc" aria-label="自定义 OpenAI 兼容"${guided('custom', !noOc && Boolean(k?.hasKey))}><div class="lpa-pch"><h2>${esc(k?.hasKey ? k.name : '自定义')}</h2><span class="muted">按量计费 · OpenAI 兼容接口</span></div>
      <div class="lpa-pcu">用于其他服务商或自己搭的服务（接口要兼容 OpenAI）</div>
      <div class="lpa-ar">${k?.hasKey ? `<div class="lpa-mdl">接口 <span class="mono">${esc(k.baseURL)}</span> · 模型 <span class="mono">${esc(k.model)}</span></div>` : ''}${keyBlock('custom')}${noOc && k?.hasKey ? ocStep('custom') : ''}</div></section>`;
  }
  // prev：上次没存成时填过的名字 / 地址 / 模型和报错（Key 不带回来），重开弹窗不用全部重填
  async function keyFill(kid, prev) {
    const k = keyOf(kid), p = PAYG.find((x) => x.key === kid), name = p ? p.name : '自定义 OpenAI 兼容接口';
    const fields = kid === 'custom' ? [
      { name: 'name', label: '名字（自己看的，可不填）', value: prev ? prev.name : k?.hasKey ? k.name : '', placeholder: '例如 公司内网模型' },
      { name: 'baseURL', label: '接口地址', type: 'url', required: true, value: prev ? prev.baseURL : k?.baseURL || '', placeholder: 'https://api.example.com/v1' },
      { name: 'model', label: '模型 ID', required: true, value: prev ? prev.model : k?.model || '', placeholder: '服务商文档里的模型名，例如 gpt-4o-mini' },
    ] : [];
    fields.push({ name: 'key', label: 'API Key', type: 'password', required: true, placeholder: k?.hasKey ? '填新的 Key 替换尾号 ' + k.tail : '粘贴服务商给你的 Key' });
    const where = k?.doc ? `到 <a href="${esc(k.doc)}" target="_blank" rel="noopener">${esc(name)} 官方说明</a> 里按步骤创建一个 API Key，粘贴到下面。` : '填服务商给的接口地址（一般以 /v1 结尾）、模型 ID 和 API Key。';
    const v = await ask(`填写 ${name} 的 API Key`, { html: `${prev?.error ? `<p class="lpa-key-err" role="alert">${esc(prev.error)}</p>` : ''}${where}保存前会先测一下能不能连上。Key 只存在这台电脑上，页面只显示尾号。`, fields, ok: '测试并保存' }); // guard:ok where 是常量或 esc 过的链接
    if (!v) return;
    A.keyBusy = kid; paint();
    let again = null;
    try {
      const r = await nodeApi({ action: 'payg-key-save', provider: kid, key: v.key, ...(kid === 'custom' && { name: v.name, baseURL: v.baseURL, model: v.model }) });
      A.keys = r;
      if (r.opencodeDl) ocSet(r.opencodeDl); // 电脑上还没有 OpenCode：本机已在后台开始下载
      toast((r.test?.ok ? '已保存。' + r.test.text : '已保存，但' + (r.test?.text || '还没测通')) + (ocBusy(r.opencodeDl) ? '。正在自动下载 OpenCode，卡片上能看进度' : ''), r.test?.ok ? 'ok' : 'warn');
      if (typeof flLoadPayg === 'function') flLoadPayg(true);
      dispatchEvent(new Event('lp:acct'));
    } catch (e) { again = { name: v.name || '', baseURL: v.baseURL || '', model: v.model || '', error: err(e) }; }
    finally { A.keyBusy = ''; paint(); }
    if (again) return keyFill(kid, again);
  }
  async function keyAct(kid, action) {
    A.keyBusy = kid; paint();
    try {
      const r = await nodeApi({ action, provider: kid });
      A.keys = r;
      if (action === 'payg-key-test') toast(r.test.text, r.test.ok ? 'ok' : 'warn');
      else { toast('已删除这家的 Key', 'ok'); if (typeof flLoadPayg === 'function') flLoadPayg(true); dispatchEvent(new Event('lp:acct')); }
    } catch (e) { toast(err(e), 'err'); }
    finally { A.keyBusy = ''; paint(); }
  }

  // 页头一句话：最紧的订阅窗口 + 下一单挑谁
  function finding() {
    let low = null;
    const unknown = SUBS.filter(({ tool }) => A.lists[tool]?.failed).map(p => p.name);
    for (const { tool, name } of SUBS) for (const a of (A.lists[tool]?.accounts || [])) {
      const q = A.q[tool + ':' + a.slot];
      if (!a.loggedIn || A.cool.has(tool + ':' + a.slot)) continue;
      if (S.features?.quotaProbe && q && (!q.w?.length || q.w.some(w => w.left === null))) unknown.push(name + ' ' + a.slot); // 还在查（q 没回来）不算未知
      for (const w of q?.w || []) if (w.left !== null && (!low || w.left < low.w.left)) low = { name, slot: a.slot, w };
    }
    const parts = [];
    if (low && low.w.left <= 30) parts.push(`${low.name} <span class="mono">${esc(low.slot)}</span> ${esc(low.w.name)}只剩 <b>${low.w.left}%</b>${low.w.reset ? `，${esc(hm(low.w.reset))} 重置` : ''}`);
    else if (low && !unknown.length) parts.push('已查到的订阅额度还够');
    if (unknown.length) parts.push('额度未知：' + esc(unknown.join('、')));
    for (const tool of ['codex', 'claude']) {
      const r = A.next[tool]; if (!r) continue;
      const nm = tool === 'codex' ? 'Codex' : 'Claude';
      if ((r.ranked || []).some((x) => x.slot === r.slot && x.eligible)) parts.push(`${nm} 下一单挑 <span class="mono">${esc(r.slot)}</span>`);
      else if ((r.ranked || []).length) parts.push(`${nm} 现在没有能挑的号${r.reason ? '（' + esc(r.reason) + '）' : ''}`);
    }
    return parts.join('；');
  }
  function usageHtml() {
    if (!S.features?.usageLocal) return '';
    const s = A.stats, seg = [['codex', 'Codex'], ['claude', 'Claude']].map(([t, n]) => `<button data-lpa="usage" data-tool="${t}" aria-pressed="${A.usage === t}">${n}</button>`).join('');
    const head = `<div class="lpa-uh"><h2>今天的用量</h2><div class="lp-seg" role="group" aria-label="看哪一家">${seg}</div></div>`;
    if (!s || s.tool !== A.usage) return `<section class="lpa-usage"><div>${head}${skel('chart', '用量读取中…')}</div></section>`;
    if (s.failed) return `<section class="lpa-usage"><div>${head}<p class="lpa-note bad">读取失败：${esc(s.failed)}</p></div></section>`;
    const b = s.buckets || [], k = s.kpi || {};
    const W = 640, H = 200, L = 44, B = 24, T = 8;
    const max = Math.max(1, ...b.map((x) => x.tokens));
    const top = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); return Math.ceil(max / p) * p; })();
    const bw = (W - L) / Math.max(1, b.length);
    const y = (v) => T + (H - B - T) * (1 - v / top);
    let svg = '';
    for (const f of [0, 0.5, 1]) svg += `<line class="gl" x1="${L}" x2="${W}" y1="${y(top * f)}" y2="${y(top * f)}"/><text x="${L - 8}" y="${y(top * f) + 4}" text-anchor="end">${fmtN(top * f)}</text>`;
    const every = b.length > 12 ? 3 : 1;
    b.forEach((x, i) => {
      const d = new Date(x.t), lab = p2(d.getHours()), cx = L + i * bw;
      const h = x.tokens ? Math.max(2, H - B - y(x.tokens)) : 0;
      if (h) svg += `<rect class="bar" x="${cx + bw * 0.2}" y="${H - B - h}" width="${bw * 0.6}" height="${h}" rx="2"><title>${lab} 点：${fmtN(x.tokens)} tokens · ${x.req} 次</title></rect>`;
      if (i % every === 0) svg += `<text x="${cx + bw / 2}" y="${H - 6}" text-anchor="middle">${lab}</text>`;
    });
    const peak = b.reduce((m, x) => (x.tokens > (m ? m.tokens : 0) ? x : m), null);
    const nm = A.usage === 'codex' ? 'Codex' : 'Claude';
    return `<section class="lpa-usage"><div>${head}<div class="muted lpa-sub">${nm} 全部账号，每小时 tokens，到 ${esc(hm(Date.now()))}</div>
        ${b.some((x) => x.tokens) ? `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${nm} 今天每小时 tokens 柱状图">${svg}</svg>` : '<p class="lpa-note">今天还没有用量。</p>'}</div>
      <div><h2>合计</h2><dl class="lpa-kv"><dt>今天 tokens</dt><dd class="mono">${fmtN(k.tokens || 0)}</dd><dt>输出 tokens</dt><dd class="mono">${fmtN(k.output || 0)}</dd>
        <dt>调用</dt><dd class="mono">${(k.req || 0).toLocaleString()} 次</dd>${peak ? `<dt>最多的一小时</dt><dd>${p2(new Date(peak.t).getHours())} 点 · <span class="mono">${fmtN(peak.tokens)}</span></dd>` : ''}
        ${A.usage === 'claude' && k.cost != null ? `<dt title="按 API 标价折算，订阅账号实际不按这个扣钱">按 API 价估算</dt><dd class="mono">${typeof fmtUsd === 'function' ? fmtUsd(k.cost) : k.cost}</dd>` : ''}</dl>
        <p class="muted lpa-sub">只记在本机，不上传。</p></div></section>`;
  }
  function paint() {
    const pane = document.getElementById('page-claude');
    if (!pane || S.page !== 'claude') return;
    const guide = needsGuide(), closed = guide && guideClosed();
    if ((!guide || closed) && A.guide !== 'todo') A.guide = '';
    const logged = SUBS.reduce((s, p) => s + (A.lists[p.tool]?.accounts || []).filter((a) => a.loggedIn).length, 0);
    // 和卡片高亮同一口径：只填了 Key、明确没装 OpenCode 不算就绪
    const paygN = PAYG.filter(paygReady).length + (keyOf('custom')?.hasKey && installed('opencode') !== false ? 1 : 0);
    const html = `<div class="lpx lpa">
      <div class="lpa-title"><div><h1>AI 账号</h1><div class="lpa-finding" role="status">${finding()}</div></div>
        ${ownKeys() ? `<button class="btn" data-lpa="ip-wizard" title="一键生成 Clash Verge 多端口独立 ISP 脚本并绑定到各账号">${I.shield}多号独立 IP</button>` : ''}<button class="btn" data-lpa="refresh">${I.refresh}刷新额度</button><button class="btn primary" data-lpa="add">${I.plus}添加账号</button></div>
      ${guide ? accountGuide(closed) : ''}
      <div class="lpa-strip"><span>订阅号 <b>${logged}</b> 个已登录</span><span>按量 <b>${paygN}</b>/${PAYG.length + (ownKeys() ? 1 : 0)} 已就绪</span>
        <span class="lpa-r">${picking() ? '订阅号没指定时按额度自动挑；按量的几家只在派给它们时花钱' : '这个版本不自动挑号'}</span></div>
      <p class="lpa-note">先选一家装好、登录就能用。只有按量 API 的 Key 的话，${ownKeys() ? '点下方「已有 API Key？直接填」，再到 Flow 新任务选「按量 API（自带 Key）」' : '在下方跟着 OpenCode 的说明登录，再到 Flow 新任务选择对应的模型'}。Code 对话用上面的订阅账号。</p>
      <div class="lpa-grid">${SUBS.map(subCard).join('')}${PAYG.map(paygCard).join('')}${customCard()}</div>
      ${usageHtml()}</div>`;
    // 打开着菜单时别抢焦点；内容没变就不重画（额度一条条回来时会连着调好几次）
    if (pane.dataset.lpHtml === html) return;
    const opened = [...pane.querySelectorAll('details[data-help][open]')].map(x => x.dataset.help);
    const focusK = document.activeElement?.closest?.('#page-claude [data-lpa]');
    const focusedCard = document.activeElement?.dataset?.guided;
    const fk = focusK && focusK.dataset.lpa + '|' + (focusK.dataset.k || focusK.dataset.tool || '');
    const hadSkel = !!pane.querySelector('.lp-skel-g');
    pane.innerHTML = html; pane.dataset.lpHtml = html;
    if (hadSkel) pane.querySelectorAll('.lp-skel-g').forEach(x => x.classList.add('now'));
    for (const id of opened) { const d = pane.querySelector('[data-help="' + CSS.escape(id) + '"]'); if (d) d.open = true; }
    if (fk) { const [act, k] = fk.split('|'); pane.querySelector(`[data-lpa="${act}"]${k ? `[data-k="${CSS.escape(k)}"], [data-lpa="${act}"][data-tool="${CSS.escape(k)}"]` : ''}`)?.focus(); }
    else if (focusedCard) pane.querySelector(`[data-guided="${CSS.escape(focusedCard)}"]`)?.focus({ preventScroll: true });
    // 新手清单跳过来：数据读回来后把第一张没就绪的卡片滚到眼前（只做一次）
    if (A.todoFocus && A.guide === 'todo' && A.payg && (A.keys || !ownKeys())) {
      const card = pane.querySelector('[data-guided="todo"]');
      A.todoFocus = false;
      if (card) { card.focus({ preventScroll: true }); card.scrollIntoView?.({ block: 'center' }); }
    }
  }
  // 新手清单第 2 步「去 AI 账号页连上」（loop-task.js data-lp-todo）：跳页前先记下要高亮
  document.addEventListener('click', (e) => {
    if (!e.target.closest?.('[data-lp-todo]')) return;
    A.guide = 'todo'; A.todoFocus = true;
  }, true);

  // ---- 动作 ----
  const acc = (k) => { const i = k.indexOf(':'); const tool = k.slice(0, i), slot = k.slice(i + 1); return { tool, slot, a: (A.lists[tool]?.accounts || []).find((x) => x.slot === slot) || { slot } }; };
  async function login(tool, slot) {
    const key = tool + ':' + slot;
    if (A.logins.has(key)) return;
    A.logins.add(key);
    AI.localTool = tool;
    toast('正在打开官方登录窗口。登录结束后会重新检测，请留意这里的登录状态。');
    try { await localLogin(slot); }
    catch (e) { toast(err(e), 'err'); }
    finally {
      A.logins.delete(key);
      dispatchEvent(new Event('lp:acct'));
      if (S.page === 'claude' && !A.at) load(true);
    }
  }
  async function addAccount(tool) {
    const choices = SUBS.filter(p => installed(p.tool) !== false && !A.lists[p.tool]?.failed && !A.lists[p.tool]?.notice);
    if (!tool && !choices.length) return toast('请先按下方说明装好一家 AI，再点「重新检测」。');
    const fields = [];
    if (!tool) fields.push({ name: 'tool', label: '哪一家', type: 'select', value: choices.find(p => p.tool === 'codex')?.tool || choices[0].tool, options: choices.map((p) => [p.tool, p.name]) });
    fields.push({ name: 'name', label: '账号名（字母、数字、- 或 _）', placeholder: '例如 work', required: true });
    const v = await ask(tool ? `给 ${SUBS.find((p) => p.tool === tool).name} 加一个账号` : '添加账号', {
      text: tool === 'agy' && A.lists.agy?.fileProfiles && typeof agyFileHelp === 'string' ? agyFileHelp + agyRenewHelp
        : '建好后打开官方登录窗口，你在那里登录；回环不经手密码。按量 key（DeepSeek 等）在 OpenCode 里登录。', fields, ok: '创建并登录' });
    if (!v || !v.name) return;
    const t = tool || v.tool;
    if (installed(t) === false) return toast('请先按下方说明安装，装好后点「重新检测」。', 'err');
    try { await vps(t === 'claude' ? '/accounts' : '/ai/accounts', { method: 'POST', body: { tool: t, name: v.name } }); }
    catch (e) { return toast(err(e), 'err'); }
    await login(t, v.name);
  }
  async function slotProxyEdit(tool, slot) {
    const cur = slotProxyLabel(tool, slot), def = defaultProxyLabel(tool);
    const info = cur ? `当前已绑定专属出口：${cur}（留空保存可取消绑定）。` : (def ? `当前未单独绑定，沿用默认出口 ${def}。` : '当前未绑定专属出口，走系统默认网络。');
    const v = await ask(`设置 ${tool} / ${slot} 的专属代理`, {
      text: `${info}\n绑定后，该账号的派单、Code 对话、额度查询、官方终端登录和隔离浏览器窗口都会强制走此出口；若该端口离线会自动拦截启动以防泄漏 IP（Fail-Closed）。`,
      fields: [{ name: 'proxy', label: '专属代理地址（HTTP / HTTPS / SOCKS5）', value: cur ? (/^socks5:\/\//i.test(cur) ? cur : 'http://' + cur) : '', placeholder: '例如 http://127.0.0.1:7901（留空清除）' }],
      ok: '保存并核验',
    });
    if (!v) return;
    const raw = (v.proxy || '').trim();
    const r = await nodeApi({ action: 'slot-proxy-save', executor: tool, slot, proxy: raw });
    A.nodeCfg = r?.config || A.nodeCfg;
    delete A.ipProbe[tool + ':' + slot];
    paint();
    if (raw) {
      toast(`已绑定 ${slot} → ${r.label || raw}，正在核验出口 IP…`, 'ok');
      await probeSlots(tool, [slot]);
    } else {
      toast(`已清除 ${slot} 的专属代理绑定`, 'ok');
    }
  }
  async function probeSlots(tool, slots) {
    const all = A.lists[tool]?.accounts || [];
    const batch = !slots || !slots.length;
    const list = (batch ? all.filter((a) => a.loggedIn || Boolean(slotProxyLabel(tool, a.slot))).map((a) => a.slot) : slots).filter(Boolean);
    if (!list.length) return toast('这一家还没有已登录或已绑定独立出口的账号可体检', 'warn');
    const busyKey = batch || list.length > 1 ? tool : tool + ':' + list[0];
    if (A.ipBusy.has(busyKey)) return;
    A.ipBusy.add(busyKey); paint();
    try {
      const r = await nodeApi({ action: 'slot-proxy-probe', executor: tool, slots: list });
      if (batch) {
        const set = new Set(list);
        for (const a of all) if (!set.has(a.slot)) delete A.ipProbe[tool + ':' + a.slot];
      }
      for (const [slot, res] of Object.entries(r?.results || {})) {
        A.ipProbe[tool + ':' + slot] = { ...res, checkedAt: r.checkedAt || Date.now() };
      }
      paint();
      if (r?.duplicates?.length) {
        const msg = r.duplicates.map((d) => `${d.slots.join(' / ')} 共用 ${d.ip}`).join('；');
        toast(`发现多号共用 IP：${msg}，请检查端口映射避免串号`, 'err');
      } else if (list.length === 1) {
        const s = list[0], x = r?.results?.[s];
        if (x?.ok) toast(`${s} 出口正常：${x.country ? x.country + ' · ' : ''}${x.ip}${x.org ? '（' + x.org + '）' : ''}${x.regionWarn ? ' · ' + x.regionWarn : ''}`, x.regionWarn ? 'warn' : 'ok');
        else toast(`${s}：${x?.error || '出口探测失败'}`, 'warn');
      } else {
        const vals = Object.values(r?.results || {});
        const okN = vals.filter((x) => x.ok).length;
        const warnN = vals.filter((x) => x.ok && x.regionWarn).length;
        if (okN === list.length && !warnN) toast(`${okN}/${list.length} 个账号出口均独立在线，无 IP 冲突`, 'ok');
        else toast(`体检完成：${okN}/${list.length} 个出口在线${warnN ? `（${warnN} 个地区受限）` : ''}，请查看各账号标签`, 'warn');
      }
    } finally { A.ipBusy.delete(busyKey); paint(); }
  }
  async function browserLogin(tool, slot) {
    const r = await nodeApi({ action: 'slot-browser-login', executor: tool, slot });
    toast(`已打开 ${slot} 隔离 Chrome 窗口${r?.proxyLabel ? '（出口 ' + r.proxyLabel + '）' : '（未绑定专属代理）'}，请在该窗口完成网页登录`, 'ok');
  }
  // ---- 多号独立 IP 向导（Clash Verge 脚本生成 + 一键绑定端口） ----
  const WIZ = { tool: 'claude', script: '', mappings: [] };
  function wizSlotsFor(tool, count) {
    const existing = (A.lists[tool]?.accounts || []).map((a) => a.slot);
    const out = existing.slice(0, count);
    let n = 2;
    while (out.length < count) {
      if (!out.includes('default')) { out.push('default'); continue; }
      const cand = String(n++);
      if (!out.includes(cand)) out.push(cand);
    }
    return out;
  }
  function ipWizardOpen(tool) {
    WIZ.tool = SUBS.some((p) => p.tool === tool) ? tool : 'claude';
    WIZ.script = ''; WIZ.mappings = [];
    let d = document.getElementById('lp-ipwiz');
    if (!d) { d = document.createElement('dialog'); d.id = 'lp-ipwiz'; d.className = 'lp-bug lp-ipwiz'; d.setAttribute('aria-labelledby', 'lp-ipwiz-h'); document.body.append(d); }
    d.innerHTML = // guard:ok 一次性新建独立 IP 向导弹层
      `<h2 id="lp-ipwiz-h">多号独立 IP 向导（1 账号 = 1 静态住宅 IP）</h2>
      <p class="lp-bug-p">把你的静态 ISP 代理每行粘贴一条，回环会自动生成标准化 Clash Verge Rev 全局扩展脚本（含自动故障转移前置、长连接防断流、防 QUIC 漏流与多端口监听），并可一键把本地端口绑定到对应账号。<b>原始代理账密不会存入回环配置</b>。</p>
      <div class="lpa-wiz-row">
        <label class="lp-bug-f">适用工具<select id="lp-ipwiz-tool">${SUBS.map((p) => `<option value="${p.tool}"${p.tool === WIZ.tool ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <label class="lp-bug-f">起始本地端口<input id="lp-ipwiz-port" type="number" min="1024" max="65000" value="7898"></label>
      </div>
      <label class="lp-bug-f">静态 ISP 代理列表（每行一条，支持 http://账密@IP:端口、socks5://账密@IP:端口 或 IP:端口:账号:密码）
        <textarea id="lp-ipwiz-in" rows="5" placeholder="socks5://用户名:密码@出口地址:1080&#10;http://127.0.0.1:7891"></textarea></label>
      <div id="lp-ipwiz-out" class="lp-bug-out"></div>
      <div class="lp-bug-a">
        <button type="button" class="btn primary sm" data-wiz="gen">生成 Clash 脚本</button>
        <button type="button" class="btn sm" data-wiz="copy" hidden>复制 Script.js</button>
        <button type="button" class="btn sm" data-wiz="save" hidden>下载 Script.js</button>
        <button type="button" class="btn sm" data-wiz="bind" hidden>一键绑定到账号</button>
        <span class="lp-grow"></span>
        <button type="button" class="btn sm ghost" data-wiz="close">关闭</button>
      </div>`;
    d.showModal();
    d.querySelector('#lp-ipwiz-in').focus();
  }
  async function ipWizardGen(d) {
    const tool = d.querySelector('#lp-ipwiz-tool').value;
    const startPort = Number(d.querySelector('#lp-ipwiz-port').value) || 7898;
    const text = d.querySelector('#lp-ipwiz-in').value || '';
    const out = d.querySelector('#lp-ipwiz-out');
    WIZ.tool = tool; WIZ.script = ''; WIZ.mappings = [];
    for (const k of ['copy', 'save', 'bind']) d.querySelector('[data-wiz="' + k + '"]').hidden = true;
    try {
      const r = await nodeApi({ action: 'clash-script-generate', text, startPort });
      WIZ.script = r.script || '';
      WIZ.mappings = r.mappings || [];
      const targetSlots = wizSlotsFor(tool, WIZ.mappings.length);
      const rows = WIZ.mappings.map((m, i) => `<li><span class="mono">${esc(targetSlots[i])}</span> → <span class="mono">${esc(m.localUrl)}</span> <span class="muted">(${esc(m.type)} · ${esc(m.host)}:${esc(m.port)})</span></li>`).join('');
      out.innerHTML = // guard:ok 渲染向导结果弹层
        `<div class="lpa-wiz-res"><p class="lp-bug-p"><b>已生成 ${WIZ.mappings.length} 条独立出口映射：</b></p><ul class="lpa-wiz-ul">${rows}</ul>
        <p class="lp-bug-p muted">步骤：① 点「复制 Script.js」→ 打开 Clash Verge Rev → 订阅 → 右键「全局扩展脚本」→ 粘贴保存并重启核心；② 点「一键绑定到账号」，回环会自动写入各账号专属端口并体检出口 IP。</p>
        <details class="lp-bug-pv"><summary>预览生成的 Script.js</summary><pre class="lp-bug-pre" tabindex="0">${esc(WIZ.script)}</pre></details></div>`;
      for (const k of ['copy', 'save', 'bind']) d.querySelector('[data-wiz="' + k + '"]').hidden = false;
    } catch (e) {
      out.innerHTML = `<p class="lp-bug-p bad" role="alert">${esc(err(e))}</p>`; // guard:ok 渲染向导报错弹层
    }
  }
  async function ipWizardBind(d) {
    if (!WIZ.mappings.length) return;
    const tool = d.querySelector('#lp-ipwiz-tool')?.value || WIZ.tool;
    WIZ.tool = tool;
    const targetSlots = wizSlotsFor(tool, WIZ.mappings.length);
    const slotProxies = {};
    WIZ.mappings.forEach((m, i) => { slotProxies[targetSlots[i]] = m.localUrl; });
    const r = await nodeApi({ action: 'slot-proxy-save-batch', executor: tool, slotProxies, defaultProxy: WIZ.mappings[0].localUrl });
    A.nodeCfg = r?.config || A.nodeCfg;
    for (const s of targetSlots) delete A.ipProbe[tool + ':' + s];
    paint();
    toast(`已绑定 ${targetSlots.length} 个账号端口（${targetSlots.map((s, i) => s + ':' + WIZ.mappings[i].localPort).join('、')}），正在体检出口 IP…`, 'ok');
    d.close();
    const existing = (A.lists[tool]?.accounts || []).map((a) => a.slot);
    const toProbe = targetSlots.filter((s) => existing.includes(s));
    if (toProbe.length) await probeSlots(tool, toProbe);
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('#lp-ipwiz [data-wiz]'); if (!b) return;
    const d = document.getElementById('lp-ipwiz'), k = b.dataset.wiz;
    if (k === 'close') return d.close();
    if (k === 'gen') return ipWizardGen(d);
    if (!WIZ.script) return;
    if (k === 'copy') return copyText(WIZ.script);
    if (k === 'save') {
      const url = URL.createObjectURL(new Blob([WIZ.script], { type: 'text/javascript;charset=utf-8' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: 'clash-verge-multi-isp-script.js' });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10e3);
      return toast('已下载 clash-verge-multi-isp-script.js', 'ok');
    }
    if (k === 'bind') return ipWizardBind(d).catch((x) => toast(err(x), 'err'));
  });
  const ACT = {
    refresh: () => load(true),
    'guide-toggle': () => {
      A.guideClosed = !guideClosed();
      put('lp.accountGuideClosed', A.guideClosed ? '1' : '0');
      paint();
    },
    guide: b => {
      A.guide = b.dataset.k;
      paint();
      const card = document.querySelector('#page-claude [data-guided]');
      card?.focus({ preventScroll: true });
      card?.scrollIntoView({ block: 'start' });
    },
    detect: b => recheck(b.dataset.tool),
    'oc-dl': () => ocStart(false),
    'oc-dl-stop': () => ocStart(true),
    'key-fill': b => keyFill(b.dataset.k),
    'key-test': b => keyAct(b.dataset.k, 'payg-key-test'),
    'key-del': async (b) => {
      const k = keyOf(b.dataset.k);
      if (!await ask(`删除尾号 ${k?.tail || ''} 的 Key？`, { text: '删除后派单不再用这家，Key 文件也会从这台电脑上删掉。', ok: '删除' })) return;
      return keyAct(b.dataset.k, 'payg-key-remove');
    },
    install: b => install(b.dataset.tool),
    locate: async b => {
      const tool = b.dataset.tool;
      if (!NODE_EX.includes(tool)) return;
      await SET['node-more']();
      if (S.page !== 'flow') return;
      const input = document.getElementById('node-bin-' + tool);
      if (!input) throw Error('没找到程序位置。请到「设置 → 这台电脑 → 更多节点设置」重试。');
      input.scrollIntoView({ block: 'center' }); input.focus(); input.select();
      toast('填好程序的完整路径后点「检测」，通过后点下方的「保存设置」。');
    },
    copy: b => copyText(b.dataset.t || ''),
    add: (b) => addAccount(b.dataset.tool),
    login: (b) => { const { tool, slot } = acc(b.dataset.k); return login(tool, slot); },
    'payg-login': () => login('opencode', 'default'),
    menu: (b) => { A.menu = A.menu === b.dataset.k ? '' : b.dataset.k; paint(); document.querySelector('#page-claude .lpa-pop button')?.focus(); },
    relogin: (b) => { const { tool, slot } = acc(b.dataset.k); return login(tool, slot); },
    'browser-login': (b) => { const { tool, slot } = acc(b.dataset.k); return browserLogin(tool, slot); },
    'slot-proxy': (b) => { const { tool, slot } = acc(b.dataset.k); return slotProxyEdit(tool, slot); },
    'probe-ip': (b) => { const { tool, slot } = acc(b.dataset.k); return probeSlots(tool, [slot]); },
    'probe-all': (b) => probeSlots(b.dataset.tool),
    'ip-wizard': (b) => ipWizardOpen(b.dataset.tool || 'claude'),
    current: async (b) => { const { tool, slot } = acc(b.dataset.k); await vps('/ai/current', { method: 'POST', body: { tool, slot } }); toast(`本机终端默认用 ${slot}`, 'ok'); dispatchEvent(new Event('lp:acct')); load(); },
    exhausted: async (b) => {
      const { tool, slot } = acc(b.dataset.k);
      const r = await vps('/flow/cool', { method: 'POST', body: { action: 'exhausted', tool, slot } });
      toast(`${slot} 暂停挑选，${hm(r.until)} 恢复`, 'ok'); load();
    },
    uncool: async (b) => { await vps('/flow/cool', { method: 'POST', body: { action: 'clear', key: b.dataset.k } }); toast('已取消标记，自动挑号会重新考虑它', 'ok'); load(); },
    remove: (b) => { const { tool, slot } = acc(b.dataset.k); return removeAiAccounts(tool, slot); },
    usage: (b) => { A.usage = b.dataset.tool; put('lp.usage', A.usage); paint(); loadStats(); },
  };

  // =================================================================== 设置
  const P = { st: null, ver: '', busy: false, note: '', loadSeq: 0, nodeSeq: 0, relaySeq: 0, cloudSeq: 0, snap: null, snapSeq: 0 };
  const NODE_EX = ['codex', 'claude', 'agy', 'opencode'];
  function setPaint() {
    const page = document.getElementById('page-settings');
    if (!page || S.page !== 'settings' || P.composing) return;
    const st = P.st, c = st && st.config;
    const mode = typeof lpThemeMode === 'function' ? lpThemeMode() : '';
    const seg = [['', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([t, n]) => `<button data-lps="theme" data-t="${t}" aria-pressed="${mode === t}">${n}</button>`).join('');
    let node;
    if (!st) node = `<div class="lps-panel">${skel('panel', '读取中…')}</div>`;
    else if (st.failed) node = `<div class="lps-panel"><p class="lpa-note bad">读取失败：${esc(st.failed)}</p><button class="btn sm" data-lps="retry">重新读取</button></div>`;
    else node = `<div class="lps-panel">
        <div class="lps-field"><span class="lps-lab">能派单的项目</span>
          <div class="lps-list">${c.projects.length ? c.projects.map((p, i) => p.parent ? '' : `<div class="lps-li"><span class="lps-pn">${esc(p.label || p.id)}</span><span class="mono muted" title="${esc(p.path)}">${esc(p.path)}</span>${kidsLine(c.projects, p)}
            ${p.trusted ? `<span class="lps-row">此文件夹和子项目已允许直接开跑<button type="button" class="btn sm" data-lps="untrust" data-project="${esc(p.id)}" data-path="${esc(p.path)}" aria-label="让 ${esc(p.label || p.id)} 改回每单都问"${P.busy ? ' disabled' : ''}>改回每单都问</button></span>` : ''}
            <button class="btn sm ghost" data-lps="proj-del" data-i="${i}" aria-label="移除项目 ${esc(p.label || p.id)}">移除</button></div>`).join('') : '<div class="lps-li muted">还没有常用文件夹：把平时要处理的文件夹加进来，下次就能直接选。</div>'}</div>
          <button class="btn sm" data-lps="proj-add">${I.plus}添加项目文件夹</button></div>
        <div class="lps-field"><label class="lps-lab" for="lps-conc">同时最多跑几单</label>
          <select id="lps-conc" class="lps-sel" data-lps-change="conc">${[0, ...Array.from({ length: st.maxRun || 4 }, (_, i) => i + 1)].map((n) => `<option value="${n}"${n === (c.concurrency || 0) ? ' selected' : ''}>${n ? n : '自动' + (st.autoCap ? `（这台电脑最多 ${st.autoCap} 单）` : '')}</option>`).join('')}</select>
          ${st.effective && typeof runEffText === 'function' ? `<span class="muted">${esc(runEffText(st.effective))}</span>` : ''}</div>
        ${c.concurrency ? `<label class="lps-field"><span>按空闲内存 / CPU 少接单（选「自动」时一直开着；按量 API 各家都满时先不领这类单这一条一直开着）</span><input type="checkbox" data-lps-change="res"${c.autoResources === true ? ' checked' : ''}></label>` : ''}
        ${st.platform === 'win32' ? awakeRow(c, st) : ''}
        <label class="lps-field"><span>北京时间 2–7 点空闲时巡检项目</span><input type="checkbox" data-lps-change="patrol"${P.patrol ? ' checked' : ''}${typeof P.patrol === 'boolean' ? '' : ' disabled'}></label>
        <div class="lps-field lps-row">${c.enabled ? '' : '<button class="btn primary sm" data-lps="node-enable">让这台电脑干活</button>'}
          <button class="btn sm ghost" data-lps="node-more" title="执行者程序路径、验收命令、执行者隔离、远程执行节点">更多节点设置</button></div>
        <p class="lps-note" role="status">${esc(P.note)}</p></div>`;
    const nodeLab = !st || st.failed ? '' : `<p class="lps-st"><span class="lp-pill ${c.enabled ? (st.online ? 'pos' : 'warn') : ''}">${c.enabled ? (st.online ? '在线' : '离线') : '没启用'}</span>
      <span class="mono">${esc(c.name === 'local-pc' ? '这台电脑' : c.name)}</span>${st.today != null ? ` · 今天跑完 ${esc(st.today)} 单` : ''}${st.running?.length ? ` · 在跑 ${st.running.length} 单` : ''}</p>`;
    const pick = !picking() ? '<div class="lps-panel"><p class="lpa-note">这个版本不查额度，也不自动挑号：派单时自己选账号。</p></div>'
      : `<div class="lps-panel"><div class="lps-sw"><div><b>按额度自动挑号</b><p>派单没指定账号时，挑 5 小时窗口剩得多的号；额度快用完的排到后面，都不够就排队等重置。指定了账号的单不换号。关掉的那家固定用它的当前号。</p></div></div>
        <div class="lps-field"><div class="lps-list">${pickRows()}</div></div>
        <div class="lps-field"><span class="lps-lab">标了用完 / 暂停挑选的号</span><div class="lps-list" id="lps-cool">${coolRows()}</div></div>
        <div class="lps-field lps-row"><button class="btn sm ghost" data-lps="go-accounts">去 AI 账号页看额度</button></div></div>`;
    const advOpen = typeof P.advOpen === 'boolean' ? P.advOpen : get('lp.setAdv', '') === '1';
    const html = `<div class="lpx lps"><h1>设置</h1>
      <div class="lps-grp-h">常用</div>
      <section class="lps-sec"><div class="lps-l"><h2>这台电脑</h2><p>任务在这台电脑上跑，用的是你已经装好、自己登录的官方 Claude / Codex 等程序。</p>${nodeLab}</div>${node}</section>
      <section class="lps-sec"><div class="lps-l"><h2>外观</h2><p>默认跟着系统的深浅色走；工作流各页一起换。</p></div>
        <div class="lps-panel"><div class="lp-seg" role="group" aria-label="深浅色">${seg}</div></div></section>
      <section class="lps-sec"><div class="lps-l"><h2>输入</h2><p>用中文输入法常按回车选词的，选 Ctrl+Enter 发送更不容易误发半句。</p></div>
        <div class="lps-panel"><div class="lp-seg" role="group" aria-label="发送方式">${[['enter', 'Enter 发送'], ['ctrl', 'Ctrl+Enter 发送']].map(([t, n]) => `<button data-lps="sendkey" data-t="${t}" aria-pressed="${(get('lp.sendKey', 'enter') === 'ctrl' ? 'ctrl' : 'enter') === t}">${n}</button>`).join('')}</div>
          <div class="lps-field lps-row"><button type="button" class="btn sm ghost" data-lps="keys">查看全部快捷键</button><span class="muted">也可以按 Ctrl+/</span></div></div></section>
      ${window.lpNotify && !window.LoopPhone ? `<section class="lps-sec" id="lps-notify"><div class="lps-l"><h2>通知</h2><p>窗口在前台时右下角轻轻提示一下；在后台时发系统通知。正开着看的那一单不提醒。</p></div>
        <div class="lps-panel">${[['done', '单子做完了（含没做成、冲突）'], ['wait', '有事等你确认（批准、登录、选择等）'], ['sound', '提醒时响一声']].map(([k, n]) =>
          `<label class="lps-field"><span>${n}</span><input type="checkbox" data-lps-change="ntf" data-k="${k}"${lpNotify.pref(k) ? ' checked' : ''}></label>`).join('')}
          <div class="lps-field lps-row"><button type="button" class="btn sm ghost" data-lps="ntf-test">发一条试试</button></div></div></section>` : ''}
      ${window.LoopPhone ? '' : `<section class="lps-sec"><div class="lps-l"><h2>选模型建议</h2><p>用自家考题比一比模型。只有点同意才会改选模型表。</p></div>
        <div class="lps-panel" id="lps-exam"></div></section>`}
      <details id="lps-adv" class="lps-adv"${advOpen ? ' open' : ''}>
        <summary class="lps-adv-sum"><span class="lps-grp-h">高级</span><span class="muted">挑号、按量 API、工作流、${window.LoopPhone ? '' : '存底、'}插件、${window.LoopPhone ? '' : '飞书私聊、'}云端账号与手机接力</span></summary>
        <div class="lps-adv-body">
          <section class="lps-sec"><div class="lps-l"><h2>挑号</h2><p>同一家有好几个号时，派单怎么挑。</p></div>${pick}</section>
          ${typeof gwLoopPanel === 'function' ? `<section class="lps-sec"><div class="lps-l"><h2>按量 API</h2><p>用自己的按量账号，请先去「AI 账号」登录。这里管理另外配置的套餐和每单上限。</p></div>${gwLoopPanel()}</section>` : ''}
          <section class="lps-sec"><div class="lps-l"><h2>工作流</h2><p>自动选模型、接入 Claude / 反重力、派单记录和用量。</p></div>
            <div class="lps-panel">${textRow()}<div class="lps-field lps-row"><button class="btn sm" data-lp-view="set">工作流设置</button><button class="btn sm" data-lp-view="log">记录与用量</button>${window.LoopPhone ? '' : '<button class="btn sm" data-lp-view="log" data-lp-products="1">产品</button>'}<button class="btn sm" data-lp-view="jobs">全部派单记录</button></div></div></section>
          ${window.LoopPhone ? '' : snapSec()}
          ${window.LoopPhone ? '' : `<section class="lps-sec"><div class="lps-l"><h2>产品归组</h2><p>选择账本里一起统计的仓库。</p></div>
            <div class="lps-panel" id="lps-products"></div></section>`}
          ${window.LoopPhone ? '' : `<section class="lps-sec"><div class="lps-l"><h2>闭环数据</h2><p>默认关闭，随时可以导出或清除记录。</p></div>
            <div class="lps-panel" id="lps-loopdata"></div></section>`}
          ${S.features?.plugins ? `<section class="lps-sec"><div class="lps-l"><h2>插件</h2><p>只加载发行方签名并通过完整性检查的插件。${window.LoopPhone ? '请在电脑上更改开关。' : ''}</p></div>
            <div class="lps-panel" id="lps-plugins"></div></section>` : ''}
          ${window.LoopPhone ? '' : `<section class="lps-sec"><div class="lps-l"><h2>飞书私聊</h2><p>回环运行时，可以私聊自己的飞书机器人派单、查进展和处理卡片。有风险的改动仍需在电脑上批准。</p></div>
            <div class="lps-panel" id="lps-feishu"></div></section>`}
          ${cloudSec()}
          ${relaySec()}
        </div>
      </details>
      <section class="lps-sec"><div class="lps-l"><h2>关于</h2><p>回环 · 本机工作台${P.ver ? ' · 版本 <span class="mono">' + esc(P.ver) + '</span>' : ''}</p></div>
        <div class="lps-panel">${updRow()}<div class="lps-lic"><div><span>线性图标</span><span class="muted">Lucide · ISC</span></div><div><span>配色</span><span class="muted">taste-skill · Framed sheet</span></div><div><span>衬线字体</span><span class="muted">Noto Serif SC · OFL 1.1</span></div></div>
          <div class="lps-field lps-row"><button class="btn sm" data-lps="bug" title="生成脱敏的报障包，先预览再复制或另存；也可以在输入框里打 /bug">反馈问题</button>${typeof window.lpObReset === 'function' ? '<button class="btn sm ghost" data-lps="ob-reset" title="新任务页再出现「三分钟跑通第一单」四步清单">重新显示上手清单</button>' : ''}<button class="btn sm" data-act="quit">退出程序</button></div></div></section></div>`;
    if (page.dataset.lpHtml === html) return;
    const active = document.activeElement;
    const f = active?.closest?.('#page-settings input, #page-settings select, #page-settings button, #page-settings summary');
    const pos = f && f.selectionStart != null ? [f.selectionStart, f.selectionEnd, f.selectionDirection] : null;
    const drafts = [...page.querySelectorAll('input.lps-in')].filter(x => x.value !== x.defaultValue || x === f);
    const scroll = page.querySelector('.lpx')?.scrollTop;
    const hadSkel = !!page.querySelector('.lp-skel-g');
    page.innerHTML = html; page.dataset.lpHtml = html;
    // 移回同一份控件，保留输入、向导开合和监听器。密钥、绑定码都不进 lpHtml。
    document.getElementById('lps-feishu')?.append(feishuPanel);
    document.getElementById('lps-loopdata')?.append(loopDataPanel);
    if (window.flowProducts) document.getElementById('lps-products')?.append(window.flowProducts.panel);
    if (window.examPanel) document.getElementById('lps-exam')?.append(window.examPanel);
    if (window.pluginSettings) document.getElementById('lps-plugins')?.append(window.pluginSettings.panel);
    if (hadSkel) page.querySelectorAll('.lp-skel-g').forEach(x => x.classList.add('now'));
    for (const field of drafts) {
      const next = document.getElementById(field.id);
      if (next && next.defaultValue === field.defaultValue) next.value = field.value;
    }
    if (f) {
      const attr = ['lps', 'lpsChange', 't', 'i', 'k', 'act'];
      const el = f.isConnected ? f : f.id ? document.getElementById(f.id) : [...page.querySelectorAll('button, input, select, summary')]
        .find(x => x.tagName === f.tagName && attr.every(k => x.dataset[k] === f.dataset[k]));
      el?.focus({ preventScroll: true });
      if (el && pos) el.setSelectionRange(...pos);
    }
    if (scroll) page.querySelector('.lpx').scrollTop = scroll;
  }
  // 输入法组合期间不替换控件，等选完字再同步各卡片。
  document.addEventListener('compositionstart', e => { if (e.target.closest?.('#page-settings .lps-in')) P.composing = true; });
  document.addEventListener('compositionend', () => { if (P.composing) { P.composing = false; setPaint(); } });
  // C12 防休眠：开关 + 状态胶囊 + 人话说明（只在 Windows 出；存的时候只改 preventIdleSleep 这一个键）
  function awakeRow(c, st) {
    const on = c.preventIdleSleep !== false, s = window.LPUX.awakeState(on, (st.running || []).length);
    const A = typeof NODE_AWAKE === 'object' ? NODE_AWAKE : { title: '跑单时不让电脑空闲睡着', note: '' };
    return `<div class="lps-field lps-awake"><label><span>${esc(A.title)}</span><span class="lp-pill ${s.cls}" role="status">${esc(s.text)}</span><input type="checkbox" data-lps-change="awake"${on ? ' checked' : ''}></label>${A.note ? `<p class="lps-awake-n">${esc(A.note)}</p>` : ''}</div>`;
  }
  // 轻量文本模型开关：存取走 gateway.js（change 监听认 lps-textmodel，存完由 GW.paint 重画）
  function textRow() {
    const r = typeof GW === 'object' ? GW.run : null;
    if (!r || r.textModel === undefined) return '';
    return `<div class="lps-field"><div class="lps-list"><div class="lps-li"><span class="lps-pn">自动起标题和提交说明</span><span class="muted" title="${esc(typeof GW_TEXT_NOTE === 'string' ? GW_TEXT_NOTE : '')}">没写时用便宜模型起一句，不发改动内容</span>
      <label class="sw"><input type="checkbox" id="lps-textmodel"${r.textModel !== 'off' ? ' checked' : ''} aria-label="自动起任务标题和提交说明"><i></i></label></div></div></div>`;
  }
  const PICK = [['codex', 'Codex'], ['claude', 'Claude'], ['agy', '反重力']];
  function pickRows() {
    if (!P.pick) return skel('list', '读取中…');
    if (P.pick.failed) return `<div class="lps-li bad">读取失败：${esc(P.pick.failed)}</div>`;
    return PICK.map(([t, n]) => {
      const s = P.pick[t] || {};
      return `<div class="lps-li"><span class="lps-pn">${n}</span><span class="muted">${s.on ? '按额度挑' : `固定用 <span class="mono">${esc(s.current || 'default')}</span>`}</span>
        <label class="sw"><input type="checkbox" id="lps-pick-${t}" data-lps-change="pick" data-t="${t}"${s.on ? ' checked' : ''} aria-label="${n} 按额度自动挑号"><i></i></label></div>`;
    }).join('');
  }
  function coolRows() {
    const list = [...A.cool.values()].filter((c) => /^(codex|claude|agy):/.test(c.key));
    if (!list.length) return '<div class="lps-li muted">没有</div>';
    return list.map((c) => { const [tool, slot] = [c.key.slice(0, c.key.indexOf(':')), c.key.slice(c.key.indexOf(':') + 1)];
      return `<div class="lps-li"><span class="lps-pn">${({ codex: 'Codex', claude: 'Claude', agy: '反重力' })[tool]} <span class="mono">${esc(slot)}</span></span><span class="muted">${esc(hm(c.until))} 前不挑${c.why && !/窗口标记/.test(c.why) ? ' · ' + esc(c.why.slice(0, 40)) : ''}</span>
        <button class="btn sm ghost" data-lps="uncool" data-k="${esc(c.key)}">取消</button></div>`; }).join('');
  }
  // 回环云端账号（第 4a 批 ④）：设备码登录、本月额度、信号源。数据都走 /flow/cloud（本机 agent 代连云端，设备令牌不进页面）
  function cloudQuota(q) {
    if (!q) return '';
    if (q.held) return `<p class="lpa-note bad" role="status">本月额度已用完，${esc(q.held)} 条留在云端，额度恢复后再同步。</p>`;
    if (!Number.isFinite(q.used) || !Number.isFinite(q.limit)) return '<p class="lpa-note">本月额度暂时没读到，请稍后刷新。</p>';
    return `<p class="lpa-note">本月额度：已用 ${q.used} / ${q.limit} 条新问题${q.limit && q.used >= q.limit * 0.8 ? '，快用完了' : ''}（同一问题重复出现不算）。</p>`;
  }
  function cloudOut(cl) {
    const lg = cl.login;
    const note = cl.note ? `<p class="lpa-note${/失效|没连上/.test(cl.note) ? ' bad' : ''}" role="status">${esc(cl.note)}</p>` : '';
    if (lg && !lg.error) {
      return `${note}<div class="lps-field"><span class="lps-lab">在浏览器里确认这台电脑</span>
        <p class="lpa-note">打开 <a href="${esc(lg.verifyUrl)}" target="_blank" rel="noopener">云端登录页</a>，用邮箱登录后核对这串码、点「确认」，这里会自动接上：</p>
        <p class="lps-ucode mono" aria-label="登录码">${esc(lg.userCode)}</p></div>
        <div class="lps-field lps-row"><button class="btn sm" data-lps="cloud-copy" data-t="${esc(lg.userCode)}">复制登录码</button><button class="btn sm ghost" data-lps="cloud-cancel">取消</button></div>`;
    }
    return `${note}${lg && lg.error ? `<p class="lpa-note bad" role="alert">${esc(lg.error)}</p>` : ''}
      <p class="lpa-note">需要自动接收业务消息时，再登录云端。已经配对的手机不用重扫。${cl.manualFeed ? '看板现在用的是你手配的信号清单，登录后也不会改它。' : ''}</p>
      <div class="lps-field lps-row"><button class="btn primary sm" data-lps="cloud-login">登录云端</button></div>`;
  }
  // 回复回调、回调映射（第 7 批 A / C）：签名密钥只在云端账号页显示一次，这里只给状态和去网页设置的链接，不经本机转手密钥
  function cloudAccountUrl(base) {
    let u;
    try { u = new URL(base); } catch { return ''; }
    if (u.username || u.password || !(u.protocol === 'https:' || u.protocol === 'http:' && u.hostname === '127.0.0.1')) return '';
    return u.origin + '/account';
  }
  function cloudHooks(s, url) {
    const hook = s.replyHook ? `回复回调：已设 <span class="mono">${esc(s.replyHook)}</span>` : '回复回调：没设（修好后只出草稿，你复制去发）';
    const map = s.mapping ? '回调映射：已设' : '回调映射：没设（按默认格式收）';
    return `<span class="lpa-note lps-hooks">${hook} · ${map}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">到网页设置 ↗</a>` : ''}</span>`;
  }
  function cloudIn(cl) {
    const sp = cl.space, key = P.cloudKey, account = cloudAccountUrl(cl.base);
    const feed = cl.manualFeed ? '看板的信号清单用的是你手配的那个（配置里的 signalFeed），云端的没接；要换成云端的，把手配的删掉。'
      : '看板的信号清单已接到云端，大约 5 分钟拉一次。';
    const srcs = cl.sources ? `<div class="lps-field"><span class="lps-lab">信号源（${cl.sources.length}）</span>
      <div class="lps-list">${cl.sources.length ? cl.sources.map((s) => `<div class="lps-li"><span class="lps-pn">${esc(s.name)}</span><span class="mono muted" title="${esc(s.ingestUrl)}">${esc(s.ingestUrl)}</span>
        <span class="lps-row lps-acts"><button class="btn sm ghost" data-lps="cloud-copy" data-t="${esc(s.ingestUrl)}">复制地址</button><button class="btn sm ghost" data-lps="cloud-rotate" data-i="${esc(s.id)}">换密钥</button><button class="btn sm ghost" data-lps="cloud-del" data-i="${esc(s.id)}">删除</button></span>${cloudHooks(s, account)}</div>`).join('')
        : '<div class="lps-li muted">还没有信号源：建一个，把收信地址和密钥填进你的业务系统。</div>'}</div>
      ${key ? `<div class="lps-key" role="status"><p>「${esc(key.name)}」的密钥只显示这一次，关掉就看不到了：</p><p class="mono">${esc(key.key)}</p>
        <div class="lps-row"><button class="btn sm" data-lps="cloud-copy" data-t="${esc(key.key)}">复制密钥</button><button class="btn sm ghost" data-lps="cloud-keyok">我存好了</button></div></div>` : ''}
      <div class="lps-row"><input id="lps-cloud-src" class="lps-in" placeholder="源名称，小写英文，如 shop" maxlength="32" aria-label="新信号源名称"><button class="btn sm" data-lps="cloud-src-add">${I.plus}新建信号源</button></div></div>` : '';
    return `<div class="lps-field"><span class="lps-lab">${esc(cl.email)}</span><p class="lpa-note">空间：${esc(sp ? sp.name : '读取中…')}${sp && sp.paused ? '（已暂停收信）' : ''}</p></div>
      ${cl.liveError ? `<p class="lpa-note bad" role="alert">连云端没连上：${esc(cl.liveError)}</p>` : ''}${cloudQuota(sp ? sp.quota : cl.quota)}
      ${cl.note && cl.note !== '已登录回环云端' ? `<p class="lpa-note" role="status">${esc(cl.note)}</p>` : ''}<p class="lpa-note">${feed}</p>${srcs}
      <div class="lps-field lps-row"><button class="btn sm ghost" data-lps="cloud-refresh">刷新</button><button class="btn sm ghost" data-lps="cloud-logout">退出云端</button></div>`;
  }
  // 云端政策有重大变更、还没同意（弹窗选过「暂不」也算）：云端功能停着，卡片顶上提示，点开弹窗再同意（loop-policy.js）
  function cloudPolicy(pol) {
    if (!pol) return '';
    return `<div class="lps-field"><p class="lpa-note bad" role="status">需同意新版政策：隐私政策和用户协议有重要更新，同意前业务信号、额度和手机接力都先停用，本机功能照常。</p>
      <div class="lps-row"><button class="btn primary sm" data-lps="cloud-policy">查看并同意</button></div></div>`;
  }
  // 存底（存底不卡对话 F / J1）：Code 页给不是 Git 仓库的文件夹存的底放在文件夹外面，这里看占用、手动删
  async function snapLoad() {
    const seq = ++P.snapSeq;
    const r = await vps('/flow/code/snap-stores').catch(e => ({ failed: err(e) }));
    if (seq === P.snapSeq) { P.snap = r || { failed: '没读到' }; setPaint(); }
  }
  function snapSec() {
    const s = P.snap;
    let body;
    if (!s) body = skel('panel', '读取中…');
    else if (s.failed) body = `<p class="lpa-note bad">读取失败：${esc(s.failed)}</p><button class="btn sm" data-lps="snap-load">重新读取</button>`;
    else {
      const rows = (s.stores || []).map(x => `<div class="lps-li"><span class="mono" title="${esc(x.path)}">${esc(x.path)}</span>
        <span class="muted">${esc([x.bytes == null ? '' : fmtBytes(x.bytes), x.files ? x.files + ' 个文件' : '', x.lastUsed ? agoText(x.lastUsed) + '用过' : '', x.sessions ? x.sessions + ' 个会话在用' : ''].filter(Boolean).join(' · '))}</span>
        ${x.missing ? '<span class="lp-pill warn">文件夹不在了</span>' : ''}
        <button class="btn sm ghost" data-lps="snap-del" data-id="${esc(x.id)}" aria-label="删除 ${esc(x.path)} 的存底">删除</button></div>`).join('');
      body = `<div class="lps-field"><span class="lps-lab">各文件夹的存底</span><div class="lps-list">${rows || '<div class="lps-li muted">还没有：在 Code 页对不是 Git 仓库的文件夹开聊，就会在这里多一份。</div>'}</div></div>
        <p class="muted">存放位置：${s.root ? `<span class="mono">${esc(s.root)}</span>` : `默认在各文件夹所在那块盘的 <span class="mono">${esc(s.defaultRoot || '.loop-store')}</span>`}</p>`;
    }
    return `<section class="lps-sec"><div class="lps-l"><h2>存底</h2><p>Code 页给不是 Git 仓库的文件夹存一份底，改坏了能一键恢复；存在文件夹外面，不往文件夹里放 .git。文件夹不在了 30 天后、90 天没用过会自动删。</p></div>
      <div class="lps-panel">${body}</div></section>`;
  }
  function cloudSec() {
    const cl = P.cloud;
    let body = skel(2, '读取中…');
    if (cl && cl.failed) body = `<p class="lpa-note bad">读取失败：${esc(cl.failed)}</p><button class="btn sm" data-lps="cloud-refresh">重新读取</button>`;
    else if (cl) body = cloudPolicy(cl.policy) + (cl.loggedIn ? cloudIn(cl) : cloudOut(cl)) + `
      <div class="lps-field lps-row">${cloudSessionsLink(cl.base)}</div>
      <details id="lps-cloud-adv"${P.cloudAdv ? ' open' : ''}><summary>高级</summary>
        <p class="lpa-note">云端地址 <span class="mono">${esc(cl.base)}</span>。默认是我们的云端，只有测试时才改。</p>
        ${cl.loggedIn || cl.login ? '<p class="lpa-note">先退出云端再改地址。</p>' : `<div class="lps-row"><input id="lps-cloud-base" class="lps-in" value="${esc(cl.base)}" aria-label="云端地址"><button class="btn sm" data-lps="cloud-base">保存地址</button>${cl.custom ? '<button class="btn sm ghost" data-lps="cloud-base-reset">恢复默认</button>' : ''}</div>`}</details>`;
    return `<section class="lps-sec" id="lps-cloud"><div class="lps-l"><h2>云端账号</h2><p>在电脑上用回环、用手机扫码，都不用登录云端。接收业务消息的额度以登录后显示的为准。</p></div>
      <div class="lps-panel">${body}</div></section>`;
  }
  // 手机接力（第 4c 批 ③）：扫码配对、手机列表和吊销、连接状态。数据都走 /flow/relay（本机 agent 连云端，密钥不进页面以外的地方）
  const relDay = (t) => (t ? new Date(t).toLocaleDateString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' }) : '—');
  const relAgo = (t) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 90 ? '刚刚' : s < 3600 ? Math.round(s / 60) + ' 分钟前' : s < 86400 ? Math.round(s / 3600) + ' 小时前' : Math.round(s / 86400) + ' 天前'; };
  const showRelay = () => S.features?.phoneRelay && (!window.LoopPhone || window.LoopPhone.can('GET', '/flow/relay'));
  function relaySec() {
    if (!showRelay()) return '';
    const r = P.relay;
    let body = skel(2, '读取中…');
    if (r && r.failed) body = `<p class="lpa-note bad">读取失败：${esc(r.failed)}</p><button class="btn sm" data-lps="relay-refresh">重新读取</button>`;
    else if (r) {
      const state = !r.paired ? '还没配对手机' : r.connected ? `已连上云端 · ${r.online ? r.online + ' 台手机在线' : '手机都不在线'}` : '断开，重连中';
      const list = r.phones ? `<div class="lps-field"><span class="lps-lab">已配对的手机（${r.phones.length} / 3）</span><div class="lps-list">${r.phones.length ? r.phones.map((p) => `<div class="lps-li"><span class="lps-pn">${esc(p.name)}</span>
          <span class="muted">${p.app ? '回环 App · 能批准' : '浏览器 · 只能看和批检查'} · 配对 ${relDay(p.at)} · ${p.online ? '在线' : p.seenAt ? relAgo(p.seenAt) + '在线过' : '还没上线过'} · ${relDay(p.exp)} 到期${p.known ? '' : ' · 这台电脑没有它的密钥'}</span>
          <span class="lps-row lps-acts"><button class="btn sm ghost" data-lps="relay-revoke" data-i="${esc(p.id)}" data-n="${esc(p.name)}">吊销</button></span></div>`).join('')
        : '<div class="lps-li muted">还没有手机。</div>'}</div></div>` : '';
      body = `<p class="lpa-note${r.paired && !r.connected ? ' bad' : ''}" role="status">${esc(state)}${r.error && r.paired && !r.connected ? '（' + esc(r.error) + '）' : ''}</p>
        ${r.listError ? `<p class="lpa-note bad" role="alert">手机列表没取到：${esc(r.listError)}</p>` : ''}${list}
        ${r.phones?.length >= 3 ? '<p class="lpa-note">已经配对了 3 台手机。要换手机，请先吊销一台不用的。</p>' : ''}
        <div class="lps-field lps-row"><button class="btn primary sm" data-lps="relay-pair" data-app="1"${r.phones && r.phones.length >= 3 ? ' disabled title="最多 3 台，先吊销一台"' : ''}>用回环 App 扫码</button><button class="btn sm" data-lps="relay-pair"${r.phones && r.phones.length >= 3 ? ' disabled title="最多 3 台，先吊销一台"' : ''}>用手机扫码</button><button class="btn sm ghost" data-lps="relay-refresh">刷新</button></div>
        ${r.phones?.some(p => !p.app) ? '<p class="lpa-note">标着「浏览器」的手机只能看单子、批 test / build 这类检查。以前用 App 配过的，要在手机上批准，请吊销后点「用回环 App 扫码」重新配一次。</p>' : ''}
        ${typeof r.directOn === 'boolean' ? `<div class="lps-field"><div class="lps-li"><span class="lps-pn">家里直连</span>
          <label class="sw"><input type="checkbox" data-lps-change="phone-direct" aria-label="家里直连"${r.directOn ? ' checked' : ''}${P.directBusy ? ' disabled' : ''}><i></i></label></div>
          <p class="lpa-note">开启后会在局域网开放端口 ${esc(r.directPort)}，Windows 可能弹出防火墙提示，请只在可信网络允许。电脑需要联网核对配对状态。</p>
          <p class="lpa-note">请用安卓 App 扫码配对，并允许访问本地网络。App 优先走局域网，其次走 Tailscale，连不上自动走云端中转。网页版只走云端。</p>
          ${r.directOn && !r.directReady ? '<p class="lpa-note bad" role="status">暂时没有可用的直连地址，请检查网络或端口占用。电脑会自动重试。</p>' : ''}</div>` : ''}
        ${typeof r.pushOn === 'boolean' ? `<div class="lps-field"><div class="lps-li"><span class="lps-pn">手机提醒</span>
          <label class="sw"><input type="checkbox" data-lps-change="phone-push" aria-label="手机提醒"${r.pushOn ? ' checked' : ''}${P.pushBusy ? ' disabled' : ''}><i></i></label></div>
          <p class="lpa-note">有单等你处理、做完或出错时，只发送类别和数量。还要在手机上点「开启提醒」。</p></div>` : ''}`;
    }
    return `<section class="lps-sec" id="lps-relay"><div class="lps-l"><h2>手机接力</h2><p>手机扫码后，出门也能看单子进度和改动、中止，批 test / build 这类检查。改动全程加密，经云端转发。用回环 App 配对的手机还能派单、批准合入和打回，规则和飞书一样，有风险的单还是要回电脑上批。浏览器打开的配对网页由云端提供，为防云端被攻破后冒充手机，浏览器配对只给看和检查。</p></div>
      <div class="lps-panel">${body}</div></section>`;
  }
  async function relayLoad() {
    if (!showRelay()) return;
    const seq = ++P.relaySeq;
    const r = await vps('/flow/relay?live=1').catch(e => ({ failed: err(e) }));
    if (seq === P.relaySeq) { P.relay = r; setPaint(); }
  }
  async function setPhonePush(box) {
    if (P.pushBusy || !showRelay()) return;
    const on = box.checked;
    P.pushBusy = true; box.disabled = true;
    try {
      const r = await vps('/flow/relay', { method: 'POST', body: { action: 'push', on } });
      if (r?.pushOn !== on) throw Error('没能确认手机提醒是否已更改，请刷新后再试');
      P.relaySeq++; P.relay.pushOn = on;
      toast(on ? '手机提醒已开启' : '手机提醒已关闭', 'ok');
    } catch (e) { box.checked = !on; toast(err(e), 'err'); }
    finally { P.pushBusy = false; box.disabled = false; setPaint(); }
  }
  async function setPhoneDirect(box) {
    if (P.directBusy || !showRelay()) return;
    const on = box.checked;
    P.directBusy = true; box.disabled = true;
    try {
      const r = await vps('/flow/relay', { method: 'POST', body: { action: 'direct', on } });
      if (r?.directOn !== on) throw Error('没能确认家里直连是否已更改，请刷新后再试');
      P.relaySeq++; Object.assign(P.relay, r);
      toast(on ? '家里直连已开启' : '家里直连已关闭', 'ok');
    } catch (e) { box.checked = !on; toast(err(e), 'err'); }
    finally { P.directBusy = false; box.disabled = false; setPaint(); }
  }
  // 计时不等网络。只认这次生成的配对编号，兼容旧版本时必须有原名单才能判断新增。
  const QRD = { timer: 0, seq: 0, exp: 0, busy: false };
  function closePair() {
    QRD.seq++; QRD.busy = false;
    clearTimeout(QRD.timer);
  }
  // app：点的是「用回环 App 扫码」。是不是 App 由电脑记在这张码上（审计 C4-1），「重新生成」沿用上一次的选择。
  async function relayPair(button, again = false) {
    if (QRD.busy) return;
    const app = again ? QRD.app === true : button?.dataset?.app === '1';
    closePair();
    const seq = QRD.seq, page = P.loadSeq;
    const before = Array.isArray(P.relay?.phones) && !P.relay.listError ? new Set(P.relay.phones.map(p => p.id)) : null;
    QRD.busy = true;
    const label = app ? '用回环 App 扫码' : '用手机扫码';
    if (button) { button.disabled = true; button.textContent = '正在准备二维码…'; }
    let r;
    try { r = await vps('/flow/relay', { method: 'POST', body: app ? { action: 'pair', app: true } : { action: 'pair' } }); }
    finally {
      if (seq === QRD.seq) QRD.busy = false;
      if (button) { button.disabled = false; button.textContent = label; }
    }
    if (seq !== QRD.seq || page !== P.loadSeq || S.page !== 'settings') return;
    if (!r?.url || !Number.isFinite(r.expiresAt)) throw Error('没读到完整的配对码，请重新生成。');
    if (app && r.app !== true) throw Error('这台电脑的回环版本太旧，没法生成 App 配对码，请先更新。');
    Object.assign(QRD, { before, exp: r.expiresAt, id: r.pairId, pending: false, app });
    let d = document.getElementById('lp-qr');
    if (!d) {
      d = document.createElement('dialog'); d.id = 'lp-qr'; d.className = 'lp-bug lp-qr';
      d.setAttribute('aria-labelledby', 'lp-qr-h'); document.body.append(d);
      d.addEventListener('close', () => { if (!d.open) closePair(); });
    }
    const html = app ? `<h2 id="lp-qr-h">用回环 App 扫这个码</h2>
      <div class="lp-qr-img">${window.LoopQR.svg(r.url, { px: 5, label: '回环 App 配对二维码' })}</div>
      <p class="lp-bug-p" id="lp-qr-left" role="timer" aria-live="off"></p>
      <p class="lp-bug-p" id="lp-qr-note" role="status"></p>
      <p class="lp-bug-p">请在回环 App 里点「扫一扫」扫这个码，别用相机或微信扫：这张码配出来的手机能派单、批准合入。这个码只能用一次，别发给别人。</p>`
      : `<h2 id="lp-qr-h">用手机相机扫这个码</h2>
      <div class="lp-qr-img">${window.LoopQR.svg(r.url, { px: 5, label: '手机接力配对二维码' })}</div>
      <p class="lp-bug-p" id="lp-qr-left" role="timer" aria-live="off"></p>
      <p class="lp-bug-p" id="lp-qr-note" role="status"></p>
      <p class="lp-bug-p">扫开的网页会记住这台手机 30 天，只能看单子、批 test / build 这类检查；派单和批准合入要回电脑，或改用回环 App 配对。这个码只能用一次，别发给别人：拿到它的人能看你的单子。</p>`;
    const tail = `
      <div class="lp-bug-a"><button type="button" class="btn sm" data-qr="again" hidden>重新生成</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-qr="close">关闭</button></div>`;
    d.innerHTML = html + tail; // guard:ok 每次配对现做的二维码弹层，内容整个换
    if (!d.open) d.showModal();
    d.querySelector('[data-qr="close"]').focus();
    relayTick(d, 0, seq);
  }
  async function checkPair(d, seq) {
    if (QRD.pending) return;
    QRD.pending = true;
    const active = () => seq === QRD.seq && d.open && Date.now() < QRD.exp;
    try {
      const r = await vps('/flow/relay?live=1');
      if (!active()) return;
      d.querySelector('#lp-qr-note').textContent = r.listError ? '暂时查不到配对结果。' + r.listError : '';
      const fresh = !r.listError && r.phones?.find(p => p.known !== false && (QRD.id ? p.id === QRD.id : QRD.before && !QRD.before.has(p.id)));
      if (fresh) {
        P.relaySeq++; P.relay = r; closePair(); d.close();
        toast('已配对：' + fresh.name, 'ok'); setPaint();
      }
    } catch {
      if (active()) d.querySelector('#lp-qr-note').textContent = '暂时查不到配对结果，请检查电脑网络。连上后会自动再查。';
    }
    finally { if (seq === QRD.seq) QRD.pending = false; }
  }
  function relayTick(d, n, seq) {
    if (!d.open || seq !== QRD.seq) return;
    const left = Math.max(0, Math.ceil((QRD.exp - Date.now()) / 1000));
    const box = d.querySelector('#lp-qr-left');
    if (!left) {
      box.textContent = '';
      d.querySelector('#lp-qr-note').textContent = '配对码已过期。还没配对的话，请点「重新生成」。';
      d.querySelector('.lp-qr-img').classList.add('off'); d.querySelector('[data-qr="again"]').hidden = false;
      return;
    }
    box.textContent = `还有 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 过期`;
    if (n > 0 && n % 3 === 0) checkPair(d, seq);
    QRD.timer = setTimeout(() => relayTick(d, n + 1, seq), 1000);
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('#lp-qr [data-qr]'); if (!b) return;
    const d = document.getElementById('lp-qr');
    if (b.dataset.qr === 'close') { closePair(); return d.close(); }
    if (b.dataset.qr === 'again') relayPair(null, true).catch((x) => toast(err(x), 'err'));
  });
  async function cloudLoad(seen) {
    const seq = ++P.cloudSeq;
    const cl = await vps('/flow/cloud?live=1' + (seen ? '&seen=1' : '')).catch(e => ({ failed: err(e) }));
    if (seq !== P.cloudSeq) return;
    P.cloud = cl;
    window.LP_CLOUD_IN = Boolean(P.cloud && P.cloud.loggedIn); // Code 的环境下拉据此决定要不要提示「VPS 还没接」
    setPaint(); cloudWatch();
  }
  // 等网页确认：每 3 秒看一眼（agent 在后台轮询云端），登上了再连云端取空间、额度、信号源
  function cloudWatch() {
    clearTimeout(P.cloudT);
    if (!P.cloud || !P.cloud.login || P.cloud.login.error || S.page !== 'settings') return;
    P.cloudT = setTimeout(async () => {
      const seq = P.cloudSeq;
      const cl = await vps('/flow/cloud').catch(() => null);
      if (seq !== P.cloudSeq) return;
      if (cl) P.cloud = cl;
      if (P.cloud && P.cloud.loggedIn) { toast('已登录回环云端', 'ok'); relayLoad(); return cloudLoad(); }
      setPaint(); cloudWatch();
    }, 3000);
  }
  function cloudPost(body) {
    clearTimeout(P.cloudT); P.cloudSeq++;
    return vps('/flow/cloud', { method: 'POST', body });
  }
  // 政策弹窗点了同意 / 暂不：设置页开着就把云端卡片和手机接力重读一遍
  window.addEventListener('lp-policy', () => { if (S.page === 'settings') { cloudLoad(); relayLoad(); } });
  async function settings() {
    const seq = ++P.loadSeq, nodeSeq = ++P.nodeSeq;
    P.composing = false; setPaint();
    if (!window.LoopPhone) window.feishuSettings?.();
    if (!window.LoopPhone) window.loopDataSettings?.();
    if (!window.LoopPhone) window.flowProducts?.settings();
    if (!window.LoopPhone) window.examSettings?.();
    if (!window.LoopPhone) snapLoad();
    if (S.features?.plugins) window.pluginSettings?.load();
    if (typeof GW === 'object') GW.paint = setPaint;
    // 各卡片各自更新。云端或检查更新慢时也能操作本机设置。
    const display = (request, apply) => request.then(x => {
      if (seq === P.loadSeq) { apply(x); setPaint(); }
    });
    display(api('/api/hello').catch(() => null), hello => { if (hello) P.ver = hello.version || ''; });
    display(vps('/flow/status').catch(() => null), fl => {
      if (fl) { P.patrol = fl.patrolEnabled; A.cool = new Map((fl.cooling || []).map(c => [c.key, c])); }
    });
    if (picking()) display(vps('/flow/acct-pick').catch(e => ({ failed: err(e) })), pk => { P.pick = pk; });
    if (typeof gwLoopLoad === 'function') display(gwLoopLoad(), () => {});
    readUpdate(); relayLoad(); cloudLoad(true);
    await P.chain;
    if (nodeSeq !== P.nodeSeq) return;
    return display(nodeApi().catch(e => ({ failed: err(e) })), st => {
      if (nodeSeq === P.nodeSeq) P.st = Array.isArray(st?.config?.projects) ? st : { failed: st?.failed || '没读到这台电脑的设置' };
    });
  }
  // 本机接口在锁内合并字段，单独改并发或防休眠时不要把旧的项目列表、程序路径一起写回去。
  // Windows 上每次写配置要设 ACL，一次 1–3 秒：保存排队依次做，patch 是函数，轮到它时按最新配置算（不会被前一次覆盖、也不丢）
  P.chain = Promise.resolve();
  function saveNode(patch, action = 'save') {
    return changeNode(async c => nodeApi({ action, config: await patch(c) }), action === 'enable' ? '这台电脑已经可以接任务了' : '已保存');
  }
  function changeNode(update, note) {
    const run = async () => {
      ++P.nodeSeq; P.busy = true; P.note = '保存中…'; setPaint();
      try {
        const saved = await update(P.st.config);
        if (!Array.isArray(saved?.config?.projects)) throw Error('没读到保存结果，请重新打开设置核对。');
        P.st = saved;
        P.note = note;
        if (typeof loadFlow === 'function') loadFlow();
        return true;
      }
      catch (e) { P.note = err(e); return false; }
      finally { P.busy = false; setPaint(); }
    };
    const r = P.chain.then(run);
    P.chain = r.catch(() => {});
    return r;
  }
  function projId(p, taken) {
    const base = (p.split(/[\\/]/).filter(Boolean).pop() || '').replace(/[^\w.-]/g, '').slice(0, 32) || 'proj';
    let id = /^\.+$/.test(base) || base === 'vps' ? 'proj' : base, n = 2;
    while (taken.has(id)) id = base.slice(0, 29) + '-' + n++;
    return id;
  }
  // 在线更新（安装版才有）：状态一行 + 检查 / 更新按钮；装的时候程序会关掉窗口、换好后自己重开
  function updRow() {
    const u = P.upd;
    if (!u) return '';
    const { text, busy } = u;
    if (u.stateError) return '<div class="lps-field lps-row"><span role="status">' + esc(text) + '</span><button class="btn sm" data-lps="upd-read">重新读取</button></div>';
    return `<div class="lps-field lps-row"><span class="${u.available ? '' : 'muted'}" role="status">${esc(text)}</span>
      ${u.enabled ? `<button class="btn sm" data-lps="upd-check"${busy ? ' disabled' : ''}>检查更新</button>` : ''}
      ${u.available && u.latest ? `<button class="btn primary sm" data-lps="upd-install"${busy ? ' disabled' : ''}>更新到 ${esc(u.latest.version)}</button>` : ''}</div>`;
  }
  const SET = {
    retry: settings,
    untrust: b => changeNode(async () => {
      const { project, path } = b.dataset;
      const latest = await nodeApi();
      const match = st => st?.config?.projects?.find(p => p.id === project && !p.parent && p.path === path);
      if (!match(latest)) throw Error('文件夹已经变动，请重新打开设置核对。');
      const saved = match(latest).trusted ? await nodeApi({ action: 'trust', project, on: false }) : latest;
      if (!match(saved) || match(saved).trusted) throw Error('没能确认已改回每单都问，请重新打开设置核对。');
      return saved;
    }, '以后在这个文件夹和子项目开跑会逐单问你。'),
    'cloud-login': async () => {
      P.cloud = { ...P.cloud, ...(await cloudPost({ action: 'login' })) }; setPaint(); cloudWatch();
      try { if (P.cloud.login && P.cloud.login.verifyUrl) window.open(P.cloud.login.verifyUrl, '_blank', 'noopener'); } catch { /* 打不开就点页面上的链接 */ }
    },
    'cloud-cancel': async () => { await cloudPost({ action: 'login-cancel' }); await cloudLoad(); },
    'cloud-copy': (b) => navigator.clipboard.writeText(b.dataset.t || '').then(() => toast('已复制', 'ok'), () => toast('复制不了：剪贴板不让写', 'err')),
    'cloud-refresh': () => cloudLoad(),
    'cloud-policy': () => (window.lpPolicy ? window.lpPolicy.check(true) : null),
    'relay-pair': b => relayPair(b),
    'relay-refresh': () => relayLoad(),
    'relay-revoke': async (b) => {
      // 确认框标题按纯文本放（textContent），名字不再 esc：不然 Bert's iPhone 会露出 &#39;
      if (!await ask(`吊销「${b.dataset.n}」？`, { text: '这台手机马上看不到单子，要再用得重新扫码。' })) return;
      await vps('/flow/relay', { method: 'POST', body: { action: 'revoke', id: b.dataset.i } }); toast('已吊销', 'ok'); await relayLoad();
    },
    'cloud-logout': async () => {
      if (!await ask('退出回环云端？', { text: '这台电脑配对的手机会断开，再用要重新扫码。看板不再接收云端的信号。信号源和已收的信号留在云端，重新登录就能接着用。' })) return;
      const r = await cloudPost({ action: 'logout' }); P.cloudKey = null; toast(r.note || '已退出', 'ok'); await cloudLoad(); relayLoad();
    },
    'cloud-src-add': async () => {
      const name = (document.getElementById('lps-cloud-src')?.value || '').trim();
      if (!name) { toast('先填源名称', 'err'); return; }
      const r = await cloudPost({ action: 'source-create', name });
      const input = document.getElementById('lps-cloud-src');
      if (input?.value.trim() === name) input.value = '';
      P.cloudKey = { name: r.source.name, key: r.key }; await cloudLoad();
    },
    'cloud-rotate': async (b) => {
      const s = (P.cloud.sources || []).find((x) => x.id === b.dataset.i); if (!s) return;
      if (!await ask(`给「${s.name}」换密钥？`, { text: '旧密钥 24 小时内还能用，过后只认新的；记得把新密钥换进业务系统。' })) return;
      const r = await cloudPost({ action: 'source-rotate', id: s.id }); P.cloudKey = { name: s.name, key: r.key }; await cloudLoad();
    },
    'cloud-del': async (b) => {
      const s = (P.cloud.sources || []).find((x) => x.id === b.dataset.i); if (!s) return;
      if (!await ask(`删除信号源「${s.name}」？`, { text: '收信地址立刻失效，这个源已收的信号也一起删掉。' })) return;
      await cloudPost({ action: 'source-delete', id: s.id }); toast('已删除', 'ok'); await cloudLoad();
    },
    'cloud-keyok': () => { P.cloudKey = null; setPaint(); },
    'cloud-base': async () => { await cloudPost({ action: 'base', base: document.getElementById('lps-cloud-base')?.value || '' }); toast('云端地址已保存', 'ok'); await cloudLoad(); },
    'cloud-base-reset': async () => { await cloudPost({ action: 'base', base: '' }); toast('已恢复默认云端地址', 'ok'); await cloudLoad(); },
    theme: (b) => { lpSetTheme(b.dataset.t); setPaint(); },
    'upd-read': readUpdate,
    'upd-check': checkUpdate,
    'upd-install': doUpdate,
    'proj-add': async () => {
      // 和主页项目菜单同一条路：弹系统的选文件夹窗口，服务端只追加这一项（loop-task.js addLocalProject）
      if (window.lpAddProject) { if (await window.lpAddProject()) settings(); return; }
      const v = await ask('添加项目文件夹', {
        html: '填放代码的文件夹（绝对路径），例如 <code>G:\\work\\my-app</code>；不是 git 仓库也行，第一次派任务时回环会自动存一份底，改坏了能恢复原样。已经是仓库的，选最外层那一级。不能是用户目录本身、AppData、.claude / .codex 这些放登录信息的地方。',
        fields: [{ name: 'path', label: '文件夹路径', required: true }, { name: 'label', label: '显示名称（可不填）' }], ok: '添加' });
      if (!v || !v.path) return;
      const path = v.path.trim().replace(/^"(.*)"$/, '$1'), label = (v.label || '').trim();
      let id = '';
      const ok = await saveNode((c) => { id = projId(path, new Set(c.projects.map((p) => p.id)));
        return { projects: [...c.projects, { id, label: label || id, path, verify: [], copyIgnored: [], copyUntracked: true, copyDeps: 'auto', executors: NODE_EX.slice() }] }; });
      if (ok) toast('已添加项目 ' + (label || id), 'ok');
    },
    'proj-del': async (b) => {
      const p = P.st.config.projects[Number(b.dataset.i)];
      if (!p || !await ask('移除项目', { html: `${esc(p.label || p.id)}<br><span class="mono">${esc(p.path)}</span><br>只是不再往这里派单，文件夹本身不动。`, ok: '移除' })) return;
      await saveNode(async () => {
        const latest = await nodeApi();
        if (!latest.config.projects.some(x => x.id === p.id && x.path === p.path)) throw Error('文件夹已经变动，请刷新后核对。');
        return { projects: latest.config.projects.filter(x => x.id !== p.id && x.parent !== p.id) };
      });
    },
    'node-enable': () => saveNode(() => ({}), 'enable'),
    bug: () => bugOpen(),
    'node-more': async () => {
      LPT.leave(); go('flow'); agView('dispatch');
      await ACTS['local-node-open']();
      document.getElementById('local-node')?.scrollIntoView({ block: 'start' });
    },
    uncool: async (b) => { await vps('/flow/cool', { method: 'POST', body: { action: 'clear', key: b.dataset.k } }); toast('已取消标记', 'ok'); settings(); },
    'snap-load': () => { P.snap = null; setPaint(); return snapLoad(); },
    'snap-del': async (b) => {
      const x = (P.snap?.stores || []).find(s => s.id === b.dataset.id);
      if (!x || !await ask('删除这份存底？', { html: `<span class="mono">${esc(x.path)}</span><br>删掉后，用到它的会话将不能再一键恢复${x.sessions ? `（现在有 ${esc(x.sessions)} 个会话在用）` : ''}。文件夹本身不动；下次在这个文件夹开聊会重新存一份。`, ok: '删除' })) return;
      b.disabled = true;
      await vps('/flow/code/snap-stores', { method: 'POST', body: { action: 'remove', id: x.id } });
      toast('已删除这份存底', 'ok'); await snapLoad();
    },
    'go-accounts': () => go('claude'),
    'ob-reset': () => { window.lpObReset(); toast('新任务页会重新显示上手清单', 'ok'); },
    keys: () => window.lpKeys?.sheet(),
    'ntf-test': async (b) => {
      b.disabled = true;
      const ok = await window.lpNotify?.test().catch(() => false);
      b.disabled = false;
      toast(ok ? '已发出，看屏幕右下角' : '系统通知没弹出来：看看系统设置里是否关了通知或开了专注模式', ok ? 'ok' : 'err');
    },
    sendkey: (b) => { put('lp.sendKey', b.dataset.t === 'ctrl' ? 'ctrl' : 'enter'); setPaint(); window.LPT?.repaint?.(); toast(b.dataset.t === 'ctrl' ? '改成 Ctrl+Enter 发送，Enter 换行' : '改成 Enter 发送，Shift+Enter 换行', 'ok'); },
  };

  // =================================================================== 接线
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#page-claude [data-lpa], #page-settings [data-lps]');
    if (!b) { if (A.menu && !e.target.closest('.lpa-pop')) { A.menu = ''; paint(); } return; }
    const act = b.dataset.lpa || b.dataset.lps, fn = b.dataset.lpa ? ACT[act] : SET[act];
    if (!fn || b.disabled) return;
    // 点了菜单里的一项：先把菜单收掉再办事。只清状态不重画的话，确认框点「取消」或登录出错后菜单一直挂着，点空白、按 Esc 都关不掉
    if (b.dataset.lpa && act !== 'menu' && A.menu) { A.menu = ''; paint(); }
    try { await fn(b); } catch (x) { toast(err(x), 'err'); paint(); }
  });
  document.addEventListener('toggle', (e) => {
    if (e.target.id === 'lps-cloud-adv') P.cloudAdv = e.target.open;
    if (e.target.id === 'lps-adv') { P.advOpen = Boolean(e.target.open); put('lp.setAdv', P.advOpen ? '1' : '0'); }
  }, true);
  document.addEventListener('change', (e) => {
    const s = e.target.closest('#page-settings [data-lps-change="conc"]');
    if (s) { const n = Number(s.value); saveNode(() => ({ concurrency: n })); }
    const res = e.target.closest('#page-settings [data-lps-change="res"]');
    if (res) { const on = res.checked; saveNode(() => ({ autoResources: on })); }
    const awake = e.target.closest('#page-settings [data-lps-change="awake"]');
    if (awake) { const on = awake.checked; saveNode(() => ({ preventIdleSleep: on })); }
    const push = e.target.closest('#page-settings [data-lps-change="phone-push"]');
    if (push) setPhonePush(push);
    const direct = e.target.closest('#page-settings [data-lps-change="phone-direct"]');
    if (direct) setPhoneDirect(direct);
    const ntf = e.target.closest('#page-settings [data-lps-change="ntf"]');
    if (ntf && window.lpNotify) { lpNotify.setPref(ntf.dataset.k, ntf.checked); if (ntf.checked && ntf.dataset.k !== 'sound') lpNotify.ask(); if (ntf.checked && ntf.dataset.k === 'sound') lpNotify.chime(); }
    const patrol = e.target.closest('#page-settings [data-lps-change="patrol"]');
    if (patrol) {
      patrol.disabled = true;
      vps('/flow/config', { method: 'POST', body: { patrol_enabled: patrol.checked } })
        .then(() => { P.patrol = patrol.checked; }).catch(x => { patrol.checked = !patrol.checked; toast(err(x), 'err'); })
        .finally(() => { patrol.disabled = false; setPaint(); });
    }
    const pk = e.target.closest('#page-settings [data-lps-change="pick"]');
    if (pk) {
      const tool = pk.dataset.t, on = pk.checked, name = (PICK.find((x) => x[0] === tool) || [])[1] || tool;
      vps('/flow/acct-pick', { method: 'POST', body: { tool, on } })
        .then((r) => { P.pick = r; setPaint(); dispatchEvent(new Event('lp:acct')); toast(`${name}：${on ? '按额度自动挑号' : '固定用当前号'}`, 'ok'); })
        .catch((x) => { pk.checked = !on; toast(err(x), 'err'); });
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !A.menu) return;
    const k = A.menu; A.menu = ''; paint();
    document.querySelector(`#page-claude [data-lpa="menu"][data-k="${CSS.escape(k)}"]`)?.focus();
  });
  // 深浅色从左栏字标旁的按钮切的时候，设置页的三档跟着亮
  new MutationObserver(() => { if (S.page === 'settings') setPaint(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // 接管 ai.js 的本机账号页：go('claude')、登录完、移除完都走这里
  localAccountPage = function () { if (!A.todoFocus && A.guide === 'todo') A.guide = ''; paint(); return load(A.logins.size > 0); }; // eslint-disable-line no-global-assign
  // =================================================================== 反馈问题（AX 批 A4）
  // 设置页「反馈问题」和输入框 /bug 共用：选模块（默认按当前页）→ 生成脱敏报障包 → 先预览 → 复制 / 另存。不自动发到任何地方。
  // 打开时记 route_at_open，点「生成预览」时再记 route_at_submit；后端按两者并集 + 选的模块取摘要，白名单输出
  const UX = window.LPUX;
  const BUG = { open: null, json: '' };
  function bugHere() {
    const nav = document.querySelector('[data-lp-nav][aria-current="true"]');
    const c = window.LPT && LPT.ctx ? LPT.ctx() : {};
    return UX.bugRoute({ app: document.documentElement.dataset.app, page: S.page, mode: window.LPT ? LPT.mode : '', nav: nav ? nav.dataset.lpNav : '', job: c.job, chat: c.chat });
  }
  function bugOpen() {
    BUG.open = bugHere(); BUG.json = '';
    let d = document.getElementById('lp-bug');
    if (!d) { d = document.createElement('dialog'); d.id = 'lp-bug'; d.className = 'lp-bug'; d.setAttribute('aria-labelledby', 'lp-bug-h'); document.body.append(d); }
    const mod = UX.bugModule(BUG.open);
    d.innerHTML = `<h2 id="lp-bug-h">反馈问题</h2>
      <p class="lp-bug-p">生成一份报障包：版本、功能开关、节点和各家执行者是否可用，以及相关任务 / 对话的状态和错误归类码。<b>不含</b>密钥、令牌、邮箱、提示词、对话内容和补丁原文。只在这台电脑上生成，不会自动发到任何地方。</p>
      <label class="lp-bug-f">问题出在<select id="lp-bug-mod">${UX.BUG_MODULES.map(([v, n]) => `<option value="${v}"${v === mod ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <div id="lp-bug-out" class="lp-bug-out"></div>
      <div class="lp-bug-a"><button type="button" class="btn primary sm" data-bug="make">生成预览</button>
        <button type="button" class="btn sm" data-bug="copy" hidden>复制</button><button type="button" class="btn sm" data-bug="save" hidden>另存为 diagnostics.json</button>
        <span class="lp-grow"></span><button type="button" class="btn sm ghost" data-bug="close">关闭</button></div>`;
    d.showModal();
    d.querySelector('#lp-bug-mod').focus();
  }
  async function bugMake(d) {
    const out = d.querySelector('#lp-bug-out'), b = d.querySelector('[data-bug="make"]');
    const q = UX.bugQuery(BUG.open, bugHere(), d.querySelector('#lp-bug-mod').value);
    const context = BUG.open;
    BUG.json = '';
    for (const key of ['copy', 'save']) d.querySelector('[data-bug="' + key + '"]').hidden = true;
    b.disabled = true; out.innerHTML = '<p class="lp-bug-p">生成中…</p>';
    try {
      const r = await vps('/flow/diagnostics/report?' + new URLSearchParams(q));
      if (!d.open || BUG.open !== context) return;
      BUG.json = JSON.stringify(r, null, 2);
      out.innerHTML = `<details class="lp-bug-pv" open><summary>预览（已脱敏 · ${esc(UX.bugSize(BUG.json))}）</summary><pre class="lp-bug-pre" tabindex="0">${esc(BUG.json)}</pre></details>`;
      d.querySelector('[data-bug="copy"]').hidden = false; d.querySelector('[data-bug="save"]').hidden = false;
      b.textContent = '重新生成';
    } catch (e) { if (BUG.open !== context) return; BUG.json = ''; out.innerHTML = `<p class="lp-bug-p bad" role="alert">没能生成：${esc(friendlyErr(e))}</p>`; }
    finally { b.disabled = false; if (BUG.open === context && d.open && !d.contains(document.activeElement)) (BUG.json ? d.querySelector('[data-bug="copy"]') : b).focus(); } // 生成时按钮禁用会把焦点丢到 body
  }
  async function bugCopy() {
    try { await navigator.clipboard.writeText(BUG.json); toast('报障包已复制', 'ok'); }
    catch { const pre = document.querySelector('#lp-bug .lp-bug-pre'); if (pre) { getSelection().selectAllChildren(pre); } toast('复制不了：已选中全文，按 Ctrl+C 复制', 'err'); }
  }
  function bugSave() {
    const url = URL.createObjectURL(new Blob([BUG.json + '\n'], { type: 'application/json' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'diagnostics.json' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10e3);
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('#lp-bug [data-bug]'); if (!b) return;
    const d = document.getElementById('lp-bug'), k = b.dataset.bug;
    if (k === 'close') return d.close();
    if (k === 'make') return bugMake(d);
    if (!BUG.json) return;
    if (k === 'copy') return bugCopy();
    if (k === 'save') return bugSave();
  });
  window.lpBug = { open: bugOpen };

  window.LPP = { settings, update(u) { P.upd = u; setPaint(); }, accounts: () => localAccountPage() };
})();
