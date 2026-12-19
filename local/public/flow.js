'use strict';
// ---------------------------------------------------------------- AI 工作流页（后端 remote/flow.js；Claude 派单走 flow-mcp.js）
const FL = { st: null, mode: store.get('flMode', 'read'), open: null, detail: {}, loadSeq: 0, jobSeq: new Map(), jobBusy: new Set(), link: null, timer: null };
// 闲时单排到的低谷开跑时间：按北京时间显示（峰谷表按北京时间算），不是今天就带上日期
function flOffPeak(ms) {
  const o = { timeZone: 'Asia/Shanghai', hour12: false };
  const day = (t) => new Date(t).toLocaleDateString('zh-CN', o);
  const hm = new Date(ms).toLocaleTimeString('zh-CN', { ...o, hour: '2-digit', minute: '2-digit' });
  return day(ms) === day(Date.now()) ? hm : new Date(ms).toLocaleDateString('zh-CN', { ...o, month: 'numeric', day: 'numeric' }) + ' ' + hm;
}
const FL_ST = {
  'awaiting-impact': ['等你确认影响面', 'warn'], 'awaiting-start': ['等你允许开跑', 'warn'], queued: ['排队', ''], preparing: ['准备副本', 'warn'], running: ['执行中', 'warn'], verifying: ['验收中', 'warn'],
  settling: ['结算中', 'warn'], applying: ['合入中', 'warn'], done: ['完成', 'ok'], applied: ['已合并', 'ok'], awaiting: ['等你批准', 'warn'], rejected: ['已拒绝', 'off'],
  failed: ['失败', 'off'], cancelled: ['已取消', 'off'], batched: ['已合批', 'off'], conflict: ['合不进去', 'off'],
  'check-ok': ['检查通过', 'ok'], 'check-red': ['检查一直不过', 'off'],
};
const FL_LIVE = new Set(['awaiting-impact', 'awaiting-start', 'queued', 'preparing', 'running', 'verifying', 'settling', 'applying']);
const flExName = (id) => { const e = FL.st && FL.st.executors.find((x) => x.id === id); return e ? e.name : id; };
const flAgo = (t) => { if (!t) return ''; const s = (Date.now() - t) / 1000; return s < 60 ? '刚刚' : s < 3600 ? Math.floor(s / 60) + ' 分钟前' : s < 86400 ? Math.floor(s / 3600) + ' 小时前' : fmtDay(t); };
const flDur = (j) => { const a = j.startedAt, b = j.endedAt || Date.now(); if (!a) return ''; const s = Math.round((b - a) / 1000); return s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'; };
// 第 8 批：「跑完」（执行者退出）和「结算完」（补丁 / 检查点存好）两个里程碑
const flSecs = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'; };
const flHM = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
function flMilestones(b) {
  const out = [];
  if (b.ranAt) out.push(`跑完 ${flHM(b.ranAt)}${b.execMs ? ' · 模型 ' + flSecs(b.execMs) : ''}${b.round > 1 ? `（${b.round} 轮）` : ''}`);
  if (b.status === 'settling') out.push('结算中');
  else if (b.settledAt && b.ranAt) out.push(`结算完 ${flHM(b.settledAt)}（${flSecs(b.settledAt - b.ranAt)}）`);
  return out;
}

function flowPage() {
  if (!$('#fl-cwd').value) $('#fl-cwd').value = store.get('flCwd', store.get('lastDir', (S.st && S.st.workDir) || '~'));
  FL.vsug = null; // 验收命令推荐：进页面重新问一次
  flSetMode(FL.mode);
  rtRender(); agView(store.get('agView', S.st?.control === 'local' ? 'board' : 'chat')); agRenderProj();
  loadFlow(); loadFlowLink().then(fcSlots); loadSched(); loadUsage(); loadAudit(); loadTpl().then(loadPipes);
  if (S.st?.control !== 'local') fcInit();
  clearInterval(FL.timer);
  FL.timer = setInterval(() => { if (S.page !== 'flow') return clearInterval(FL.timer); if (!document.hidden && FL.st && (FL.st.jobs.some((j) => FL_LIVE.has(j.status)) || FL.st.localExec === false || FL.nodes?.length > 1 || RT.runs.some((r) => r.status === 'running'))) loadFlow(true); }, 3000);
}
// N1 ① 大文件夹里拿不准放哪个子项目（派单、或单上点「改」）：列出子项目，不默认预选，必须点一个才能继续
const PLACE_KIND = { code: '代码', video: '视频', docs: '文档', folder: '文件夹' };
async function flAskPlace(pa, title = '这单放在哪个子项目？') {
  const options = (pa.choices || []).map((c) => {
    const kind = PLACE_KIND[c.kind] || '文件夹';
    const summary = c.summary ? `${kind} · ${c.summary}` : `${kind}子文件夹`;
    const why = c.why || (pa.why ? `猜测原因：${pa.why}` : '猜测原因：位于当前文件夹下的候选子项目');
    return [c.id, c.label, summary, why];
  });
  if (!options.length) { toast('这个文件夹里还没认出子项目，过一两分钟再试', 'err'); return ''; }
  const v = await ask(title, { text: (pa.why || '还不确定这一单该放在哪里') + '，请点选一个后再继续：', fields: [{ name: 'place', type: 'radio', required: true, label: '选择要处理的子项目', options, value: '' }], ok: '就放这里' });
  return (v && v.place) || '';
}
async function loadFlow(background = false) {
  if (!S.ready || (background === true && FL.loading)) return;
  const seq = ++FL.loadSeq;
  FL.loading = true;
  const prev = FL.st ? Object.fromEntries(FL.st.jobs.map((j) => [j.id, j.status])) : null;
  let nodes;
  try {
    const st = await vps('/flow/status', { timeout: 15000 });
    if (seq !== FL.loadSeq) return;
    if (!Array.isArray(st?.jobs) || !Array.isArray(st.executors)) throw Error('任务列表不完整，请重新读取。');
    try {
      nodes = (await vps('/flow/nodes', { timeout: 15000 })).list;
      if (!Array.isArray(nodes)) throw Error('电脑列表不完整，请重新读取。');
      if (seq !== FL.loadSeq) return;
      FL.nodes = nodes; FL.nodesError = '';
    } catch (e) {
      if (seq !== FL.loadSeq) return;
      FL.nodesError = friendlyErr(e); $('#fl-nodes').textContent = FL.nodesError;
    }
    FL.st = st; FL.loadError = ''; flJobsErr('');
    if (!FL.retriesSet) { FL.retriesSet = true; $('#fl-retries').value = String(store.get('flRetries', st.retries ?? 1)); }
    $('#fc-auto').checked = st.chatAuto !== false;
  } catch (e) {
    if (seq !== FL.loadSeq) return;
    FL.loadError = friendlyErr(e);
    // 已经有列表时只在上面提示一行：展开着的详情、滚动位置都留着；第一次就没读到才占位
    if (FL.st) flJobsErr(FL.loadError); else $('#fl-jobs').textContent = '读取失败，' + FL.loadError;
    if (typeof lpRender === 'function') lpRender();
    return;
  } finally { if (seq === FL.loadSeq) FL.loading = false; }
  const isolation = FL.st.isolation, status = $('#fl-isolation'), enable = $('#fl-isolation-enable');
  status.textContent = isolation?.nodeOnly ? '只在节点执行' : isolation && isolation.ok ? '工作流已隔离' : '没隔离 · ' + (isolation ? isolation.reason : '请更新 VPS 端');
  enable.disabled = !isolation || isolation.nodeOnly;
  enable.checked = Boolean(isolation && !isolation.paused);
  if (nodes) renderNodes();
  renderFlowMap(); renderFlowExec();
  if (typeof LPT !== 'undefined') LPT.syncProjects?.();
  renderFlowJobs(); fcJobEvents(prev); agCounts(); agRenderProj();
  rtLoadRuns(); rtRenderPal(); if (!RT.named) { RT.named = true; rtRenderChain(); } // 执行者名字到了，线路上的字重画一次
  if (FL.open && (!background || !FL.jobBusy.has(FL.open))) loadFlowJob(FL.open);
}
function flJobsErr(msg) {
  const el = $('#fl-jobs-err'); if (!el) return;
  el.textContent = msg ? '没能更新，下面是上次读到的内容。' + msg : ''; el.hidden = !msg;
}
async function loadFlowLink() {
  let L = null; try { L = await vps('/flow/link'); } catch { /* 连不上 */ }
  FL.link = L ? L.slots : null; FL.linkInfo = L;
  const on = FL.link && FL.link.length && FL.link.every((s) => s.linked && (L.local || s.hook));
  const some = FL.link && FL.link.some((s) => s.linked);
  $('#fl-link-btn').textContent = on ? '断开 Claude' : some ? '更新接入' : '接入 Claude';
  $('#fl-link-btn').title = L?.local ? '接入本机 Claude 后可以派单和查进展' : '终端里的 Claude 和工作台（CloudCLI）都能用：派单、查进展、批准 / 取消 / 重做、定时任务；你每发一条消息，Claude 会自动收到工作流的新进展';
  $('#fl-link-btn').dataset.on = on ? '1' : '';
  $('#fl-link-st').textContent = on ? (L.local ? '本机 Claude 已接入' : 'Claude 已接入（终端 + 工作台）') : some ? '接入不完整，点「更新接入」' : 'Claude 还没接入';
  renderFlowMap();
  loadAgyLink();
  loadAutoPick();
}
// 自动选模型：各家轻 / 中 / 重档用哪个，可以改；敏感目录
const AM_LV = [['light', '轻档'], ['mid', '中档'], ['heavy', '重档']];
async function loadAutoPick() {
  const box = $('#fl-am'); if (!box) return;
  let d; try { d = await vps('/flow/autopick'); } catch (e) { box.innerHTML = `<p class="muted">${esc(friendlyErr(e))}</p>`; return; }
  FL.am = d;
  const s = $('#fl-am-sens'); if (s && document.activeElement !== s) s.value = d.sensitive.join(', ');
  const rows = [];
  for (const [id, t] of Object.entries(d.tiers)) {
    if (!t || t.error) { rows.push(`<tr><th>${esc(flExName(id))}</th><td colspan="4" class="muted">${esc((t && t.error) || '取不到')}（不填模型就用这家的默认）</td></tr>`); continue; }
    const list = await modelList(id).catch(() => []);
    const ov = d.overrides[id] || {};
    rows.push(`<tr><th>${esc(flExName(id))}</th>${AM_LV.map(([lv]) => {
      const cur = t[lv];
      const opts = ['<option value="">自动归档' + (cur && !ov[lv] ? '：' + esc(cur.name) : '') + '</option>'].concat(list.map((m) => `<option value="${esc(m.id)}" ${ov[lv] === m.id ? 'selected' : ''}>${esc(m.name)}</option>`));
      return `<td><select class="sm" data-am-tool="${id}" data-am-lv="${lv}" aria-label="${esc(flExName(id))} ${lv}">${opts.join('')}</select>${cur && cur.effort ? `<span class="small muted"> · ${esc(cur.effort)}</span>` : ''}</td>`;
    }).join('')}${amTopCell(id, list, (d.top || {})[id], t.top)}</tr>`);
    if (t.vision) rows.push(`<tr><th></th><td colspan="4" class="small muted">需求带截图 / 界面走查时用 ${esc(t.vision.name)}</td></tr>`);
  }
  box.innerHTML = `<table class="am-t"><thead><tr><th></th>${AM_LV.map(([, n]) => `<th>${n}</th>`).join('')}<th title="真实档位是重档、或审查单，就固定用这个模型和强度；它用不了时退到重档下一个模型用 max">重档 + 审查（固定）</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}
// 重档 + 审查固定：模型 + 强度两个下拉；强度按选中模型支持的档列
function amTopCell(id, list, cfg, view) {
  const cur = cfg && cfg.model || '';
  const opts = ['<option value="">不固定</option>'].concat(list.map((m) => `<option value="${esc(m.id)}" ${cur === m.id ? 'selected' : ''}>${esc(m.name)}</option>`));
  if (cur && !list.some((m) => m.id === cur)) opts.push(`<option value="${esc(cur)}" selected>${esc(cur)}（现在看不到）</option>`);
  const m = list.find((x) => x.id === cur), effs = m && m.efforts && m.efforts.length ? m.efforts : [];
  const order = Object.keys(EFFORT_NAME), sorted = [...effs].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const eff = cur && sorted.length ? `<select class="sm" data-am-top-eff="${id}" aria-label="${esc(flExName(id))} 固定强度"><option value="">模型默认</option>${sorted.map((e) => `<option value="${e}" ${cfg.effort === e ? 'selected' : ''}>${EFFORT_NAME[e] || e}（${e}）</option>`).join('')}</select>` : '';
  const miss = view && view.missing ? '<span class="small warn"> · 现在用不了，退到重档下一个用 max</span>' : '';
  // 长任务强度：派单勾「长任务」、或平常强度没过时换它；持续会想做满 24 小时，所以按单限时（写进提示词，硬上限跟着放宽）
  const lcur = cfg && cfg.long ? cfg.long : effs.includes('persistent') ? 'persistent' : 'off';
  const lsel = cur && sorted.length ? `<select class="sm" data-am-top-long="${id}" aria-label="${esc(flExName(id))} 长任务强度"><option value="off" ${lcur === 'off' ? 'selected' : ''}>不换</option>${sorted.map((e) => `<option value="${e}" ${lcur === e ? 'selected' : ''}>${EFFORT_NAME[e] || e}（${e}）</option>`).join('')}</select>` : '';
  const hrs = lcur === 'persistent' && lsel ? ` · 限时 <input class="sm" type="number" min="0.5" max="24" step="0.5" style="width:4.5em" data-am-top-h="${id}" value="${esc(String((cfg && cfg.hours) || 4))}" aria-label="${esc(flExName(id))} 持续限时（小时）"> 小时` : '';
  const longRow = lsel ? `<div class="small muted" title="派单勾了「长任务」、或这一档用平常强度被退回 / 验收没过 / 跑满被截停，就换这个强度">长任务 / 没过时：${lsel}${hrs}</div>` : '';
  return `<td><select class="sm" data-am-top="${id}" aria-label="${esc(flExName(id))} 重档和审查固定模型">${opts.join('')}</select> ${eff}${miss}${longRow}</td>`;
}
document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'fl-isolation-enable') {
    t.disabled = true;
    try { await vps('/flow/config', { method: 'POST', body: { isolation: t.checked ? 'required' : 'paused' } }); }
    catch (err) { toast(friendlyErr(err), 'err'); }
    await loadFlow();
    if (FL.loadError) t.disabled = false; // 刷新没成功不会走到按状态解禁那一步，别让开关一直灰着
    return;
  }
  if (t.dataset && (t.dataset.amTop || t.dataset.amTopEff || t.dataset.amTopLong || t.dataset.amTopH)) {
    const row = t.closest('tr'), id = row.querySelector('[data-am-top]').dataset.amTop;
    const model = row.querySelector('[data-am-top]').value, effEl = row.querySelector('[data-am-top-eff]');
    const effort = t.dataset.amTop ? ((FL.am && FL.am.top && FL.am.top[id] && FL.am.top[id].effort) || '') : effEl.value;
    const old = (FL.am && FL.am.top && FL.am.top[id]) || {}, lEl = row.querySelector('[data-am-top-long]'), hEl = row.querySelector('[data-am-top-h]');
    const long = t.dataset.amTop ? old.long : lEl ? lEl.value : old.long, hours = hEl ? hEl.value : old.hours;
    try { await vps('/flow/autopick', { method: 'POST', body: { tool: id, top: { model, effort, long, hours } } }); toast(model ? '已改：重档和审查单之后固定用它' : '已取消固定', 'ok'); } catch (err) { toast(friendlyErr(err), 'err'); }
    return loadAutoPick();
  }
  if (!t.dataset || !t.dataset.amTool) return;
  try { await vps('/flow/autopick', { method: 'POST', body: { tool: t.dataset.amTool, level: t.dataset.amLv, model: t.value } }); toast('已改：之后派的单按新的挑', 'ok'); } catch (err) { toast(friendlyErr(err), 'err'); }
  loadAutoPick();
});
// 反重力：VPS 上的 agy 配置 + 本机桌面版配置，两边都接上才算接好
async function loadAgyLink() {
  const L = FL.linkInfo; let loc = null;
  try { loc = await api('/api/agy-flow'); } catch { /* 本机读不了 */ }
  const vOn = Boolean(L && L.agy && L.agy.linked), lOn = Boolean(loc && loc.linked);
  const on = L?.local ? lOn : vOn && lOn, some = vOn || lOn;
  const btn = $('#fl-agy-btn'); if (!btn) return;
  btn.textContent = on ? '断开反重力' : some ? '更新接入' : '接入反重力';
  btn.dataset.on = on ? '1' : '';
  btn.disabled = !L;
  $('#fl-agy-st').textContent = L?.local ? (lOn ? '已接入本机反重力' : '还没接入') : !L ? '连不上 VPS' : on ? '已接入（本机桌面版 + VPS 上的 agy）' : some ? `只接了${vOn ? ' VPS 上的 agy' : '本机桌面版'}，点「更新接入」` : (loc && !loc.installed && !(L.agy && L.agy.installed) ? '本机和 VPS 都没找到反重力' : '还没接入');
}

// 流程图：需求入口 / 验收交付 → Claude 主控 → 各执行者
function renderFlowMap() {
  const st = FL.st; if (!st) return;
  const jobs = st.jobs;
  const live = jobs.filter((j) => FL_LIVE.has(j.status)).length;
  const wait = jobs.filter((j) => j.status === 'awaiting').length;
  const linked = FL.link && FL.link.some((s) => s.linked);
  const node = (cls, icon, t, sub, extra = '') => `<div class="fl-node ${cls}">${icon}<div><b>${t}</b><span>${sub}</span></div>${extra}</div>`;
  const dot = (c) => `<i class="fl-dot ${c}"></i>`;
  const ex = st.executors.map((e) => {
    const c = !e.installed ? 'off' : e.running ? 'busy' : e.loggedIn ? 'on' : 'warn';
    const sub = !e.installed ? '没装' : e.running ? `执行中 ×${e.running}` : e.loggedIn ? '空闲' : '可能没登录';
    const btn = e.installed && e.id !== 'codex' && !e.loggedIn ? `<button class="link" data-act="fl-login" data-x="${e.id}">登录</button>` : '';
    return node('ex ' + c, `<span class="fl-ic">${esc(e.name[0])}</span>`, esc(e.name), sub, dot(c) + btn);
  }).join('') + (S.features && !S.features.term ? '' : node('ex manual', '<span class="fl-ic">反</span>', '反重力', '只能手动（终端里交给它）', dot('off')));
  const mapBox = $('#fl-map'); if (!mapBox) return; // 只在派单页线路图的「总览」画面里有
  mapBox.innerHTML = `
    <div class="fl-col">
      ${node('', '<span class="fl-ic">✎</span>', '需求入口', S.features && !S.features.term ? '看板 · Claude · 定时' : '页面 · Claude（终端 / 工作台）· 定时')}
      ${node(wait ? 'wait' : '', '<span class="fl-ic">✓</span>', '验收交付', wait ? `${wait} 单等你批准` : '验收 · 风险检查 · 合并')}
    </div>
    <div class="fl-wire"></div>
    <div class="fl-col mid">${node('main' + (live ? ' busy' : ''), '<span class="fl-ic big">C</span>', 'Claude 主控', linked ? (live ? `调度中 · ${live} 单在跑` : '已接上 · 空闲') : '还没接上（点「接入 Claude」）')}</div>
    <div class="fl-wire"></div>
    <div class="fl-col ex">${ex}</div>`;
  if (typeof rtWires === 'function') rtWires(); // 总览里的连线按节点位置画
}
function flApplyToast(job) {
  if (job.status === 'applying') return toast('已批准，等节点合入', 'ok');
  if (job.status === 'applied') return toast('已合并到目录', 'ok');
  toast('没合进去：' + (job.error || job.status), 'err');
}
function nodeBadge(j) {
  return j?.node && j.node !== 'vps' ? '<span class="badge">' + esc(j.node + ' · ' + j.project) + '</span>' : '';
}
const accountNodeRisk = '执行者在低权限账户 vpsc-runner 里运行：碰不到你的用户目录和 G、D 盘，但能联网、能连本机端口。反重力例外，以你本人身份运行（它的命令沙箱在低权限账户下跑不起来）；外部来源的单本机一律不接。';
const loopNodeRisk = '这台电脑上的执行者没有沙箱，可以读写本人文件和联网。本机版只接你自己派的单。';
const windowsNodeRisk = '这台电脑上的执行者没有沙箱：能读写整台电脑的文件、能联网。只跑你自己（窗口、飞书）或主控 Claude 派的单；外部来源（GitHub Issues、云端信号）的单只会在 VPS 上跑。别在这台电脑放用不着的私钥和浏览器保存的密码。';
function nodeIssueText(id) {
  const fixes = { runtime: '凭据库需要 Node 22.12 或更高版本，请更新节点运行时。', git: '请安装 Git 并将它加入节点的 PATH。', 'git-preparing': '节点正在下载回环自带的 Git，下好会自动重新检测。', compiler: '请修复 .NET Framework 4.x 编译器并重新检测低权限助手。' };
  return fixes[id] || '请在节点设置里为 ' + id + ' 选择可运行的程序。';
}
function nodeIssues(issues) {
  return (issues || []).map(id => '<p class="notice warn">' + esc(nodeIssueText(id)) + '</p>').join('');
}
// 常离线：控制面按北京日记的在线时长，最近两个有效日都少在线 2 小时以上（remote/node-presence.js）
function flPresenceTip(n) {
  const h = ms => (ms / 3600e3).toFixed(1).replace(/\.0$/, '');
  const days = (n.presence?.days || []).map(d => d.day.slice(5) + ' 在线 ' + h(d.online) + ' / ' + h(d.observed) + ' 小时').join('\n');
  return '最近两个有效日都少在线 2 小时以上。等它的单子会排队到它上线再跑，24 小时内不报离线告警。' + (days ? '\n' + days : '');
}
const FL_WEIGHT = [['prefer', '优先'], ['normal', '正常'], ['less', '尽量少用'], ['manual', '仅手动']];
// 档位只影响「按标签派单」自动挑节点，而按标签只挑 Linux 沙箱节点：别的节点不给下拉，免得以为设了有用
function flWeightHtml(n) {
  if (n.name === 'vps' || n.platform !== 'linux' || n.sandboxed !== 'bwrap') return '';
  const cur = n.weight || 'normal';
  return `<label class="small fl-weight" title="按标签派单时怎么挑这台：优先档有空位就先用；尽量少用档只在别的都满时才用；仅手动档不会被自动挑中，指定它派单照常">按标签自动派单：<select data-fl-weight="${esc(n.name)}">${FL_WEIGHT.map(([v, t]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
}
document.addEventListener('change', async (e) => {
  const s = e.target.closest('[data-fl-weight]'); if (!s) return;
  const name = s.dataset.flWeight, weight = s.value, old = (FL.nodes.find(n => n.name === name) || {}).weight || 'normal';
  s.disabled = true;
  try { await vps('/flow/nodes', { method: 'POST', body: { action: 'node-weight', name, weight } }); toast(name + ' 已设为「' + (FL_WEIGHT.find(x => x[0] === weight) || [, weight])[1] + '」', 'ok'); await loadFlow(); }
  catch (err) { s.value = old; toast(friendlyErr(err), 'err'); }
  finally { s.disabled = false; }
});
// 3 秒轮询会重画派单区：内容没变就不重写，免得收起打开着的下拉框、「本仓库红线」折叠块；_flOut 防别处改过这个元素
// 下拉框正拿在手上（有焦点，展开时一定有焦点）时不整个重写：选项还是那几个就只改字和可选状态，节点不换；
// 选项本身变了就先记下，等选完（change）或焦点离开再换，换完把手上的选择留住
function flSetHtml(el, html, force) {
  if (el._flHtml === html && el.innerHTML === el._flOut) return false;
  if (!force && el.tagName === 'SELECT' && document.activeElement === el) {
    const t = document.createElement('select'); t.innerHTML = html;
    const a = [...el.options], b = [...t.options];
    if (a.length === b.length && a.every((o, i) => o.value === b[i].value)) {
      a.forEach((o, i) => {
        if (o.textContent !== b[i].textContent) o.textContent = b[i].textContent;
        if (o.disabled !== b[i].disabled) o.disabled = b[i].disabled;
      });
      el._flHtml = html; el._flOut = el.innerHTML; el._flPend = null;
      return false;
    }
    el._flPend = html;
    if (!el._flWait) {
      const go = () => {
        el.removeEventListener('change', go); el.removeEventListener('blur', go); el._flWait = null;
        const h = el._flPend, v = el.value; el._flPend = null;
        if (h != null && flSetHtml(el, h, true) && [...el.options].some(o => o.value === v && !o.disabled)) el.value = v;
      };
      el._flWait = go; el.addEventListener('change', go); el.addEventListener('blur', go);
    }
    return false;
  }
  el.innerHTML = html; el._flHtml = html; el._flOut = el.innerHTML; el._flPend = null;
  return true;
}
function renderNodes() {
  const select = $('#fl-target'), before = select.value;
  flSetHtml($('#fl-nodes'), FL.nodes.map(n => {
    const projects = n.projects.map(p => esc(p.label || p.id) + ' (' + esc(p.path) + ')').join('、');
    return `<p><span class="badge ${n.online ? 'ok' : 'off'}">● ${n.online ? '在线' : '离线'}</span>${n.oftenOffline ? ` <span class="badge off" title="${esc(flPresenceTip(n))}">常离线</span>` : ''}
      <b>${esc(n.name)}</b> · ${esc(n.platform)} ${esc(n.version)} ${n.codeVersion ? '· 代码 ' + esc(n.codeVersion.slice(0, 10)) : ''}${n.codeMismatch ? ' <strong class="badge bad">代码版本与控制面不同</strong>' : ''} · 心跳 ${flAgo(n.lastSeen) || '尚无'}
      · ${n.running} 运行 / ${n.queued} 排队 / 并发 ${n.concurrency} · ${n.requiresApproval ? '每单人批准' : '直接接单'}
      ${Object.entries(n.executorVersions || {}).map(([id,v]) => esc(id + ' ' + v)).join(' · ')}
      ${n.versionIssues?.length ? '<strong class="badge bad">请核对执行者版本：' + n.versionIssues.map(esc).join('、') + '</strong>' : ''}
      ${Math.abs(n.clockOffsetMs) > 30000 ? '<strong class="badge bad">节点时钟' + (n.clockOffsetMs > 0 ? '快' : '慢') + Math.round(Math.abs(n.clockOffsetMs) / 1000) + ' 秒，请校时</strong>' : ''}
      ${n.disk ? ' · 副本盘剩余 ' + (n.disk.free / 1024 ** 3).toFixed(1) + ' GiB' : ''}
      ${n.disk && n.disk.free < n.disk.minimum ? '<strong class="badge bad">空间低于阈值，暂停领新单</strong>' : ''}
      ${n.tags?.length ? ' · 标签 ' + n.tags.map(esc).join('、') : ''} ${flWeightHtml(n)}
      <br>${n.executors.map(e => esc(e.id)).join('、')} ${projects}
      ${n.name !== 'vps' && n.platform === 'win32' ? '<br>' + (n.sandboxed === 'account' ? '隔离：低权限账户<br>' + accountNodeRisk : typeof S !== 'undefined' && S.features && !S.features.vpsOps ? loopNodeRisk : windowsNodeRisk) : ''}
      ${n.name !== 'vps' && n.platform === 'linux' ? '<br>' + (n.sandboxed === 'bwrap' ? '隔离：每单一次性沙箱（断网，只经本单代理连公网）' : '没有沙箱：不接外部来源的单') : ''}
      ${n.canUpdate && n.online ? '<button class="btn sm" data-act="fl-node-update" data-name="' + esc(n.name) + '">更新执行机</button>' : ''}
      ${n.browserLogin && n.online ? '<button class="btn sm" data-act="fl-node-browser-login" data-name="' + esc(n.name) + '">执行者网页登录</button>' : ''}
      ${n.deviceLogin && n.online ? '<button class="btn sm" data-act="fl-node-login" data-name="' + esc(n.name) + '">Codex 设备码登录</button>' : ''}
      ${n.name === 'vps' || FL.linkInfo?.local || FL.st?.defaultNode === n.name && typeof S !== 'undefined' && S.st?.control === 'local' ? '' : '<button class="btn sm" data-act="fl-node-remove" data-name="' + esc(n.name) + '">移除</button>'}</p>${nodeIssues(n.issues)}`;
  }).join(''));
  const nodeOnly = FL.st?.localExec === false;
  const opts = FL.nodes.filter(n => n.name !== 'vps').flatMap(n =>
    n.projects.filter(p => !p.parent).map(p => [n.name + '/' + p.id, n.name + ' · ' + (p.label || p.id) + (n.codeMismatch ? '（代码版本不同）' : '')]));
  const lost = before && !opts.some(([v]) => v === before);
  const html = (nodeOnly ? '' : '<option value="">VPS</option>') + opts.map(([v, t]) => '<option value="' + esc(v) + '">' + esc(t) + '</option>').join('')
    + (lost ? '<option disabled value="' + esc(before) + '">' + esc(before) + '（不可用）</option>' : '');
  if (flSetHtml(select, html) && (before || !nodeOnly)) select.value = before;
  renderTargetTags();
  $('#fl-target-label').hidden = !nodeOnly && FL.nodes.length < 2 && !before;
  $('#fl-cwd').closest('label').hidden = Boolean(select.value);
  $('#fl-subdir-label').hidden = !select.value;
}
function renderTargetTags(reset = false) {
  const el = $('#fl-tag');
  if (!el) return;
  const tags = selectedNode()?.tags || [], previous = el.value;
  const want = !reset && tags.includes(previous) ? previous : '';
  if (flSetHtml(el, '<option value="">仅所选节点</option>' + tags.map(t => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('')) || el.value !== want) el.value = want;
  $('#fl-tag-label').hidden = !tags.length;
}
function selectedNode() {
  const [name] = ($('#fl-target')?.value || '').split('/');
  return FL.nodes?.find(n => n.name === name);
}
// 执行者下拉：派给执行者一组，顺序 Codex、反重力、DeepSeek、GLM、Kimi、Claude
// 按量三家都是 OpenCode + 这家的模型，下拉值写成 opencode:<provider>；读值一律走 flExecOf / flProvOf
// vpsc：回环 AI 账号页「已有 API Key？直接填」存的 Key（local/payg-keys.js），模型是 vpsc/<家>/<模型>，派单时本机节点转发
const FL_PAYG = [['deepseek', 'DeepSeek'], ['zhipuai', 'GLM'], ['moonshotai-cn', 'Kimi'], ['vpsc', '自带 Key']];
// 回环本机：把节点上存的自带 Key 拼成一家「按量」，跟 OpenCode 的三家同一套下拉逻辑（VPS 控制台没有本机节点，不拼）
async function flOwnKeys() {
  if (typeof LPP === 'undefined' || typeof nodeApi !== 'function') return null;
  try {
    const v = await nodeApi({ action: 'payg-keys' });
    const models = Array.isArray(v?.models) ? v.models : [];
    return models.length ? { provider: 'vpsc', loggedIn: true, defaultModel: models[0], models, names: v.names || {} } : null;
  } catch { return null; }
}
const FL_EXEC_ORDER = ['codex', 'agy', 'opencode', 'claude'];
const flExecOf = (v = $('#fl-exec').value) => String(v || '').split(':')[0];
const flProvOf = (v = $('#fl-exec').value) => String(v || '').split(':')[1] || '';
const flPaygOn = () => Boolean(typeof S !== 'undefined' && S.features?.loopProviders && S.features?.accounts);
// 派单记录 / 模板里存的是 executor + model：OpenCode 的单按模型前缀认回是哪一家
function flExecValue(executor, model) {
  if (executor !== 'opencode' || !flPaygOn()) return executor;
  const p = String(model || '').split('/')[0];
  return FL_PAYG.some(([id]) => id === p) ? 'opencode:' + p : 'opencode';
}
function flExecHtml(items) {
  const rank = (id) => { const i = FL_EXEC_ORDER.indexOf(id); return i < 0 ? FL_EXEC_ORDER.length - 1 : i; };
  let html = '';
  const paygPending = flPaygOn() && !FL.payg && !FL.paygError && items.some((e) => e.id === 'opencode' && e.ok);
  for (const e of items.slice().sort((a, b) => rank(a.id) - rank(b.id))) {
    if (e.id === 'opencode' && flPaygOn()) {
      for (const [p, n] of FL_PAYG) {
        const own = p === 'vpsc';
        if (own && typeof LPP === 'undefined') continue;
        const r = FL.payg?.providers?.find((x) => x.provider === p);
        const ok = e.ok && r?.loggedIn && r.models?.some((id) => id.startsWith(p + '/'));
        const note = !e.ok ? e.note : ok ? '' : FL.paygError ? '（没读到账号，请重试）' : !FL.payg ? '（正在检测）' : r?.loggedIn ? '（没有可用模型）' : own ? '（到 AI 账号填 Key）' : '（请到 AI 账号登录）';
        html += `<option value="opencode:${p}"${ok ? '' : ' disabled'}>${own ? '按量 API（自带 Key）' : n + ' · 按量'}${esc(note)}</option>`;
      }
      continue;
    }
    html += `<option value="${esc(e.id)}"${e.ok ? '' : ' disabled'}>${esc(e.name)}${e.note || ''}</option>`;
  }
  const waitOpt = paygPending ? '<option value="" disabled>正在检测按量账号…</option>' : '';
  return waitOpt + '<optgroup label="派给执行者">' + html + '</optgroup>';
}
function flSetPayg(result) {
  FL.paygSeq = (FL.paygSeq || 0) + 1;
  FL.paygAt = Date.now();
  FL.payg = Array.isArray(result?.providers) ? result : null;
  FL.paygError = !FL.payg;
  if (!FL.st) return;
  if (flExecOf(FL.mdlFor) === 'opencode') FL.mdlFor = '';
  renderFlowExec();
  if (typeof LPT !== 'undefined') LPT.syncProjects?.(true);
}
function flLoadPayg(force = false) {
  if (!flPaygOn()) return;
  if (FL.paygBusy && !force) return FL.paygBusy;
  if (!force && Date.now() - (FL.paygAt || 0) < (FL.paygError ? 10000 : 60000)) return;
  const seq = FL.paygSeq = (FL.paygSeq || 0) + 1;
  const pending = Promise.all([vps('/ai/accounts?tool=opencode', { timeout: 15000 }).catch(() => null), flOwnKeys()])
    .then(([r, own]) => {
      if (seq !== FL.paygSeq) return;
      // 只有自带 Key 也算读到了：没装 OpenCode 时 VPS 那边可能读不到三家
      if (own) r = { ...(r || {}), providers: [...(Array.isArray(r?.providers) ? r.providers.filter((x) => x.provider !== 'vpsc') : []), own] };
      flSetPayg(r);
    })
    .finally(() => { if (pending === FL.paygBusy) FL.paygBusy = null; });
  FL.paygBusy = pending;
  return pending;
}
function flSetExec(sel, cur) {
  if (flPaygOn() && flExecOf(cur) === 'opencode' && ![...sel.options].some((o) => o.value === cur && !o.disabled)) {
    // 旧版只记下 OpenCode，不知道是哪家就不要代选一个付费账号。
    sel.value = '';
    return;
  }
  if ([...sel.options].some((o) => o.value === cur && !o.disabled)) sel.value = cur;
  else if (sel.selectedOptions[0]?.disabled) sel.value = [...sel.options].find((o) => !o.disabled)?.value || '';
}
function flLockTarget() {
  if (FL.mode !== 'write' || $('#fl-tag')?.value || $('#fl-target')?.selectedOptions?.[0]?.disabled) return;
  const [node, project] = ($('#fl-target')?.value || '').split('/');
  return node ? { node, project } : { cwd: $('#fl-cwd').value.trim() };
}
function flLocks(refresh = false) {
  globalThis.flowMemory?.showLocks($('#fl-locks'), flLockTarget(), refresh);
}
function renderFlowExec() {
  flLocks();
  const sel = $('#fl-exec'); const cur = sel.value || store.get('flExec', 'codex');
  const remote = selectedNode();
  flLoadPayg();
  if (remote) {
    if (flSetHtml(sel, flExecHtml(remote.executors.map(e => ({ id: e.id, name: ({ codex: 'Codex', claude: 'Claude', agy: '反重力', opencode: 'OpenCode' })[e.id] || e.id, ok: true })))) || sel.value !== cur) flSetExec(sel, cur);
    if (FL.mdlFor !== sel.value || remote.name !== FL.modelNode) flModels(sel.value);
    const project = remote.projects.find(p => p.id === $('#fl-target').value.split('/')[1]);
    const box = $('#fl-vsug');
    flSetHtml(box, flRuleFile(project)); box.hidden = !box.innerHTML;
    return;
  }
  if (flSetHtml(sel, flExecHtml(FL.st.executors.map((e) => ({ id: e.id, name: e.name, ok: e.installed, note: e.installed ? (e.loggedIn || e.id === 'opencode' && flPaygOn() ? '' : '（可能没登录）') : '（没装）' })))) || sel.value !== cur) flSetExec(sel, cur);
  if (FL.mdlFor !== sel.value || FL.modelNode) flModels(sel.value);
  const cwd = $('#fl-cwd').value.trim();
  if (!$('#fl-verify').value && FL.st.verify[cwd]) $('#fl-verify').value = FL.st.verify[cwd];
  flVSug();
}
// 验收命令推荐：按目录里的 CLAUDE.md / package.json / Makefile 等推荐，点一下填进去并记住（下次这个目录自动带上）
function flRuleFile(p) {
  if (p?.redlinesError) return '<p class="notice warn">' + esc(p.redlinesError) + '</p>';
  if (!p?.redlines) return '';
  return '<details><summary>本仓库红线 · ' + esc(p.redlines.sha256.slice(0, 8)) + '</summary><pre class="fl-pre">' + esc(p.redlines.text) + '</pre></details>';
}
// 写单没验收命令时派单前问一次：选推荐命令（一键填上），或明说不验收；返回 null = 回去改，'' = 不验收照派
// what：从线路 / 模板派时传「这条线路」「这个模板」——选的命令只用这一次，不记到目录
async function flAskVerify(cwd, onNode, what) {
  // 回环由服务端找项目的常用检查，找不到时会在任务上说明。
  if (typeof S !== 'undefined' && S.st?.edition === 'loop') return '';
  let list = [];
  if (cwd) try { list = (await vps('/flow/verify-suggest?dir=' + encodeURIComponent(cwd))).list || []; } catch { /* 拿不到推荐就只问要不要照派 */ }
  const keep = what ? '建议选一个推荐命令，这次派的写单都用它' + (what === '这个模板' ? '（想以后都带上，在表单里填好后重新存一下模板）。' : '。') : '建议选一个推荐命令，会顺便记到这个目录，下次自动带上。';
  const v = await ask(what ? what + '里有改文件的单没设验收命令' : '这张写单没有验收命令', {
    text: '改完不会自动跑检查，做错了只能靠你自己看出来。' + (list.length ? keep : onNode ? '执行机上的项目不会自动推荐命令；可以回去自己填一个。' : '这个目录没找到可推荐的命令；可以回去自己填一个。'),
    fields: list.length ? [{ name: 'cmd', label: '验收命令', value: list[0].cmd, options: [...list.map((x) => [x.cmd, x.cmd + '（' + x.why + '）']), ['', '不验收，照样派']] }] : [],
    ok: list.length ? '派单' : '不验收，照样派', cancel: '回去改' });
  if (!v) return null;
  return v.cmd || '';
}
let flVSugT = null;
function flVSug() {
  clearTimeout(flVSugT);
  flVSugT = setTimeout(async () => {
    const box = $('#fl-vsug'); if (!box) return;
    const cwd = $('#fl-cwd').value.trim();
    if (selectedNode()) return;
    if (!cwd) { box.hidden = true; return; }
    if ($('#fl-cwd').offsetParent === null) return; // 派单区没显示（在 Code 页 / 别的视图）就不问，回到派单区时轮询会再走到这里
    // 推荐只看目录：同一个目录 1 分钟内不再问（3 秒轮询每次都会走到这里），问失败（如目录不存在）也记 1 分钟；换目录、点「刷新」再问
    let r = FL.vsug && FL.vsug.cwd === cwd && Date.now() - FL.vsug.at < 60e3 ? FL.vsug.r : undefined;
    if (r === undefined) {
      try { r = await vps('/flow/verify-suggest?dir=' + encodeURIComponent(cwd)); } catch { r = null; }
      FL.vsug = { cwd, r, at: Date.now() };
    }
    if (!r) { box.hidden = true; return; }
    if (selectedNode() || $('#fl-cwd').value.trim() !== cwd) return; // 等结果时目录又改了
    const cur = $('#fl-verify').value.trim();
    const list = FL.mode === 'write' ? (r.list || []).filter((x) => x.cmd !== cur) : [];
    // 验收先行：写单没填验收命令就醒目提醒（派单时还会再问一次）
    const warn = FL.mode === 'write' && !cur ? S.st?.edition === 'loop'
      ? '<p class="muted">留空会自动找项目里常用的检查。没找到时，任务上会提示你自己核对改动。</p>'
      : `<p class="notice warn fl-noverify">没填验收命令：改完不会自动检查，做错了只能靠你自己看。${list.length ? '点下面推荐的命令填进去。' : '这个目录没找到可推荐的命令，自己写一个（比如 <code>npm test</code>）。'}</p>` : '';
    if (!list.length) { flSetHtml(box, warn + flRuleFile(r)); box.hidden = !box.innerHTML; return; }
    flSetHtml(box, warn + `<span class="muted">${cur ? '也可以用' : '推荐'}：</span>` + list.map((x) => `<button type="button" class="chip" data-act="fl-vsug" data-dir="${esc(r.dir)}" data-cmd="${esc(x.cmd)}" title="${esc(x.why)}"><code>${esc(x.cmd)}</code></button>`).join(' ')
      + (cur ? '' : '<span class="muted"> · 点一下填进去并记住</span>') + flRuleFile(r));
    box.hidden = false;
  }, 250);
}
// 模型下拉框：执行者自己报的模型；推理强度跟着选中的模型变
async function flAccounts(x) {
  const request = FL.accountSeq = (FL.accountSeq || 0) + 1;
  const l = $('#fl-acc-l');
  const node = selectedNode(), localProfile = node?.selectAccount;
  // Windows 节点按本机登记的槽位分号，回环也可以从本机账号服务读取。
  l.hidden = x !== 'codex' && !(localProfile && (x === 'claude' || x === 'agy')) || S.features && !S.features.accounts;
  if (l.hidden) return;
  const pick = !S.features || S.features.acctPick && S.features.quotaProbe;
  const accName = { claude: 'Claude', codex: 'Codex', agy: '反重力' }[x] + ' 账号';
  $('#fl-acc-name').textContent = accName;
  l.title = pick ? '自动根据窗口重置时间、周余量和单子大小挑号' : '选择本单使用的登录账号';
  const sel = $('#fl-acc'), want = sel.dataset.want ?? store.get('flAcc', 'auto');
  const option = pick ? '自动挑账号' : '默认账号';
  sel.innerHTML = '<option value="auto">' + option + '</option>';
  try {
    const rows = node?.executors?.find(e => e.id === x)?.accounts;
    const L = rows ? { accounts: rows.map(a => ({ ...a, loggedIn: true })), fileProfiles: node.platform === 'win32' } : await vps(x === 'claude' ? '/accounts' : '/ai/accounts?tool=' + x);
    if (request !== FL.accountSeq || $('#fl-acc-name').textContent !== accName || selectedNode()?.name !== node?.name) return;
    if (x === 'agy' && !L.fileProfiles) { l.hidden = true; return; }
    sel.innerHTML = '<option value="auto">' + option + '</option>'
      + L.accounts.filter((a) => a.loggedIn).map((a) => `<option value="${esc(a.slot)}">${esc(a.slot)}${a.plan ? ' · ' + esc(a.plan) : ''}</option>`).join('');
  } catch { if (request !== FL.accountSeq || selectedNode()?.name !== node?.name) return; }
  sel.value = [...sel.options].some((o) => o.value === want) ? want : 'auto';
  delete sel.dataset.want;
}
// 节点报到时每个模型带 modelCaps（轻重档、能选的推理强度，node-proto 校验过）：一并带上，节点单也能挑强度，回环主页的模型菜单靠它写说明
function flNodeModels(node, x) {
  const e = (node.executors || []).find((y) => y.id === x) || {}, caps = e.modelCaps || {};
  return (e.models || []).map((id) => {
    const c = caps[id] || {};
    return { id, name: id, desc: '', tier: c.tier || '', old: Boolean(c.old), free: Boolean(c.free), efforts: Array.isArray(c.efforts) ? c.efforts : [] };
  });
}
// Claude 的命令行不报模型清单（节点、VPS 都给空）：派单也列和主控对话、Code 页同一份 FC_MODELS，三处一致（12-15 起；之前派单只有「自动」）。
// 工作流跑 Claude 不传 --effort（local/node-executor.js argsFor），所以这里不给思考强度，免得选了不生效。
function flFallbackModels(x, list) {
  if (x !== 'claude' || (list && list.length)) return list || [];
  return FC_MODELS.filter(([id]) => id).map(([id, name]) => ({ id, name: String(name).replace(/（.*$/, ''), desc: (String(name).match(/（(.*)）/) || [])[1] || '', efforts: [] }));
}
async function flModels(v) {
  const x = flExecOf(v), prov = flProvOf(v);
  const request = FL.modelSeq = (FL.modelSeq || 0) + 1;
  const remote = selectedNode(); FL.modelNode = remote?.name;
  if (remote && !remote.selectAccount) { $('#fl-acc-l').hidden = true; FL.accountSeq = (FL.accountSeq || 0) + 1; }
  const accounts = !remote || remote.selectAccount ? flAccounts(x) : null;
  FL.mdlFor = v; FL.mdl = []; FL.mdlLoading = true;
  const ms = $('#fl-model'), es = $('#fl-effort');
  ms.innerHTML = '<option value="">自动（读取中…）</option>';
  let list = !v ? [] : remote ? flNodeModels(remote, x) : await modelList(x);
  if (request !== FL.modelSeq || FL.mdlFor !== v || FL.modelNode !== remote?.name) return;
  if (!prov) list = flFallbackModels(x, list);
  // 按量的一家：只列这家的模型（预设的排前面，第一个是默认；其余按新到旧排在后面，旧的收进「更多模型」），不给「自动」——自动会挑到别家
  const pre = prov && (FL.payg?.providers || []).find((p) => p.provider === prov);
  if (prov) {
    const models = (pre?.models || []).filter((id) => id.startsWith(prov + '/'));
    const own = list.filter((m) => m.id.startsWith(prov + '/') && !models.includes(m.id))
      .sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }));
    list = [...models.map((id) => list.find((m) => m.id === id) || { id, name: pre?.names?.[id] || id, efforts: [] }), ...own];
  }
  FL.mdl = list; FL.mdlLoading = false;
  const [m0] = store.get('flMdl.' + v, ['', '']);
  ms.innerHTML = (pre ? '' : '<option value="">自动（按难度挑）</option>') + list.map((m, i) => `<option value="${esc(m.id)}" title="${esc(m.desc)}">${esc(m.name)}${pre && i === 0 ? ' · 默认' : m.desc ? ' · ' + esc(mdesc(m.desc, 30)) : ''}</option>`).join('');
  if (!list.length) ms.innerHTML = prov ? '<option disabled value="">请重新选择按量服务和模型</option>' : '<option value="">自动（没取到列表，用这家的默认）</option>';
  ms.value = list.some((m) => m.id === m0) ? m0 : pre && list.length ? list[0].id : '';
  flEfforts();
  flPickPreview();
  await accounts;
}
function flEfforts() {
  const x = FL.mdlFor, es = $('#fl-effort'), m = (FL.mdl || []).find((y) => y.id === $('#fl-model').value);
  const order = Object.keys(EFFORT_NAME); // 节点报的强度顺序不定（反重力是 high/xhigh/medium/low），按从低到高排
  const effs = (m ? m.efforts : [...new Set((FL.mdl || []).flatMap((y) => y.efforts))]).slice().sort((a, b) => order.indexOf(a) - order.indexOf(b));
  es.innerHTML = '<option value="">自动（按档位配）</option>' + effs.map((e) => `<option value="${e}">${EFFORT_NAME[e] || e}（${e}）</option>`).join('');
  es.disabled = !effs.length;
  const [, e0] = store.get('flMdl.' + x, ['', '']);
  es.value = effs.includes(e0) ? e0 : '';
}
function flSetMode(v) {
  FL.mode = v; store.set('flMode', v);
  flLocks();
  $$('#fl-mode button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  $('#fl-verify').closest('label').hidden = v !== 'write';
  flVSug();
  $('#fl-appr').closest('label').hidden = v !== 'write';
  if (typeof rtRenderChain === 'function') rtRenderChain(); // 线路第一环显示的「可改文件 / 只读」跟着变
  flPickPreview();
}
// 派单框底下一行：派出去之前先看自动会用哪个模型、同类单大概花多少（只读预览，不调分档小模型）
let flPvT = null, flPvN = 0;
function flPickPreview() {
  clearTimeout(flPvT);
  const n = ++flPvN; // 一改表单就作废在途的旧结果
  const box = $('#fl-pickpv'); if (!box) return;
  box.title = ''; box.classList.remove('jv-err');
  if (selectedNode()) { box.hidden = true; return; }
  const name = (m) => ((FL.mdl || []).find((x) => x.id === m) || {}).name || m;
  const model = $('#fl-model').value;
  if (model) { box.textContent = jvPickLine({ auto: false, model }, name); box.hidden = false; return; }
  const body = () => ({ executor: flExecOf(), effort: $('#fl-effort').value, cwd: $('#fl-cwd').value.trim(), prompt: $('#fl-prompt').value, mode: FL.mode, ...($('#fl-long') && $('#fl-long').checked && { long: true }) });
  if (!body().executor || !body().prompt.trim()) { box.hidden = true; return; } // 还没写任务就不估
  flPvT = setTimeout(async () => {
    let r;
    try { r = await vps('/flow/pick-preview', { method: 'POST', body: body() }); }
    catch (e) {
      if (n !== flPvN) return;
      box.textContent = '预览不了：' + ((e && e.message) || '连不上'); box.classList.add('jv-err'); box.hidden = false; return;
    }
    if (n !== flPvN) return; // 等结果时表单又改了
    box.textContent = jvPickLine(r, name); box.title = r.why || ''; box.hidden = !box.textContent;
  }, 600);
}
document.addEventListener('input', (e) => { if (['fl-prompt', 'fl-cwd'].includes(e.target.id)) flPickPreview(); });
document.addEventListener('change', (e) => { if (['fl-exec', 'fl-model', 'fl-effort', 'fl-target', 'fl-long'].includes(e.target.id)) flPickPreview(); });

function renderFlowJobs() {
  const box = $('#fl-jobs'); let jobs = typeof bdJobRows === 'function' ? bdJobRows(FL.st.jobs) : FL.st.jobs;
  // 列表只有最近 50 单：从规则证据、团队、浮窗点开的更早的单，拿到详情后放在最上面一行，详情才有地方展开
  // （回环用自己的任务页打开单子，FL.open 跟着任务页走，这里不动）
  const od = FL.open && !document.documentElement?.hasAttribute('data-loop') && FL.detail[FL.open];
  if (od?.id === FL.open && !jobs.some((j) => j.id === od.id)) jobs = [od, ...jobs];
  if (!jobs.length) { box.innerHTML = S.features && !S.features.term ? '<p class="muted">还没有派过单。可以从看板指派任务，或在派单页填写说明。</p>' : '<p class="muted">还没有派过单。上面填好任务点「派单」，或者在终端 / 工作台里跟 Claude 说「让 Codex 去做 xx」。</p>'; return; }
  const name = Object.fromEntries(FL.st.executors.map((e) => [e.id, e.name]));
  // 展开着的那张单子沿用原来的详情节点：每 3 秒刷新列表时不重建它，滚动位置和展开的折叠块才不会被重置
  const old = FL.open && $('#fl-d-' + FL.open), keep = old && box.contains(old) ? old : null;
  const html = jobs.map((j) => {
    const [label, cls] = j.reverted ? ['已撤销', 'off'] : FL_ST[j.status] || [j.status, ''];
    const open = FL.open === j.id;
    return `<div class="fl-job ${open ? 'open' : ''}" data-id="${j.id}">
      <div class="fl-jh" data-act="fl-open" data-id="${j.id}" role="button" tabindex="0" aria-expanded="${open}">
        <span class="badge ${cls}">${label}</span>
        <b class="fl-t">${esc(j.title)}</b>${nodeBadge(j)}
        <span class="badge" title="${esc(j.pick && j.pick.why ? (j.pick.auto ? '自动选：' : '') + j.pick.why : '')}">${esc(name[j.executor] || j.executor)}${j.model ? ' · ' + esc(j.model.split('/').pop()) + (j.effort ? '/' + esc(j.effort) : '') : ''}${j.pick && j.pick.auto ? ' · 自动' : ''}</span>
        <span class="badge">${j.mode === 'write' ? '可改文件' : '只读'}</span>
        ${j.issueRepo ? '<span class="badge pro">闲时自动派</span>' : /反重力/.test(j.via || '') ? '<span class="badge pro">反重力派</span>' : j.from === 'claude' ? '<span class="badge pro">Claude 派</span>' : j.from === 'schedule' ? '<span class="badge pro">定时</span>' : ''}
        <span class="small muted fl-meta">${esc(j.cwd.replace(/^\/home\/[^/]+/, '~'))} · ${flAgo(j.createdAt)}${j.startedAt ? ' · ' + flDur(j) : ''}${j.files ? ` · ${j.files} 个文件` : ''}${j.verifyOk === true ? ' · 验收通过' : j.verifyOk === false ? ' · 验收没过' : ''}${j.round > 1 ? ` · 打回 ${j.round - 1} 轮` : ''}${j.account && j.account !== 'auto' ? ` · 账号 ${esc(j.account)}` : ''}</span>
      </div>
      ${FL_LIVE.has(j.status) && j.progress ? `<div class="fl-why small muted">▸ ${esc(j.progress)}</div>` : ''}
      ${j.status === 'awaiting' ? `<div class="fl-why">${j.risk.length ? '⚠ ' + j.risk.map(flRisk).join('；') : '改动已暂存，等待流程审查或确认'}</div>` : ''}
      ${j.held ? `<div class="fl-why">⏸ Codex 额度快用完，这单（重档改文件）先排队等刷新 <button class="btn sm" data-act="fl-do" data-a="urgent" data-id="${j.id}">现在就跑</button></div>` : ''}
      ${j.offPeakAt ? `<div class="fl-why">⏸ 闲时单避开高峰价，已排到 ${esc(flOffPeak(j.offPeakAt))}（低谷价）再跑 <button class="btn sm" data-act="fl-do" data-a="urgent" data-id="${j.id}">现在就跑</button></div>` : ''}
      ${open ? `<div class="fl-detail" id="fl-d-${j.id}">${keep ? '' : flDetailHtml(j.id)}</div>` : ''}
    </div>`;
  }).join('');
  if (keep && html === FL.listHtml && box.contains(keep)) return; // 列表没变：整块不动
  const snap = keep && flSnap(keep);
  box.innerHTML = html; FL.listHtml = keep ? html : '';
  const slot = keep && $('#fl-d-' + FL.open);
  if (slot) { slot.replaceWith(keep); flRestore(keep, snap); }
}
// 单子标题行和改动文件标签是 div / span：Tab 能停上去，回车 / 空格当点击；标题行展开收起会重画列表，焦点放回同一行
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.isComposing || !e.target.matches?.('.fl-jh[role="button"], .fl-files .tag[role="button"]')) return;
  e.preventDefault();
  const { act, id } = e.target.dataset;
  e.target.click();
  if (act === 'fl-open' && !e.target.isConnected) $(`#fl-jobs .fl-jh[data-id="${CSS.escape(id)}"]`)?.focus();
});
// 重画详情前后记住 / 恢复：各个输出框的滚动位置、你亲手点开 / 收起过的折叠块（有 data-k 的按名字对，其余按顺序；
// 没点过的按新内容的默认来，比如跑完自动展开回复）、输入框焦点和光标、选中的文字
document.addEventListener('click', (e) => { const s = e.target.closest?.('.fl-detail summary'); if (s) s.parentElement.dataset.user = '1'; }, true);
function flSnap(el) {
  const a = document.activeElement, sel = typeof getSelection === 'function' ? getSelection() : null, r = sel?.rangeCount ? sel.getRangeAt(0) : null;
  return { pre: [...el.querySelectorAll('pre')].map((p) => [p.className, p.scrollTop, p.scrollLeft]),
    open: Object.fromEntries([...el.querySelectorAll('details')].map((x, i) => [x.dataset.k || 'i' + i, x]).filter(([, x]) => x.dataset.user).map(([k, x]) => [k, x.open])),
    focus: a && a !== el && el.contains(a) ? [a, a.selectionStart, a.selectionEnd] : null,
    range: r && !r.collapsed && el.contains(r.commonAncestorContainer) ? [r.startContainer, r.startOffset, r.endContainer, r.endOffset] : null };
}
function flRestore(el, s) {
  if (!s) return;
  el.querySelectorAll('details').forEach((x, i) => { const k = x.dataset.k || 'i' + i; if (k in s.open) { x.open = s.open[k]; x.dataset.user = '1'; } });
  const pres = [...el.querySelectorAll('pre')];
  s.pre.forEach(([c, t, l], i) => { const p = pres[i]; if (p && p.className === c) { p.scrollTop = t; p.scrollLeft = l; } });
  // 节点还是原来那个（列表刷新时整块挪回来）才恢复得了；详情内容重画了就没有了
  if (s.focus && el.contains(s.focus[0])) {
    const [a, st, en] = s.focus; a.focus({ preventScroll: true });
    try { if (st != null) a.setSelectionRange(st, en); } catch { /* 不是文本框 */ }
  } else if (s.range && el.contains(s.range[0]) && el.contains(s.range[2])) {
    try { getSelection().setBaseAndExtent(...s.range); } catch { /* 偏移量对不上就算了 */ }
  }
}
// 只在内容真的变了时重画详情（没跑单时每 3 秒拉一次，内容一样就不碰）
FL.detailHtml = {};
function flPaint(id) {
  const el = $('#fl-d-' + id); if (!el) return;
  const html = flDetailHtml(id);
  if (el.dataset.painted && FL.detailHtml[id] === html) return;
  const snap = flSnap(el);
  // 提交信息框在详情里：整块重画会把改了一半的字换回默认值、丢掉光标，记下来重画后放回去
  const cm = el.querySelector('#fl-cm-' + id);
  const cmWas = cm && { v: cm.value !== cm.defaultValue ? cm.value : null, f: document.activeElement === cm, s: cm.selectionStart, e: cm.selectionEnd };
  el.innerHTML = html; FL.detailHtml[id] = html; el.dataset.painted = '1';
  flRestore(el, snap);
  const cmNow = cmWas && el.querySelector('#fl-cm-' + id);
  if (cmNow) {
    if (cmWas.v !== null) cmNow.value = cmWas.v;
    if (cmWas.f) { cmNow.focus({ preventScroll: true }); try { cmNow.setSelectionRange(cmWas.s, cmWas.e); } catch { /* 不是文本框 */ } }
  }
}
async function loadFlowJob(id) {
  if (!id) return;
  const seq = (FL.jobSeq.get(id) || 0) + 1;
  FL.jobSeq.set(id, seq); FL.jobBusy.add(id);
  try {
    // 只有窗口在前台才算看过。详情和开跑确认都可能在换单后才返回。
    let d = await vps('/flow/job?id=' + encodeURIComponent(id) + (document.hasFocus() ? '&seen=1' : ''), { timeout: 15000 });
    if (FL.jobSeq.get(id) !== seq) return;
    if (d?.id !== id || !d.status || (d.patch != null && typeof d.patch !== 'string') ||
        (d.fileList != null && (!Array.isArray(d.fileList) || d.fileList.some(f => !f || typeof f.path !== 'string' || !f.path.trim())))) throw Error('单号不符或内容不完整，请重新读取。');
    if (d.start) d = await nodeJobDetail(d);
    if (window.LPMedia && FL.jobSeq.get(id) === seq) d = await window.LPMedia.detail(d, FL.detail[id]);
    if (FL.jobSeq.get(id) !== seq) return;
    FL.detail[id] = d;
  } catch (e) {
    if (FL.jobSeq.get(id) !== seq) return;
    // 这单在手机 / 别的窗口被删了：回环离开这页（和本窗口删除同一条路），不留在永远读不到的报错页上
    if ((e.status === 404 || /没有这个任务/.test(String(e.message || ''))) && typeof LPT !== 'undefined' && LPT.deleted) {
      delete FL.detail[id]; FL.jobBusy.delete(id); LPT.deleted(id); return;
    }
    // 旧内容留给用户查看，不能拿上一份的确认按钮操作。
    const error = friendlyErr(e), before = FL.detail[id];
    FL.detail[id] = before?.id === id ? { ...before, loadError: error } : { error, loadError: error };
  } finally { if (FL.jobSeq.get(id) === seq) FL.jobBusy.delete(id); }
  if (FL.open === id && FL.st && !$('#fl-d-' + id) && !document.documentElement?.hasAttribute('data-loop')) renderFlowJobs(); // 不在最近 50 单里的，详情到了才有那一行
  flPaint(id);
  return FL.detail[id];
}
// 打开某一单的统一入口（12-16 D2）：回环里一律进对话式任务页（LPT.open，不在最近 50 单里的老单也能开，详情单独拉）；
// VPS 版还是跳到「进展」展开那一行。悬浮窗、队伍、规则、看板、流程、Ctrl+K 都走这里
const flInLoop = () => Boolean(document.documentElement?.hasAttribute('data-loop') && typeof LPT === 'object' && LPT && typeof LPT.open === 'function');
function flOpenJob(id) {
  if (!id) return;
  if (flInLoop()) {
    // 在 Code 模式里点到的：先切回 Flow，直接落到这一单（不先回上次停的地方）
    if (document.documentElement.dataset.app === 'code' && typeof lpSetApp === 'function') return lpSetApp('flow', { job: id });
    return LPT.open(id);
  }
  go('flow'); FL.open = id; agView('jobs');
  setTimeout(() => { renderFlowJobs(); loadFlowJob(id); const el = $(`.fl-job[data-id="${id}"]`); if (el) el.scrollIntoView({ block: 'center' }); }, 300);
}
// 逐行批注：存在浏览器里（flNotes.<任务>），点「带着批注返工」时一起发给执行者
FL.notes = {};
const flNotes = (id) => FL.notes[id] || (FL.notes[id] = store.get('flNotes.' + id, []));
const flNotesSave = (id) => { const L = flNotes(id); if (L.length) store.set('flNotes.' + id, L); else localStorage.removeItem('vpsc.flNotes.' + id); };
// 补丁头里的路径还原成原样：git 默认把中文等非 ASCII 字符写成 "a/\344\270\255.md"（带引号、八进制字节），
// 带空格的路径行尾还会多一个制表符
function flGitPath(s) {
  s = String(s || '').replace(/\t$/, '');
  if (!/^".*"$/.test(s)) return s;
  const bytes = [];
  const ESC = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  for (let i = 1; i < s.length - 1; i++) {
    const ch = s[i];
    if (ch !== '\\') { bytes.push(...new TextEncoder().encode(ch)); continue; }
    const oct = s.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; }
    else { const e = s[++i]; bytes.push(ESC[e] ?? e.charCodeAt(0)); }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
// ---- 改动区（第 5 批 C1 / C2）：拆行、高亮、并排配对在 jobview.js；这里只拼页面 ----
// 看法（统一 / 并排、自动换行）记在本机；「已看」按单号记 { 路径: 那段差异的指纹 }，差异变了勾自动失效
const flDiffPref = () => ({ split: store.get('flDiffMode', '') === 'split', wrap: store.get('flDiffWrap', '') });
FL.seen = {};
const flSeen = (job) => FL.seen[job] || (FL.seen[job] = store.get('flSeen.' + job, {}));
const flParseCache = new Map();
function flParse(patch) {
  let p = flParseCache.get(patch);
  if (!p) {
    p = jvDiffRows(patch, flGitPath);
    flParseCache.set(patch, p);
    if (flParseCache.size > 6) flParseCache.delete(flParseCache.keys().next().value);
  }
  return p;
}
const flSeenSet = (job, P) => { const m = job ? flSeen(job) : {}; return new Set(P.files.filter((f) => f.file && m[f.file] === f.hash).map((f) => f.file)); };
// 批注写的时候记下补丁指纹；详情刷新后指纹变了（或后端说对不上）就是旧批注，要重新选行
const flIsStale = (n, d) => Boolean(n.stale || (n.sha && d && d.sha256 && n.sha !== d.sha256));
// 新批注（有 i2）代码已去掉 +/- 前缀；12-07 之前存的旧批注照旧格式发
const flNotePayload = (n) => n.i2 != null
  ? { file: n.file, line: n.line, end: n.end, code: n.code, text: n.text, ...(n.sha && { sha256: n.sha }) }
  : { file: n.file, line: n.line, code: (n.del ? '（删掉的行）' : '') + n.code.slice(1), text: n.text };
// 批注点的是第几行：按住 Shift 点第二行时连到上一次点的那行（ACTS 只拿到按钮，Shift 在捕获阶段先记下）
try { document.addEventListener('click', (e) => { FL.shift = e.shiftKey; }, true); } catch { /* 测试环境没有 document */ }
function flDiffHtml(patch, id, opt = {}) {
  const job = opt.job || id, d = FL.detail[job] || {};
  const P = flParse(patch), split = opt.split ?? flDiffPref().split;
  const notes = id ? flNotes(id).filter((n) => !flIsStale(n, d)) : [];
  const seen = flSeenSet(job, P);
  const sel = id && FL.sel && FL.sel.id === id && FL.sel.i2 != null ? FL.sel : null;
  const fileOf = (r) => P.files[r.fi];
  const hidden = (r) => r.fi >= 0 && seen.has(fileOf(r).file) && r.i !== fileOf(r).head;
  const can = (r) => id && r.ln != null && r.file;
  const cls = (r) => [{ add: 'add', del: 'del', at: 'at', h: 'h' }[r.c] || '', can(r) ? 'cl' : '', sel && r.i >= sel.i && r.i <= sel.i2 ? 'fl-sel' : '',
    hidden(r) ? 'fl-hide' : '', r.fi >= 0 && r.i === fileOf(r).head && seen.has(fileOf(r).file) ? 'fl-seenh' : ''].filter(Boolean).join(' ');
  const attrs = (r) => (can(r) ? ` data-act="fl-note" data-id="${id}" data-i="${r.i}" title="点一下写批注；按住 Shift 再点同一段里的另一行，连续几行一起批注"` : '')
    // 文件标签点过来找的是这个文件的 diff 头：头那一行记下还原后的路径（删掉的文件记旧路径）
    + (r.fi >= 0 && r.i === fileOf(r).head ? ` data-f="${esc(fileOf(r).file)}"` : '')
    // 回环回复里的「路径:行号」点过来按行号找这一行（新文件那一侧）
    + (r.n != null ? ` data-r="${r.i}"` : '');
  const body = (r, bare) => ['add', 'del', 'ctx'].includes(r.c) ? (bare ? '' : esc(r.raw[0] || '')) + jvHl(r.raw.slice(1), r.file) : esc(r.raw);
  const noteHtml = (r) => notes.filter((n) => (n.i2 ?? n.i) === r.i).map((n) => `<span class="fl-note${hidden(r) ? ' fl-hide' : ''}">批注${n.end && n.end !== n.line ? `（${n.line}–${n.end} 行）` : ''}：${esc(n.text)} <button class="link" data-act="fl-note-edit" data-id="${id}" data-i="${n.i}">改</button> <button class="link" data-act="fl-note-del" data-id="${id}" data-i="${n.i}">删</button></span>`);
  const row = (r) => `<span class="${cls(r)}"${attrs(r)}>${body(r)}</span>`;
  const out = [];
  if (!split) for (const r of P.rows) out.push(row(r), ...noteHtml(r));
  else {
    const cell = (r, side) => !r ? '<span class="sc emp"></span>'
      : `<span class="sc ${cls(r)}"${attrs(r)}><i class="ln">${side === 'L' ? r.o ?? '' : r.n ?? ''}</i>${body(r, true)}</span>`;
    for (const e of jvSplit(P.rows)) {
      if (e.full) { out.push(row(e.full), ...noteHtml(e.full)); continue; }
      const any = e.l || e.r;
      out.push(`<span class="sp${hidden(any) ? ' fl-hide' : ''}">${cell(e.l, 'L')}${cell(e.r, 'R')}</span>`, ...(e.l ? noteHtml(e.l) : []), ...(e.r && e.r !== e.l ? noteHtml(e.r) : []));
    }
    return out.join(''); // 并排时每行本身是块，再用换行连会多出空行
  }
  return out.join('\n');
}
// 改动区整块：顶上一排看法开关 + 补丁。canNote = 这一单能写批注
// 看哪份改动（第 5 批 C3）：本单补丁 / 项目里还没提交的 / 某次提交；后两种只看不批注，切换只记在这次打开里
FL.scope = {};
const flCanScope = (d) => d.mode === 'write' && (d.git || flOnNode(d));
function flDiffBlock(d, id, canNote, cls = '') {
  const sc0 = FL.scope[id], byRound = sc0 && (sc0.scope === 'round' || sc0.scope === 'upto');
  const sc = (sc0 && (flCanScope(d) || byRound) && sc0) || { scope: 'job' };
  const rounds = flRoundsHtml(d, id);
  const pref = flDiffPref();
  const wrap = pref.wrap ? pref.wrap === 'wrap' : / lp-diff/.test(' ' + cls);
  const preCls = `fl-diff ${cls} ${wrap ? 'fl-wrap' : 'fl-nowrap'}${pref.split ? ' fl-split' : ''}`;
  const on = (v) => `aria-pressed="${sc.scope === v}"`;
  const scopeBar = flCanScope(d) ? `<span class="fl-seg" role="group" aria-label="看哪份改动"><button class="btn sm" data-act="fl-scope" data-id="${id}" data-v="job" ${on('job')}>本单</button><button class="btn sm" data-act="fl-scope" data-id="${id}" data-v="work" ${on('work')} title="项目目录里还没提交的改动（相对最新提交）">未暂存</button><button class="btn sm" data-act="fl-scope" data-id="${id}" data-v="commit" ${on('commit')} title="看项目里某一次提交改了什么">提交</button></span>`
    + (sc.scope === 'commit' && sc.commits && sc.commits.length ? `<select class="fl-vsha" data-id="${id}" aria-label="选一次提交">${sc.commits.map((c) => `<option value="${esc(c.sha)}"${c.sha === sc.sha ? ' selected' : ''}>${esc(c.sha.slice(0, 7))} ${esc(c.subject.slice(0, 60))}</option>`).join('')}</select>` : '') : '';
  const modeBar = `<span class="fl-seg" role="group" aria-label="显示方式"><button class="btn sm" data-act="fl-dmode" data-id="${id}" data-v="unified" aria-pressed="${!pref.split}">统一</button><button class="btn sm" data-act="fl-dmode" data-id="${id}" data-v="split" aria-pressed="${pref.split}">并排</button></span><button class="btn sm" data-act="fl-dwrap" data-id="${id}" aria-pressed="${wrap}">自动换行</button>`;
  if (sc.scope !== 'job') {
    const v = sc.view;
    let inner;
    if (sc.error) inner = `<p class="notice warn">${esc(sc.error)}</p>`;
    else if (!v) inner = '<p class="small muted">读取中…</p>';
    else {
      const c = jvChange(v.fileList || []), un = v.untracked || [];
      inner = `<p class="small muted fl-vsum">${sc.scope === 'round' ? `第 ${esc(sc.sha)} 轮这一轮改的` : sc.scope === 'upto' ? `截至第 ${esc(sc.sha)} 轮的改动` : sc.scope === 'work' ? '项目里还没提交的改动' : '提交 <code>' + esc(String(sc.sha).slice(0, 8)) + '</code>'}：${c.n} 个文件 <span class="jv-add">+${c.add}</span> <span class="jv-del">−${c.del}</span>${v.previewCut ? ' · 太长，只显示了前一部分' : ''}${un.length ? `<br>另有 ${un.length} 个没纳入 git 的新文件（只列名字）：${esc(un.slice(0, 8).join('、'))}${un.length > 8 ? '…' : ''}` : ''}</p>`
        + (v.patch ? `<pre class="${preCls}">${flDiffHtml(v.patch, '', { job: '' })}</pre>` : '<p class="small muted">没有改动。</p>');
    }
    const back = byRound && !scopeBar ? `<button class="btn sm" data-act="fl-scope" data-id="${id}" data-v="job">回到本单</button>` : '';
    return `${rounds}<div class="fl-dtools" role="toolbar" aria-label="改动区">${scopeBar}${back}${modeBar}<span class="small muted">只能看，批注请切回「本单」</span></div>${inner}`;
  }
  const P = flParse(d.patch || ''), seen = flSeenSet(id, P), total = P.files.length;
  return `${rounds}<div class="fl-dtools" role="toolbar" aria-label="改动区">${scopeBar}${modeBar}${total ? `<span class="small muted">已看 ${seen.size} / ${total}</span>` : ''}</div>`
    + `<pre class="${preCls}">${flDiffHtml(d.patch || '', canNote ? id : '', { job: id })}</pre>`;
}
// 轮次条（第 8 批 T5）：每轮改了几个文件 / +− / 验收过没过 / 没留的原因；只看这轮、截至这轮；
// 待批准时「用这一轮的改动」，结束了「从这一轮接着做」；正用早先一轮时顶上黄条可切回最终版
function flRoundsHtml(d, id) {
  const R = Array.isArray(d.rounds) ? d.rounds : [];
  if (d.mode !== 'write' || (R.length < 2 && !d.usedRound)) return '';
  const sc = FL.scope[id] || {};
  const fin = (R.find((r) => r.final) || R[R.length - 1] || {}).n;
  const using = d.usedRound || fin;
  const awaiting = d.status === 'awaiting', ended = !FL_LIVE.has(d.status) && !awaiting && d.status !== 'conflict';
  const used = d.usedRound ? `<div class="notice warn fl-used">现在用的是第 ${esc(d.usedRound)} 轮的改动（之后几轮的改动没带上）${awaiting && fin ? `<button class="btn sm" data-act="fl-round-use" data-id="${id}" data-n="${esc(fin)}">切回最终版</button>` : ''}</div>` : '';
  const rows = R.map((r) => {
    const n = esc(r.n), on = (v) => `aria-pressed="${sc.scope === v && String(sc.sha) === String(r.n)}"`;
    const ver = !r.verify ? '<span class="badge">没验收</span>' : r.verify.code === 0 ? '<span class="badge ok">验收过</span>' : '<span class="badge off">验收没过</span>';
    const btns = r.dropped ? '' : [
      `<button class="btn sm" data-act="fl-round-view" data-id="${id}" data-n="${n}" data-v="round" ${on('round')}${r.deltaDropped ? ` disabled title="${esc(r.deltaDropped)}"` : ''}>只看这轮</button>`,
      `<button class="btn sm" data-act="fl-round-view" data-id="${id}" data-n="${n}" data-v="upto" ${on('upto')}>截至这轮</button>`,
      awaiting && r.n !== using ? `<button class="btn sm" data-act="fl-round-use" data-id="${id}" data-n="${n}">${r.n === fin ? '切回最终版' : '用这一轮的改动'}</button>` : '',
      ended ? `<button class="btn sm" data-act="fl-round-rework" data-id="${id}" data-n="${n}">从这一轮接着做</button>` : '',
    ].join('');
    return `<li class="fl-rd${r.dropped ? ' dropped' : ''}${r.n === using ? ' using' : ''}"><b>第 ${n} 轮${r.final ? '（最终）' : ''}</b>`
      + (r.dropped ? `<span class="small muted">没留下：${esc(r.dropped)}</span>`
        : `<span class="small muted">${(r.files || []).length} 个文件 <span class="jv-add">+${esc(r.add || 0)}</span> <span class="jv-del">−${esc(r.del || 0)}</span></span>${ver}`) + (btns ? `<span class="fl-rdb">${btns}</span>` : '') + '</li>';
  }).join('');
  return `${used}<details class="fl-rounds" data-k="rounds"${d.usedRound || sc.scope === 'round' || sc.scope === 'upto' ? ' open' : ''}><summary>每轮检查点 · ${R.length} 轮</summary><ol>${rows}</ol></details>`;
}
// 交棒可选的「执行者 · 模型」：节点单按节点报的执行者和模型，本机 / VPS 单按已装的执行者
async function flHandoffOpts(d) {
  const node = d.node && d.node !== 'vps' ? (FL.nodes || []).find((n) => n.name === d.node) : null;
  const names = { codex: 'Codex', claude: 'Claude', agy: '反重力', opencode: 'OpenCode' };
  const exs = node ? (node.executors || []).map((e) => ({ id: e.id, name: names[e.id] || e.id, models: e.models || [] }))
    : ((FL.st && FL.st.executors) || []).filter((e) => e.installed).map((e) => ({ id: e.id, name: e.name }));
  const opts = [];
  for (const e of exs) {
    let models = e.models;
    if (!models) try { models = (await modelList(e.id)).map((m) => m.id); } catch { models = []; }
    opts.push([e.id + '|', e.name + ' · 自动选模型']);
    for (const m of models.slice(0, 15)) opts.push([e.id + '|' + m, e.name + ' · ' + m]);
  }
  return opts;
}
const FL_HANDOFF = new Set(['running', 'verifying', 'awaiting', 'failed', 'rejected', 'cancelled', 'done', 'applied']);
const flCanHandoff = (b) => Boolean(b && FL_HANDOFF.has(b.status) && !b.handedTo);
async function flLoadView(id, scope, sha, commits) {
  FL.scope[id] = { scope, sha, commits }; flRedetail(id);
  // round / upto 的 sha 位放轮号
  const q = (s, h) => vps(`/flow/view?id=${encodeURIComponent(id)}&scope=${s}${h ? (s === 'round' || s === 'upto' ? '&n=' : '&sha=') + encodeURIComponent(h) : ''}`);
  const still = () => FL.scope[id] && FL.scope[id].scope === scope && (FL.scope[id].sha || '') === (sha || '');
  try {
    if (scope === 'commit' && !sha) {
      // 第一次点「提交」：先拿最近 30 个提交，默认看最新那个
      const w = await q('work');
      if (!still()) return;
      commits = w.commits || []; sha = (commits[0] || {}).sha || '';
      if (!sha) throw Error('这个仓库还没有提交');
      FL.scope[id] = { scope, sha, commits };
    }
    const r = await q(scope, sha);
    if (!still()) return;
    FL.scope[id] = { scope, sha, commits: r.commits && r.commits.length ? r.commits : commits, view: r };
  } catch (e) { if (still()) FL.scope[id] = { ...FL.scope[id], error: friendlyErr(e) }; }
  flRedetail(id);
}
try {
  document.addEventListener('change', (e) => {
    const s = e.target && e.target.closest && e.target.closest('select.fl-vsha');
    if (s) flLoadView(s.dataset.id, 'commit', s.value, (FL.scope[s.dataset.id] || {}).commits);
  });
} catch { /* 测试环境没有 document */ }
// 文件标签旁的「已看」勾
function flSeenBtn(id, path, seen) {
  return `<button class="fl-seen" data-act="fl-seen" data-id="${esc(id)}" data-f="${esc(path)}" aria-pressed="${seen}" title="${seen ? '取消已看' : '看完了：折叠这个文件的改动'}" aria-label="${seen ? '取消已看' : '标记已看'}：${esc(path)}">✓</button>`;
}
const flRedetail = (id) => flPaint(id);
// 写批注的框：选中的几行在改动里先标出来；保存时补丁指纹变了就不存，让人重新选
async function flNoteDialog(id, d, pick, clicked) {
  FL.sel = { id, i: pick.i, i2: pick.i2 }; flRedetail(id);
  const old = flNotes(id).find((x) => x.i === pick.i);
  if (!old && flNotes(id).length >= 100) { flRedetail(id); return toast('一单最多写 100 条批注。可以先合并或删掉几条。', 'err'); }
  const where = `${pick.file}:${pick.line}${pick.end !== pick.line ? '-' + pick.end : ''}`;
  const lines = String(pick.code).split('\n');
  let v;
  try {
    v = await ask(pick.i2 !== pick.i ? '给选中的几行写批注' : '给这一行写批注', { html: `<code>${esc(where)}</code><br><code>${lines.slice(0, 12).map((l) => esc(l.slice(0, 200))).join('<br>')}${lines.length > 12 ? '<br>…' : ''}</code>`, fields: [{ name: 'text', type: 'textarea', maxChars: 2000, label: '意见（最多 2000 个字符，对方会看到选中的几行和你的话）', value: old ? old.text : '', placeholder: '例如：这里别写死，用配置里的值' }], ok: '保存' }); // guard:ok 每行代码逐行 esc 过
  } finally { FL.sel = { id, i: clicked }; }
  const now = FL.detail[id];
  if (!v) return flRedetail(id);
  if (!now || now.sha256 !== d.sha256) { flRedetail(id); return toast('差异已更新，请重新选行', 'err'); }
  const text = (v.text || '').trim();
  if (text.length > 2000) { flRedetail(id); return toast('每条批注最多 2000 个字符，请精简后再保存。', 'err'); }
  const rest = flNotes(id).filter((x) => x.i !== pick.i);
  FL.notes[id] = text ? [...rest, { i: pick.i, i2: pick.i2, file: pick.file, line: pick.line, end: pick.end, code: pick.code, del: pick.del, sha: d.sha256 || '', text }].sort((a, c) => a.i - c.i) : rest;
  flNotesSave(id); flRedetail(id);
}
// 带着批注返工：后端说差异变了（409）就把对不上的批注标成旧的，留给人重新选行，返回 null
async function flSendNotes(id, extra) {
  const L = flNotes(id).slice();
  if ((extra.note || '').trim().length > 4000) { toast('返工说明最多 4000 个字符，请精简后再发。', 'err'); return; }
  if (L.length > 100 || L.some(n => n.text.trim().length > 2000)) { toast('一单最多 100 条批注，每条最多 2000 个字符。原文已保留，请精简后再发。', 'err'); return; }
  try {
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'rework', ...extra, notes: L.map(flNotePayload) } });
    if (!flResultId(r)) return;
    FL.notes[id] = flNotes(id).filter(n => !L.includes(n)); flNotesSave(id);
    return r;
  }
  catch (e) {
    if (e.status !== 409 || !/差异已更新/.test(e.message)) throw e;
    const st = e.data && Array.isArray(e.data.stale) ? e.data.stale : null;
    L.forEach((n, k) => { if (!st || st.includes(k)) n.stale = true; }); // stale 是发出去的 notes 的零起始下标
    flNotesSave(id); flRedetail(id);
    toast('差异已更新，请重新选行', 'err');
    return null;
  }
}
const flPhoneCan = (m, p, a) => (typeof window !== 'undefined' && window.lpPhone ? lpPhone.can(m, p, a)
  : (typeof window === 'undefined' || !window.LoopPhone || typeof window.LoopPhone.can !== 'function' ? true : Boolean(a !== undefined ? window.LoopPhone.can(m, p, a) : window.LoopPhone.can(m, p))));
