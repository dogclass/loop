'use strict';
// 机制心跳：专门对付「不报错、只是不生效」。
// 每个自动机制每跑一次记一拍（beat：成没成 + 一句话）；judge() 按下面声明的期望，找出「该响没响」「一直不成」的机制。
// 例：11-28 免费模型体检 12 个全超时（stdin 没关），没有任何报错，要人去翻才发现 —— 有心跳的话第一天就会报出来。
//
// 新加一个自动机制时：在 MECHS 里声明它「正常时该看到什么」，在它跑完的地方调 beat()，在 test/flow-beat.test.js 加一条。

const path = require('path');
const { writeJson, readJson } = require('./jsonfile.js');
const { heartbeat: gatewayHeartbeat } = require('./gateway.js');

const H = 3600e3;
// within：最近一拍离现在不能超过这么久（没响就报）；needOk：最近一拍要是成的；maxFail：24 小时内不成的拍数上限
const MECHS = {
  nodes: { name: '执行节点', onFailure: true, what: '有单在等的节点保持在线' },
  signals: { name: '看板信号', within: 65 * 60000, needOk: true, what: '每 5 分钟拉取业务信号，失败时退避重试', when: c => c.hasSignalFeed },
  'board-github': { name: '看板 GitHub 同步', onFailure: true, what: '每两分钟双向同步，连续三轮失败时提醒', when: c => c.hasBoardGithub },
  'board-snapshot': { name: '看板快照', within: 25 * H, needOk: true, what: '每天北京时间 4 点保存看板快照', when: c => c.hasBoard },
  'gateway-key': { name: '网关签 key', onFailure: true, what: 'OpenCode 网关单开跑前签发本单 key' },
  'gateway-revoke': { name: '网关吊销 key', onFailure: true, what: 'OpenCode 网关单结束或中断时回收本单 key' },
  gateway: { name: '统一网关', within: 600e3, needOk: true, what: '配置上游后每 10 分钟至少一次健康检查或请求', when: c => c.hasGateway },
  'free-health': { name: '免费模型体检', within: 50 * H, needOk: true, what: '每天 4 点测免费模型，至少一个能用', when: (c) => c.hasOpencode },
  sweep: { name: '孤儿副本清扫', within: 50 * H, what: '每天清一次 7 天前的临时副本' },
  'feishu-ws': { name: '飞书长连接', downFor: H, what: '配置应用后保持连接，断开超过 1 小时提醒' },
  brief: { name: '晨报', within: 27 * H, what: '每天 9 点发', when: (c) => c.bjHour >= 12 },
  'executor-network': { name: '执行者网络隔离', onFailure: true, what: '独立网络空间和本单出网代理可以启动' },
  ledger: { name: '省额度账本', onFailure: true, what: '任务和对话结束时记账' },
  'usage-store': { name: '用量日志', onFailure: true, what: '用量记录和清理能够安全写入' },
  'pipe-store': { name: '流程记录', onFailure: true, what: '流程推进和派单状态能够保存' },
  'schedule-store': { name: '定时任务和模板', onFailure: true, what: '定时任务进度和模板使用状态能够保存' },
  'idle-auto': { name: '闲时自动派', what: '每小时检查可取的闲时单' },
  learn: { name: '按结果自学升降档', onFailure: true, what: '按同类任务的结果调整默认档位' },
  router: { name: '便宜模型判难度', onFailure: true, what: '判档失败时沿用原规则' },
  classify: { name: '报错识别', maxFail: 3, what: '执行者的报错能认出是额度 / 余额 / 登录 / 网络，认不出的一天超过 3 次多半是供应商改了文案' },
  retry: { name: '失败自动重试', what: '分诊排了重试的单，到点要真的重派' },
  sched: { name: '定时任务', what: '开着的定时任务到点要跑' },
  verifyBase: { name: '起点验收', onFailure: true, what: '执行者开工前取得起点验收结果' },
  verifyFirst: { name: '派单验收闸门', what: '缺验收的手动写单提示，自动写单拦下' },
  waitFor: { name: '开工依赖', onFailure: true, what: '上游结束后按结果处理等候的需求单和派单' },
  batch: { name: '小单合批', what: '合批窗口到点要放行或合成一单' },
  rules: { name: '打回理由收集', onFailure: true, what: '打回理由能保存，生效后的复发能记上' },
  rework: { name: '预审没过自动返工', what: '排上的自动返工要派出去' },
  'account-pick': { name: '智能挑账号', onFailure: true, what: '派单或对话开始时选定账号并预留额度' },
  'account-trash': { name: '账号回收站清理', onFailure: true, what: '服务启动时清理移除超过 30 天的账号目录' },
  'chat-pick': { name: '轻活换便宜模型', what: '自动模式下一周对话 ≥ 10 轮，至少该降档一次' },
  backup: { name: 'VPS 自动备份', successWithin: 8 * 24 * H, what: '每周打包成功' },
  'backup-pull': { name: '本机备份拉取', successWithin: 14 * 24 * H, what: '本机拉回新的完整备份' },
  monthly: { name: '月度现状说明', what: '每月 1 号生成上个月的 changelog/现状-YYYY-MM.md' },
  weekly: { name: '周报', within: 15 * 24 * H, needOk: true, what: '每周一 9 点发上周用量（两周没发出来就报）' },
  patrol: { when: c => c.patrolEnabled !== false, name: '夜间巡检', within: 50 * H, what: '每晚 2–7 点闲时把保存过验收命令的项目查一遍（整晚都在让路不算跑过）' },
};

