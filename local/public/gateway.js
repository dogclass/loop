'use strict';
// ---------------------------------------------------------------- 网关：套餐额度卡、校准、各档路由与各家状态、每单上限
// 两处用：控制台「AI 账号 → 网关」标签（VPS 网关 + 本机网关）、回环设置页（本机网关 + 每单上限）。
// 数据：GET/POST /flow/gateway（控制面那台的网关 + 每单上限，改动要窗口签名）；
//       POST /api/local-node {action:'gateway' | 'gateway-calibrate'}（本机节点的网关子进程）。
// 接口只回白名单元数据，页面里没有 key、报文、keyFile、baseURL。
const GW = { vps: null, local: null };
const GW_LV = [['light', '轻活'], ['mid', '中档'], ['heavy', '重活']];
const GW_COOL = { plan5h: '套餐 5 小时额度用完', planWeek: '套餐周额度用完', rate: '上游限流', balance: '余额不足', overload: '上游过载', auth: '鉴权失败', timeout: '超时', other: '上游故障' };
const gwNum = (n) => Number(n || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const gwMoney = (n) => '¥' + gwNum(n);

function gwState(s) {
  if (!s || !s.loaded) return ['', '没装入'];
  if (s.needsAttention) return ['bad', '鉴权失败，要人处理'];
  if (s.disabled) return ['bad', s.disabled];
  if (s.cooling) return ['warn', (GW_COOL[s.cooldown?.type] || '暂停') + (s.cooldown?.until ? '，' + fmtTime(s.cooldown.until) + ' 恢复' : '')];
  return ['ok', '可用'];
}
function gwPeak(pk) {
  const d = pk.days.join() === '1,2,3,4,5' ? '工作日' : pk.days.join() === '6,7' ? '周末' : pk.days.map((n) => '周' + '一二三四五六日'[n - 1]).join('、');
  return '高峰 ' + d + ' ' + pk.hours.map(([a, b]) => a + '–' + b + ' 点').join('、') + (pk.avoid ? '（新会话避开）' : '');
}
function gwPlanCard(p, where) {
  const q = p.plan, pct = (u, m) => (m > 0 ? (u / m) * 100 : 0), sev = (x) => (x >= 95 ? 'bad' : x >= 80 ? 'warn' : 'ok');
  const p5 = pct(q.used5h, q.window5h), pw = pct(q.usedWeek, q.weekly);
  const meta = [`每单最多 ${gwNum(q.perJob)} ${esc(q.unit)}`, q.offPeakMult !== 1 ? `非高峰 ×${gwNum(q.offPeakMult)}` : '',
    q.shared ? '和执行机 / 回环合账' : '只记这台', q.calibratedAt ? '上次校准 ' + fmtTime(q.calibratedAt) : '还没校准过'].filter(Boolean).join(' · ');
  return `<div class="card gw-plan"><h3><span>${esc(p.id)} <span class="badge">${esc(q.unit)}套餐</span></span>
      <button class="btn sm" data-act="gw-calibrate" data-where="${where}" data-id="${esc(p.id)}" title="把套餐控制台里的「已使用」「重置时间」抄过来，把这里的用量改成实际值">照控制台校准</button></h3>
    ${meter('5 小时', p5, `${gwNum(q.used5h)} / ${gwNum(q.window5h)} · ${q.window5hResetAt ? fmtReset(q.window5hResetAt) : '没开始（下一个请求开新窗口）'}`, sev(p5))}
    ${meter('本周', pw, `${gwNum(q.usedWeek)} / ${gwNum(q.weekly)} · ${q.weekResetAt ? fmtReset(q.weekResetAt) : '没校准过，从第一个请求起算 7 天'}`, sev(pw))}
    <div class="meta">${meta}</div></div>`;
}
function gwProviderRow(p) {
  const [cls, label] = gwState(p.status), t = p.status?.today;
  const limits = [p.free ? '免费' : '', p.maxJobs ? `同时最多 ${p.maxJobs} 单` : '', p.longOnly ? '只接长上下文' : '', p.peak ? gwPeak(p.peak) : '',
    p.dailyLimit?.amount ? '每天最多 ' + gwMoney(p.dailyLimit.amount) : ''].filter(Boolean).join(' · ');
  return `<li><b>${esc(p.id)}</b> <span class="badge ${cls}">${esc(label)}</span>${p.status?.warning80 ? ' <span class="badge warn">今天已用到日上限 80%</span>' : ''}
    <span class="small muted">${t ? `今天 ${gwNum(t.requests)} 次 · ${gwMoney(t.amount)}` : ''}${limits ? ' · ' + esc(limits) : ''}</span></li>`;
}
function gwRoutes(d) {
  const by = new Map((d.providers || []).map((p) => [p.id, p]));
  return GW_LV.map(([g, name]) => {
    const refs = d.groups?.[g] || [];
    const chain = refs.length ? refs.map((ref) => { const [cls] = gwState(by.get(ref.split('/')[0])?.status); return `<span class="badge ${cls}">${esc(ref)}</span>`; }).join(' → ') : '<span class="muted">没配</span>';
    return `<li><b>${name}</b> ${chain}</li>`;
  }).join('');
}
// where：'vps' = 控制面那台的网关（VPS 版里是 VPS，回环里是回环自己的控制面）；'local' = 本机节点的网关子进程
function gwSection(d, where, title) {
  const head = `<h3>${esc(title)}</h3>`;
  if (!d) return `<div class="card">${head}<p class="muted">读取中…</p></div>`;
  if (d.failed) return `<div class="card">${head}<p class="err">读取失败：${esc(d.failed)}</p></div>`;
  if (d.state === 'unconfigured') return `<div class="card">${head}<p class="muted">还没配置。${where === 'vps' ? '在 VPS 的 ~/.config/vpsc/gateway.json 写上游' : '在本机节点的 gateway 目录放 gateway.json，节点会自动起网关'}（格式见 docs/gateway-example-3.json）。</p></div>`;
  const st = d.state === 'running' ? `<span class="badge ok">运行中</span>${d.port ? ' <span class="small muted">端口 ' + esc(d.port) + '</span>' : ''}` : `<span class="badge bad">出错</span> <span class="small">${esc(d.reason || '')}</span>`;
  const plans = (d.providers || []).filter((p) => p.plan && p.plan.window5h != null);
  return `<div class="gw-sec"><div class="card">${head}<p>${st}${d.today ? ' · 今天按量 ' + gwMoney(d.today.amount) : ''}${d.disabled?.length ? ` · <span class="err">配置有误没装入：${esc(d.disabled.join('、'))}</span>` : ''}</p>
      <h4>各档顺序</h4><ul class="gw-list">${gwRoutes(d)}</ul>
      <h4>各家状态</h4><ul class="gw-list">${(d.providers || []).map(gwProviderRow).join('') || '<li class="muted">没有上游</li>'}</ul></div>
    ${plans.map((p) => gwPlanCard(p, where)).join('')}</div>`;
}
function gwCapValid(v, money) {
  return v === null || (money ? Number.isFinite(v) && v >= 0 : Number.isSafeInteger(v) && v >= 0);
}
function gwCapsReady(c) {
  // 缺档（undefined）时不能误清空；某一项值不合规时仍展示整张卡并标红，让用户能看到并改正。
  return Boolean(c?.amount && c?.tokens && GW_LV.every(([g]) =>
    Object.prototype.hasOwnProperty.call(c.amount, g) && c.amount[g] !== undefined &&
    Object.prototype.hasOwnProperty.call(c.tokens, g) && c.tokens[g] !== undefined));
}
function gwCaps(c) {
  if (!gwCapsReady(c)) return '';
  const cell = (v, def, money) => {
    if (v === 0) return '<span class="err">0（请修改或清空）</span>';
    if (!gwCapValid(v, money)) return `<span class="err">${esc(String(v))}（格式不合规，请修改或清空）</span>`;
    return v != null ? (money ? gwMoney(v) : gwNum(v)) : `<span class="muted">${money ? '不限' : def == null ? '用默认值' : '默认 ' + gwNum(def)}</span>`;
  };
  return `<div class="card"><h3>每单上限 <button class="btn sm" data-act="gw-caps">修改</button></h3>
    <ul class="gw-list">${GW_LV.map(([g, name]) => `<li><b>${name}</b> 金额 ${cell(c.amount[g], null, true)} · token ${cell(c.tokens[g], c.tokens.defaults?.[g], false)}</li>`).join('')}</ul>
    <p class="small muted">新任务走转发时，没单独填的预算才用这里的值。套餐积分上限见套餐卡里的「每单最多」。</p></div>`;
}
// ---- 同时跑几单（3b 动态并发）：控制面 /flow/config 的 effectiveRun、本机节点状态的 effective 都用这一句
function runEffText(e) {
  if (!e) return '';
  const res = [e.memFree != null && e.reason !== 'memory' ?'空闲内存 ' + (e.memFree / 1024 ** 3).toFixed(1) + ' GiB' : '', e.cpu != null ? 'CPU ' + Math.round(e.cpu) + '%' : ''].filter(Boolean).join(' · ');
  const head = e.reason === 'queue' ? (e.n ? `在跑和排队的一共 ${e.n} 单` : '现在没有要开的单')
    : e.reason === 'fixed' ? `固定同时跑 ${e.n} 单` : `现在最多同时跑 ${e.n} 单 · ${e.detail}`;
  return head + (res ? ' · ' + res : '');
}
function gwRun(r) {
  if (!r) return '';
  if (r.failed) return `<div class="card"><h3>同时跑几单</h3><p class="err">读取失败：${esc(r.failed)}</p></div>`;
  const m = r.runMem || {};
  return `<div class="card"><h3>同时跑几单 <button class="btn sm" data-act="gw-run">修改</button></h3>
    <p>${esc(runEffText(r.effectiveRun))}</p>
    <label class="chk"><input type="checkbox" id="gw-run-auto" ${r.autoRun ? 'checked' : ''}> 自动：上限 ${esc(r.maxRun)} 单，按排队数、网关空位${r.runResources ? '、VPS 空闲内存和 CPU ' : ''}取最小</label>
    <label class="chk"><input type="checkbox" id="gw-run-res" ${r.runResources ? 'checked' : ''} ${r.autoRun ? '' : 'disabled'}> 按 VPS 空闲内存 / CPU 少开单（保留 ${esc(m.reserveGiB)} GiB，每单按 ${esc(m.perJobGiB)} GiB 算）</label>
    ${r.offPeak !== undefined ? `<label class="chk"><input type="checkbox" id="gw-run-offpeak" ${r.offPeak ? 'checked' : ''}> 闲时单避开高峰价：标了「闲时跑」、走按量网关的单，落在高峰就排到下一个低谷再跑（白天不在高峰就直接跑；普通单、急单不受影响）</label>` : ''}
    <p class="small muted">只管开不开新单，正在跑的单不停。关掉自动就固定跑上限那么多单。派给执行机和本机节点的单按它们自己的负载算，不受 VPS 内存影响。</p></div>`;
}
// 轻量文本模型（remote/text-model.js）：派单没写标题、执行者没写「提交信息：」时起一句；GET /flow/config 的 textModel 是 auto / off
const GW_TEXT_NOTE = '派单没写标题、执行者没写「提交信息：」时，依次试 DeepSeek、免费网关、Haiku 起一句；4 秒没结果就沿用原来的。只发任务说明或改了哪些文件，不发改动内容。';
function gwText(r) {
  if (!r || r.failed || r.textModel === undefined) return '';
  return `<div class="card"><h3>轻量文本模型</h3>
    <label class="chk"><input type="checkbox" id="gw-run-text" ${r.textModel !== 'off' ? 'checked' : ''}> 自动起任务标题和提交说明</label>
    <p class="small muted">${GW_TEXT_NOTE}</p></div>`;
}

// ---- 控制台：AI 账号 → 网关
async function gwLoad() {
  const box = $('#gw');
  if (!box) return;
  const [v, l, r] = await Promise.all([vps('/flow/gateway').catch((e) => ({ failed: friendlyErr(e) })), nodeApi({ action: 'gateway' }).catch(() => null),
    vps('/flow/config').catch((e) => ({ failed: friendlyErr(e) }))]);
  GW.vps = v; GW.local = l; GW.run = r;
  gwPaint();
}
function gwPaint() {
  const box = $('#gw');
  if (!box) return;
  const local = GW.local && GW.local.state !== 'unconfigured' ? gwSection(GW.local, 'local', '本机网关') : '<p class="small muted">本机网关：没配置（本机节点的单直连 OpenCode）。</p>';
  box.innerHTML = gwSection(GW.vps, 'vps', 'VPS 网关（VPS 和执行机的单）') + gwRun(GW.run) + gwText(GW.run) + gwCaps(GW.vps?.caps) + local;
  const st = $('#gw-st');
  if (st) st.textContent = '更新于 ' + fmtTime(Date.now());
}
// ---- 回环设置页：本机网关 + 每单上限（回环的单都在本机跑）
function gwLoopPanel() {
  const l = GW.local;
  const help = `<p class="lpa-note">有 DeepSeek、GLM 或 Kimi 的 API 密钥？在「AI 账号」里用 OpenCode 登录，再到 Flow 新任务选对应模型。</p>
    <button type="button" class="btn sm" data-lps="go-accounts">去 AI 账号</button>`;
  const status = !l ? '<p class="lpa-note">正在读取本机设置…</p>'
    : l.state === 'unconfigured' ? '<p class="lpa-note">还没开启本机转发。只用订阅账号或 OpenCode 直连时，可以跳过这项设置。</p>'
    : gwSection(l, 'local', '按量 API');
  const caps = GW.vps?.caps;
  return `<div class="lps-panel">${help}${status}
    <p class="lpa-note">每单上限只管通过本机转发的模型（名字以 vpsc/ 开头）。OpenCode 直连和订阅账号不受这里的上限约束，费用和额度请到服务商处查看。</p>
    ${gwCapsReady(caps) ? gwCaps(caps) : GW.vps ? '<p class="lpa-note bad" role="status">没读到每单上限，请重新读取后核对。</p>' : ''}
    <button type="button" class="btn sm" data-act="gw-loop-refresh">重新读取</button></div>`;
}
// 异步读完各自重画，旧结果不能覆盖重读或刚保存的上限。
async function gwLoopLoad() {
  const seq = GW.seq = (GW.seq || 0) + 1;
  const read = async (name, request) => {
    const before = GW[name];
    let data;
    try { data = await request; } catch (e) { data = { failed: friendlyErr(e) }; }
    if (GW.seq !== seq || GW[name] !== before) return;
    GW[name] = data || { failed: '没有读到结果，请重试' };
    GW.paint?.();
  };
  await Promise.all([read('vps', vps('/flow/gateway')), read('local', nodeApi({ action: 'gateway' })), read('run', vps('/flow/config'))]);
}
const gwRepaint = () => (GW.paint || gwPaint)();

Object.assign(ACTS, {
  'gw-refresh': () => gwLoad(),
  'gw-loop-refresh': () => gwLoopLoad(),
  'gw-calibrate': async (b) => {
    const id = b.dataset.id, where = b.dataset.where;
    const v = await ask('照控制台校准 · ' + id, {
      text: '打开套餐控制台的用量页，把「已使用」和「重置时间」抄过来；不知道的留空，留空的项不改。重置时间按北京时间写，例如 2026-12-12 20:20。',
      fields: [{ name: 'used5h', label: '5 小时已使用（积分）', type: 'number' }, { name: 'window5hResetAt', label: '5 小时重置时间', placeholder: '2026-12-06 18:30' },
        { name: 'usedWeek', label: '本周已使用（积分）', type: 'number' }, { name: 'weekResetAt', label: '每周重置时间', placeholder: '2026-12-12 20:20' }],
      ok: '校准' });
    if (!v) return;
    const values = {};
    for (const k of ['used5h', 'usedWeek']) if (v[k] !== '') { const n = Number(v[k]); if (!Number.isFinite(n) || n < 0) throw Error('已使用要填不小于 0 的数'); values[k] = n; }
    for (const k of ['window5hResetAt', 'weekResetAt']) if (v[k]) values[k] = v[k];
    if (!Object.keys(values).length) return toast('什么都没填，没改', 'warn');
    if (where === 'local') GW.local = await nodeApi({ action: 'gateway-calibrate', id, values });
    else { const r = await vps('/flow/gateway', { method: 'POST', body: { action: 'gateway-calibrate', id, values } }); GW.vps = r; }
    toast('已校准 ' + id, 'ok');
    gwRepaint();
  },
  'gw-caps': async () => {
    const c = GW.vps?.caps;
    if (!gwCapsReady(c)) throw Error('还没读到完整的上限设置，请重新读取。');
    if (GW.saving) return toast('正在保存每单上限，请稍等。');
    const fields = [];
    for (const [g, name] of GW_LV) {
      fields.push({ name: 'amount_' + g, label: `${name} · 每单金额上限（元，留空不限）`, type: 'number', min: 0.01, max: 10000, step: '0.01', value: gwCapValid(c.amount[g], true) ? (c.amount[g] ?? '') : '' });
      fields.push({ name: 'tokens_' + g, label: `${name} · 每单文字用量上限（token，留空用默认值${c.tokens.defaults?.[g] ? ' ' + gwNum(c.tokens.defaults[g]) : ''}）`, type: 'number', min: 1, max: 1e9, value: gwCapValid(c.tokens[g], false) ? (c.tokens[g] ?? '') : '' });
    }
    const v = await ask('按量 API 每单上限', { text: '新任务走转发时，没单独填的预算才用这里的值。达到上限后会停止这单的后续请求。金额最少 0.01 元，token 数要填整数。', fields, ok: '保存' });
    if (!v) return;
    const values = { amount: {}, tokens: {} };
    for (const [g] of GW_LV) for (const f of ['amount', 'tokens']) {
      const s = v[f + '_' + g];
      if (s === '') { values[f][g] = null; continue; }
      const n = Number(s);
      if (f === 'amount' && (!(n >= 0.01 && n <= 10000) || Math.abs(n * 100 - Math.round(n * 100)) > 1e-7)) throw Error('金额请填 0.01 到 10000 元，最多两位小数，或留空。');
      if (f === 'tokens' && (!Number.isInteger(n) || n < 1 || n > 1e9)) throw Error('token 数请填 1 到 10 亿的整数，或留空。');
      values[f][g] = n;
    }
    if (c !== GW.vps?.caps) throw Error('读取到新的上限，请核对后再保存。');
    GW.saving = true;
    try {
      const saved = await vps('/flow/gateway', { method: 'POST', body: { action: 'gateway-caps', id: 'caps', values } });
      if (!gwCapsReady(saved?.caps) || GW_LV.some(([g]) => ['amount', 'tokens'].some(f => saved.caps[f][g] !== values[f][g]))) {
        throw Error('没能确认上限已经保存，请重新读取后核对。');
      }
      GW.vps = saved;
      toast('已保存每单上限', 'ok');
      gwRepaint();
    } finally { GW.saving = false; }
  },
  'gw-run': async () => {
    const r = GW.run;
    if (!r || r.failed) throw Error('还没读到并发设置，先刷新');
    const v = await ask('同时跑几单', {
      text: '上限是 VPS 本机最多同时跑几单（1–6）。内存两项只在「按 VPS 空闲内存 / CPU 少开单」开着时起作用：能再开几单 = (空闲内存 − 保留) ÷ 每单内存。留空 = 默认（保留 1、每单 1.5）。',
      fields: [{ name: 'max', label: '上限（单）', type: 'number', value: r.maxRun },
        { name: 'reserve', label: '保留内存（GiB，0.5–8）', type: 'number', value: r.runMem?.reserveGiB ?? '' },
        { name: 'perJob', label: '每单内存（GiB，0.5–8）', type: 'number', value: r.runMem?.perJobGiB ?? '' }], ok: '保存' });
    if (!v) return;
    const max = Number(v.max);
    if (!Number.isInteger(max) || max < 1 || max > 6) throw Error('上限要填 1–6 的整数');
    const body = { max_run: max };
    if (v.reserve === '' && v.perJob === '') body.run_mem = null;
    else {
      const reserveGiB = Number(v.reserve === '' ? 1 : v.reserve), perJobGiB = Number(v.perJob === '' ? 1.5 : v.perJob);
      if (![reserveGiB, perJobGiB].every((n) => Number.isFinite(n) && n >= 0.5 && n <= 8)) throw Error('内存要填 0.5–8 GiB，或者留空');
      body.run_mem = { reserveGiB, perJobGiB };
    }
    await vps('/flow/config', { method: 'POST', body });
    GW.run = await vps('/flow/config');
    toast('已保存并发设置', 'ok');
    gwRepaint();
  },
});
document.addEventListener('change', (e) => {
  const t = e.target;
  const acts = {
    'gw-run-auto': [(on) => ({ auto_run: on }), (on) => (on ? '已开自动并发' : '已关自动：固定跑上限那么多单')],
    'gw-run-res': [(on) => ({ run_resources: on }), (on) => (on ? '会按 VPS 内存 / CPU 少开单' : '不再按 VPS 负载少开单')],
    'gw-run-offpeak': [(on) => ({ offPeak: on }), (on) => (on ? '闲时单会避开高峰价' : '闲时单不再避开高峰价，按原来的闲时规则跑')],
  };
  acts['gw-run-text'] = acts['lps-textmodel'] = [(on) => ({ textModel: on ? 'auto' : 'off' }), (on) => (on ? '会自动起任务标题和提交说明' : '不再自动起标题和提交说明，沿用原来的')];
  const act = acts[t.id];
  if (!act) return;
  t.disabled = true;
  vps('/flow/config', { method: 'POST', body: act[0](t.checked) })
    .then(() => vps('/flow/config')).then((r) => { GW.run = r; toast(act[1](t.checked), 'ok'); })
    .catch((err) => { t.checked = !t.checked; toast(friendlyErr(err), 'err'); })
    .finally(() => { t.disabled = false; gwRepaint(); });
});