const flPhoneBlock = (d) => (typeof window !== 'undefined' && window.lpPhone ? lpPhone.phoneBlockText(d)
  : (Array.isArray(d?.phoneBlock) ? d.phoneBlock.map((v) => String(v || '').trim()).filter(Boolean).join('；') : typeof d?.phoneBlock === 'string' ? d.phoneBlock.trim() : ''));
const flNarrowSlide = () => (typeof window !== 'undefined' && window.lpPhone && lpPhone.isNarrow() && typeof lpPhone.slideHtml === 'function' ? lpPhone.slideHtml : null);
function flNoteBar(id, d) {
  if (d.mode !== 'write' || FL_LIVE.has(d.status)) return '';
  const all = flNotes(id), stale = all.filter((x) => flIsStale(x, d)), n = all.length - stale.length;
  const staleHtml = stale.length ? `<div class="notice warn fl-stale"><b>差异已更新，请重新选行</b>：下面 ${stale.length} 条批注是对着旧版改动写的，行号可能对不上，删掉后在新的改动里重新点。<ol>${stale.map((x) => `<li><code>${esc(x.file)}:${x.line}${x.end && x.end !== x.line ? '-' + x.end : ''}</code> ${esc(x.text)}</li>`).join('')}</ol><button class="btn sm" data-act="fl-note-stale-clear" data-id="${id}">删掉这些旧批注</button></div>` : '';
  const sendBtn = flPhoneCan('POST', '/flow/action', 'rework') ? `<button class="btn sm primary" data-act="fl-rework" data-id="${id}"${stale.length ? ' disabled title="先处理对着旧版写的批注"' : ''}>带着批注返工</button>` : '';
  return `<div class="fl-nbar"><span class="small muted">点改动里任意一行写批注（按住 Shift 再点同一段里的另一行，连续几行一起批注），写完一起发回给执行者改${d.status === 'applied' ? '（已合并：会在合并后的目录上接着改）' : '（会在这版改动的基础上改，不从头来）'}</span>${n ? `<b>已写 ${n} 条</b>${sendBtn}<button class="btn sm" data-act="fl-note-clear" data-id="${id}">清空</button>` : ''}</div>${staleHtml}`;
}
const flRisk = text => text.startsWith('触犯红线') ? '<strong class="badge bad">' + esc(text) + '</strong>' : esc(text);
// 批准确认框里的「要改什么」一行：哪一单、改几个文件、合进哪个项目
function flApproveWhat(d) {
  const n = Array.isArray(d.fileList) ? d.fileList.length : Array.isArray(d.files) ? d.files.length : typeof d.files === 'number' ? d.files : 0;
  const where = d.project || String(d.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '';
  return `「${esc(d.title || '这一单')}」${n ? `改 ${n} 个文件` : '改文件'}${where ? `，合进 ${esc(where)}` : ''}`;
}
function flRedDetail(d) {
  const s = d.redlines;
  if (!s) return '';
  const titles = ids => s.rules.filter(r => ids.includes(r.id)).map(r => esc(r.title)).join('、') || '无';
  const results = (d.redVerify || []).map(cmd => {
    const r = d.redResults?.find(x => x.cmd === cmd);
    const skipped = d.risk?.includes('红线验收没跑完：' + cmd);
    return '<details data-k="red:' + esc(cmd) + '"><summary><code>' + esc(cmd) + '</code> · ' + (!r || r.code == null || skipped ? '没跑' : r.code === 0 ? '通过' : '没过') +
      '</summary><pre class="fl-pre">' + esc(r?.out || '') + '</pre></details>';
  });
  return '<section><h4>红线 · ' + esc(s.sha256.slice(0,8)) + '</h4><p>预命中：' + titles(s.pre) + '<br>实际命中：' + titles(s.actual) +
    '</p>' + results.join('') + (Object.keys(s.checks).length ? '<p>内置检查：' + (d.redChecks?.length ? d.redChecks.map(flRisk).join('；') : d.redChecked ? '通过' : '待检查') + '</p>' : '') +
    (d.impact ? '<h4>影响面说明 · ' + (d.impact.approvedAt ? '已确认' : '待确认') + '</h4><pre class="fl-pre">' + esc(d.impact.text) + '</pre>' : '') + '</section>';
}
// 任务页和派单记录显示同一份检查结果。缺了清单或版本就不能用上一次读到的结果判断。
function flPatchProblem(d) {
  if (d.patchError) return d.patchError;
  if (d.files != null && d.files !== (d.fileList?.length || 0)) return '还没读到完整的文件清单。';
  if (['awaiting', 'conflict'].includes(d.status)) {
    if (!d.fileList?.length || typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(d.sha256)) return '还不能核对这份改动的版本，请重新读取后再决定。';
    if (typeof d.patch !== 'string' || !d.patch.trim()) return '还没读到改动内容，请重新读取后再决定。';
  }
  return '';
}
function flUnchecked(d) {
  if (d.basicCheck?.ok === false) return '<span class="badge off">未自动检查</span><span>文件里还有没处理完的冲突，请先核对改动。</span>';
  // 没改文件的单（或只产生视频输出的单）不需要提示「看改了哪些文件再批准」
  const noFiles = Array.isArray(d.fileList) ? d.fileList.length === 0 : (d.files === 0 || (d.files == null && d.outputs !== undefined));
  if (noFiles) return '';
  // 派单时没有测试，改完后仍可能按涉及的文件触发项目自己的检查。
  if (d.redVerify?.length) return '';
  if (d.noVerify || d.verifyHint || d.basicCheck || d.risk?.some(r => /^未自动检查/.test(r))) return '<span class="badge">未自动检查</span><span>没有运行项目测试。请先看改了哪些文件，自己核对结果后再决定是否批准。</span>';
  return '';
}
function flRiskBadge(d) {
  if (!['awaiting', 'conflict'].includes(d.status) || flPatchProblem(d)) return '';
  const n = (d.risk || []).filter(r => !/^未自动检查/.test(r)).length;
  if (n) return `<span class="badge off">${n} 个风险项</span>`;
  return d.status !== 'conflict' && d.verify && d.verifyResult?.code === 0 && !d.hardBlock ? '<span class="badge ok">没有风险项</span>' : '';
}
function flDetailHtml(id) {
  const d = FL.detail[id];
  if (!d) return '<p class="muted">读取中…</p>';
  if (d.loadError) return `<p class="notice warn">这单没能更新。${esc(d.loadError)} <button class="btn sm" data-act="fl-refresh-job" data-id="${esc(id)}">重新读取</button></p>`;
  if (d.error && !d.id) return `<p class="muted">${esc(d.error)}</p>`;
  const acts = [], patchProblem = flPatchProblem(d), pb = flPhoneBlock(d), mkSlide = flNarrowSlide();
  if (d.status === 'awaiting' || d.status === 'conflict') {
    if (d.hardBlock) acts.push('<button class="btn sm" disabled>批准并合并</button><span>红线硬挡：改仓库的 .vpsc/redlines.json 才能放行</span>');
    else if (pb) acts.push(`<span class="lp-phone-block">到电脑上处理：${esc(pb)}</span>`);
    else if (patchProblem) acts.push(`<span>改动还没读完整。${esc(patchProblem)}</span><button class="btn sm" data-act="fl-refresh-job" data-id="${esc(id)}">重新读取</button>`);
    else if (d.windowCanApprove !== false) {
      if (flPhoneCan('POST', '/flow/action', 'approve')) {
        if (mkSlide) {
          acts.push(mkSlide({ label: '批准并合并', act: 'fl-do', a: 'approve', id, sha256: d.sha256 }));
          if (d.git && d.files && !(typeof window !== 'undefined' && window.lpPhone?.inPhone())) acts.push(mkSlide({ label: '合并并提交', act: 'fl-appc', id, sha256: d.sha256, compact: true }));
        } else {
          acts.push(`<button class="btn primary sm" data-act="fl-do" data-a="approve" data-id="${id}" data-sha256="${esc(d.sha256)}">批准并合并</button>`);
          if (d.git && d.files && !(typeof window !== 'undefined' && window.lpPhone?.inPhone())) acts.push(`<button class="btn sm" data-act="fl-appc" data-id="${id}" data-sha256="${esc(d.sha256)}">合并并提交</button>`);
        }
      } else {
        acts.push('<span class="lp-phone-block">这一步要到电脑上做</span>');
      }
    }
    if (flPhoneCan('POST', '/flow/action', 'reject')) acts.push(`<button class="btn sm danger" data-act="fl-do" data-a="reject" data-id="${id}">拒绝</button>`);
  }
  if (d.status === 'awaiting-impact') {
    if (pb) acts.push(`<span class="lp-phone-block">到电脑上处理：${esc(pb)}</span>`);
    for (const [a,label] of [['impact-approve','同意，开始改'],['impact-rewrite','打回重写'],['impact-cancel','不做了']]) {
      if (a === 'impact-approve' && pb) continue;
      if (flPhoneCan('POST', '/flow/action', a)) {
        if (a === 'impact-approve' && mkSlide) acts.push(mkSlide({ label, act: 'fl-do', a, id, sha256: d.impactSha256 || '', disabled: !d.impact }));
        else acts.push(`<button class="btn sm" data-act="fl-do" data-a="${a}" data-id="${id}" data-sha256="${esc(d.impactSha256 || '')}" ${!d.impact && a !== 'impact-cancel' ? 'disabled' : ''}>${label}</button>`);
      }
    }
  }
  else if (FL_LIVE.has(d.status)) {
    // 敏感目录里有个人仓库的插件：这一单停着，点了才放行（只管这一单）
    if (d.status === 'awaiting-start' && d.sensitiveToolsBlock && !pb && flPhoneCan('POST', '/flow/action', 'allow-sensitive-tools')) {
      acts.push(mkSlide ? mkSlide({ label: '这次允许带个人仓库的插件', act: 'fl-do', a: 'allow-sensitive-tools', id, title: d.sensitiveToolsBlock.why || '' }) : `<button class="btn primary sm" data-act="fl-do" data-a="allow-sensitive-tools" data-id="${id}" title="${esc(d.sensitiveToolsBlock.why || '')}">这次允许带个人仓库的插件</button>`);
    }
    else if (d.status === 'awaiting-start' && pb) acts.push(`<span class="lp-phone-block">到电脑上处理：${esc(pb)}</span>`);
    if (flPhoneCan('POST', '/flow/action', 'cancel')) acts.push(`<button class="btn sm danger" data-act="fl-do" data-a="cancel" data-id="${id}">取消</button>`);
  }
  const handoff = flCanHandoff(d) && flPhoneCan('POST', '/flow/action', 'handoff') ? `<button class="btn sm" data-act="fl-handoff" data-id="${id}" title="换一家或换个模型接着做">交棒</button>` : '';
  if (handoff && FL_LIVE.has(d.status)) acts.push(handoff);
  // 次要动作单独一行，放卡片外，别和「批准」挨着
  const acts2 = FL_LIVE.has(d.status) ? '' : `<div class="row jv-acts-2">${flPraiseBtn(d, id)}${flPhoneCan('POST', '/flow/action', 'retry') ? `<button class="btn sm" data-act="fl-retry" data-id="${id}">重做</button>` : ''}${handoff}${flPhoneCan('POST', '/flow/jobs') ? `<button class="btn sm" data-act="fl-again" data-id="${id}">改了再派</button>` : ''}${flPhoneCan('POST', '/flow/action', 'delete') ? `<button class="btn sm jv-quiet" data-act="fl-do" data-a="delete" data-id="${id}">删除记录</button>` : ''}</div>`;
  const vr = d.verifyResult;
  // 第一层：一句结论
  const st = FL_ST[d.status] || [d.status, ''];
  const v = jvVerdict(d, (s) => (FL_ST[s] || [s])[0]);
  const live = FL_LIVE.has(d.status) && !['awaiting-start', 'awaiting-impact'].includes(d.status);
  const verdict = `<div class="jv-verdict"><span class="badge ${st[1]}">${esc(v.head)}</span><span>${v.from === 'answer' ? '<span class="jv-src">执行者说：</span>' : ''}${esc(v.text || (live ? '还在做，结论出来后写在这里。' : ''))}</span></div>`;
  // 第二层：改动卡片（文件、验收 / 预审 / 风险、按钮）
  const files = d.fileList || [];
  const chg = jvChange(files);
  const seenFiles = flSeenSet(id, flParse(d.patch || ''));
  const chips = [];
  const baseNote = vr?.base?.code && vr.base.n ? ' · 起点就挂 ' + esc(vr.base.n) + ' 条' : '';
  if (d.status === 'preparing' && d.verifyBaseAt) chips.push(`<span class="badge">起点验收 <code>${esc(d.verify)}</code> · ${flDur({ startedAt: d.verifyBaseAt })}${d.verifyAuto ? '（最多 3 分钟）' : ''}</span>`);
  else if (d.status === 'verifying' && d.verify) chips.push(`<span class="badge">正在做轮末验收 <code>${esc(d.verify)}</code></span>`);
  else if (d.verify) chips.push(!vr ? `<span class="badge">轮末验收 <code>${esc(d.verify)}</code> 还没跑</span>` : vr.code === 0 ? `<span class="badge ok">验收通过 <code>${esc(d.verify)}</code>${baseNote}</span>` : `<span class="badge off">验收没过 · 退出码 ${esc(vr.code)}${baseNote}</span>`);
  else { const hint = flUnchecked(d); if (hint) chips.push(hint); }
  if (d.verifyBaseSkipped) chips.push('<span class="badge warn">起点验收超时，已跳过，以轮末验收为准</span>');
  if (d.review) chips.push(d.review.dropped ? `<span class="badge">预审没做成</span>` : !d.review.verdict ? `<span class="badge warn">预审中</span>` : `<span class="badge ${d.review.verdict === '通过' ? 'ok' : 'off'}" title="${esc(d.review.summary || '')}">预审${esc(d.review.verdict)}</span>`);
  const badge = flRiskBadge(d);
  if (badge) chips.push(badge);
  const hints = `${['awaiting', 'conflict'].includes(d.status) && !d.hardBlock && d.windowCanApprove === false ? '<p class="small muted">流程还没走到批准这份改动的步骤，请先查看线路进度。</p>' : ''}
    ${d.patchError && !['awaiting', 'conflict'].includes(d.status) ? `<div class="notice warn">${esc(d.patchError)} <button class="btn sm" data-act="fl-refresh-job" data-id="${esc(id)}">重新读取</button></div>` : ''}
    ${d.previewCut ? (typeof S !== 'undefined' && S.st?.edition === 'loop' ? '<p class="notice warn">这里只显示部分改动。请打开任务的改动清单，逐个核对文件后再批准。</p>' : `<p class="notice warn">这里只显示部分改动。完整补丁在 VPS 的 <code>~/.config/vpsc/flow/${esc(id)}.patch</code>，请核对后再批准。</p>`) : ''}`;
  const card = files.length ? `<div class="jv-change">
      <div class="jv-change-h"><b>${chg.n} 个文件</b><code class="jv-num"><span class="jv-add">+${chg.add}</span> <span class="jv-del">−${chg.del}</span></code>${d.root ? `<span class="small muted">合并到 ${esc(d.root.replace(/^\/home\/[^/]+/, '~'))}</span>` : ''}${chips.join('')}</div>
      ${d.risk?.length ? '<p class="jv-risk">' + d.risk.map(flRisk).join('；') + '</p>' : ''}
      <div class="fl-files">${files.map((f) => `<span class="fl-fw${seenFiles.has(f.path) ? ' seen' : ''}"><span class="tag on" data-act="fl-jump" data-id="${id}" data-f="${esc(f.path)}" title="跳到这个文件的改动" role="button" tabindex="0"><b class="fl-st ${f.st}">${f.st}</b>${f.from ? esc(f.from) + ' → ' : ''}${esc(f.path)}${f.bin ? '（二进制）' : ` +${f.add || 0} −${f.del || 0}`}</span>${flSeenBtn(id, f.path, seenFiles.has(f.path))}</span>`).join('')}</div>
      ${flNoteBar(id, d)}${flDiffBlock(d, id, d.mode === 'write' && !FL_LIVE.has(d.status))}
      ${acts.length ? `<div class="row jv-acts">${acts.join('')}</div>` : ''}${hints}
      ${d.sha256 ? `<p class="small muted">完整补丁指纹（SHA-256） <code>${esc(d.sha256)}</code></p>` : ''}
    </div>${acts2}` : `${chips.length ? '<div class="jv-chips">' + chips.join('') + '</div>' : ''}${d.risk?.length ? '<p>' + d.risk.map(flRisk).join('；') + '</p>' : ''}
    ${acts.length ? `<div class="row">${acts.join('')}</div>` : ''}${hints}${acts2}`;
  // 第三层：过程收成一行，说明 / 回复 / 验收输出都收起来
  const steps = jvSteps(d.log);
  const proc = jvProcess(d);
  return `
    ${verdict}
    ${flMilestones(d).length ? `<p class="small muted fl-mile">${flMilestones(d).map(esc).join(' · ')}</p>` : ''}
    ${d.handedFrom || d.handedTo ? `<p class="row">${d.handedFrom ? `<button class="btn ghost sm" data-act="fl-open" data-id="${esc(d.handedFrom)}">← 接手自 ${esc(d.handedFrom)}</button>` : ''}${d.handedTo ? `<button class="btn ghost sm" data-act="fl-open" data-id="${esc(d.handedTo)}">已交棒给 ${esc(d.handedTo)} →</button>` : ''}</p>` : ''}
    ${d.taint ? '<p>来源：外部（' + esc(d.taint.why) + '）</p>' : ''}
    ${d.start ? nodeStartHtml(d) : ''}
    ${d.error && d.error.trim() && v.from !== 'error' ?`<div class="notice warn">${esc(d.error)}</div>` : ''}
    ${d.pick && d.pick.why ? `<p class="small muted">模型：${esc(d.model || '这家的默认')}${d.effort ? ' · ' + esc(d.effort) : ''}（${d.pick.auto ? '自动：' : ''}${esc(d.pick.why)}）</p>` : ''}
    ${flRedDetail(d)}
    ${card}
    ${flCommitHtml(d, id)}${flRevertHtml(d, id)}
    <details class="jv-proc" data-k="proc"><summary>${esc(proc || '过程记录')}</summary>${steps.length ? `<ol class="jv-steps">${steps.map((s) => `<li><span class="jv-t">${esc(s.t)}</span><span>${esc(s.x)}</span></li>`).join('')}</ol>` : '<p class="small muted">还没有过程记录</p>'}</details>
    ${jvTraceHtml(d, esc)}
    <details class="jv-more" data-k="ans"${!v.text && !live ? ' open' : ''}><summary>执行者回复</summary><pre class="fl-pre ans">${esc(d.answer || (live ? '（还在做…）' : '（没有回复）'))}</pre></details>
    ${d.verify && vr ? `<details class="jv-more" data-k="vout"${vr.code !== 0 ? ' open' : ''}><summary>验收输出 <code>${esc(d.verify)}</code></summary><pre class="fl-pre">${esc(vr.out)}</pre></details>` : ''}
    ${vr?.code && d.similar?.length ? jvRootCauses(d.similar, esc) : ''}
    <details class="jv-more" data-k="prompt"><summary>任务说明</summary><pre class="fl-pre">${esc(d.prompt)}</pre></details>`;
}

Object.assign(ACTS, {
  'fl-learn-reset': async b => {
    const id = b.dataset.id;
    if (id === 'all' && !await ask('清空全部学习调整？', { ok: '全部清空' })) return;
    await vps('/flow/learn', { method: 'POST', body: { action: 'learn', id } });
    await loadLedger();
  },
  'fl-mode': (b) => flSetMode(b.dataset.v),
  // 点一行写批注；按住 Shift 再点同一段里的另一行 → 从上一次点的那行连到这行
  'fl-note': (b) => {
    const id = b.dataset.id, i = Number(b.dataset.i), d = FL.detail[id];
    if (!d || !d.patch) return;
    const rows = flParse(d.patch).rows;
    const anchor = FL.shift && FL.sel && FL.sel.id === id && FL.sel.i !== i ? FL.sel.i : i;
    const pick = jvRange(rows, anchor, i);
    if (pick.error) { FL.sel = { id, i }; return toast(pick.error, 'err'); }
    return flNoteDialog(id, d, pick, i);
  },
  'fl-note-edit': (b) => {
    const id = b.dataset.id, d = FL.detail[id], n = flNotes(id).find((x) => x.i === Number(b.dataset.i));
    if (!d || !n) return;
    const pick = n.i2 != null ? jvRange(flParse(d.patch || '').rows, n.i, n.i2) : { i: n.i, i2: n.i, file: n.file, line: n.line, end: n.line, del: n.del, code: (n.del ? '（删掉的行）' : '') + n.code.slice(1) };
    return flNoteDialog(id, d, pick.error ? { ...n, i2: n.i2 ?? n.i } : pick, n.i);
  },
  'fl-note-stale-clear': (b) => { const id = b.dataset.id, d = FL.detail[id]; FL.notes[id] = flNotes(id).filter((x) => !flIsStale(x, d)); flNotesSave(id); flRedetail(id); },
  'fl-seen': (b) => {
    const id = b.dataset.id, d = FL.detail[id]; if (!d) return;
    const f = flParse(d.patch || '').files.find((x) => x.file === b.dataset.f);
    if (!f) return toast('这个文件的改动没显示出来（补丁太长只显示了前一部分），没法标已看');
    const m = flSeen(id);
    if (m[f.file] === f.hash) delete m[f.file]; else m[f.file] = f.hash;
    if (Object.keys(m).length) store.set('flSeen.' + id, m); else localStorage.removeItem('vpsc.flSeen.' + id);
    flRedetail(id);
  },
  'fl-scope': (b) => {
    const id = b.dataset.id, v = b.dataset.v, cur = FL.scope[id] || {};
    if (v === 'job') { delete FL.scope[id]; return flRedetail(id); }
    return flLoadView(id, v, v === 'commit' ? cur.sha || '' : '', cur.commits);
  },
  'fl-round-view': (b) => {
    const id = b.dataset.id, v = b.dataset.v, n = b.dataset.n, cur = FL.scope[id];
    if (cur && cur.scope === v && String(cur.sha) === n) { delete FL.scope[id]; return flRedetail(id); }
    return flLoadView(id, v, n);
  },
  'fl-round-use': async (b) => {
    const id = b.dataset.id, n = Number(b.dataset.n), d = FL.detail[id]; if (!d) return;
    const r0 = (d.rounds || []).find((r) => r.n === n), back = r0 && r0.final;
    if (!back && !(await ask(`改用第 ${n} 轮的改动？`, { text: '之后几轮的改动不带上；风险会重新评估，批准前要你再看一眼。随时可以切回最终版。', ok: '用这一轮' }))) return;
    await vps('/flow/action', { method: 'POST', body: { id, action: 'use-round', n } });
    delete FL.scope[id];
    toast(back ? '已切回最终版' : `现在用的是第 ${n} 轮的改动`, 'ok');
    await loadFlow(); loadFlowJob(id);
  },
  'fl-round-rework': async (b) => {
    const id = b.dataset.id, n = Number(b.dataset.n), origin = flOrigin(id);
    const v = await ask(`从第 ${n} 轮接着做？`, { text: `开一张新单：代码回到第 ${n} 轮结束时的样子，之后几轮的失败原因会一起告诉执行者。`, fields: [{ name: 'note', type: 'textarea', maxChars: 4000, label: '这次要它注意什么（可空，最多 4000 个字符）', placeholder: '例如：第 2 轮的方向是对的，别再改接口' }], ok: '接着做' });
    if (!v || !origin.valid()) return;
    if (v.note?.trim().length > 4000) return toast('返工说明最多 4000 个字符。', 'err');
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'rework', fromRound: n, note: v.note || '', notes: [] } });
    await flAfterJob(origin, r, '已返工');
  },
  'fl-handoff': async (b) => {
    const id = b.dataset.id, d = FL.detail[id] || (FL.st && FL.st.jobs.find((x) => x.id === id)); if (!d) return;
    const origin = flOrigin(id), opts = await flHandoffOpts(d);
    if (!origin.valid()) return;
    if (!opts.length) return toast('没有可接手的执行者', 'err');
    const cur = flExName(d.executor) + (d.model ? '（' + String(d.model).split('/').pop() + '）' : '');
    const live = d.status === 'running' || d.status === 'verifying';
    const fields = [{ name: 'who', label: '交给谁', value: (opts.find((o) => !o[0].startsWith(d.executor + '|')) || opts[0])[0], options: opts }];
    if (d.mode === 'read') fields.push({ name: 'mode', label: '接手后', value: d.status === 'done' ? 'write' : 'read', options: [['write', '可改文件（按前任的规划实现）'], ['read', '只读']] });
    fields.push({ name: 'note', label: '一句备注（可空）', placeholder: '例如：卡在测试上了，换个思路' });
    const v = await ask(live ? `先让 ${cur} 收手，已做的改动带给接手的？` : `把这单交给别的执行者接着做？`, {
      text: live ? '前任会被停下（不算取消，已做的改动照常保存），接手的从新会话开始，提示里写明前任做到哪了。'
        : d.status === 'done' && d.mode === 'read' ? '前任的回复会整段当规划交给接手的。' : '接手的从新会话开始；有没合并的改动会一起带上。',
      fields, ok: '交棒' });
    if (!v || !origin.valid()) return;
    const [executor, model] = String(v.who).split('|');
    if (live) toast('正在让前任收手、保存改动…');
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'handoff', executor, ...(model && { model }), ...(v.mode && { mode: v.mode }), ...(v.note && { note: v.note }) } });
    await flAfterJob(origin, r, '已交棒');
  },
  'fl-dmode': (b) => { store.set('flDiffMode', b.dataset.v === 'split' ? 'split' : 'unified'); flRedetail(b.dataset.id); },
  'fl-dwrap': (b) => { store.set('flDiffWrap', b.getAttribute('aria-pressed') === 'true' ? 'nowrap' : 'wrap'); flRedetail(b.dataset.id); },
  // 点文件标签：改动框滚到这个文件的 diff 开头并闪一下
  'fl-jump': (b) => {
    const pre = $(`#fl-d-${b.dataset.id} .fl-diff`); if (!pre) return;
    const f = b.dataset.f;
    const h = [...pre.querySelectorAll('span.h[data-f]')].find((s) => s.dataset.f === f)
      || [...pre.querySelectorAll('span.h')].find((s) => s.textContent === 'diff --git a/' + f + ' b/' + f); // 二进制文件没有 ---/+++ 行
    if (!h) return toast('这个文件的改动没显示出来（补丁太长只显示了前一部分，或是二进制 / 路径带特殊字符）');
    pre.scrollTop += h.getBoundingClientRect().top - pre.getBoundingClientRect().top - 8;
    pre.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    h.classList.remove('fl-hit'); void h.offsetWidth; h.classList.add('fl-hit');
  },
  'fl-note-del': (b) => { const id = b.dataset.id; FL.notes[id] = flNotes(id).filter((x) => x.i !== Number(b.dataset.i)); flNotesSave(id); flRedetail(id); },
  'fl-note-clear': (b) => { const id = b.dataset.id; FL.notes[id] = []; flNotesSave(id); flRedetail(id); },
  'fl-rework': async (b) => {
    const id = b.dataset.id, L = flNotes(id), origin = flOrigin(id);
    if (L.some((n) => flIsStale(n, FL.detail[id]))) return toast('有批注是对着旧版改动写的，先删掉后重新选行', 'err');
    const v = await ask(`带着 ${L.length} 条批注返工？`, { html: L.map((n, k) => `${esc(k + 1)}. <code>${esc(n.file)}:${esc(n.line)}${n.end && n.end !== n.line ? '-' + esc(n.end) : ''}</code> ${esc(n.text)}`).join('<br>'), fields: [{ name: 'note', type: 'textarea', maxChars: 4000, label: '整体意见（可空，最多 4000 个字符）', placeholder: '例如：顺便把测试也补上' }], ok: '返工' }); // guard:ok 结束行号 esc 过
    if (!v || !origin.valid()) return;
    if (L !== flNotes(id) || L.some(n => flIsStale(n, FL.detail[id]))) return toast('批注或改动变了，请核对后再发。', 'err');
    const r = await flSendNotes(id, { note: v.note });
    if (!r) return;
    await flAfterJob(origin, r, '已返工');
  },
  'fl-refresh': () => { FL.vsug = null; return Promise.all([loadFlow(), loadFlowLink(), loadSched(), loadPipes()]); },
  'fl-open': (b) => {
    const id = b.dataset.id;
    FL.open = FL.open === id ? null : id;
    renderFlowJobs();
    if (FL.open) return loadFlowJob(id);
  },
  'fl-node-add': async () => {
    const v = await ask('添加节点', { fields: [{ name: 'name', label: '节点名', required: true }] });
    if (!v) return;
    const { token } = await vps('/flow/nodes', { method: 'POST', body: { action: 'add', name: v.name } });
    const closed = ask('节点令牌只显示这一次', { html: '<code id="fl-token"></code> <button class="btn sm" type="button" id="fl-token-copy">复制</button>', ok: '已保存' });
    const field = $('#fl-token');
    field.textContent = token;
    $('#fl-token-copy').onclick = () => copyText(field.textContent);
    try { await closed; } finally { field.textContent = ''; $('#fl-token-copy').onclick = null; }
    await loadFlow();
  },
  'fl-node-browser-login': async b => {
    const name = b.dataset.name;
    const pick = await ask('在 ' + name + ' 登录执行者', { fields: [
      { name: 'executor', label: '执行者', options: [['codex','Codex（含 Team）'],['opencode','OpenCode'],['claude','Claude'],['agy','反重力']] },
      { name: 'slot', label: 'Codex / Claude 账号槽位', value: 'default' },
      { name: 'host', label: '已有管理权限的 SSH 主机别名', required: true, value: name } ],
      text: '在打开的官方登录终端中按提示打开链接。完成后关闭该终端。', ok: '打开登录终端' });
    if (pick) await nodeApi({ action: 'browser-login', name, ...pick });
  },
  'fl-node-update': async b => {
    const name = b.dataset.name;
    const pick = await ask('更新执行机 ' + name, { fields: [{ name: 'host', label: '已有 root 管理权限的 SSH 主机别名', required: true, value: name }],
      text: '执行机确认空闲后替换程序并重启。新版未能报到会自动回退。', ok: '更新' });
    if (!pick) return;
    b.disabled = true;
    try { await nodeApi({ action: 'update-worker', name, host: pick.host }); toast('执行机已更新并重新报到', 'ok'); await loadFlow(); }
    finally { b.disabled = false; }
  },
  'fl-node-login': async b => {
    const name = b.dataset.name;
    const call = (action, extra) => vps('/flow/nodes', { method: 'POST', body: { name, action, ...extra } });
    const alg = { name: 'RSA-OAEP', hash: 'SHA-256' };
    const pair = await crypto.subtle.generateKey({ ...alg, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, false, ['encrypt','decrypt']);
    const pub = await crypto.subtle.exportKey('spki', pair.publicKey);
    await call('login-codex', { loginPublic: btoa(String.fromCharCode(...new Uint8Array(pub))) });
    const closed = ask('在 ' + name + ' 登录 Codex', { html: '<p id="fl-device">等待执行机提供用户码…</p>', ok: '关闭' });
    const field = $('#fl-device');
    let open = true;
    Promise.resolve(closed).finally(() => { open = false; field.textContent = ''; });
    while (open) {
      let r;
      try { r = await call('login-status'); } catch (e) {
        if (open) field.textContent = '查不到登录进度：' + friendlyErr(e) + '。请关掉这个窗口后重新点「Codex 设备码登录」。';
        break;
      }
      if (!open) break;
      const code = r.sealed && new TextDecoder().decode(await crypto.subtle.decrypt(alg, pair.privateKey, Uint8Array.from(atob(r.sealed), c => c.charCodeAt(0))));
      if (!open) break;
      field.textContent = code && /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/.test(code) ? '请在 https://auth.openai.com/codex/device 输入 ' + code :
        ({ done: '登录完成', failed: '登录未完成，请确认工作区允许设备码登录后重试', expired: '登录已过期，请重新发起' }[r.status] || '等待执行机提供用户码…');
      if (['done','failed','expired'].includes(r.status)) break;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    await closed;
  },
  'fl-praise': async b => {
    const v = await ask('记住这个做法？', { text: '主控会把这一单的做法归纳成一条「好做法」，你在规则页同意后，以后往这个仓库派改文件的单都会附上。可以写一句好在哪（可空）。', fields: [{ name: 'note', label: '好在哪（可空，最多 300 字）' }], ok: '记住' });
    if (!v) return;
    const r = await vps('/flow/jobs', { method: 'POST', body: { action: 'praise', id: b.dataset.id, note: String(v.note || '').trim() } });
    toast(r.already ? '这一单之前已经记过了' : '已记下，主控归纳好后会出现在规则页等你同意', 'ok');
    await loadFlow();
  },
  'fl-node-remove': async b => {
    const name = b.dataset.name;
    if (!await ask('确认移除节点 ' + name + '？', { text: '节点令牌将立即失效。', ok: '移除' })) return;
    await vps('/flow/nodes', { method: 'POST', body: { action: 'remove', name } }); await loadFlow();
  },
  'fl-send': async () => {
    const body = flFormBody(); if (!body) return;
    const exec = $('#fl-exec').value, prompt = $('#fl-prompt').value, wait = $('#fl-wait-for').value;
    const target = $('#fl-target').value, open = FL.open, tag = $('#fl-tag')?.value, dir = $('#fl-cwd').value;
    const locks = globalThis.flowMemory?.pickLocks($('#fl-locks'), flLockTarget());
    if (locks) Object.assign(body, locks.fields);
    let verify = $('#fl-verify').value;
    const same = () => $('#fl-prompt').value === prompt && $('#fl-wait-for').value === wait
      && (body.mode !== 'write' || $('#fl-verify').value === verify)
      && $('#fl-cwd').value === dir && $('#fl-tag')?.value === tag && (!locks || locks.same())
      && $('#fl-exec').value === exec && $('#fl-target').value === target && !$('#fl-target').selectedOptions?.[0]?.disabled
      && $('#fl-model').value === body.model && $('#fl-effort').value === body.effort && FL.mode === body.mode;
    if (!same() || !exec || $('#fl-exec').selectedOptions?.[0]?.disabled || (flProvOf(exec) && !body.model.startsWith(flProvOf(exec) + '/'))) {
      toast('原来的项目或模型已不能用，请重新选择后再派单。', 'err'); return;
    }
    const { executor, cwd } = body;
    const waitFor = $('#fl-wait-for').value.split(/[,，\s]+/).filter(Boolean);
    if (waitFor.length) body.waitFor = waitFor;
    if (!body.node && !body.nodeTag && executor === 'codex') { body.account = $('#fl-acc').value; store.set('flAcc', body.account); }
    store.set('flMdl.' + $('#fl-exec').value, [body.model, body.effort]);
    if (FL.mode === 'write') { body.verify = selectedNode()?.requiresApproval ? $('#fl-verify').value : $('#fl-verify').value.trim(); body.save_verify = true; body.needs_approval = $('#fl-appr').checked; body.retries = Number($('#fl-retries').value); store.set('flRetries', body.retries); }
    if (FL.mode === 'write' && !String(body.verify || '').trim() && FL.st?.verifyFirst !== false) {
      const cmd = await flAskVerify(body.node || body.nodeTag ? '' : cwd, Boolean(body.node || body.nodeTag));
      if (cmd === null) return;
      if (cmd && same()) { body.verify = cmd; $('#fl-verify').value = verify = cmd; }
    }
    const j = await flDispatch(body, same);
    if (!j) return;
    const follow = same();
    locks?.sent();
    if (follow) {
      FL.resendOf = ''; FL.formTaint = null;
      if (cwd) store.set('flCwd', cwd);
      store.set('flExec', exec);
      $('#fl-prompt').value = ''; $('#fl-wait-for').value = '';
      if (FL.open === open && !(typeof LPT !== 'undefined' && LPT.mode)) FL.open = j.id;
    }
    await loadFlow();
  },
  'fl-refresh-job': b => loadFlowJob(b.dataset.id),
  'fl-do': async (b) => {
    const a = b.dataset.a, id = b.dataset.id, origin = flOrigin(id);
    let feedback;
    if (a === 'delete') {
      const name = FL.detail[id]?.title || FL.st?.jobs?.find(j => j.id === id)?.title || id;
      if (!await ask('要永久删除「' + name + '」的记录吗？', {
        text: '任务记录、各轮改动和从这里恢复的入口都会消失。已经写到文件夹里的文件会保留。只想从左栏收起，可以点任务菜单里的「归档」。',
        ok: '永久删除记录', cancel: '保留记录',
      })) return;
    }
    if (a === 'impact-rewrite') {
      feedback = await ask('打回重写影响面说明', { fields: [{ name: 'note', type: 'textarea', maxChars: 2000, label: '重写意见（可空，最多 2000 个字符）' }], ok: '打回重写' });
      if (!feedback) return;
    }
    if (a === 'approve') {
      const cur = FL.detail[id];
      if (cur && Array.isArray(cur.fileList) && cur.fileList.length === 0) return toast('这一单没有改任何文件，无需批准。');
    }
    if (a === 'reject' && !(await ask('拒绝这次改动？', { text: '改动不会合进文件夹（记录保留）。', ok: '拒绝' }))) return;
    if (a === 'cancel' && !(await ask('取消这个任务？', { text: '执行者会被停掉，临时副本里的改动丢弃。', ok: '取消任务', cancel: '不取消' }))) return;
    // E9：「不做了」取消后撤不回，跟「取消」一样问一次
    if (a === 'impact-cancel' && !(await ask('不做这一单了？', { text: '还没动任何文件，点了这单就结束，撤不回。', ok: '不做了', cancel: '先留着' }))) return;
    if (!origin.valid()) return;
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: a, sha256: b.dataset.sha256, ...feedback } });
    if (a === 'approve') flApplyToast(r);
    if (a === 'delete') {
      if (!r?.ok) { toast('没收到删除结果。请先刷新任务列表核对。', 'err'); return; }
      FL.jobSeq.set(id, (FL.jobSeq.get(id) || 0) + 1); FL.jobBusy.delete(id);
      if (FL.open === id) FL.open = null;
      delete FL.detail[id]; delete FL.detailHtml[id];
      if (FL.st) FL.st.jobs = FL.st.jobs.filter(j => j.id !== id);
      if (typeof LPT !== 'undefined') LPT.deleted?.(id);
    }
    await loadFlow();
  },
  'fl-again': (b) => {
    const d = FL.detail[b.dataset.id]; if (!d) return;
    $('#fl-tpl').value = ''; flTplBtns();
    flFill(d);
    $('#fl-prompt').scrollIntoView({ block: 'center' }); $('#fl-prompt').focus();
  },
  'fl-link': async (b) => {
    const on = !b.dataset.on;
    const r = await vps('/flow/link', { method: 'POST', body: { on } });
    toast(r.errors && r.errors.length ? r.errors.join('；') : (on ? '已接上：' : '已取消：') + r.note, r.errors && r.errors.length ? 'err' : 'ok');
    await loadFlowLink();
  },
  'am-load': () => loadAutoPick(),
  'am-sens': async () => {
    const v = $('#fl-am-sens').value.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
    await vps('/flow/autopick', { method: 'POST', body: { sensitive: v } });
    toast(v.length ? '已保存：' + v.join('、') + ' 不用免费模型' : '已清空敏感目录', 'ok'); loadAutoPick();
  },
  'fl-agy': async (b) => {
    const on = !b.dataset.on, L = FL.linkInfo;
    if (!L) { toast('连不上 VPS', 'err'); return; }
    const errs = [];
    if (!L.local) try { await vps('/flow/link', { method: 'POST', body: { target: 'agy', on } }); } catch (e) { errs.push('VPS 上的 agy：' + friendlyErr(e)); }
    try { await api('/api/agy-flow', { method: 'POST', body: { on, exe: L.exe, bridge: L.bridge } }); } catch (e) { errs.push('本机桌面版：' + friendlyErr(e)); }
    toast(errs.length ? errs.join('；') : on ? '已接入反重力：重开反重力（或在它的 MCP 设置里刷新）后生效' : '已断开反重力', errs.length ? 'err' : 'ok');
    await loadFlowLink();
  },
  'fl-retry': async (b) => {
    const id = b.dataset.id, origin = flOrigin(id);
    const v = await ask('同样的设置再做一次？', { text: '会新开一单。失败的那次的错误会带给执行者参考。', fields: [{ name: 'note', type: 'textarea', maxChars: 8000, label: '补充要求（可空，最多 8000 个字符）', placeholder: '例如：别动 xx 文件 / 先跑一遍测试再改' }], ok: '重做' });
    if (!v || !origin.valid()) return;
    if (v.note?.trim().length > 8000) return toast('补充要求最多 8000 个字符。', 'err');
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'retry', note: v.note } });
    await flAfterJob(origin, r, '已重做');
  },
  'fl-vsug': async (b) => {
    $('#fl-verify').value = b.dataset.cmd;
    try { await vps('/flow/config', { method: 'POST', body: { dir: b.dataset.dir, verify: b.dataset.cmd } }); if (FL.st) FL.st.verify[b.dataset.dir] = b.dataset.cmd; toast('已填好并记住：这个目录以后派写单默认用它验收', 'ok'); } catch (err) { toast(friendlyErr(err), 'err'); }
    flVSug();
  },
  'fl-login': (b) => openTerm({ kind: 'x-login', name: 'xl-' + b.dataset.x + '-' + shortId(), slot: b.dataset.x }),
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'fl-tpl') { const t = FL_TPL.list.find((x) => x.id === e.target.value); flTplBtns(); if (t) { flFill(t.job); toast(`已按模板「${t.name}」填好，可以改完再派`, 'ok'); } }
  if (e.target.id === 'fl-target') {
    renderTargetTags(true);
    $('#fl-cwd').closest('label').hidden = Boolean(e.target.value);
    $('#fl-subdir-label').hidden = !e.target.value;
    $('#fl-subdir').value = ''; $('#fl-verify').value = ''; renderFlowExec();
  }
  if (e.target.id === 'fl-exec') flModels(e.target.value);
  if (e.target.id === 'fl-model') flEfforts();
  if (e.target.id === 'fl-cwd' && FL.st) { const v = FL.st.verify[e.target.value.trim()]; $('#fl-verify').value = v || ''; flVSug(); }
  if (e.target.id === 'fl-verify') flVSug();
  if (e.target.id === 'fl-tag' || e.target.id === 'fl-cwd') flLocks();
});
document.addEventListener('input', e => {
  if (e.target.id === 'fl-cwd') globalThis.flowMemory?.showLocks($('#fl-locks'), null);
});
document.addEventListener('input', (e) => { if (e.target.id === 'fl-verify') flVSug(); }); // 边打边更新「没填验收」提醒（flVSug 自带防抖）