// 同一个文件只开一份：flow.js 和 brief.js 在同一进程里各要一次，各拿一份副本整文件写就会互相覆盖
const OPEN = new Map();
module.exports = function beats({ CONF_DIR }) {
  const FILE = path.join(CONF_DIR, 'flow', 'beats.json');
  if (OPEN.has(FILE)) return OPEN.get(FILE);
  const api = make(FILE, CONF_DIR);
  OPEN.set(FILE, api);
  return api;
};
function make(FILE, dir) {
  let st = readJson(FILE, {});

  // 记一拍。ok=false 也要记（「跑了但没成」和「没跑」是两种问题）
  function beat(id, ok, note) {
    const now = Date.now();
    const e = st[id] || (st[id] = { recent: [] });
    e.at = now; e.ok = Boolean(ok); e.note = String(note || '').slice(0, 160);
    if (ok) e.okAt = now;
    e.recent = [...e.recent.filter((r) => now - r.t < 48 * H).slice(-49), { t: now, ok: Boolean(ok) }];
    writeJson(FILE, st);
  }
  // 没给 startedAt 就按本进程起来的时间算
  const judgeNow = (ctx = {}) => {
    // 网关独立运行，只读它自己的状态文件，两个进程不会互相覆盖 beats.json。
    const gatewayDir = process.env.VPSC_GATEWAY_DIR || dir;
    const gateway = gatewayHeartbeat(gatewayDir);
    if (gateway.needsAttention.length) gateway.ok = false;
    return judge({ ...st, gateway }, { startedAt: Date.now() - process.uptime() * 1000, hasGateway: gateway.configured, ...ctx });
  };
  return { beat, state: () => st, judge: judgeNow, reload() { st = readJson(FILE, {}); } };
}