// ---------------------------------------------------------------- 操作记录
const FL_WHO = { you: ['你', ''], client: ['脚本', ''], claude: ['Claude', 'pro'], auto: ['自动', 'ok'], schedule: ['定时', ''], pipe: ['流程', ''] };
const FL_AUD = { n: 30 };
async function loadAudit() {
  const box = $('#fl-aud'); if (!box) return;
  const who = ($('#fl-aud-who') || {}).value || '';
  let r; try { r = await vps(`/flow/audit?n=${FL_AUD.n}&who=${who}`); } catch (e) { box.innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`; return; }
  const live = new Set(((FL.st && FL.st.jobs) || []).map((j) => j.id));
  box.innerHTML = r.list.length ? `<table class="files fl-aud"><thead><tr><th>时间</th><th>谁</th><th>在哪</th><th>做了什么</th><th>对象</th><th>结果</th></tr></thead><tbody>${r.list.map((a) => {
    const w = FL_WHO[a.who] || [a.who, ''];
    const obj = a.kind === 'job' && a.id && live.has(a.id) ? `<button class="link" data-act="fw-job" data-id="${esc(a.id)}">${esc(a.title || a.id)}</button>` : esc(a.title || a.id || '');
    return `<tr><td class="small muted" title="${esc(new Date(a.t).toLocaleString())}">${esc(fmtTime(a.t))}</td><td><span class="badge ${w[1]}">${esc(w[0])}</span></td><td class="small">${esc(a.via || '')}</td><td>${esc(a.act)}</td><td>${obj}</td><td class="small muted">${esc(a.detail || '')}</td></tr>`;
  }).join('')}</tbody></table>` : '<p class="muted">还没有记录。批准、拒绝、派单、改定时任务 / 模板 / 流程，都会记在这里。</p>';
}
$('#fl-aud-who') && $('#fl-aud-who').addEventListener('change', () => { FL_AUD.n = 30; loadAudit(); });
Object.assign(ACTS, { 'fl-aud-more': () => { FL_AUD.n = Math.min(500, FL_AUD.n * 3); return loadAudit(); } });

async function loadLedger() {
  const box = $('#fl-ledger');
  let report;
  try { report = await vps('/flow/ledger'); } catch (e) { box.textContent = friendlyErr(e); return; }
  const names = { desktop: '电脑', mcp: 'MCP', feishu: '飞书', schedule: '定时', none: '未使用省额度项', router: '便宜模型判难度', cascade: '级联', rework: '常见坑提示', idleAuto: '闲时自动派', learn: '按结果自学升降档' };
  const headings = { entry: '入口', executor: '执行者', opt: '省额度项' };
  let html = report.autoOpt.ledger ? '' : '<p class="small">工作流账本已暂停记录</p>';
  if (report.damaged) html += '<p class="small">部分记录读不出，以下只计可用数据。</p>';
  for (const { days, groups, rework } of report.periods) {
    html += `<h4>近 ${days} 天</h4>`;
    if (rework?.length) html += '<h5>返工最多的 5 类活</h5><ol>' + rework.map(g =>
      `<li>${esc(g.cls)}（${g.n} 次） · ${esc(g.reasons[0][0])}（${g.reasons[0][1]} 次）</li>`).join('') + '</ol>';
    if (!groups.length) { html += '<p class="muted">暂无记录</p>'; continue; }
    html += '<table class="files"><thead><tr><th>分组</th><th>单 / 轮</th><th>入出 tokens</th><th>估算费用</th><th>5 小时额度消耗</th><th>写单接受率</th></tr></thead><tbody>'
      + groups.map(g => {
        const [kind, key] = g.key.split('/');
        const title = kind === 'total' ? '合计' : headings[kind] + ' · ' + (names[key] || key);
        return `<tr><td>${esc(title)}</td><td>${g.n}</td><td>${flTok(g.tokens)}</td><td>${g.priced ? flUsd(g.cost) + '（' + g.priced + ' 条）' : '未知'}</td><td>${g.measured ? g.five.toFixed(1) + ' 个百分点（' + g.measured + ' 条）' : '未知'}</td><td>${g.decided ? Math.round(100 * g.accepted / g.decided) + '%（' + g.accepted + '/' + g.decided + '）' : '—'}</td></tr>`;
      }).join('') + '</tbody></table>';
  }
  html += '<h4>自学升降档</h4><button class="btn sm" data-act="fl-learn-reset" data-id="all">全部清空</button>';
  if (report.learning?.length) {
    html += '<table class="files"><thead><tr><th>类别</th><th>档位</th><th>理由</th><th>样本数</th><th></th></tr></thead><tbody>'
      + report.learning.map(c => `<tr><td>${esc(c.cls)}</td><td>${esc(c.base)} → ${esc(c.target)}</td><td>${esc(c.reason)}${c.lockUntil > Date.now() ? '（锁定至 ' + esc(fmtTime(c.lockUntil)) + '）' : ''}</td><td>${esc(c.n)}</td><td><button class="btn sm" data-act="fl-learn-reset" data-id="${esc(c.cls)}">恢复默认</button></td></tr>`).join('') + '</tbody></table>';
  } else html += '<p class="muted">暂无档位调整</p>';
  html += '<h4>14 天评估</h4>';
  const metric = (name, m) => name + ' ' + (m.before === null ? '未知' : m.before.toFixed(1) + ' → ' + m.after.toFixed(1) + '（改善 ' + m.improvement.toFixed(1) + '%）');
  html += report.evaluations.map(e => `<p>${esc(names[e.opt] || e.opt)} · ${esc(e.verdict)} · 对照 ${e.baseline} 单 / 本期 ${e.n} 单${e.insufficient ? '（样本或测量不足）' : ''}<br>${esc([metric('每个接受改动的额度（百分点）', e.metrics.quota), metric('返工轮数', e.metrics.reworks), metric('派单到接受（秒）', e.metrics.secs)].join(' · '))}</p>`).join('') || '<p class="muted">正在积累基线，暂无可评估项。</p>';
  box.innerHTML = html;
  if (!report.autoOpt.localLedger) { box.insertAdjacentHTML('beforeend', '<p class="small">本机用量汇总已关闭</p>'); return; }
  try {
    const local = await api('/api/ledger-local');
    if (local.disabled) return;
    const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const totals = [7, 30].map(n => {
      const from = new Date(Date.parse(day) - (n - 1) * 864e5).toISOString().slice(0, 10);
      const rows = local.days.filter(r => r.day >= from && r.day <= day);
      const sum = k => rows.reduce((a, r) => a + r[k], 0);
      return `近 ${n} 天 · ${sum('n')} 条 · 入 / 出 ${flTok(sum('in'))} / ${flTok(sum('out'))} · 缓存读 / 写 ${flTok(sum('cached'))} / ${flTok(sum('cacheWrite'))} · ${sum('priced') ? flUsd(sum('cost')) + '（已计价 ' + sum('priced') + ' 条）' : '费用未知'}`;
    });
    box.insertAdjacentHTML('beforeend', '<h4>本机主控和终审</h4>' + totals.map(s => '<p>' + esc(s) + '</p>').join(''));
  } catch (e) { box.insertAdjacentHTML('beforeend', '<p>本机用量：' + esc(friendlyErr(e)) + '</p>'); }
}

// ---------------------------------------------------------------- 每周用量
const flTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n || 0));
const flMins = (s) => (!s ? '—' : s >= 3600 ? (s / 3600).toFixed(1) + ' 小时' : Math.max(1, Math.round(s / 60)) + ' 分钟');
async function loadUsage() {
  const box = $('#fl-use'); if (!box) return;
  const n = [2, 4, 8].includes(store.get('flUseW', 2)) ? store.get('flUseW', 2) : 2;
  if ($('#fl-use-w')) $('#fl-use-w').value = String(n);
  let r; try { r = await vps('/flow/usage?weeks=' + n); } catch (e) { box.innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`; return; }
  const prev = r.weeks[1];
  const cmp = (x) => { if (!prev) return ''; const p = prev.rows.find((y) => y.executor === x.executor); const d = x.n - (p ? p.n : 0); return d ? `<span class="small muted" title="比上周">${d > 0 ? '+' : ''}${d}</span>` : ''; };
  box.innerHTML = r.weeks.map((w, i) => `
    <div class="fl-use-w"><div class="row" style="margin:${i ? '12px' : '0'} 0 6px;gap:8px"><b>${esc(w.label)}</b><span class="small muted">${esc(w.range)}</span>
      ${w.rows.length ? `<span class="small muted" style="margin-left:auto">共 ${w.total.n} 单 / 轮 · 成功 ${w.total.ok}${w.total.failed ? ' · 失败 ' + w.total.failed : ''} · ${flMins(w.total.secs)}${w.total.tok ? ' · ' + flTok(w.total.tok) + ' tokens' : ''}${flSpend(w.spend)}</span>` : ''}</div>
    ${w.rows.length ? `<table class="files"><thead><tr><th>执行者</th><th class="r">单数</th><th class="r">成功</th><th class="r">失败</th><th class="r">用时</th><th class="r">tokens（入 / 出）</th><th>账号</th></tr></thead><tbody>${w.rows.map((x) => `<tr>
      <td>${esc(x.name)}</td><td class="r">${x.n}${x.executor === 'claude' ? ' 轮' : ''} ${i === 0 ? cmp(x) : ''}</td><td class="r">${x.ok}</td><td class="r">${x.failed || ''}</td><td class="r">${flMins(x.secs)}</td>
      <td class="r">${x.tok.in + x.tok.out ? flTok(x.tok.in) + ' / ' + flTok(x.tok.out) : '—'}${x.cost ? ' · $' + x.cost.toFixed(2) : ''}</td>
      <td class="small muted">${esc(Object.entries(x.accounts).map(([a, c]) => a + (Object.keys(x.accounts).length > 1 ? ' ' + c : '')).join('、'))}</td></tr>`).join('')}</tbody></table>` : `<p class="small muted" style="margin:0">${i ? '这一周' : '这周还'}没派单，也没用对话。</p>`}</div>`).join('') + flMonths(r);
}
const flUsd = (n) => '$' + (n >= 100 ? n.toFixed(0) : n >= 0.01 || n === 0 ? n.toFixed(2) : n.toFixed(4));
// 查不到价的不算成 0：单独写明几条没算进去
function flSpend(s) {
  if (!s || !(s.priced + s.unknown + s.nousage)) return '';
  const miss = [s.unknown ? s.unknown + ' 条价目未知' : '', s.nousage ? s.nousage + ' 条没报用量' : ''].filter(Boolean).join('、');
  return ' · ' + (s.priced ? '估算 ' + flMoney(s.usd, s.cny) : '花费估不出') + (miss ? `（${miss}）` : '');
}
// 第 12 条：网关实付是人民币（cny），按价目估的是美元（usd），分开写「$x + ¥y」不折算；旧服务端没有 cny 就只有美元
const flMoney = (usd, cny) => (typeof jvMoneyPair === 'function' ? jvMoneyPair(usd || 0, cny || 0) : flUsd(usd || 0));
// 成本月账（旧的 VPS 服务端不给 months，就不显示）
function flMonths(r) {
  if (!r.months) return '';
  const subs = r.subs || { items: [], total: 0, currency: '', hint: '' };
  return '<h4 style="margin:18px 0 6px">成本月账 <span class="small muted">按价目估算，订阅账号实际不按这个扣钱</span></h4>'
    + (subs.hint ? `<p class="small muted">${esc(subs.hint)}</p>` : '')
    + r.months.map((m) => {
      const re = m.rework, facts = [`派单 ${m.jobs}${m.chats ? ' · 对话 ' + m.chats + ' 轮' : ''}`];
      if (m.perJobUsd !== null) facts.push('每单估算 ' + flMoney(m.perJobUsd, m.perJobCny) +(m.perJobN < m.jobs ? `（只算查得到价的 ${m.perJobN} 单）` : ''));
      if (re.tokPct !== null) facts.push(`返工占派单 token ${re.tokPct}%${re.usdPct !== null ? '、花费 ' + re.usdPct + '%' : ''}${re.split ? `（${re.split} 单按轮数均摊）` : ''}`);
      if (subs.items.length) facts.push(`订阅费 ${subs.currency}${subs.total}${m.jobs ? '，每单 ' + subs.currency + (subs.total / m.jobs).toFixed(1) : ''}`);
      return `<div class="fl-use-w"><div class="row" style="margin:10px 0 6px;gap:8px"><b>${esc(m.key)}</b>${m.partial ? '<span class="small muted">还没过完</span>' : ''}
        <span class="small muted" style="margin-left:auto">${esc((facts.join(' · ') + flSpend(m.total)))}</span></div>
      <table class="files"><thead><tr><th>执行者</th><th>模型</th><th class="r">单数</th><th class="r">tokens</th><th class="r">估算花费</th></tr></thead><tbody>${m.rows.map((x) => `<tr>
        <td>${esc(x.name)}</td><td class="mono">${esc(x.model || '默认模型')}</td><td class="r">${x.n}${x.unit === '轮' ? ' 轮' : ''}</td><td class="r">${x.in + x.out ? flTok(x.in + x.out) : '—'}</td>
        <td class="r">${x.usd !== null || x.cny ? flMoney(x.usd, x.cny) : x.unknown ? '未知' : '没报用量'}</td></tr>`).join('')}</tbody></table></div>`;
    }).join('');
}
$('#fl-use-w') && $('#fl-use-w').addEventListener('change', (e) => { store.set('flUseW', Number(e.target.value)); loadUsage(); });

// ---------------------------------------------------------------- 定时任务（到点按存好的设置派一单；北京时间）
const FL_SCH = { list: [] };
const flBj = (t) => { const d = new Date(t + 8 * 3600e3); return `${d.getUTCMonth() + 1}-${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
async function loadSched() {
  try { Object.assign(FL_SCH, await vps('/flow/schedules')); } catch (e) { $('#fl-sch').innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`; return; }
  const name = Object.fromEntries(((FL.st && FL.st.executors) || []).map((e) => [e.id, e.name]));
  $('#fl-sch').innerHTML = FL_SCH.list.length ? FL_SCH.list.map((s) => `
    <div class="fl-job"><div class="fl-jh">
      <span class="badge ${s.on ? 'ok' : 'off'}">${s.on ? '开着' : '停用'}</span>
      <b class="fl-t">${esc(s.title)}</b>
      <span class="badge">${esc(s.whenText)}</span>
      ${s.job.pipe ? '<span class="badge pro">跑流程</span>' : `<span class="badge">${esc(name[s.job.executor] || s.job.executor)}${s.job.model ? ' · ' + esc(s.job.model.split('/').pop()) : ''}</span>
      <span class="badge">${s.job.mode === 'write' ? (s.job.needs_approval ? '可改文件 · 先给我看' : '可改文件') : '只读'}</span>`}
      ${s.check ? `<span class="badge pro" title="${esc(s.check)}">盯检查</span>` : ''}
      ${s.by === 'claude' ? '<span class="badge pro">Claude 建的</span>' : ''}
      <span class="small muted fl-meta">${esc((s.job.cwd || '').replace(/^\/home\/[^/]+/, '~'))}${s.on && s.next ? ' · 下次 ' + flBj(s.next) : ''}${s.lastAt ? ' · 上次 ' + flAgo(s.lastAt) + (s.checking ? '（正在检查）' : s.lastSt ? '（' + (FL_ST[s.lastSt] || [s.lastSt])[0] + '）' : '') : ''}</span>
      <span class="row" style="margin:0 0 0 auto;gap:4px">
        <button class="btn sm" data-act="fl-sch-do" data-a="${s.on ? 'disable' : 'enable'}" data-id="${s.id}">${s.on ? '停用' : '启用'}</button>
        <button class="btn sm" data-act="fl-sch-do" data-a="run" data-id="${s.id}">现在跑一次</button>
        ${s.job.pipe ? '' : `<button class="btn sm" data-act="fl-sch-load" data-id="${s.id}">载入表单</button>`}
        <button class="btn sm danger" data-act="fl-sch-do" data-a="delete" data-id="${s.id}">删除</button>
      </span></div>
      ${s.check ? `<div class="small muted">检查：<code>${esc(s.check)}</code>${s.lastCheck ? ` · 上次${s.lastCheck.code === 0 ? '通过，没派单' : `没通过（退出码 ${s.lastCheck.code}）`}` : ''}</div>` : ''}
      ${s.note ? `<div class="fl-why">⚠ ${esc(s.note)}</div>` : ''}
    </div>`).join('') : '<p class="muted">还没有定时任务。在上面填好任务，点「存成定时任务」；或者跟 Claude 说「每个工作日早上 9 点让 Codex 检查一遍 xx」。</p>';
  if (FL_SCH.wakes) $('#fl-sch').innerHTML += bdScheduleGroup(FL_SCH.wakes);
}
// 正在改哪条定时任务：按钮跟着变「更新」，旁边给「取消编辑」退回新建（表单内容留着）
function flSchEdit(id) {
  FL_SCH.edit = id; $('#fl-sch-btn').textContent = id ? '更新定时任务' : '存成定时任务';
  const cancel = $('#fl-sch-cancel'); if (cancel) cancel.hidden = !id;
}
Object.assign(ACTS, {
  'fl-sch-cancel': () => { flSchEdit(null); toast('已退出编辑：表单内容还在，再点「存成定时任务」会新建一条', 'ok'); },
  'fl-sch-save': async () => {
    const executor = flExecOf(), cwd = $('#fl-cwd').value.trim(), prompt = $('#fl-prompt').value.trim();
    if (!prompt) return toast('先在上面写任务说明', 'err');
    if (!$('#fl-target').value && !cwd) return toast('先填目录', 'err');
    const editing = FL_SCH.list.find((x) => x.id === FL_SCH.edit);
    const w = editing ? editing.when : { kind: 'daily', at: '09:00', days: [] };
    const freq0 = w.kind === 'every' ? 'every' : (w.days || []).join() === '1,2,3,4,5' ? 'work' : (w.days || []).join() === '0,6' ? 'weekend' : 'daily';
    const v = await ask(editing ? `更新定时任务「${editing.title}」` : '存成定时任务', {
      html: '到点按上面表单的设置自动派一单（时间按北京时间）。连续失败 3 次会自动停用。<br>填了检查命令就只在检查没通过时派单（没填验收命令就拿它验收），连续几次派单都没修好会停用。' + (FL.mode === 'write' ? '<br>可改文件的定时任务默认先等你批准再合并（表单里的勾选为准）。' : '')
        + (FL.mode === 'write' && !$('#fl-verify').value.trim() && FL.st?.verifyFirst !== false ? '<br><b>注意：表单里没填验收命令。</b>下面检查命令也不填、这个目录又没存过验收命令的话，到点派的单会被拦下（自动派的写单必须带验收），连着几次就停用了。' : ''),
      fields: [
        { name: 'title', label: '名字', value: editing ? editing.title : prompt.split('\n')[0].slice(0, 40) },
        { name: 'freq', label: '频率', value: freq0, options: [['daily', '每天'], ['work', '工作日（周一到周五）'], ['weekend', '周末'], ['every', '每隔一段时间']] },
        { name: 'at', label: '几点（每天 / 工作日 / 周末时）', value: w.at || '09:00', placeholder: '09:00' },
        { name: 'mins', label: '间隔分钟（每隔一段时间时，至少 15）', value: w.mins ? String(w.mins) : '60', type: 'number' },
        { name: 'check', label: '检查命令（可选，盯测试用）：到点先在目录里跑，通过就不派单，没通过才把输出交给执行者', value: editing ? editing.check || '' : '', placeholder: '例如 npm test' },
      ],
      ok: editing ? '更新' : '保存',
    });
    if (!v) return;
    const body = { action: 'save', id: editing ? editing.id : undefined, title: v.title, check: v.check, executor, cwd, prompt, mode: FL.mode, model: $('#fl-model').value, effort: $('#fl-effort').value, level: $('#fl-level').value };
    if ($('#fl-target').value) {
      [body.node, body.project] = $('#fl-target').value.split('/');
      if ($('#fl-tag')?.value && selectedNode()?.tags?.includes($('#fl-tag').value)) { body.nodeTag = $('#fl-tag').value; delete body.node; }
      body.subdir = $('#fl-subdir').value.trim(); delete body.cwd;
      if (selectedNode()?.selectAccount && !$('#fl-acc-l').hidden) body.account = $('#fl-acc').value;
    } else if (executor === 'codex') body.account = $('#fl-acc').value;
    if (FL.mode === 'write') { body.verify = selectedNode()?.requiresApproval ? $('#fl-verify').value : $('#fl-verify').value.trim(); body.needs_approval = $('#fl-appr').checked; body.retries = Number($('#fl-retries').value); }
    Object.assign(body, flFormSource());
    if (v.freq === 'every') body.every_minutes = Number(v.mins);
    else { body.at = v.at; body.days = v.freq === 'work' ? [1, 2, 3, 4, 5] : v.freq === 'weekend' ? [0, 6] : []; }
    const r = await vps('/flow/schedules', { method: 'POST', body });
    flSchEdit(null);
    toast(`已保存：${r.whenText}，下次 ${flBj(r.next)}`, 'ok');
    loadSched();
  },
  'fl-sch-do': async (b) => {
    const a = b.dataset.a, s = FL_SCH.list.find((x) => x.id === b.dataset.id);
    if (a === 'delete' && !(await ask(`删除定时任务「${s ? s.title : ''}」？`, { text: '已经派出去的任务记录不受影响。', ok: '删除' }))) return;
    const r = await vps('/flow/schedules', { method: 'POST', body: { action: a, id: b.dataset.id } });
    if (a === 'delete' && FL_SCH.edit === b.dataset.id) flSchEdit(null); // 正在改的那条删掉了，不能还挂着「更新」
    if (a === 'run' && r.checking) { toast('正在跑检查命令，通过就不派单，没通过才派', 'ok'); loadSched(); setTimeout(loadSched, 8000); return; }
    if (a === 'run') { toast('已派出', 'ok'); if (r.run) loadPipes(); else { FL.open = r.id; loadFlow(); } }
    loadSched();
  },
  'fl-sch-load': (b) => {
    const s = FL_SCH.list.find((x) => x.id === b.dataset.id); if (!s) return;
    flFill(s.job);
    flSchEdit(s.id);
    $('#fl-prompt').scrollIntoView({ block: 'center' });
    toast('已载入。改好后点「更新定时任务」；直接「派单」就是按这个设置手动跑一单', 'ok');
  },
});