// 纯函数：st 是各机制的拍子，ctx 是现场（现在几点、服务起了多久、哪些单排了重试、定时任务）
// 返回不正常的：[{ id, name, why }]
function judge(st, ctx) {
  const now = ctx.now || Date.now();
  const up = now - (ctx.startedAt || 0); // 刚起的服务，还没到该响的时候不报
  const bjHour = new Date(now + 8 * H).getUTCHours();
  const c = { ...ctx, bjHour };
  const out = [];
  const ago = (t) => { const h = Math.round((now - t) / H); return h >= 48 ? `${Math.round(h / 24)} 天` : `${h} 小时`; };
  for (const [id, m] of Object.entries(MECHS)) {
    if (m.when && !m.when(c)) continue;
    const e = st[id];
    if (m.successWithin && ctx.backupSince && now - (e?.okAt || ctx.backupSince) > m.successWithin) {
      out.push({ id, name: m.name, why: `已超过 ${m.successWithin / (24 * H)} 天没有${m.what}` });
    }
    if (m.downFor && e?.ok === false && now - e.at > m.downFor && ctx.feishuConfigured) out.push({ id, name: m.name, why: '长连接断开超过 1 小时' });
    if (m.onFailure && e && !e.ok) out.push({ id, name: m.name, why: e.note });
    if (m.within) {
      if (!e || !e.at) { if (up > m.within) out.push({ id, name: m.name, why: `服务起来 ${ago(ctx.startedAt)}了一次都没跑过（应该：${m.what}）` }); }
      else if (now - e.at > m.within) out.push({ id, name: m.name, why: `上次跑是 ${ago(e.at)}前（应该：${m.what}）` });
      else if (m.needOk && !e.ok) out.push({ id, name: m.name, why: `最近一次没成：${e.note || '没写原因'}${e.okAt ? `（上次成功在 ${ago(e.okAt)}前）` : '（还没成功过）'}` });
    }
    if (m.maxFail && e) {
      const bad = (e.recent || []).filter((r) => !r.ok && now - r.t < 24 * H).length;
      if (bad > m.maxFail) out.push({ id, name: m.name, why: `24 小时里 ${bad} 次认不出（例：${e.note || '—'}）。去 test/fixtures/errors.json 加样本、改 flow-classify.js` });
    }
  }
  // 排了重试、过点 10 分钟还没重派
  const late = (ctx.jobs || []).filter((j) => j.retryAt && !j.retried && now - j.retryAt > 10 * 60e3);
  if (late.length) out.push({ id: 'retry', name: MECHS.retry.name, why: `${late.length} 单到点没重派：${late.slice(0, 3).map((j) => j.id).join('、')}` });
  // 开着的定时任务过点 30 分钟还没跑（定时器卡住 / 服务停过）
  const stuck = (ctx.scheds || []).filter((s) => s.on && s.next && now - s.next > 30 * 60e3);
  if (stuck.length) out.push({ id: 'sched', name: MECHS.sched.name, why: `${stuck.length} 个过点没跑：${stuck.slice(0, 3).map((s) => `「${s.title}」`).join('、')}` });
  // 上个月的现状说明过了 3 号还没生成（ctx.monthly 是缺的月份，见 flow-changelog.js missing()）
  if (ctx.monthly && new Date(now + 8 * H).getUTCDate() >= 3) out.push({ id: 'monthly', name: MECHS.monthly.name, why: `${ctx.monthly} 的现状说明到现在还没生成（应该：${MECHS.monthly.what}）` });
  // 合批窗口过点 5 分钟还在等（定时器卡住）
  const held = (ctx.jobs || []).filter((j) => j.status === 'queued' && j.batchUntil > 0 && now - j.batchUntil > 5 * 60e3);
  if (held.length) out.push({ id: 'batch', name: MECHS.batch.name, why: `${held.length} 单合批窗口过点没放行：${held.slice(0, 3).map((j) => j.id).join('、')}` });
  // 自动返工排上了、5 分钟还没派出去
  const rw = (ctx.jobs || []).filter((j) => j.autoRework && j.autoRework.state === 'pending' && now - j.autoRework.at > 5 * 60e3);
  if (rw.length) out.push({ id: 'rework', name: MECHS.rework.name, why: `${rw.length} 单自动返工排上了没派出去：${rw.slice(0, 3).map((j) => j.id).join('、')}` });
  // 一周对话不少、却一次没降档（ctx.chatPick 见 flow-chat.js pickStats()）
  const cp = ctx.chatPick;
  if (cp && cp.n >= 10 && !cp.cheap) out.push({ id: 'chat-pick', name: MECHS['chat-pick'].name, why: `一周 ${cp.n} 轮全用了强模型：${Object.entries(cp.why || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ${n}`).join('、')}` });
  return out;
}

module.exports.MECHS = MECHS;
module.exports.judge = judge;