// ---------------------------------------------------------------- 和主控 Claude 对话（后端 remote/flow-chat.js）
const FC = { id: store.get('fcId', ''), msgs: [], n: 0, running: false, poll: 0, list: [], slot: '', model: '', ev: [], quota: null };
const fcTime = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0'); };
const fcModel = (m) => { m = String(m || ''); const k = /opus/i.test(m) ? 'Opus' : /sonnet/i.test(m) ? 'Sonnet' : /haiku/i.test(m) ? 'Haiku' : /fable/i.test(m) ? 'Fable' : ''; return k || m.replace(/^claude-/, ''); };
// 回复里给出 permissions.allow 的 JSON 时，代码块下面挂「一键加入 / 挑选加入」（docs/acceptance/allow-list.md）
const FC_SET_RE = /(?:~|\/home\/[\w.-]+)?[\w./-]*\/?\.claude(?:-[\w-]+)?\/settings(?:\.local)?\.json/;
function fcAllowBar(code, file) {
  let o; try { o = JSON.parse(code); } catch { return ''; }
  const p = o && typeof o === 'object' ? o.permissions : null;
  const rules = p && Array.isArray(p.allow) ? [...new Set(p.allow.filter((x) => typeof x === 'string' && x))] : [];
  if (!rules.length) return '';
  const other = ['deny', 'ask'].some((k) => Array.isArray(p[k]) && p[k].length);
  return `<div class="fc-allow" data-allow="${esc(JSON.stringify({ rules, file, other }))}"><button class="btn sm primary" data-fc-allow="all">一键加入白名单</button><button class="btn sm" data-fc-allow="pick">挑选加入…</button><span class="small muted">${rules.length} 条规则</span></div>`;
}
// 够用的 Markdown：代码块、行内代码、粗体、列表、标题
function fcMd(src, { allow = false } = {}) {
  const out = []; let list = null, code = null, near = '';
  const inl = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(src).split('\n')) {
    if (code !== null) { if (/^```/.test(line)) { out.push(`<pre>${esc(code.join('\n'))}</pre>` + (allow ? fcAllowBar(code.join('\n'), near) : '')); code = null; } else code.push(line); continue; }
    const pm = line.match(FC_SET_RE); if (pm) near = pm[0];
    if (/^```/.test(line)) { close(); code = []; continue; }
    let m;
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inl(m[1])}</li>`); continue; }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inl(m[1])}</li>`); continue; }
    close();
    if ((m = line.match(/^#{1,4}\s+(.*)$/))) { out.push(`<p><b>${inl(m[1])}</b></p>`); continue; }
    if (line.trim()) out.push(`<p>${inl(line)}</p>`);
  }
  if (code !== null) out.push(`<pre>${esc(code.join('\n'))}</pre>`);
  close();
  return out.join('');
}
function fcSlots() {
  const sel = $('#fc-slot'); if (!sel) return;
  const slots = (FL.link || []).map((s) => s.slot);
  const cur = sel.value || 'auto';
  sel.innerHTML = '<option value="auto">自动挑账号</option>' + (slots.length ? slots : ['default']).map((s) => `<option value="${esc(s)}">Claude · ${esc(s)}</option>`).join('');
  sel.value = slots.includes(cur) ? cur : 'auto';
}
const FC_MODELS = [['', '模型：账号默认'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5（快、省）'], ['claude-fable-5-2', 'Fable 5.2（要额外额度）']];
const FC_ALIAS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2', default: '', '默认': '' };
function fcModels(v) {
  const sel = $('#fc-model'); if (!sel) return;
  const opts = FC_MODELS.some(([id]) => id === v) || !v ? FC_MODELS : [...FC_MODELS, [v, v]];
  sel.innerHTML = opts.map(([id, l]) => `<option value="${esc(id)}">${esc(l)}</option>`).join('');
  sel.value = v || '';
}
// 输入 / 弹出的命令：内置的在页面上处理；账号 / 项目里的自定义命令和 skill 原样交给 Claude
const FC_BUILTIN = [
  ['model', '换模型：/model opus | sonnet | haiku | fable | default'], ['new', '开新对话'], ['clear', '同 /new'], ['stop', '停止当前回复'],
  ['resend', '把上一条消息重发一次'], ['cost', '这个对话花了多少'], ['jobs', '让 Claude 汇报工作流里的任务'], ['help', '列出所有命令'],
];
FC.cmds = [];
async function fcLoadCmds() {
  FC.cmdsAt = Date.now();
  try { FC.cmds = (await vps(`/flow/chat-cmds?slot=${encodeURIComponent(FC.slot || ($('#fc-slot').value === 'auto' ? 'default' : $('#fc-slot').value) || 'default')}&cwd=${encodeURIComponent($('#fl-cwd').value.trim())}`)).list; } catch { FC.cmds = []; }
}
async function fcInit() {
  fcSlots(); fcModels(store.get('fcModel', '')); fcLoadCmds();
  await fcLoadList();
  if (FC.id && FC.list.some((c) => c.id === FC.id)) await fcLoad(true); else { FC.id = ''; fcRender(); }
}
async function fcLoadList() {
  try { FC.list = (await vps('/flow/chats')).list; } catch { FC.list = []; }
  $('#fc-list').innerHTML = '<option value="">（新对话）</option>' + FC.list.map((c) => `<option value="${c.id}">${esc(c.title)} · ${flAgo(c.upd)}</option>`).join('');
  $('#fc-list').value = FC.id;
  $('#fc-del').hidden = !FC.id;
  agRenderChats(); agRenderProj();
}
async function fcLoad(full) {
  if (!FC.id) return;
  if (full) { FC.msgs = []; FC.n = 0; FC.ev = []; }
  let d;
  try { d = await vps(`/flow/chat?id=${FC.id}&after=${FC.n}`); } catch (e) { toast(friendlyErr(e), 'err'); return; }
  if (d.id !== FC.id) return;
  if (!full && d.autoNext) { FC.id = d.autoNext; store.set('fcId', FC.id); await fcLoadList(); return fcLoad(true); }
  for (const m of d.msgs) { FC.msgs.push(m); FC.n = Math.max(FC.n, m.n); }
  const was = FC.running; const wasQ = (FC.queue || []).join('\n');
  FC.running = d.running; FC.slot = d.slot; FC.model = d.model || FC.model; FC.queue = d.queue || [];
  if (full) { fcModels(d.pick || ''); $('#fc-fixed').checked = Boolean(d.fixed); }
  if (full || d.msgs.length || was !== d.running || wasQ !== FC.queue.join('\n')) fcRender();
  if (full) fcQuota();
  if (FC.running) fcPoll(); else if (was) { loadFlow(); fcQuota(); }
}
function fcPoll() {
  clearTimeout(FC.poll);
  FC.poll = setTimeout(async () => {
    if (S.page !== 'flow' || !FC.id) return;
    await fcLoad(false);
    if (FC.running && (FC.tick = (FC.tick || 0) + 1) % 3 === 0) loadFlow(); // 它派的单页面上也跟着刷新
  }, 1000);
}
async function fcQuota() {
  const slot = FC.slot || $('#fc-slot').value;
  if (!slot || slot === 'auto') { FC.quota = null; return fcRenderQuota(); }
  try { FC.quota = { slot, u: await vps('/usage?slot=' + encodeURIComponent(slot)) }; } catch { FC.quota = null; }
  fcRenderQuota();
}
function fcRenderQuota() {
  const el = $('#fc-quota'); if (!el) return;
  const q = FC.quota, d = q && q.u && q.u.data;
  if (!d || !d.five_hour) { el.hidden = true; return; }
  const left = (x) => (x ? Math.max(0, Math.round(100 - x.utilization)) : null);
  const h5 = left(d.five_hour), d7 = left(d.seven_day);
  el.hidden = false;
  // 额度紧（5h 剩不到 30% 或周剩不到 10%）时给「用别的账号接着」：新开对话 + 自动交接，换号还是用户点
  const tight = h5 < 30 || (d7 != null && d7 < 10);
  const others = FC.id && tight ? (FL.link || []).map((s) => s.slot).filter((s) => s !== q.slot).slice(0, 3) : [];
  el.innerHTML = `<i class="fc-qdot ${h5 < 10 ? 'bad' : h5 < 30 ? 'warn' : ''}"></i><b>${esc(q.slot)}</b><span>5h 剩${h5}%</span>${d7 != null ? `<span>· 7d 剩${d7}%</span>` : ''}<span class="fc-qbar"><i style="width:${h5}%"></i></span>`
    + others.map((s) => `<button class="fc-ho" data-act="fc-handoff" data-slot="${esc(s)}" title="用 Claude 账号 ${esc(s)} 新开一个对话，自动带上这里最后几轮和工作流现状">用 ${esc(s)} 接着</button>`).join('');
  el.title = `Claude 账号 ${q.slot} 的额度（点一下刷新）`;
}
function fcRender() {
  const box = $('#fc-msgs'); if (!box) return;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  $('#fc-meta').textContent = FC.id ? `${FC.slot ? 'Claude · ' + FC.slot : ''}${FC.model ? ' · ' + fcModel(FC.model) : ''}` : '';
  $('#fc-slot').disabled = Boolean(FC.id);
  agRenderChats();
  fcBtns();
  const cards = typeof rtChatCards === 'function' ? rtChatCards(FC.id) : []; // 这个对话里派出去的单：实时线路卡
  if (typeof RT !== 'undefined') RT.cardKeys = cards.map((c) => c.key).join();
  const items = [...FC.msgs, ...FC.ev, ...cards].sort((a, b) => a.t - b.t);
  if (!items.length) {
    box.innerHTML = `<div class="fc-quota" id="fc-quota" data-act="fc-quota" hidden></div>${agWelcome()}`;
    fcRenderQuota(); return;
  }
  let prev = '';
  const html = items.map((m) => {
    const copy = m.n ? `<button class="fc-copy" data-act="fc-copy" data-n="${m.n}" title="复制">⧉</button>` : '';
    let h = '';
    if (m.role === 'user') h = `<div class="fc-row u"><div class="fc-m user">${fcMd(m.text)}</div><div class="fc-foot">${copy}<span>${fcTime(m.t)}</span></div></div>`;
    else if (m.role === 'assistant') {
      h = `<div class="fc-row a">${prev === 'assistant' || prev === 'tool' ? '' : '<div class="fc-who"><span class="fc-av">✳</span><b>Claude</b></div>'}<div class="fc-body">${fcMd(m.text, { allow: true })}</div><div class="fc-foot">${copy}${m.model ? `<span>${esc(fcModel(m.model))}${m.why ? ' · ' + esc(m.why) : ''}</span>` : ''}<span>${fcTime(m.t)}</span></div></div>`;
    } else if (m.role === 'tool') h = `<div class="fc-tool">${prev === 'user' ? '<div class="fc-who"><span class="fc-av">✳</span><b>Claude</b></div>' : ''}<span>${esc(m.text)}</span></div>`;
    else if (m.role === 'card') h = `<div class="fc-card" data-rt-card="${m.key}">${rtCardHtml(m.key)}</div>`;
    else if (m.job) h = `<div class="fc-sys job">${esc(m.text)}<button class="link" data-act="fc-ask" data-id="${m.job}">让 Claude 看看</button><button class="link" data-act="fc-job" data-id="${m.job}">详情</button></div>`;
    else if (m.fix === 'model') h = `<div class="fc-sys">${esc(m.text)}<button class="btn sm primary" data-act="fc-fix" data-m="claude-opus-5-5">换成 Opus 5.5 重发</button><button class="btn sm" data-act="fc-fix" data-m="claude-sonnet-5-5">换成 Sonnet 5.5 重发</button></div>`;
    else h = `<div class="fc-sys${m.err ? ' err' : ''}">${m.err ? '⚠ ' : ''}${esc(m.text)}</div>`;
    prev = m.role;
    return h;
  }).join('');
  box.innerHTML = `<div class="fc-quota" id="fc-quota" data-act="fc-quota" hidden></div>${html}${FC.running ? '<div class="fc-typing"><span class="fc-av">✳</span> Claude 正在处理…</div>' : ''}${(FC.queue || []).map((q, i) => `<div class="fc-q"><span class="fc-qn">排队 ${i + 1}</span><span class="fc-qt">${esc(q)}</span><button class="link" data-act="fc-unq" data-i="${i}" title="不发这条了">取消</button></div>`).join('')}`;
  fcRenderQuota();
  if (near || FC.running) box.scrollTop = box.scrollHeight;
}
// 任务状态变了：对话里冒一条提示（只在本页显示，不进 Claude 的记录；Claude 下一条消息会经钩子自动知道）
function fcJobEvents(prev) {
  if (!prev || !FL.st) return;
  for (const j of FL.st.jobs) {
    const was = prev[j.id];
    if (!was || was === j.status) continue;
    if (!['applied', 'awaiting', 'done', 'failed', 'conflict'].includes(j.status)) continue;
    const name = (FL.st.executors.find((e) => e.id === j.executor) || {}).name || j.executor;
    FC.ev.push({ t: Date.now(), role: 'sys', job: j.id, text: `● ${name}「${j.title}」${(FL_ST[j.status] || [j.status])[0]}${j.status === 'awaiting' && j.risk.length ? '：' + j.risk[0] : ''}` });
  }
  fcRender();
}
function fcNote(text) { FC.ev.push({ t: Date.now(), role: 'sys', text }); fcRender(); }
async function fcSetModel(v) {
  store.set('fcModel', v); fcModels(v);
  if (FC.id) await vps('/flow/chat', { method: 'POST', body: { action: 'set', id: FC.id, model: v } });
}
async function fcCommand(text) {
  const m = text.match(/^\/(\S+)\s*([\s\S]*)$/); if (!m) return false;
  const [, cmd, arg] = m;
  if (cmd === 'model') {
    if (!arg.trim()) { fcNote('可选模型：' + FC_MODELS.slice(1).map(([id, l]) => l + '（/model ' + id.replace(/^claude-|-\d.*$/g, '') + '）').join('、') + '；/model default 回到账号默认。'); return true; }
    const k = arg.trim().toLowerCase().replace(/\s+/g, '');
    const v = k in FC_ALIAS ? FC_ALIAS[k] : (FC_MODELS.find(([id, l]) => l.toLowerCase().replace(/\s+/g, '').startsWith(k)) || [arg.trim()])[0];
    await fcSetModel(v);
    fcNote('已切换模型：' + ((FC_MODELS.find(([id]) => id === v) || [, v])[1] || '账号默认') + '，下一条消息起生效。');
    return true;
  }
  if (cmd === 'new' || cmd === 'clear') { ACTS['fc-new'](); return true; }
  if (cmd === 'stop') { if (FC.running) await vps('/flow/chat', { method: 'POST', body: { action: 'stop', id: FC.id } }); fcLoad(false); return true; }
  if (cmd === 'resend') { const u = [...FC.msgs].reverse().find((x) => x.role === 'user'); if (!u) fcNote('还没有可以重发的消息'); else await fcSend(u.text, true); return true; }
  if (cmd === 'cost') { const d = FC.id ? await vps('/flow/chat?id=' + FC.id + '&after=999999') : null; fcNote(d ? `这个对话累计约 $${(d.cost || 0).toFixed(4)}（订阅账号按额度算，这个数只作参考）` : '还没开始对话'); return true; }
  if (cmd === 'jobs') { await fcSend('用 jobs 工具看一下工作流现在的任务，简短汇报：哪些在跑、哪些等我批准、哪些做完了。', true, false, 'jobs'); return true; }
  if (cmd === 'help') { fcNote('内置命令：' + FC_BUILTIN.map(([n, d]) => '/' + n + ' ' + d).join('；') + (FC.cmds.length ? '。另外还有 ' + FC.cmds.length + ' 个自定义命令 / skill，输入 / 就能看到，会原样交给 Claude。' : '。')); return true; }
  return false; // 不认识的（自定义命令、skill）原样交给 Claude
}
function fcBtns() {
  const btn = $('#fc-send'); if (!btn) return;
  const has = Boolean($('#fc-text').value.trim());
  const stop = FC.running && !has;
  btn.textContent = !FC.running ? '发送' : has ? '排队' : '停止';
  btn.title = !FC.running ? '' : has ? '等它说完这一轮自动发（Enter）' : '停掉这一轮回复';
  btn.classList.toggle('danger', stop); btn.classList.toggle('primary', !stop);
  $('#fc-steer').hidden = !(FC.running && has);
}
async function fcSend(text, raw, steer, kind) {
  text = (text || '').trim(); if (!text) return;
  if (!raw && text.startsWith('/') && await fcCommand(text)) return;
  const body = { action: 'send', id: FC.id || undefined, text, model: $('#fc-model').value, fixed: $('#fc-fixed').checked, kind, steer: Boolean(steer) || undefined };
  if (!FC.id) { body.cwd = $('#fl-cwd').value.trim() || '~'; body.slot = $('#fc-slot').value; }
  const r = await vps('/flow/chat', { method: 'POST', body });
  const isNew = FC.id !== r.id;
  FC.id = r.id; store.set('fcId', r.id);
  if (isNew) { FC.ev = []; FC.msgs = []; FC.n = 0; FC.slot = r.slot; await fcLoadList(); }
  await fcLoad(false);
}
Object.assign(ACTS, {
  'fc-send': async () => {
    const t = $('#fc-text'); const v = t.value;
    if (FC.running && !v.trim()) { await vps('/flow/chat', { method: 'POST', body: { action: 'stop', id: FC.id } }); return fcLoad(false); }
    t.value = ''; fcBtns();
    try { await fcSend(v); if (FC.running) toast('已排队，它说完这一轮就发', 'ok'); } catch (e) { t.value = v; fcBtns(); throw e; }
  },
  'fc-steer': async () => {
    const t = $('#fc-text'); const v = t.value; if (!v.trim()) return;
    t.value = ''; fcBtns();
    try { await fcSend(v, false, true); } catch (e) { t.value = v; fcBtns(); throw e; }
  },
  'fc-unq': async (b) => {
    try { await vps('/flow/chat', { method: 'POST', body: { action: 'unqueue', id: FC.id, i: Number(b.dataset.i) } }); } catch (e) { toast(friendlyErr(e), 'err'); }
    fcLoad(false);
  },
  'fc-new': () => { $('#fc-slot').value = 'auto'; $('#fc-fixed').checked = false; agView('chat'); clearTimeout(FC.poll); FC.id = ''; store.set('fcId', ''); FC.msgs = []; FC.ev = []; FC.n = 0; FC.running = false; FC.model = ''; FC.slot = ''; fcLoadList(); fcRender(); fcQuota(); $('#fc-text').focus(); },
  'fc-del': async () => {
    if (!FC.id || !(await ask('删除这个对话？', { text: '只删控制台里的记录；派出去的任务不受影响。', ok: '删除' }))) return;
    await vps('/flow/chat', { method: 'POST', body: { action: 'delete', id: FC.id } });
    ACTS['fc-new']();
  },
  'fc-copy': (b) => { const m = FC.msgs.find((x) => x.n === Number(b.dataset.n)); if (m) navigator.clipboard.writeText(m.text).then(() => toast('已复制', 'ok')); },
  'fc-ask': (b) => fcSend(`任务 ${b.dataset.id} 有结果了，看一下，跟我说说怎么样、下一步该做什么。`),
  'fc-job': (b) => { if (flInLoop()) return flOpenJob(b.dataset.id); FL.open = b.dataset.id; renderFlowJobs(); loadFlowJob(b.dataset.id); const el = $(`.fl-job[data-id="${b.dataset.id}"]`); if (el) el.scrollIntoView({ block: 'center' }); },
  'fc-quota': () => fcQuota(),
  'fc-fix': async (b) => { await fcSetModel(b.dataset.m); await fcCommand('/resend'); },
  'fc-pick': (b) => fcPick(Number(b.dataset.i)),
  'fc-handoff': async (b) => {
    const slot = b.dataset.slot;
    if (!FC.id || !(await ask(`用 Claude 账号 ${slot} 接着做？`, { text: '会新开一个对话，第一条自动带上这里最后几轮和工作流现状，新账号读完先说清待办。已派的单照跑，旧对话留着。', ok: '接着做' }))) return;
    let r; try { r = await vps('/flow/chat', { method: 'POST', body: { action: 'handoff', id: FC.id, slot } }); } catch (e) { return toast(friendlyErr(e), 'err'); }
    toast(`已用 ${slot} 开了接手对话`, 'ok');
    clearTimeout(FC.poll); FC.id = r.id; FC.slot = r.slot; FC.msgs = []; FC.n = 0; store.set('fcId', FC.id);
    await fcLoadList(); agView('chat'); fcLoad(true);
  },
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'fc-list') { clearTimeout(FC.poll); FC.id = e.target.value; store.set('fcId', FC.id); $('#fc-del').hidden = !FC.id; if (FC.id) fcLoad(true); else ACTS['fc-new'](); }
  if (e.target.id === 'fc-auto') vps('/flow/config', { method: 'POST', body: { chat_auto: e.target.checked } }).then(() => toast(e.target.checked ? '轻活会换便宜模型' : '已关掉：都用选的模型', 'ok')).catch((err) => { e.target.checked = !e.target.checked; toast(friendlyErr(err), 'err'); });
  if (e.target.id === 'fc-fixed' && FC.id) vps('/flow/chat', { method: 'POST', body: { action: 'set', id: FC.id, fixed: e.target.checked } }).catch((err) => toast(friendlyErr(err), 'err'));
  if (e.target.id === 'fc-slot') { fcQuota(); fcLoadCmds(); }
  if (e.target.id === 'fc-model') fcSetModel(e.target.value).then(() => fcNote('已切换模型：' + (e.target.selectedOptions[0] || {}).textContent + '，下一条消息起生效。')).catch((err) => toast(friendlyErr(err), 'err'));
});
function fcPopItems() {
  const v = $('#fc-text').value;
  const at = fcAtItems(); if (at) return at;
  const m = v.match(/^\/(\S*)$/);
  if (!m) return null;
  const q = m[1].toLowerCase();
  const all = [...FC_BUILTIN.map(([name, desc]) => ({ name, desc, kind: '内置' })), ...FC.cmds];
  return all.filter((c) => c.name.toLowerCase().includes(q)).sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q)).slice(0, 40);
}
function fcPop() {
  const pop = $('#fc-pop'); const items = fcPopItems();
  FC.pop = items && items.length ? items : null;
  if (!FC.pop) { pop.hidden = true; pop.innerHTML = ''; return; }
  FC.popI = Math.min(FC.popI || 0, FC.pop.length - 1);
  pop.hidden = false;
  pop.innerHTML = FC.pop.map((c, i) => `<div class="fc-pi ${i === FC.popI ? 'on' : ''}" data-act="fc-pick" data-i="${i}"><b>${c.at ? esc(c.label) : '/' + esc(c.name)}</b><span>${esc(c.desc || '')}</span><small>${esc(c.at ? c.small || '' : c.kind === 'skill' ? 'skill' : c.kind === '内置' ? '' : c.where + '命令')}</small></div>`).join('');
  const on = pop.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' });
}
function fcPick(i) {
  const c = FC.pop && FC.pop[i]; if (!c) return;
  const t = $('#fc-text');
  if (c.at) {
    // 把光标前的 @词 换成选中的；目录以 / 结尾时不加空格、接着列下一层
    const pos = t.selectionStart, before = t.value.slice(0, pos).replace(/@\S*$/, '@' + c.ins), after = t.value.slice(pos);
    t.value = before + (c.more ? '' : ' ') + after.replace(/^\s+/, ''); const np = before.length + (c.more ? 0 : 1);
    t.focus(); t.setSelectionRange(np, np); FC.popI = 0;
    if (c.more) { fcPop(); return; }
    FC.pop = null; $('#fc-pop').hidden = true; return;
  }
  t.value = '/' + c.name + ' '; t.focus(); FC.pop = null; $('#fc-pop').hidden = true;
}
document.addEventListener('input', (e) => {
  if (e.target.id !== 'fc-text') return;
  FC.popI = 0; fcPop(); fcBtns();
  // 打开页面时隧道可能还没通，命令列表是空的：输入 / 时再取一次（最多 10 秒一次）
  if (e.target.value === '/' && !FC.cmds.length && Date.now() - (FC.cmdsAt || 0) > 10000) fcLoadCmds().then(fcPop);
});
document.addEventListener('keydown', (e) => {
  if (e.target.id === 'fc-text' && FC.pop && !$('#fc-pop').hidden) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); FC.popI = (FC.popI + (e.key === 'ArrowDown' ? 1 : -1) + FC.pop.length) % FC.pop.length; fcPop(); return; }
    if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') {
      e.preventDefault();
      const c = FC.pop[FC.popI];
      // 不带参数的内置命令选中就直接执行
      if (e.key === 'Enter' && c.kind === '内置' && ['new', 'clear', 'stop', 'resend', 'cost', 'jobs', 'help'].includes(c.name)) { $('#fc-text').value = ''; $('#fc-pop').hidden = true; FC.pop = null; fcCommand('/' + c.name).catch((err) => toast(friendlyErr(err), 'err')); return; }
      fcPick(FC.popI); return;
    }
    if (e.key === 'Escape') { $('#fc-pop').hidden = true; FC.pop = null; return; }
  }
  if (e.target.id === 'fc-text' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if ($('#fc-text').value.trim()) ACTS[FC.running && (e.ctrlKey || e.metaKey) ? 'fc-steer' : 'fc-send']().catch((err) => toast(friendlyErr(err), 'err')); }
});

// ---------------------------------------------------------------- 对话框：贴图 / 拖图 / 选图，语音输入
// 图片传到 VPS（和终端粘贴截图同一个地方，3 天清），把路径填进输入框；主控 Claude 有 Read 工具，能自己看图。
async function fcImages(files) {
  const ta = $('#fc-text');
  for (const f of files) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) { toast('只支持 png / jpg / webp / gif：' + (f.name || f.type), 'err'); continue; }
    ta.classList.add('busy');
    try {
      const r = await sendImage(f, 'file');
      const s = ta.selectionStart, ins = (s && !/\s$/.test(ta.value.slice(0, s)) ? ' ' : '') + `（图片：${r.path}）`;
      ta.setRangeText(ins, s, ta.selectionEnd, 'end'); ta.focus();
      toast('图片已上传，路径已填进输入框', 'ok');
    } catch (err) { toast('图片没传上去：' + err.message, 'err'); }
    ta.classList.remove('busy');
  }
}
document.addEventListener('paste', (e) => {
  if (e.target.id !== 'fc-text') return;
  const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); fcImages(files); }
});
document.addEventListener('dragover', (e) => { if (e.target.id === 'fc-text') { e.preventDefault(); e.target.classList.add('drop'); } });
document.addEventListener('dragleave', (e) => { if (e.target.id === 'fc-text') e.target.classList.remove('drop'); });
document.addEventListener('drop', (e) => {
  if (e.target.id !== 'fc-text') return;
  e.target.classList.remove('drop');
  const files = [...((e.dataTransfer && e.dataTransfer.files) || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); fcImages(files); }
});
$('#fc-file') && $('#fc-file').addEventListener('change', (e) => { const fl = [...e.target.files]; e.target.value = ''; if (fl.length) fcImages(fl); });
// 语音：本机窗口里用本机识别（voice.js，和 Code 页同一套：麦克风 + 听写选项，说完插到光标处、不自动发）。
// 浏览器自带的在线识别在回环窗口（WebView2）里一开始就报 network，只留给不是本机窗口的情况（比如手机浏览器）兜底。
typeof window !== 'undefined' && window.LPV && window.LPV.mount($('#fc-voice'), { input: () => $('#fc-text'), onSync: (on) => { const b = $('#fc-mic'); if (b) b.hidden = on; } });
const FC_MIC = { rec: null, base: '', at: 0 };
function fcMicStop() { if (FC_MIC.rec) { try { FC_MIC.rec.stop(); } catch { /* 已停 */ } } }
function fcMic() {
  if (FC_MIC.rec) return fcMicStop();
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return toast('这个浏览器不支持语音识别（用 Edge 或 Chrome）', 'err');
  const ta = $('#fc-text'), btn = $('#fc-mic');
  const rec = new SR();
  rec.lang = 'zh-CN'; rec.continuous = true; rec.interimResults = true;
  FC_MIC.rec = rec; FC_MIC.base = ta.value; FC_MIC.at = ta.selectionEnd ?? ta.value.length;
  const head = FC_MIC.base.slice(0, FC_MIC.at), tail = FC_MIC.base.slice(FC_MIC.at);
  rec.onresult = (ev) => {
    let fin = '', tmp = '';
    for (let i = 0; i < ev.results.length; i++) { const t = ev.results[i][0].transcript; if (ev.results[i].isFinal) fin += t; else tmp += t; }
    ta.value = head + fin + tmp + tail;
    const p = (head + fin + tmp).length; ta.setSelectionRange(p, p);
  };
  rec.onerror = (ev) => {
    const m = { 'not-allowed': '没有麦克风权限（在地址栏左边的锁图标里允许麦克风）', 'service-not-allowed': '没有麦克风权限', 'no-speech': '没听到声音', 'audio-capture': '找不到麦克风', network: '语音识别要联网（浏览器的在线识别服务连不上）' }[ev.error];
    toast('语音输入：' + (m || ev.error), 'err');
  };
  rec.onend = () => { FC_MIC.rec = null; btn.classList.remove('on'); btn.textContent = '语音'; ta.focus(); };
  try { rec.start(); } catch (err) { FC_MIC.rec = null; return toast('语音输入没打开：' + err.message, 'err'); }
  btn.classList.add('on'); btn.textContent = '■ 停止';
}
Object.assign(ACTS, { 'fc-mic': () => fcMic(), 'fc-img': () => $('#fc-file').click() });

// ---------------------------------------------------------------- 工作流小浮窗：收起 = 一格一个 AI 的小图标（状态点），展开 = 各家状态、额度、在跑的任务
// 可以拖动；位置、收起 / 展开都记住。远程桌面页不显示。
const FW_EX = [
  ['claude', 'Claude', '✳', '#d97757'], ['codex', 'Codex', '❂', '#10a37f'], ['cursor', 'Cursor', '◆', '#8b8b8b'],
  ['opencode', 'OpenCode', '▣', '#4f7cff'], ['grok', 'Grok', '⊘', '#9a9a9a'], ['agy', '反重力', 'Λ', '#7b61ff'],
];
// show：手动打开（只在工作流页显示，默认关）；有任务在跑 / 等你批准时自动弹出（哪个页面都弹），点 × 收起到下一次有新动静
const FW = { s: null, open: store.get('fwOpen', false), show: store.get('fwShow', false), dismiss: '', quota: {}, qAt: 0, busy: false };
function fwActiveKey() {
  const s = FW.s; if (!s) return '';
  const waits = (s.needs || []).filter((n) => n.kind === 'approve' || n.kind === 'pipe').map((n) => n.id);
  if (!s.live && !waits.length) return '';
  return (s.items || []).filter((j) => j.status !== 'awaiting').map((j) => j.id).concat(waits).sort().join(',') || 'live';
}
function fwVisible() {
  if (!FW.s || S.page === 'desktop') return false;
  if (FW.show && S.page === 'flow') return true;
  const k = fwActiveKey();
  return Boolean(k) && k !== FW.dismiss;
}
function fwShowBtn() {
  const b = $('#fw-show-btn'); if (!b) return;
  const auto = !FW.show && fwVisible();
  b.textContent = FW.show ? '关闭悬浮窗' : auto ? '悬浮窗（自动弹出中）' : '打开悬浮窗';
  b.classList.toggle('on', FW.show);
}
function fwState(id) {
  const s = FW.s; if (!s) return ['off', ''];
  if (id === 'claude') return FC.running ? ['busy', '在回复'] : (FL.link && FL.link.some((x) => x.linked) ? ['on', '主控 · 已接入'] : ['warn', '还没接入工作流']);
  if (id === 'agy' && (!S.features || S.features.term)) return ['manual', '只能手动（终端里交给它）'];
  const e = (s.executors || []).find((x) => x.id === id);
  if (!e || !e.installed) return ['off', '没装'];
  if (e.awaiting) return ['wait', `${e.awaiting} 单等批准`];
  if (e.running) return ['busy', `执行中 ×${e.running}`];
  return e.loggedIn ? ['on', '空闲'] : ['warn', '可能没登录'];
}
async function fwLoad() {
  const el = $('#fw');
  if (FW.busy) { FW.again = true; return; } // 正在取：取完再取一次，保证刚做的操作能反映出来
  if (!el || document.hidden || !S.ready || S.page === 'desktop') { if (el && S.page === 'desktop') el.hidden = true; return; }
  FW.busy = true;
  try { FW.s = await vps('/flow/summary'); if (FW.s && FW.s.needs) FW.s.needs = ndHeld(FW.s.needs); if (!FL.link) loadFlowLink().catch(() => {}); FW.stale = false; }
  catch { FW.stale = Boolean(FW.s); } // E8：偶尔一次读失败不清空上一份（手机「需要你处理」不再整块时有时无），下一轮读到就换新
  finally { FW.busy = false; }
  if (FW.again) { FW.again = false; return fwLoad(); }
  fwRender();
  if (FW.open && Date.now() - FW.qAt > 120e3) fwQuota();
}
async function fwQuota(force) {
  if (S.features && (!S.features.quotaProbe || !S.features.accounts)) return;
  FW.qAt = Date.now();
  const f = force ? '&force=1' : '';
  const jobs = [];
  for (const slot of (FL.link || [{ slot: 'default' }]).map((x) => x.slot)) jobs.push(vps('/usage?slot=' + encodeURIComponent(slot) + (force ? '&force=1' : '')).then((u) => ['claude', slot, u]).catch((e) => ['claude', slot, { error: friendlyErr(e) }]));
  for (const tool of ['codex', 'agy']) {
    jobs.push(vps('/ai/accounts?tool=' + tool).then(async (L) => {
      const out = [];
      for (const a of L.accounts || []) out.push([tool, a.slot, a.loggedIn ? await vps(`/ai/quota?tool=${tool}&slot=${encodeURIComponent(a.slot)}${f}`).catch((e) => ({ error: friendlyErr(e) })) : { error: 'not_logged_in' }, a]);
      return out;
    }).catch(() => []));
  }
  const res = (await Promise.all(jobs)).flatMap((x) => (!x.length ? [] : Array.isArray(x[0]) ? x : [x]));
  FW.quota = {};
  for (const [tool, slot, u, a] of res) (FW.quota[tool] = FW.quota[tool] || []).push({ slot, u, cur: a ? a.current : false, mail: a && a.email ? pvMail(a.email) : '' });
  fwRender();
}
function fwQuotaHtml(tool) {
  if (S.features && (!S.features.quotaProbe || !S.features.accounts)) return '';
  const L = FW.quota[tool];
  if (!L) return ['cursor', 'opencode', 'grok'].includes(tool) ? '<div class="fw-q muted">没有可查的额度接口</div>' : '<div class="fw-q muted">额度读取中…</div>';
  return L.map(({ slot, u, cur, mail }) => {
    if (u.error) return `<div class="fw-q"><span class="fw-qn">${esc(slot)}${cur ? ' ✓' : ''}</span><span class="muted">${u.error === 'not_logged_in' ? '没登录' : u.error === 'token_expired' ? '令牌过期，开一次反重力再看' : '读不到'}</span></div>`;
    const d = u.data || {};
    const h5 = d.five_hour ? Math.max(0, Math.round(100 - (d.five_hour.utilization ?? d.five_hour.percent ?? 0))) : null;
    const wk = d.seven_day || d.weekly; const d7 = wk ? Math.max(0, Math.round(100 - (wk.utilization ?? wk.percent ?? 0))) : null;
    const plan = d.plan ? ' · ' + d.plan : '';
    return `<div class="fw-q" title="${esc(mail)}"><span class="fw-qn">${esc(slot)}${cur ? ' ✓' : ''}<small>${esc(plan)}</small></span>${h5 != null ? `<span class="fw-qbar"><i class="${h5 < 10 ? 'bad' : h5 < 30 ? 'warn' : ''}" style="width:${h5}%"></i></span><span>5h 剩${h5}%</span>` : ''}${d7 != null ? `<span class="muted">7d 剩${d7}%</span>` : ''}</div>`;
  }).join('');
}
// ---- 需要你处理：浮窗顶上一块 + 工作流页顶上一张卡，数据都来自 /flow/summary 的 needs
// 「记住这个做法」：只对已合入 / 已完成的单，一单只记一次（remote/flow-rules.js praise）
function flPraiseBtn(d, id) {
  if (!['applied', 'done'].includes(d.status)) return '';
  return d.praised ? '<button class="btn sm" disabled title="主控归纳好后在规则页等你同意">已记住做法</button>'
    : `<button class="btn sm" data-act="fl-praise" data-id="${esc(id)}" title="这一单做得好、而且做法不是一眼就能想到的：让主控归纳成一条好做法">记住这个做法</button>`;
}
// 等常离线机器上线的单子只是告知，不算「要你处理」的数
// 告知卡（2e ① B1）也只是让你知道
const ndUrgent = (L) => (L || []).filter((n) => n.kind !== 'node-away' && n.kind !== 'notice');
const NEED_TXT = { 'concat-shots': ['拼接缺镜头', 'wait'], impact: ['等你确认影响面', 'wait'], 'node-start': ['等允许开跑', 'wait'], pipe: ['流程等你', 'wait'], approve: ['等你批准', 'wait'], failed: ['失败了', 'bad'], conflict: ['合并冲突', 'bad'], sched: ['定时任务停了', 'bad'], login: ['要登录', 'bad'], patrol: ['巡检没过', 'bad'], step: ['外部步骤', 'wait'], notice: ['告知', ''] };
// 外部步骤 / 告知卡的外链：服务端只放 https 进来，这里再认一遍；按钮上显示域名
function ndLink(url) {
  let u; try { u = new URL(String(url || '')); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password) return '';
  return `<a class="btn sm" href="${esc(u.href)}" target="_blank" rel="noopener noreferrer" title="${esc(u.href)}">打开 ${esc(u.host)} ↗</a>`;
}
function needItem(n, full) {
  if (n.kind === 'github-cap') return '<div class="nd-item"><span class="badge wait">GitHub 上限</span> ' + esc(n.title) + '</div>';
  if (n.kind === 'signal-cap') return '<div class="nd-item"><span class="badge wait">信号上限</span> ' + esc(n.title) + '</div>';
  if (n.kind === 'board') return boardNeedItem(n);
  if (n.kind === 'node-away') return `<div class="nd-item nd-away"><div class="nd-t"><span class="badge off">等机器上线</span><b>${esc(n.title)}</b></div><div class="nd-why muted">${esc(n.node)} 是常离线的机器，上线后自动开跑，不用处理；等满 24 小时还没上线才会告警。</div></div>`;
  if (n.kind === 'rules') return `<div class="nd-item"><div class="nd-t"><span class="badge wait">规则草稿</span><b>${esc(n.title)}</b><small class="muted">${n.at ? flAgo(n.at) : ''}</small></div><div class="nd-why muted">主控从反复打回的问题、或你点过「记住这个做法」的单里归纳了规矩，逐条点同意才生效</div><div class="nd-btns"><button class="btn sm primary" data-act="rl-go">去过目</button></div></div>`;
  const [lab, cls] = NEED_TXT[n.kind] || [n.kind, ''];
  const ex = (FW_EX.find((x) => x[0] === n.executor) || [])[1] || '';
  const btn = (act, t, extra = '') => `<button class="btn sm ${extra}" data-act="${act}" data-id="${n.id}" data-kind="${n.kind}">${t}</button>`;
  const mkSlide = flNarrowSlide();
  const pipeApprove = flPhoneBlock(n) ? `<span class="lp-phone-block">到电脑上处理：${esc(flPhoneBlock(n))}</span>`
    : !flPhoneCan('POST', '/flow/action', 'approve') ? '<span class="lp-phone-block">这一步要到电脑上做</span>'
    : mkSlide ? mkSlide({ label: '批准改动', act: 'nd-approve', id: n.job, compact: true })
    : `<button class="btn sm primary" data-act="nd-approve" data-id="${n.job}">批准改动</button>`;
  const btns = n.kind === 'pipe' ? (n.job ? `<button class="btn sm" data-act="nd-open" data-id="${n.job}">看详情</button>` : '') + (n.wait === 'approve' ? pipeApprove : `<button class="btn sm primary" data-act="pp-run-do" data-a="continue" data-id="${n.id}">继续</button>`) + `<button class="btn sm" data-act="pp-run-do" data-a="stop" data-id="${n.id}">终止</button>`
    : n.kind === 'concat-shots' ? btn('nd-open', '查看镜头', 'primary')
    : n.kind === 'impact' ? btn('nd-open', '看影响面说明')
    : n.kind === 'node-start' ? btn('nd-open', '核对派单') + btn('nd-cancel', '取消')
    : n.kind === 'approve' ? btn('nd-open', '看改动') + (flPhoneBlock(n) ? `<span class="lp-phone-block">到电脑上处理：${esc(flPhoneBlock(n))}</span>` : n.hardBlock ? '<button class="btn sm" disabled title="红线硬挡：改仓库的 .vpsc/redlines.json 才能放行">批准</button>' : flPhoneCan('POST', '/flow/action', 'approve') ? (mkSlide ? mkSlide({ label: '批准', act: 'nd-approve', id: n.id, compact: true }) : btn('nd-approve', '批准', 'primary')) : '<span class="lp-phone-block">这一步要到电脑上做</span>') + (flPhoneCan('POST', '/flow/action', 'reject') ? btn('nd-reject', '拒绝') : '')
    : n.kind === 'sched' ? btn('nd-sched', '去看') + btn('nd-ack', '知道了')
    : n.kind === 'login' ? `<button class="btn sm primary" data-goto="claude">去 AI 账号页登录</button>` + btn('nd-ack', '知道了')
    : n.kind === 'patrol' ? btn('nd-ack', '知道了') // 夜间巡检：验收没过 / 超时 / 目录没了
    : n.kind === 'step' ? ndLink(n.url) + btn('nd-done', '我做完了', 'primary') + btn('nd-ack', '忽略')
    : n.kind === 'notice' ? ndLink(n.url) + btn('nd-ack', '知道了')
    : btn('nd-open', '详情') + (full ? btn('fc-ask', '让 Claude 看看') : '') + btn('nd-retry', '重做') + btn('nd-ack', '知道了');
  return `<div class="nd-item"><div class="nd-t"><span class="badge ${cls}">${lab}</span><b>${esc(n.title)}</b>${ex ? `<small class="muted">${esc(ex)}</small>` : ''}<small class="muted">${n.at ? flAgo(n.at) : ''}</small></div><div class="nd-why muted">${esc(n.why)}</div><div class="nd-btns">${btns}</div></div>`;
}
// 最近忽略（2e ① B1）：24 小时内点过「知道了 / 忽略 / 做完了」的，能重开
function ndRecent(R, open) {
  if (!R || !R.length) return '';
  return `<details class="nd-recent"${open ? ' open' : ''}><summary>最近忽略 ${R.length} <small class="muted">24 小时内能重开</small></summary>${R.map((r) => `<div class="nd-rrow"><span class="badge">${esc((NEED_TXT[r.kind] || [r.kind])[0])}</span><span class="nd-rt">${esc(r.title)}</span><small class="muted">${r.closed === 'done' ? '做完了 · ' : ''}${r.ackAt ? flAgo(r.ackAt) : ''}</small><button class="btn sm" data-act="nd-reopen" data-id="${esc(r.id)}" data-kind="${esc(r.kind)}">重开</button></div>`).join('')}</details>`;
}
function renderNeeds() {
  const box = $('#fl-needs'); if (!box) return;
  const L = (FW.s && FW.s.needs) || [], R = (FW.s && FW.s.recent) || [];
  box.hidden = !L.length && !R.length;
  if ($('#ag-wait')) agCounts();
  const rn = $('#ag-rules-n'), rl = L.find((n) => n.kind === 'rules');
  if (rn) { rn.textContent = rl ? (String(rl.title).match(/\d+/) || ['!'])[0] : ''; rn.hidden = !rl; }
  const urgent = ndUrgent(L).length, open = Boolean(box.querySelector?.('.nd-recent[open]'));
  box.innerHTML = !L.length && !R.length ? '' : `<h3>需要你处理${urgent ? ` <span class="badge bad">${urgent}</span>` : ''}</h3>${L.map((n) => needItem(n, true)).join('')}${L.length ? '' : '<p class="muted small">眼下没有要你处理的。</p>'}${ndRecent(R, open)}`;
}
// 忽略 / 知道了 / 做完了先压 5 秒（2e ① B1）：这一行先藏起来，弹带「撤回」的提示条，到点才真的提交；
// 没到点就关窗口 = 没提交，卡还在（宁可多留，不错丢）。压着的这几条，期间刷新回来的也先不显示
const ND_UNDO_MS = 5000, ND_HOLD = new Map(); // kind + id → { timer, el, item }
const ndKey = (kind, id) => kind + '\n' + id;
function ndHeld(L) { return ND_HOLD.size ? L.filter((n) => !ND_HOLD.has(ndKey(n.kind, n.id))) : L; }
function ndLater(id, kind, action, label) {
  const k = ndKey(kind, id);
  if (ND_HOLD.has(k)) return;
  const item = FW.s && FW.s.needs && FW.s.needs.find((x) => x.id === id && x.kind === kind);
  const el = document.createElement('div');
  el.className = 'toast nd-undo'; el.setAttribute('role', 'status');
  el.innerHTML = `<span>${esc(label)}</span> <button type="button" class="link" data-nd-undo>撤回</button>`;
  el.querySelector('[data-nd-undo]').addEventListener('click', () => {
    const h = ND_HOLD.get(k); if (!h) return;
    clearTimeout(h.timer); ND_HOLD.delete(k); el.remove();
    if (h.item && FW.s && FW.s.needs && !FW.s.needs.some((x) => x.id === id && x.kind === kind)) { FW.s.needs.push(h.item); FW.s.needs.sort((a, b) => (b.at || 0) - (a.at || 0)); }
    fwRender();
  });
  ($('#toasts') || document.body).append(el);
  ND_HOLD.set(k, { el, item, timer: setTimeout(() => {
    ND_HOLD.delete(k); el.remove();
    ndAct(id, kind, action).catch((e) => { toast('没提交上：' + (e.message || e), 'err'); fwLoad(); });
  }, ND_UNDO_MS) });
  if (FW.s && FW.s.needs) { FW.s.needs = FW.s.needs.filter((x) => !(x.id === id && x.kind === kind)); fwRender(); }
}
async function ndReopen(id, kind) {
  try {
    if (kind === 'step' || kind === 'notice') await vps('/flow/steps', { method: 'POST', body: { action: 'reopen', id } });
    else if (kind === 'sched') await vps('/flow/schedules', { method: 'POST', body: { action: 'unack', id } });
    else if (kind === 'patrol') await vps('/flow/patrol', { method: 'POST', body: { action: 'unack', id } });
    else await vps('/flow/action', { method: 'POST', body: { id, action: 'unack' } });
  } catch (e) { toast('没重开：' + (e.message || e), 'err'); }
  await fwLoad(true);
}
async function ndAct(id, kind, action) {
  if (FW.s && FW.s.needs) { FW.s.needs = FW.s.needs.filter((x) => x.id !== id); fwRender(); }
  if (kind === 'step' || kind === 'notice') await vps('/flow/steps', { method: 'POST', body: { action, id } });
  else if (kind === 'sched') await vps('/flow/schedules', { method: 'POST', body: { action, id } });
  else if (kind === 'login') await vps('/flow/action', { method: 'POST', body: { action: 'ack-login', id } });
  else if (kind === 'patrol') await vps('/flow/patrol', { method: 'POST', body: { action: 'ack', id } });
  else await vps('/flow/action', { method: 'POST', body: { id, action } });
  await fwLoad(true); if (S.page === 'flow') loadFlow();
}
Object.assign(ACTS, {
  'nd-open': (b) => ACTS['fw-job'](b),
  'nd-sched': () => { go('flow'); setTimeout(() => { const el = $('#fl-sch'); if (el) el.scrollIntoView({ block: 'center' }); }, 300); },
  'nd-ack': (b) => ndLater(b.dataset.id, b.dataset.kind, 'ack', b.dataset.kind === 'step' ? '已忽略这一步' : '已标「知道了」'),
  'nd-done': (b) => ndLater(b.dataset.id, b.dataset.kind, 'done', '已标「做完了」'),
  'nd-reopen': (b) => ndReopen(b.dataset.id, b.dataset.kind),
  'nd-reject': async (b) => { if (await ask('拒绝这次改动？', { text: '改动不会合进文件夹（记录保留）。', ok: '拒绝' })) await ndAct(b.dataset.id, 'job', 'reject').then(() => toast('已拒绝', 'ok')); },
  'nd-cancel': async (b) => { if (await ask('不跑这一单了？', { text: '取消后节点不会再跑它。', ok: '取消任务', cancel: '先留着' })) await ndAct(b.dataset.id, 'job', 'cancel').then(() => toast('已取消', 'ok')); },
  'nd-approve': async (b) => {
    const id = b.dataset.id;
    // 浮窗和线路卡没有完整详情，先取快照，再让用户确认；弹窗打开后不换指纹。
    const d = await vps('/flow/job?id=' + encodeURIComponent(id));
    if (d.hardBlock) return toast('红线硬挡：改仓库的 .vpsc/redlines.json 才能放行', 'err');
    const pb = flPhoneBlock(d);
    if (pb) return toast('到电脑上处理：' + pb, 'err');
    if (!d.sha256) return toast(d.patchError || '读不到补丁，请重新打开任务详情', 'err');
    const why = (d.risk || []).map(flRisk).join('；');
    // 手机首屏右滑过来的（12-16 定案 6）：确认框留着防误批，只说一句人话和要改什么，不出 64 位指纹
    const v = b.dataset.slide
      ? await ask('确定让它改文件吗？', { html: flApproveWhat(d) + (why ? `<br><span class="small muted">${why}</span>` : ''), ok: '确定改', cancel: '再看看' }) // guard:ok why 是 flRisk 逐条 esc 过的
      : await ask('把这版改动合并到真目录？', { html: `${esc(d.title)}<br>${why ? why + '<br>' : ''}完整补丁指纹（SHA-256） <code>${esc(d.sha256)}</code><br>还没看过改动的话，先打开任务详情。`, ok: '合并' }); // guard:ok why 是 flRisk 逐条 esc 过的
    if (!v) return;
    b.confirmed?.(); // 滑轨这时才从「等你确认…」换成「正在提交…」
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'approve', sha256: d.sha256 } });
    flApplyToast(r);
    await fwLoad(true); if (S.page === 'flow') loadFlow();
  },
  'nd-retry': (b) => ACTS['fl-retry'](b).then(() => fwLoad(true)),
  'fw-needs': () => { FW.open = true; store.set('fwOpen', true); fwRender(); fwKeepIn(); },
});

function fwRender() {
  renderNeeds();
  if (typeof window !== 'undefined' && window.LPT?.mode === 'home') LPT.tick();
  if (typeof window !== 'undefined' && window.lpPhone) lpPhone.sync();
  const el = $('#fw'); if (!el) return;
  fwShowBtn();
  if (!fwVisible()) { el.hidden = true; return; }
  fwDrag();
  const wasHidden = el.hidden; // 记下的位置可能已经看不见了（窗口变小、拖到了后来加的顶栏底下），一露面就拉回来，不然抓不到拖动条
  el.hidden = false;
  if (wasHidden) requestAnimationFrame(fwKeepIn);
  el.classList.toggle('open', FW.open);
  const s = FW.s;
  const tile = ([id, name, ic, col]) => { const [st, txt] = fwState(id); return `<span class="fw-tile ${st}" title="${esc(name)}：${esc(txt)}" style="--c:${col}">${ic}<i></i></span>`; };
  const nn = (s.needs || []).length, urgent = ndUrgent(s.needs).length;
  const quota = !S.features || S.features.accounts && S.features.quotaProbe;
  const head = `<div class="fw-head" data-fw-drag><span class="fw-grip">···</span>${urgent ? `<button class="fw-need" data-act="fw-needs" title="需要你处理：等批准、失败、定时任务停了">需要你 ${urgent}</button>` : ''}${s.live || s.awaiting ? `<span class="fw-sum">${s.live ? `<b class="busy">${s.live}</b>` : ''}${s.awaiting ? `<b class="wait">${s.awaiting}</b>` : ''}</span>` : ''}<button class="fw-tg" data-act="fw-toggle" title="${FW.open ? '收起' : quota ? '展开：各家状态和额度' : '展开：执行者状态'}">${FW.open ? '⌃' : '⌄'}</button><button class="fw-tg" data-act="fw-close" title="关掉悬浮窗（有新任务在跑 / 等你批准时会再弹出${document.documentElement?.hasAttribute('data-loop') ? '' : '；工作流页顶上可以手动打开'}）">×</button></div>`;
  if (!FW.open) { el.innerHTML = head + `<div class="fw-grid">${FW_EX.map(tile).join('')}</div>`; return; }
  const rows = FW_EX.map((x) => { const [st, txt] = fwState(x[0]); return `<div class="fw-row">${tile(x)}<div class="fw-info"><div><b>${esc(x[1])}</b><span class="fw-st ${st}">${esc(txt)}</span></div>${fwQuotaHtml(x[0])}</div></div>`; }).join('');
  const jobs = (s.items || []).filter((j) => j.status !== 'awaiting').map((j) => `<div class="fw-job" data-act="fw-job" data-id="${j.id}"><span class="badge ${(FL_ST[j.status] || [])[1] || ''}">${(FL_ST[j.status] || [j.status])[0]}</span><span class="fw-jt">${esc(j.title)}</span>${j.progress && FL_LIVE.has(j.status) ? `<small class="muted">${esc(j.progress)}</small>` : ''}</div>`).join('');
  const needs = nn ? `<div class="fw-sec">需要你处理</div>${s.needs.slice(0, 6).map((n) => needItem(n, false)).join('')}${nn > 6 ? `<button class="link" data-act="fw-go" data-v="jobs">还有 ${nn - 6} 条，去工作流页看 ›</button>` : ''}` : '';
  el.innerHTML = head + `<div class="fw-body">${needs}${rows}${jobs ? `<div class="fw-sec">在跑</div>${jobs}` : ''}<div class="fw-foot">${quota ? '<button class="link" data-act="fw-quota">刷新额度</button>' : ''}<button class="link" data-act="fw-go">打开工作流 ›</button></div></div>`;
}
Object.assign(ACTS, {
  'fw-show': () => { FW.show = !FW.show; store.set('fwShow', FW.show); if (!FW.show) FW.dismiss = fwActiveKey(); else FW.dismiss = ''; if (FW.s) fwRender(); else fwLoad(); },
  'fw-close': () => { FW.show = false; store.set('fwShow', false); FW.dismiss = fwActiveKey(); fwRender(); },
  'fw-toggle': () => { FW.open = !FW.open; store.set('fwOpen', FW.open); fwRender(); fwKeepIn(); if (FW.open && Date.now() - FW.qAt > 60e3) fwQuota(); },
  'fw-quota': () => fwQuota(true),
  // 「还有 N 条」要落到「需要你处理」所在的派单记录视图，不是上次停的看板 / 团队；回环有自己的任务页，不改它的去向
  'fw-go': (b) => { go('flow'); if (b?.dataset.v === 'jobs' && !document.documentElement?.hasAttribute('data-loop')) agView('jobs'); },
  'fw-job': (b) => flOpenJob(b.dataset.id),
});
// 拖动（按住顶上那条），松手记住位置；窗口变小时拉回可见范围（有自绘顶栏时不能拖到顶栏底下）
const fwTop = () => 4 + (document.documentElement.classList.contains('has-tbar') ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tbh')) || 0) : 0);
function fwKeepIn() {
  // 回环里 #page-lp 打开时浮窗被 CSS 藏起（display: none），量出来全是 0，不能当成跑到左上角外面去拉回 (4, 4)
  const el = $('#fw'); if (!el || el.hidden || !el.getClientRects().length) return;
  const r = el.getBoundingClientRect();
  const x = Math.min(Math.max(4, r.left), innerWidth - r.width - 4), y = Math.min(Math.max(fwTop(), r.top), innerHeight - r.height - 4);
  if (Math.abs(x - r.left) > 1 || Math.abs(y - r.top) > 1) { el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.right = 'auto'; el.style.bottom = 'auto'; if (store.get('fwPos', null)) store.set('fwPos', [Math.round(x), Math.round(y)]); }
}
function fwDrag() {
  const el = $('#fw'); if (!el || el.dataset.drag) return;
  el.dataset.drag = '1';
  const pos = store.get('fwPos', null);
  if (pos) { el.style.left = pos[0] + 'px'; el.style.top = pos[1] + 'px'; el.style.right = 'auto'; el.style.bottom = 'auto'; }
  let d = null;
  el.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('[data-fw-drag]') || e.target.closest('button')) return;
    const r = el.getBoundingClientRect(); d = { dx: e.clientX - r.left, dy: e.clientY - r.top }; el.setPointerCapture(e.pointerId); e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!d) return;
    const x = Math.min(Math.max(4, e.clientX - d.dx), innerWidth - el.offsetWidth - 4), y = Math.min(Math.max(fwTop(), e.clientY - d.dy), innerHeight - el.offsetHeight - 4);
    el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.right = 'auto'; el.style.bottom = 'auto';
  });
  el.addEventListener('pointerup', () => { if (!d) return; d = null; store.set('fwPos', [parseInt(el.style.left, 10), parseInt(el.style.top, 10)]); });
  addEventListener('resize', fwKeepIn);
}
setInterval(fwLoad, 8e3);
setTimeout(fwLoad, 2500);
document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(fwLoad, 500); });

// ---------------------------------------------------------------- 任务模板（存在 VPS 上，主控 Claude 也能按名字用）
const FL_TPL = { list: [] };
// 对话框和接口返回时核对原页面。列表操作只刷新列表，从详情发起才跟到新单。
function flOrigin(id) {
  const page = typeof LPT !== 'undefined' ? LPT : null;
  const version = page?.version, task = page?.mode === 'task', open = FL.open;
  const here = () => page?.version === version && (task ? page.mode === 'task' && page.job === id : FL.open === open);
  return { here, task, detail: task || (!page?.mode && open === id),
    valid() {
      if (here() && !FL.detail[id]?.loadError) return true;
      toast('任务已切换或没有读完整，请回到原任务核对后再试。', 'err'); return false;
    } };
}
async function flAfterJob(origin, r, label) {
  if (!flResultId(r)) return;
  toast(label + '，新任务 ' + r.id, 'ok');
  if (origin.here() && origin.detail) {
    if (origin.task) LPT.open(r.id);
    else FL.open = r.id;
  }
  await loadFlow();
}
function flResultId(r, kind = '任务') {
  if (typeof r?.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(r.id)) return r.id;
  toast(`没收到有效的${kind}编号，暂时不能确定是否成功。请先刷新${kind}列表核对，别重复发送。`, 'err');
  return '';
}
// 两种派单页共用选子项目和回执，页面各自决定发送哪些字段、是否清空原稿和跳页。
async function flDispatch(body, same) {
  const check = () => {
    if (same()) return true;
    toast('任务说明或选项变了，这次没有发送。请核对后再发。', 'err');
    return false;
  };
  if (!check()) return;
  let j;
  try { j = await vps('/flow/jobs', { method: 'POST', body }); } catch (e) {
    const pa = e.data?.placeAsk; if (!pa) throw e;
    if (!check()) return;
    const place = await flAskPlace(pa); if (!place || !check()) return;
    j = await vps('/flow/jobs', { method: 'POST', body: { ...body, place } });
  }
  if (!flResultId(j)) return;
  toast(j.place ? (j.placeSplit ? `已拆成 ${j.placeSplit.length} 单，分到各个子项目` : `已派单：放在『${j.place.label || j.project}』里`) : '已派单：' + (j.title || j.id), 'ok');
  return j;
}
function flFormSource() {
  return { ...(FL.formTaint && { taint: FL.formTaint }), ...(FL.resendOf && { resendOf: FL.resendOf }) };
}
function flFormBody() {
  const executor = flExecOf(), cwd = $('#fl-cwd').value.trim(), prompt = $('#fl-prompt').value.trim();
  if (!prompt) { toast('先写任务说明', 'err'); return null; }
  if (prompt.length > 50000) { toast('任务说明最多 50000 字，原文已保留，请精简后再发。', 'err'); return null; }
  if (!$('#fl-target').value && !cwd) { toast('先填目录', 'err'); return null; }
  const body = { executor, cwd, prompt, mode: FL.mode, model: $('#fl-model').value, effort: $('#fl-effort').value, level: $('#fl-level').value, urgent: $('#fl-urgent').checked, long: $('#fl-long').checked, idle: $('#fl-idle').checked };
  Object.assign(body, flFormSource());
  if ($('#fl-target').value) {
    [body.node, body.project] = $('#fl-target').value.split('/');
    if ($('#fl-tag')?.value && selectedNode()?.tags?.includes($('#fl-tag').value)) { body.nodeTag = $('#fl-tag').value; delete body.node; }
    body.subdir = $('#fl-subdir').value.trim(); delete body.cwd;
    if (selectedNode()?.selectAccount && !$('#fl-acc-l').hidden) body.account = $('#fl-acc').value;
  } else if (executor === 'codex') body.account = $('#fl-acc').value;
  if (FL.mode === 'write') { body.verify = selectedNode()?.requiresApproval ? $('#fl-verify').value : $('#fl-verify').value.trim(); body.needs_approval = $('#fl-appr').checked; body.retries = Number($('#fl-retries').value); }
  return body;
}
function flFill(d) {
  $('#fl-wait-for').value = (d.waitFor || []).join('，');
  FL.resendOf = d.id || ''; FL.formTaint = d.taint;
  const select = $('#fl-target'), target = d.node && d.node !== 'vps' ? d.node + '/' + d.project : '';
  if (target && ![...select.options].some(o => o.value === target))
    select.innerHTML += '<option disabled value="' + esc(target) + '">' + esc(target) + '（不可用）</option>';
  select.value = target;
  renderTargetTags(true);
  if (d.nodeTag && selectedNode()?.tags?.includes(d.nodeTag)) $('#fl-tag').value = d.nodeTag;
  $('#fl-subdir-label').hidden = !target;
  $('#fl-subdir').value = d.subdir || '';
  if (target) $('#fl-target-label').hidden = false;
  $('#fl-cwd').closest('label').hidden = Boolean($('#fl-target').value);
  const ev = flExecValue(d.executor, d.model);
  renderFlowExec(); $('#fl-exec').value = ev;
  if (!target) $('#fl-cwd').value = d.cwd;
  // 自动选的模型「改了再派」时还是自动，不变成指定
  const auto = d.pick && d.pick.auto;
  store.set('flMdl.' + ev, [auto ? '' : d.model || '', auto && !d.pick.effFixed ? '' : d.effort || '']);
  $('#fl-level').value = d.level || '';
  $('#fl-acc').dataset.want = d.account && d.account !== d.useAcc ? d.account : (d.account || '');
  flModels(ev); $('#fl-prompt').value = d.prompt; flSetMode(d.mode);
  $('#fl-verify').value = d.verify || '';
  if (d.retries !== undefined && d.retries !== null) $('#fl-retries').value = String(d.retries);
  if (d.needs_approval !== undefined) $('#fl-appr').checked = Boolean(d.needs_approval);
}
function flTplBtns() { const on = Boolean($('#fl-tpl').value); $('#fl-tpl-del').hidden = !on; $('#fl-tpl-run').hidden = !on; }
async function loadTpl() {
  try { FL_TPL.list = (await vps('/flow/templates')).list; } catch { return; }
  const sel = $('#fl-tpl'); const cur = sel.value;
  sel.innerHTML = `<option value="">${FL_TPL.list.length ? '（不用模板，自己填）' : '（还没有模板：填好下面再点「存为模板」）'}</option>` + FL_TPL.list.map((t) => `<option value="${t.id}">${esc(t.name)} · ${esc(t.job.executor)}${t.job.mode === 'write' ? ' · 改文件' : ''}${t.uses ? ' · 用过 ' + t.uses + ' 次' : ''}</option>`).join('');
  sel.value = FL_TPL.list.some((t) => t.id === cur) ? cur : '';
  flTplBtns();
}
Object.assign(ACTS, {
  'fl-tpl-save': async () => {
    const body = flFormBody(); if (!body) return;
    const cur = FL_TPL.list.find((t) => t.id === $('#fl-tpl').value);
    const v = await ask('存为模板', { text: '存的是现在表单里的整套设置（执行者、目录、方式、验收、模型、任务说明）。名字和已有模板一样就覆盖。', fields: [{ name: 'name', label: '模板名', value: cur ? cur.name : body.prompt.split('\n')[0].slice(0, 20), placeholder: '例如：跑测试修 bug' }], ok: '保存' });
    if (!v || !v.name.trim()) return;
    const t = await vps('/flow/templates', { method: 'POST', body: { ...body, action: 'save', name: v.name.trim() } });
    await loadTpl(); $('#fl-tpl').value = t.id; flTplBtns();
    toast(`已存模板「${t.name}」`, 'ok');
  },
  'fl-tpl-run': async () => {
    const t = FL_TPL.list.find((x) => x.id === $('#fl-tpl').value); if (!t) return;
    const v = await ask(`按模板「${t.name}」派单`, { html: `<b>${esc(t.job.executor)}</b> · ${t.job.mode === 'write' ? '可改文件' : '只读'} · <code>${esc(t.job.cwd)}</code>${t.job.verify ? ' · 验收 <code>' + esc(t.job.verify) + '</code>' : ''}<br><span class="small">${esc(t.job.prompt.slice(0, 300))}</span><br><span class="small muted">用的是存好的模板；表单里改过的内容不算，要用改过的请点「派单」。</span>`, fields: [{ name: 'extra', label: '这次补充（可空，拼在任务说明后面）', placeholder: '例如：重点看登录那块' }], ok: '派单' }); // guard:ok 验收命令 esc 过
    if (!v) return;
    const body = { action: 'run', id: t.id, extra: v.extra };
    // 和派单按钮一样：写单没带验收、目录也没存过就问一次（选的命令只用这一次）
    const tSaved = t.job.node ? '' : (FL.st && FL.st.verify && FL.st.verify[t.job.cwd]) || '';
    if (t.job.mode === 'write' && !String(t.job.verify ?? tSaved).trim() && FL.st?.verifyFirst !== false) {
      const cmd = await flAskVerify(t.job.node ? '' : t.job.cwd, Boolean(t.job.node), '这个模板');
      if (cmd === null) return;
      if (cmd) body.verify = cmd;
    }
    const j = await vps('/flow/templates', { method: 'POST', body });
    toast('已派单：' + j.title, 'ok'); FL.open = j.id; await loadFlow(); loadTpl();
  },
  'fl-tpl-del': async () => {
    const t = FL_TPL.list.find((x) => x.id === $('#fl-tpl').value); if (!t) return;
    if (!(await ask(`删除模板「${t.name}」？`, { text: '只删模板，派过的任务不受影响。', ok: '删除' }))) return;
    await vps('/flow/templates', { method: 'POST', body: { action: 'delete', id: t.id } });
    $('#fl-tpl').value = ''; await loadTpl(); toast('已删除', 'ok');
  },
});

// ---------------------------------------------------------------- 对话里的 @：点名执行者 / 目录 / 模板
// @ 后面打 ~ 或 / 就按目录一层层列（只列家目录里的文件夹），否则列执行者、模板、最近用过的目录
const FC_AT = { dirs: {}, busy: {} };
function fcAtRecent() {
  const set = new Set();
  const add = (d) => { if (d) set.add(String(d).replace(/^\/home\/[^/]+/, '~')); };
  for (const j of (FL.st && FL.st.jobs) || []) add(j.cwd);
  for (const d of Object.keys((FL.st && FL.st.verify) || {})) add(d);
  for (const c of FC.list || []) add(c.cwd);
  add($('#fl-cwd') && $('#fl-cwd').value.trim());
  return [...set].filter((d) => d.startsWith('~')).slice(0, 12);
}
function fcAtItems() {
  const t = $('#fc-text'); const before = t.value.slice(0, t.selectionStart);
  const m = before.match(/(?:^|\s)@(\S*)$/); if (!m) return null;
  const q = m[1];
  if (/^[~/]/.test(q)) {
    const i = q.lastIndexOf('/'); const parent = i < 0 ? '~' : q.slice(0, i) || '/', pre = q.slice(i + 1).toLowerCase();
    const rel = parent.replace(/^~\/?/, '') || '.';
    const L = FC_AT.dirs[parent];
    if (!L || Date.now() - L.at > 15000) {
      if (!FC_AT.busy[parent]) {
        FC_AT.busy[parent] = true;
        vps('/fs/list?path=' + encodeURIComponent(rel)).then((r) => { FC_AT.dirs[parent] = { at: Date.now(), list: r.items.filter((x) => x.dir && !x.name.startsWith('.')).map((x) => x.name) }; })
          .catch(() => { FC_AT.dirs[parent] = { at: Date.now(), list: [] }; }).finally(() => { FC_AT.busy[parent] = false; fcPop(); });
      }
      if (!L) return [{ at: true, label: '…', desc: '在读 ' + parent, kind: '', ins: q, more: true }];
    }
    const base = parent === '~' ? '~/' : parent.replace(/\/?$/, '/');
    const out = [{ at: true, label: '@' + (q.replace(/\/$/, '') || '~'), desc: '就用这个目录', small: '目录', ins: q.replace(/\/$/, '') || '~' }];
    for (const n of L.list.filter((n) => n.toLowerCase().includes(pre)).slice(0, 40)) out.push({ at: true, label: '@' + base + n + '/', desc: 'Tab 进入下一层', small: '目录', ins: base + n + '/', more: true });
    return out;
  }
  const ql = q.toLowerCase();
  const items = [];
  for (const e of (FL.st && FL.st.executors) || []) {
    if (!e.installed) continue;
    items.push({ at: true, label: '@' + e.id, desc: e.name + (e.loggedIn ? '' : '（可能没登录）') + (e.running ? ` · 正在跑 ${e.running} 个` : ''), small: '执行者', ins: e.id });
  }
  for (const t of FL_TPL.list || []) items.push({ at: true, label: '@模板:' + t.name, desc: `${t.job.executor} · ${t.job.mode === 'write' ? '改文件' : '只读'} · ${t.job.cwd.replace(/^\/home\/[^/]+/, '~')}`, small: '模板', ins: '模板:' + t.name });
  for (const d of fcAtRecent()) items.push({ at: true, label: '@' + d, desc: '最近用过的目录', small: '目录', ins: d });
  items.push({ at: true, label: '@~/', desc: '一层层选目录', small: '目录', ins: '~/', more: true });
  return items.filter((c) => !ql || c.label.toLowerCase().includes(ql) || (c.desc || '').toLowerCase().includes(ql)).slice(0, 40);
}

// ---------------------------------------------------------------- 提交到 git（执行者写好中文提交信息，合并后一键提交）
function flCommitHtml(d, id) {
  if (!d.files || d.mode !== 'write') return '';
  if (d.commit) return `<div class="fl-commit done small">已提交 <code>${esc(d.commit.slice(0, 8))}</code> ${esc(d.commitMsg)}</div>`;
  if (d.reverted || !['applied', 'awaiting', 'conflict'].includes(d.status)) return '';
  if (!d.git) return '';
  const hint = d.status === 'applied' ? '' : '<span class="small muted">（合并后才能提交）</span>';
  return `<div class="fl-commit"><label>提交信息<input id="fl-cm-${id}" value="${esc(d.commitMsg || d.title)}" maxlength="200" spellcheck="false"></label>${d.status === 'applied' ? `<button class="btn sm" data-act="fl-commit" data-id="${id}" title="只提交本单已批准的补丁，保留同文件里的其它修改">提交到 git</button>` : hint}</div>`;
}
Object.assign(ACTS, {
  'fl-commit': async (b) => {
    const id = b.dataset.id; const msg = ($('#fl-cm-' + id) || {}).value || '';
    if (!msg.trim()) return toast('先写提交信息', 'err');
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'commit', msg } });
    toast('已提交 ' + r.commit.slice(0, 8), 'ok');
    await loadFlowJob(id); loadFlow();
  },
  'fl-appc': async (b) => {
    const { id, sha256 } = b.dataset; const d = FL.detail[id] || {};
    if (Array.isArray(d.fileList) && d.fileList.length === 0) return toast('这一单没有改任何文件，无需批准。');
    const msg = (($('#fl-cm-' + id) || {}).value || d.commitMsg || d.title || '').trim();
    if (!(await ask('合并并提交？', { html: `先把改动合进 <code>${esc(d.cwd || '')}</code>，再用以下提交信息记录本单已批准的补丁：<br><b>${esc(msg)}</b><br><span class="small muted">要改提交信息就先在详情里改好再点。</span>`, ok: '合并并提交' }))) return;
    const r = await vps('/flow/action', { method: 'POST', body: { id, action: 'approve', sha256, commit: msg } });
    if (r.status !== 'applied') flApplyToast(r);
    else if (r.commitError) toast('合并了，但提交没成功：' + r.commitError, 'err');
    else toast('已合并并提交 ' + r.commit.slice(0, 8), 'ok');
    await loadFlowJob(id); loadFlow();
  },
});

// ---------------------------------------------------------------- 撤销已合并的改动
// 节点单合入时一定提交过，撤销同样新建撤销提交（第 5 批 B1）；「这一轮」= 沿接着派的关系连起来、合进同一处的单子（B2）
const flOnNode = (d) => Boolean(d.node && d.node !== 'vps');
function flRoundCount(d, id) {
  const all = (FL.st && FL.st.jobs) || [];
  const byId = new Map(all.map((j) => [j.id, j]));
  if (!byId.has(id)) return 0;
  const seen = new Set([id]), q = [id];
  while (q.length) {
    const k = byId.get(q.pop());
    for (const x of all) if (!seen.has(x.id) && (x.parent === k.id || k.parent === x.id)) { seen.add(x.id); q.push(x.id); }
  }
  return [...seen].map((x) => byId.get(x)).filter((k) => k.mode === 'write' && k.status === 'applied' && !k.reverted && (k.node || 'vps') === (d.node || 'vps') && (k.project || '') === (byId.get(id).project || '')).length; // 只是按钮上的估数，点了以后以 /flow/round 为准
}
const flNodeLabel = (n) => (!n || n === 'local-pc' ? '这台电脑' : n);
const flRevertHow = (s) => String(s || '').replace(/新建了撤销提交\s*/g, '已恢复到这一单之前 ');
function flRevertHtml(d, id) {
  if (d.mode !== 'write' || !d.files || d.status !== 'applied') return '';
  if (d.reverting) return `<div class="fl-commit done small">正在恢复（${esc(flAgo(d.reverting.at))}开始），完成后这里会更新</div>`;
  if (d.reverted) return `<div class="fl-commit done small">已恢复（${esc(flAgo(d.reverted.at))}）：${esc(flRevertHow(d.reverted.how))}</div>`;
  const n = flRoundCount(d, id);
  const b1 = flPhoneCan('POST', '/flow/action', 'revert') ? `<button class="btn sm danger" data-act="fl-revert" data-id="${id}">恢复到这一单之前</button>` : '';
  const b2 = n >= 2 && flPhoneCan('POST', '/flow/action', 'revert-round') ? `<button class="btn sm danger" data-act="fl-revert-round" data-id="${id}" title="这一单和前后接着派的单里已生效的改动，从新到旧一起恢复">恢复这一轮（${n} 单）</button>` : '';
  if (!b1 && !b2) return '';
  return `<div class="fl-commit"><span class="small muted">不满意可以把这一单改过的文件恢复到这一单之前</span>${b1}${b2}</div>`;
}
Object.assign(ACTS, {
  'fl-revert': async (b) => {
    const id = b.dataset.id; const d = FL.detail[id] || {}, node = flOnNode(d);
    const part = (d.revertedFiles || []).length, left = Math.max(0, (d.fileList || []).length - part);
    const ok = await ask(part ? `把剩下的 ${left} 个文件恢复到这一单之前？` : '恢复到这一单之前？', {
      html: (part ? `已经按文件恢复过 ${esc(part)} 个，这次只恢复还没恢复的；全部恢复完这一单才算恢复完成。<br>` : '') + (node
        ? `要把「${esc(d.title || '')}」在 <b>${esc(flNodeLabel(d.node))}</b> 上改过的文件恢复到这一单之前吗？<br>你后来自己改的内容会保留：如果这些文件后来又被你改过，系统会停下提醒，不会直接覆盖。`
        : `要把「${esc(d.title || '')}」在 <code>${esc(d.cwd || '')}</code> 里改过的文件恢复到这一单之前吗？<br>你后来自己改的内容会保留：遇到冲突会自动停下并在记录里列出文件，不会直接覆盖。`),
      ok: '恢复到这一单之前',
    });
    if (!ok) return;
    let r;
    try { r = await vps('/flow/action', { method: 'POST', body: node ? { id, action: 'revert', sha256: d.appliedHash || d.sha256 } : { id, action: 'revert' } }); }
    catch (e) {
      if (e.status !== 504) throw e;
      toast('还没收到结果，稍后刷新这单再看', 'err'); await loadFlowJob(id); return;
    }
    toast('已恢复：' + flRevertHow(r.how), 'ok');
    await loadFlowJob(id); loadFlow();
  },
  // ② 只撤一个文件：其余文件不动；撤到最后一个时这单才算整单撤销
  'fl-revert-file': async (b) => {
    const id = b.dataset.id, f = b.dataset.f; const d = FL.detail[id] || {}, node = flOnNode(d);
    const last = (d.fileList || []).length - (d.revertedFiles || []).length <= 1;
    const ok = await ask('只恢复这个文件？', {
      html: `把 <code>${esc(f)}</code> 恢复到「${esc(d.title || '')}」之前的样子，这一单其它文件不动。<br>`
        + `你后来自己改的内容会保留：如果 ${esc(flNodeLabel(d.node))} 上这个文件后来又被你改过，系统会停下提醒，不会直接覆盖。`
        + (last ? '<br>这是最后一个没恢复的文件，恢复完这一单就算全部恢复。' : ''),
      ok: '恢复这个文件',
    });
    if (!ok) return;
    let r;
    try { r = await vps('/flow/action', { method: 'POST', body: { id, action: 'revert', files: [f], ...(node && { sha256: d.appliedHash || d.sha256 }) } }); }
    catch (e) {
      if (e.status !== 504) throw e;
      toast('还没收到结果，稍后刷新这单再看', 'err'); await loadFlowJob(id); return;
    }
    toast('已恢复 ' + f + '：' + flRevertHow(r.how), 'ok');
    await loadFlowJob(id); loadFlow();
  },
  'fl-revert-round': async (b) => {
    const id = b.dataset.id;
    const R = await vps('/flow/round?id=' + encodeURIComponent(id));
    if (!R.ids.length) return toast('这一轮没有可恢复的改动');
    const byId = new Map(R.members.map((m) => [m.id, m]));
    const title = (x) => (byId.get(x) || {}).title || x;
    const list = R.ids.map((x, k) => { const m = byId.get(x) || {}; return `${k + 1}. ${esc(m.title || x)} · ${Number(m.files) || 0} 个文件 <span class="jv-add">+${Number(m.add) || 0}</span> <span class="jv-del">−${Number(m.del) || 0}</span>${m.appliedAt ? ' · ' + esc(flAgo(m.appliedAt)) + '生效' : ''}`; }).join('<br>');
    if (!(await ask(`把这一轮的 ${R.ids.length} 单都恢复到改之前？`, { html: `按时间从新到旧逐单恢复；如果哪一单里你后来自己改过内容，会停下并保留你后来改的内容，已恢复的保留。<br><br>${list}`, ok: '全部恢复' }))) return; // guard:ok list 里的标题、时间都 esc 过
    let r;
    try { r = await vps('/flow/action', { method: 'POST', body: { id, action: 'revert-round', sha256: R.roundHash } }); }
    catch (e) {
      if (e.status !== 504 || !e.data) throw e;
      toast(`已撤 ${(e.data.done || []).length} 单；「${title(e.data.pending)}」还在等节点回结果，稍后刷新再撤剩下的`, 'err');
      await loadFlow(); return loadFlowJob(id);
    }
    if (r.failed) toast(`撤了 ${r.done.length} 单，「${title(r.failed.id)}」没撤成：${r.failed.error}${r.left.length ? `；后面 ${r.left.length} 单没动` : ''}`, 'err');
    else toast(`这一轮 ${r.done.length} 单都已撤销`, 'ok');
    await loadFlow(); loadFlowJob(id);
  },
});

// ---------------------------------------------------------------- 流程（轻量编排：派单 → 审查 → 确认 → 提交，竖着排）
const PP = { list: [], runs: [], edit: null, poll: 0, openRun: '' };
const PP_TYPE = { job: '派单（按模板）', review: '换人审查', confirm: '等我确认', commit: '提交到 git' };
const PP_RUN = { running: ['进行中', 'warn'], waiting: ['等你', 'wait'], done: ['走完了', 'ok'], failed: ['没走完', 'bad'], stopped: ['已终止', 'off'] };
async function loadPipes() {
  clearTimeout(PP.poll);
  try { const [a, b] = await Promise.all([vps('/flow/pipes'), vps('/flow/runs')]); PP.list = a.list; PP.runs = b.list; } catch (e) { if ($('#pp-list')) $('#pp-list').innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`; return; }
  renderPipes();
  if (PP.runs.some((r) => r.status === 'running' || r.status === 'waiting') && S.page === 'flow') PP.poll = setTimeout(ppTick, 5000);
}
// 在跑时 5 秒一拉：看不见「自动化」这一块（回环切到任务 / Code 页时 S.page 还是 flow、窗口最小化）就只续表不拉，切回来下一拍接上
function ppTick() {
  if (S.page !== 'flow') return;
  const shown = !document.hidden && $('#page-flow')?.classList.contains('on') && $('#page-flow .ag-view[data-v="auto"]')?.classList.contains('on');
  if (shown) loadPipes(); else PP.poll = setTimeout(ppTick, 5000);
}
function renderPipes() {
  const box = $('#pp-list'); if (!box) return;
  box.innerHTML = PP.list.length ? PP.list.map((p) => `
    <div class="fl-job"><div class="fl-jh">
      <b class="fl-t">${esc(p.name)}</b>
      <span class="pp-chain">${p.text.map((t) => `<span class="pp-chip">${esc(t.replace(/^\d+\. /, ''))}</span>`).join('<span class="pp-arr">→</span>')}</span>
      ${p.builtin ? '<span class="badge" title="内置流程：不能改、不能删；跑的时候给目录和需求">内置</span>' : ''}${p.live ? '<span class="badge warn">在跑</span>' : ''}
      <span class="small muted fl-meta">${p.cwd ? esc(p.cwd) + ' · ' : ''}审查不过最多退回 ${p.maxLoops} 轮${p.runs ? ' · 跑过 ' + p.runs + ' 次' : ''}</span>
      <span class="row" style="margin:0 0 0 auto;gap:4px">
        <button class="btn sm primary" data-act="pp-run" data-id="${p.id}" ${p.live ? 'disabled' : ''}>运行</button>
        ${p.builtin ? '' : `<button class="btn sm" data-act="pp-sched" data-id="${p.id}">定时</button>
        <button class="btn sm" data-act="pp-edit" data-id="${p.id}">编辑</button>
        <button class="btn sm danger" data-act="pp-del" data-id="${p.id}">删除</button>`}
      </span></div></div>`).join('') : `<p class="muted">还没有流程。${FL_TPL.list.length ? '点右上角「＋ 新建流程」，把模板串起来。' : '流程的每一步派单都用模板：先在上面派单表单里填好，点「存为模板」，再来新建流程。'}</p>`;
  const rb = $('#pp-runs');
  const runs = PP.runs.slice(0, 6);
  // 在跑时每 5 秒重画一次：内容没变就不动；变了保住展开日志往上翻的位置，原来在底部的继续跟到底
  const html = runs.length ? '<h4>最近运行</h4>' + runs.map(ppRunHtml).join('') : '';
  if (html === PP.runsHtml && rb.innerHTML) return;
  const pre = PP.logFor === PP.openRun && rb.querySelector('pre');
  const was = pre && { top: pre.scrollTop, end: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4 };
  rb.innerHTML = html; PP.runsHtml = html; PP.logFor = PP.openRun;
  const now = was && rb.querySelector('pre');
  if (now) now.scrollTop = was.end ? now.scrollHeight : was.top;
}
function ppRunHtml(r) {
  const [lab, cls] = PP_RUN[r.status] || [r.status, ''];
  const live = r.status === 'running' || r.status === 'waiting';
  const steps = r.steps.map((st, i) => {
    const jobsHere = r.jobs.filter((x) => x.step === i);
    const state = r.status === 'done' || i < r.i ? 'done' : i === r.i && live ? 'cur' : i === r.i && r.status === 'failed' ? 'bad' : '';
    const links = jobsHere.map((x, k) => `<button class="link" data-act="pp-job" data-id="${x.id}">${x.kind === 'review' ? '审查' : '任务'}${jobsHere.length > 1 ? ' ' + (k + 1) : ''}</button>`).join(' ');
    return `<div class="pp-st ${state}"><i></i><span>${esc(r.text[i].replace(/^\d+\. /, ''))}</span>${links ? '<span class="pp-links">' + links + '</span>' : ''}</div>`;
  }).join('');
  const wait = r.status === 'waiting' && r.wait ? `<div class="fl-why">⏸ ${esc(r.wait.why)}</div>` : '';
  const why = r.status === 'failed' && r.why ? `<div class="fl-why">⚠ ${esc(r.why)}</div>` : '';
  const btns = [
    r.status === 'waiting' && r.wait && r.wait.kind === 'approve' ? `<button class="btn sm primary" data-act="pp-job" data-id="${r.wait.job}">去批准改动</button>` : '',
    r.status === 'waiting' && r.wait && r.wait.kind !== 'approve' ? `<button class="btn sm primary" data-act="pp-run-do" data-a="continue" data-id="${r.id}">继续</button>` : '',
    live ? `<button class="btn sm danger" data-act="pp-run-do" data-a="stop" data-id="${r.id}">终止</button>` : `<button class="btn sm" data-act="pp-run-do" data-a="delete" data-id="${r.id}">删除记录</button>`,
  ].join('');
  return `<div class="fl-job pp-run"><div class="fl-jh"><span class="badge ${cls}">${lab}</span><b class="fl-t">${esc(r.name)}</b>${r.loops ? `<span class="badge">退回 ${r.loops} 轮</span>` : ''}<span class="small muted fl-meta">${flAgo(r.startedAt)}${typeof rtWho === 'function' && rtWho(r) ? ' · ' + rtWho(r) : ''}</span><span class="row" style="margin:0 0 0 auto;gap:4px">${btns}<button class="btn sm" data-act="pp-log" data-id="${r.id}">${PP.openRun === r.id ? '收起' : '日志'}</button></span></div>
    ${wait}${why}<div class="pp-steps">${steps}</div>${PP.openRun === r.id ? `<pre class="fl-pre">${esc(r.log || '')}</pre>` : ''}</div>`;
}
// ---- 编辑器
function ppDefault() {
  const t = FL_TPL.list[0];
  const ex = ((FL.st && FL.st.executors) || []).filter((e) => e.installed).map((e) => e.id);
  const rev = ex.find((x) => !t || x !== t.job.executor) || ex[0] || 'codex';
  return { name: '', cwd: '', maxLoops: 2, steps: [{ type: 'job', tpl: t ? t.id : '' }, { type: 'review', executor: rev, focus: '', back: null }, { type: 'confirm', note: '' }, { type: 'commit' }] };
}
function ppEdit(p) {
  PP.edit = p ? JSON.parse(JSON.stringify({ id: p.id, name: p.name, cwd: p.cwd, maxLoops: p.maxLoops, steps: p.steps })) : ppDefault();
  renderPpEdit(); $('#pp-edit').scrollIntoView({ block: 'nearest' });
}
function renderPpEdit() {
  const box = $('#pp-edit'); const e = PP.edit;
  box.hidden = !e; if (!e) { box.innerHTML = ''; return; }
  const exs = ((FL.st && FL.st.executors) || []).filter((x) => x.installed);
  const opt = (v, t, cur) => `<option value="${esc(String(v))}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(t)}</option>`;
  const rows = e.steps.map((st, i) => {
    let par = '';
    if (st.type === 'job' && st.job) par = `<span class="small muted">${esc(flExName(st.job.executor))} ${st.job.mode === 'write' ? '做（可改文件）' : '分析（只读）'}${st.note ? ' · ' + esc(st.note.slice(0, 40)) : ''} · 不用模板，跑的时候填需求（在派单页的线路图里画）</span>`;
    else if (st.type === 'job') par = FL_TPL.list.length ? `<select data-pp="tpl" data-i="${i}">${opt('', '选模板…', st.tpl)}${FL_TPL.list.map((t) => opt(t.id, `${t.name} · ${t.job.executor}${t.job.mode === 'write' ? ' · 改文件' : ''}`, st.tpl)).join('')}</select>` : '<span class="small muted">还没有模板：先在派单表单里「存为模板」</span>';
    if (st.type === 'review') {
      const jobsBefore = e.steps.map((x, k) => (x.type === 'job' && k < i ? k : -1)).filter((k) => k >= 0);
      par = `<select data-pp="executor" data-i="${i}" title="谁来审查（最好换一个执行者）">${exs.map((x) => opt(x.id, x.name + ' 审查', st.executor)).join('')}</select>
        <select data-pp="back" data-i="${i}" title="不通过时退回到哪一步返工">${opt('', '不通过：退回最近一步派单', st.back == null ? '' : st.back)}${jobsBefore.map((k) => opt(k, `不通过：退回第 ${k + 1} 步`, st.back == null ? '' : st.back)).join('')}</select>
        <input data-pp="focus" data-i="${i}" value="${esc(st.focus || '')}" placeholder="审查重点（可空），例如：安全、边界情况">`;
    }
    if (st.type === 'confirm') par = `<input data-pp="note" data-i="${i}" value="${esc(st.note || '')}" placeholder="停下来时给你看的话（可空），例如：先看一眼改动再继续">`;
    if (st.type === 'commit') par = '<span class="small muted">把这次流程合并进目录的改动，按执行者写的中文提交信息提交（只提交这些文件）</span>';
    return `<div class="pp-row"><span class="pp-n">${i + 1}</span>
      <select data-pp="type" data-i="${i}">${Object.entries(PP_TYPE).map(([k, t]) => opt(k, t, st.type)).join('')}</select>
      <span class="pp-par">${par}</span>
      <span class="pp-ops"><button class="btn sm" data-act="pp-mv" data-i="${i}" data-d="-1" ${i ? '' : 'disabled'} title="上移">↑</button><button class="btn sm" data-act="pp-mv" data-i="${i}" data-d="1" ${i < e.steps.length - 1 ? '' : 'disabled'} title="下移">↓</button><button class="btn sm" data-act="pp-rm" data-i="${i}" title="删掉这一步">✕</button></span></div>`;
  }).join('<div class="pp-down">↓</div>');
  box.innerHTML = `<div class="pp-ed">
    <div class="pp-head"><label>流程名<input data-pp="name" value="${esc(e.name)}" placeholder="例如：修 bug 带审查"></label>
      <label>目录（可空）<input data-pp="cwd" value="${esc(e.cwd || '')}" placeholder="空着就用各模板自己的目录" spellcheck="false"></label>
      <label>审查不过最多退回<select data-pp="maxLoops">${[0, 1, 2, 3].map((n) => opt(n, n + ' 轮', e.maxLoops)).join('')}</select></label></div>
    <div class="pp-rows">${rows}</div>
    <div class="row"><button class="btn sm" data-act="pp-add">＋ 加一步</button><span class="small muted">流程里的改文件任务先不合并，走到最后（或「提交」那步）才合进目录；改动有风险时照样停下来等你批准。</span></div>
    <div class="row"><button class="btn primary" data-act="pp-save">保存流程</button><button class="btn" data-act="pp-cancel">取消</button></div></div>`;
}
document.addEventListener('change', (ev) => {
  const el = ev.target; if (!el.dataset || !el.dataset.pp || !PP.edit) return;
  const k = el.dataset.pp, i = Number(el.dataset.i);
  if (k === 'name' || k === 'cwd') { PP.edit[k] = el.value; return; }
  if (k === 'maxLoops') { PP.edit.maxLoops = Number(el.value); return; }
  const st = PP.edit.steps[i]; if (!st) return;
  if (k === 'type') {
    const d = ppDefault();
    PP.edit.steps[i] = el.value === 'job' ? { type: 'job', tpl: (FL_TPL.list[0] || {}).id || '' } : el.value === 'review' ? { ...d.steps[1] } : el.value === 'confirm' ? { type: 'confirm', note: '' } : { type: 'commit' };
    return renderPpEdit();
  }
  if (k === 'back') st.back = el.value === '' ? null : Number(el.value);
  else st[k] = el.value;
});
document.addEventListener('input', (ev) => {
  const el = ev.target; if (!el.dataset || !el.dataset.pp || !PP.edit || el.tagName !== 'INPUT') return;
  const k = el.dataset.pp;
  if (k === 'name' || k === 'cwd') PP.edit[k] = el.value; else if (PP.edit.steps[Number(el.dataset.i)]) PP.edit.steps[Number(el.dataset.i)][k] = el.value;
});
function ppWhen(title, w) {
  w = w || { kind: 'daily', at: '09:00', days: [] };
  const freq0 = w.kind === 'every' ? 'every' : (w.days || []).join() === '1,2,3,4,5' ? 'work' : (w.days || []).join() === '0,6' ? 'weekend' : 'daily';
  return ask(title, {
    text: '到点自动跑一遍这个流程（北京时间）。上一次还没走完就跳过；连续失败 3 次自动停用。',
    fields: [
      { name: 'freq', label: '频率', value: freq0, options: [['daily', '每天'], ['work', '工作日（周一到周五）'], ['weekend', '周末'], ['every', '每隔一段时间']] },
      { name: 'at', label: '几点（每天 / 工作日 / 周末时）', value: w.at || '09:00', placeholder: '09:00' },
      { name: 'mins', label: '间隔分钟（每隔一段时间时，至少 15）', value: w.mins ? String(w.mins) : '60', type: 'number' },
    ],
    ok: '保存',
  });
}
Object.assign(ACTS, {
  'pp-new': async () => { if (!FL_TPL.list.length) await loadTpl(); ppEdit(null); },
  'pp-edit': (b) => ppEdit(PP.list.find((p) => p.id === b.dataset.id)),
  'pp-cancel': () => { PP.edit = null; renderPpEdit(); },
  'pp-add': () => { PP.edit.steps.push({ type: 'confirm', note: '' }); renderPpEdit(); },
  'pp-rm': (b) => { PP.edit.steps.splice(Number(b.dataset.i), 1); PP.edit.steps.forEach((s) => { if (s.type === 'review') s.back = null; }); renderPpEdit(); },
  'pp-mv': (b) => {
    const i = Number(b.dataset.i), j = i + Number(b.dataset.d), L = PP.edit.steps;
    if (j < 0 || j >= L.length) return;
    [L[i], L[j]] = [L[j], L[i]]; L.forEach((s) => { if (s.type === 'review') s.back = null; }); renderPpEdit();
  },
  'pp-save': async () => {
    const e = PP.edit;
    const p = await vps('/flow/pipes', { method: 'POST', body: { action: 'save', id: e.id, name: (e.name || '').trim(), cwd: (e.cwd || '').trim(), maxLoops: e.maxLoops, steps: e.steps } });
    PP.edit = null; renderPpEdit(); toast(`已保存流程「${p.name}」`, 'ok'); loadPipes();
  },
  'pp-del': async (b) => {
    const p = PP.list.find((x) => x.id === b.dataset.id); if (!p) return;
    if (!(await ask(`删除流程「${p.name}」？`, { text: '只删流程定义；用到的模板和派过的任务都不受影响。', ok: '删除' }))) return;
    await vps('/flow/pipes', { method: 'POST', body: { action: 'delete', id: p.id } }); loadPipes();
  },
  'pp-run': async (b) => {
    const p = PP.list.find((x) => x.id === b.dataset.id); if (!p) return;
    // 内置流程没有自己的目录：用派单表单里的目录当默认；验收命令空着 = 用目录保存的
    const extra = p.builtin ? [{ name: 'cwd', label: '目录', required: true, value: ($('#fl-cwd') && $('#fl-cwd').value.trim()) || '' },
      { name: 'verify', label: '验收命令（空着就用这个目录保存的）', placeholder: '例如：npm test' }] : [];
    const v = await ask(`运行流程「${p.name}」？`, { html: p.text.map(esc).join('<br>') + (p.builtin ? '<br><span class="small muted">需求写清接口（文件、函数、命令、输入输出）：测试只按需求写，写不清的会列在「需求要补」里。</span>' : ''), ok: '运行', fields: [...(p.needPrompt ? [{ name: 'prompt', label: '这次的需求（执行者看不到别的上下文，写清楚）', required: true }] : []), ...extra] });
    if (!v) return;
    await vps('/flow/pipes', { method: 'POST', body: { action: 'run', id: p.id, prompt: v.prompt, ...(p.builtin && { cwd: v.cwd, verify: v.verify }) } });
    toast('已开始', 'ok'); await loadPipes(); loadFlow();
  },
  'pp-sched': async (b) => {
    const p = PP.list.find((x) => x.id === b.dataset.id); if (!p) return;
    const old = FL_SCH.list.find((s) => s.job && s.job.pipe === p.id);
    const v = await ppWhen(old ? `改流程「${p.name}」的定时` : `定时跑流程「${p.name}」`, old && old.when);
    if (!v) return;
    const body = { action: 'save', id: old ? old.id : undefined, pipe: p.id, title: '流程：' + p.name };
    if (v.freq === 'every') body.every_minutes = Number(v.mins);
    else { body.at = v.at; body.days = v.freq === 'work' ? [1, 2, 3, 4, 5] : v.freq === 'weekend' ? [0, 6] : []; }
    const r = await vps('/flow/schedules', { method: 'POST', body });
    toast(`已保存：${r.whenText}，下次 ${flBj(r.next)}`, 'ok'); loadSched();
  },
  'pp-run-do': async (b) => {
    const a = b.dataset.a;
    if (a === 'stop' && !(await ask('终止这次流程？', { text: '正在跑的任务会被取消；已经合并的改动不会撤回，没合并的留在任务记录里。', ok: '终止' }))) return;
    await vps('/flow/runs', { method: 'POST', body: { action: a, id: b.dataset.id } });
    toast(a === 'continue' ? '继续往下走' : a === 'stop' ? '已终止' : '已删除', 'ok');
    loadPipes(); if (typeof fwLoad === 'function') fwLoad(true);
  },
  'pp-log': (b) => { PP.openRun = PP.openRun === b.dataset.id ? '' : b.dataset.id; renderPipes(); },
  'pp-job': async (b) => {
    const id = b.dataset.id; if (flInLoop()) return flOpenJob(id);
    FL.open = id; await loadFlow(); await loadFlowJob(id);
    const el = document.querySelector(`[data-act="fl-open"][data-id="${id}"]`); if (el) el.scrollIntoView({ block: 'center' });
  },
});

// ---------------------------------------------------------------- 信息区（仿 Antigravity）：左栏 新建对话 / 派单 / 进展 / 自动化 / 项目 / 对话 / 记录 / 设置，右边一次只看一块
const AG_VIEWS = new Set(['chat', 'dispatch', 'jobs', 'board', 'team', 'auto', 'rules', 'log', 'set']);
const AG_SUGS = [
  ['看看进展', '现在有哪些单在跑、哪些等我批准？挑要紧的说。'],
  ['修一个 bug', '让 Codex 修这个目录里的 bug：（写现象和复现步骤），验收用 npm test。'],
  ['只读审查', '让 OpenCode 只读审查这个目录最近的改动，列出有风险的地方。'],
  ['建定时任务', '建一个每天早上 9 点的定时任务：在这个目录跑一遍测试，不过就告诉我。'],
];
function agView(v) {
  if (S.st?.control === 'local' && v === 'chat' || v === 'rules' && (globalThis.LoopPhone || !flPhoneCan('GET', '/flow/memory'))) v = 'board';
  if (!AG_VIEWS.has(v)) v = 'chat';
  store.set('agView', v);
  $$('#page-flow .ag-view').forEach((el) => el.classList.toggle('on', el.dataset.v === v));
  $$('#page-flow [data-agv]').forEach((b) => b.classList.toggle('on', b.dataset.agv === v));
  agRenderChats();
  if (v === 'board') boardPage();
  if (v === 'team' && typeof teamPage === 'function') teamPage();
  if (v === 'log') {
    if (globalThis.flowProducts?.active()) globalThis.flowProducts.load();
    else loadLedger();
  }
  if (v === 'rules' && typeof rulesPage === 'function') rulesPage();
  if (v === 'dispatch') flLocks(true);
  if (v === 'dispatch' && typeof rtWires === 'function') { rtWires(); rtArcs(); } // 藏着时量不出位置，切过来再画
}
document.addEventListener('click', (e) => { const b = e.target.closest('#page-flow [data-agv]'); if (b) agView(b.dataset.agv); });
// 命令面板、悬浮窗、「详情」等要把工作流页里某一块滚到眼前时，先切到它所在的那一块
const agScrollInto = Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView = function (...a) {
  const v = this.closest && this.closest('#page-flow .ag-view');
  if (v && !v.classList.contains('on')) agView(v.dataset.v);
  return agScrollInto.apply(this, a);
};
const agHome = (d) => String(d || '').replace(/^\/home\/[^/]+/, '~');
const agShort = (d) => { const s = agHome(d).replace(/\/+$/, ''); return s === '~' || !s ? '~' : s.split('/').pop(); };
function agRenderChats() {
  const box = $('#ag-chats'); if (!box) return;
  const on = store.get('agView', 'chat') === 'chat';
  box.innerHTML = (FC.list || []).length
    ? FC.list.map((c) => `<button class="ag-item${on && c.id === FC.id ? ' on' : ''}" data-act="ag-chat" data-id="${esc(c.id)}" title="${esc(c.title)}${c.cwd ? ' · ' + esc(agHome(c.cwd)) : ''}"><span>${esc(c.title)}</span><small>${esc(flAgo(c.upd))}</small></button>`).join('')
    : '<p class="ag-none">还没有对话</p>';
  const cur = FC.id && (FC.list || []).find((c) => c.id === FC.id);
  $('#ag-title').textContent = cur ? cur.title : '新对话';
}
function agRenderProj() {
  const box = $('#ag-proj'); if (!box) return;
  const cur = agHome($('#fl-cwd').value.trim() || '~');
  const list = fcAtRecent(); if (!list.includes(cur)) list.unshift(cur);
  box.innerHTML = list.slice(0, 8).map((d) => `<button class="ag-item${d === cur ? ' on' : ''}" data-act="ag-proj" data-d="${esc(d)}" title="${esc(d)}"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 5a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zm2 3v10h14V8z"/></svg><span>${esc(agShort(d))}</span></button>`).join('');
  // 输入框下面的「项目」：开着的对话用它自己的目录（不能换），新对话用当前项目
  const chat = FC.id && (FC.list || []).find((c) => c.id === FC.id);
  const show = chat && chat.cwd ? agHome(chat.cwd) : cur;
  const opts = list.includes(show) ? list : [show, ...list];
  const sel = $('#ag-proj-sel');
  sel.innerHTML = opts.map((d) => `<option value="${esc(d)}">${esc(agShort(d))}</option>`).join('');
  sel.value = show; sel.disabled = Boolean(FC.id); sel.title = FC.id ? `这个对话在 ${show} 里做（新对话才能换项目）` : '项目目录：新对话和派单都在这里做';
}
function agSetProj(d) {
  const i = $('#fl-cwd'); i.value = d; store.set('flCwd', d);
  i.dispatchEvent(new Event('change', { bubbles: true }));
  agRenderProj(); fcLoadCmds();
}
function agCounts() {
  const jobs = (FL.st && FL.st.jobs) || [];
  const live = jobs.filter((j) => FL_LIVE.has(j.status)).length;
  $('#ag-live').textContent = live ? String(live) : '';
  $('#ag-live').title = live ? `${live} 单在跑` : '';
  const need = ndUrgent(FW.s && FW.s.needs).length;
  const w = $('#ag-wait'); w.hidden = !need; w.textContent = String(need); w.title = need ? `${need} 件事要你处理` : '';
}
function agWelcome() {
  return `<div class="ag-hello"><h2>要做点什么？</h2><p class="muted">主控 Claude 会拆任务、派给 Codex / Cursor / OpenCode / Grok，做完帮你验收；你可以让它取消、重做或批准低风险改动。</p>
    <div class="ag-sugs">${AG_SUGS.map(([t, s]) => `<button class="ag-sug" data-act="fc-sug" data-t="${esc(s)}"><b>${t}</b><span>${esc(s)}</span></button>`).join('')}</div></div>`;
}
Object.assign(ACTS, {
  'ag-chat': (b) => { clearTimeout(FC.poll); FC.id = b.dataset.id; store.set('fcId', FC.id); $('#fc-list').value = FC.id; $('#fc-del').hidden = false; agView('chat'); agRenderProj(); fcLoad(true); },
  'ag-proj': (b) => agSetProj(b.dataset.d),
  'fc-sug': (b) => { const t = $('#fc-text'); t.value = b.dataset.t; t.focus(); t.setSelectionRange(t.value.length, t.value.length); },
});
document.addEventListener('change', (e) => { if (e.target.id === 'ag-proj-sel') agSetProj(e.target.value); });

// ---------------------------------------------------------------- 对话里加 Claude 命令白名单（后端 remote/flow-allow.js，要窗口签名）
async function fcAllowHash(file, rules, wide) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['vpsc-allow-1', file, rules, Boolean(wide)])));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// 可选的目标：回复里写到的路径、当前对话项目的 .claude/settings.local.json、这个 Claude 账号的 settings.json
function fcAllowTargets(file) {
  const conv = (FC.list || []).find((x) => x.id === FC.id) || {};
  const cwd = String(conv.cwd || '').replace(/\/$/, '');
  const abs = (p) => (!p ? '' : p.startsWith('/') || p.startsWith('~/') ? p : cwd ? cwd + '/' + p.replace(/^\.\//, '') : '');
  const acc = conv.slot && conv.slot !== 'default' ? '~/.claude-' + conv.slot : '~/.claude';
  return [...new Set([abs(file), cwd ? cwd + '/.claude/settings.local.json' : '', acc + '/settings.json'].filter(Boolean))];
}
function fcAllowCheck(file, rules) {
  const q = new URLSearchParams({ file }); for (const r of rules) q.append('rule', r);
  return vps('/flow/allow?' + q);
}
async function fcAllowSend(file, rules, wide) {
  const r = await vps('/flow/allow', { method: 'POST', body: { action: 'allow', id: file, rules, wide, sha256: await fcAllowHash(file, rules, wide) } });
  toast(`已加 ${r.added.length} 条到 ${file}${r.already.length ? `（${r.already.length} 条本来就有）` : ''}。之后新开的 Claude 会话生效。`, 'ok');
}
async function fcAllow(btn) {
  const d = JSON.parse(btn.closest('.fc-allow').dataset.allow);
  const targets = fcAllowTargets(d.file);
  const fileField = { name: 'file', label: '写到', options: targets.map((p) => [p, p]), value: targets[0] };
  const note = d.other ? '<br><span class="small muted">这段里的 deny / ask 不处理，只加 allow。</span>' : '';
  try {
    const c = await fcAllowCheck(targets[0], d.rules);
    if (btn.dataset.fcAllow === 'all') {
      const bad = c.checks.find((x) => x.bad), wide = c.checks.filter((x) => x.wide);
      if (bad) return toast(`「${bad.rule}」${bad.bad}，请用「挑选加入」`, 'err');
      if (wide.length) return toast(`有 ${wide.length} 条范围太大（${wide[0].rule}：${wide[0].wide}），请用「挑选加入」逐条确认`, 'err');
      const v = await ask('加入 Claude 命令白名单', { html: '加入后 Claude 用这些命令不再问你：<br>' + d.rules.map((r) => `<code>${esc(r)}</code>`).join('<br>') + note, fields: [fileField], ok: '加入' });
      if (!v) return;
      return await fcAllowSend(v.file, d.rules, false);
    }
    const have = new Set(c.allow);
    const rows = c.checks.map((x, i) => `<label class="fc-pick${x.wide ? ' wide' : ''}${x.bad ? ' bad' : ''}"><input type="checkbox" data-rule="${i}" ${x.bad ? 'disabled' : x.wide ? '' : 'checked'}> <code>${esc(x.rule)}</code>${have.has(x.rule) ? ' <span class="small muted">已有</span>' : ''}${x.wide ? ` <span class="small">⚠ ${esc(x.wide)}</span>` : ''}${x.bad ? ` <span class="small">✕ ${esc(x.bad)}</span>` : ''}</label>`).join('');
    const v = await ask('挑选加入白名单', { html: `勾上的规则加入后 Claude 用这些命令不再问你。标 ⚠ 的范围太大，默认不勾。${note}<span class="fc-picks">${rows}</span>`, fields: [fileField], ok: '加入勾选的' }); // guard:ok note 是常量，rows 里的规则 esc 过
    if (!v) return;
    const picked = [...document.querySelectorAll('#dlg-body [data-rule]:checked')].map((x) => c.checks[Number(x.dataset.rule)]);
    if (!picked.length) return toast('没有勾选规则', 'err');
    const wide = picked.filter((x) => x.wide);
    if (wide.length && !await ask('确认放行大范围规则', { html: '这几条放行后，Claude 不经你同意就能做范围很大的操作：<br>' + wide.map((x) => `<code>${esc(x.rule)}</code>：${esc(x.wide)}`).join('<br>'), ok: '我确认，加入' })) return;
    await fcAllowSend(v.file, picked.map((x) => x.rule), wide.length > 0);
  } catch (e) { toast(friendlyErr(e), 'err'); }
}
document.addEventListener('click', (e) => { const b = e.target.closest('#page-flow [data-fc-allow]'); if (b) fcAllow(b); });
