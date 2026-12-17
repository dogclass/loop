'use strict';
const { usesGateway, routeMap } = require('./flow-gateway.js');
const GiB = 1024 ** 3;
const defaults = { reserveGiB: 1, perJobGiB: 1.5 };
const details = {
  fixed: '按设置的固定并发运行', cap: '已按设置的并发上限计算', queue: '按运行中和排队的单数计算',
  gateway: '等网关空位（各家都满或在冷却）', cpu: 'CPU 占用达到 90%，等正在跑的单完成',
  floor: '内存不足，只放 1 单'
};
const validGiB = n => Number.isFinite(n) && n >= 0.5 && n <= 8;
function memorySettings(value) {
  return {
    reserveGiB: validGiB(value?.reserveGiB) ? value.reserveGiB : defaults.reserveGiB,
    perJobGiB: validGiB(value?.perJobGiB) ? value.perJobGiB : defaults.perJobGiB
  };
}
const memoryDetail = (memFree, perJobGiB) => '空闲内存 ' + (memFree / GiB).toFixed(1) + ' GiB，按每单 ' + perJobGiB + ' GiB 计算';
const cpuFloor = 'CPU 繁忙，只放 1 单', gatewayLimit = '按本单可用的网关空位计算';
function slots({ cap, running, queued, gateway, resources, auto }) {
  if (auto === false) return { n: cap, reason: 'fixed', detail: details.fixed };
  let n = cap, reason = 'cap', detail = details.cap;
  function limit(value, why, message = details[why]) {
    if (value < n) { n = value; reason = why; detail = message; }
  }
  limit(running + queued, 'queue');
  if (resources) {
    const { memFree, cpu, sampledRunning = running } = resources;
    const { reserveGiB, perJobGiB } = memorySettings(resources);
    if (Number.isFinite(memFree)) {
      const extra = Math.floor((memFree / GiB - reserveGiB) / perJobGiB);
      limit(Math.max(0, Math.min(running, sampledRunning) + extra), 'memory', memoryDetail(memFree, perJobGiB));
    }
    if (cpu >= 90) limit(running, 'cpu');
  }
  if (cap > 0 && !running && queued > 0 && n === 0) {
    detail = reason === 'cpu' ? cpuFloor : details.floor;
    n = 1; reason = 'floor';
  }
  const free = gateway && gatewayFree(gateway.state, gateway.job, gateway.active, cap);
  if (free === 0 && queued && n >= running) return { n: running, reason: 'gateway', detail: details.gateway };
  if (Number.isFinite(free)) limit(running + free, 'gateway', gatewayLimit);
  return { n, reason, detail };
}

function choices(state, j) {
  const policy = j.policy || j.gateway;
  const route = routeMap(state.groups, policy?.sensitive, policy?.group || j.pick?.level).get(j.model.slice(5));
  if (!route) return [];
  const long = policy?.long ?? ((j.pick?.level || j.level || route.group) === 'heavy');
  const ids = new Set();
  for (const c of route.list) {
    const id = c.ref.split('/')[0], p = state.providers[id];
    if (p && (p.limit === null || p.limit > 0) && (long || !p.longOnly)) ids.add(id);
  }
  return [...ids];
}
function candidatePeaks(state, job) {
  return choices(state, job).map(id => state.providers[id].peak).filter(peak => peak?.mult > 1);
}

// 峰谷表只含日期和小时。另报 3b 空位清单中的位置，供控制面筛选显式模型、敏感项目和长单。
function peakReport(state, groups, ids) {
  if (!state) return {};
  const gatewayPeaks = {}, gatewayPeakSlots = {};
  for (const [group, routes] of Object.entries(groups)) {
    const peaks = [], slots = [];
    for (const id of new Set(routes.map(c => c.ref.split('/')[0]))) {
      const p = state.providers[id];
      if (!(p?.peak?.mult > 1) || p.limit === 0) continue;
      const { days, hours } = p.peak;
      peaks.push({ days, hours });
      slots.push(ids.indexOf(id));
    }
    if (peaks.length) { gatewayPeaks[group] = peaks; gatewayPeakSlots[group] = slots; }
  }
  return Object.keys(gatewayPeaks).length ? { gatewayPeaks, gatewayPeakSlots } : {};
}
// 活动单只占其模型能用的家。组重叠时，可重新分配虚拟空位，避免重复计算同一家的额度。
// 此处只计数，实际选家仍由网关独立决定。
function gatewayFree(state, job, active, cap) {
  if (!state || !job || !usesGateway(job)) return;
  const candidates = choices(state, job);
  if (candidates.some(id => state.providers[id].limit === null)) return;
  const assigned = new Map();
  function reserve(options, visited) {
    for (const id of options) {
      if (visited.has(id)) continue;
      visited.add(id);
      const occupants = assigned.get(id) || [];
      if (occupants.length < (state.providers[id].limit ?? Infinity)) {
        occupants.push(options); assigned.set(id, occupants); return true;
      }
      const i = occupants.findIndex(other => reserve(other, visited));
      if (i >= 0) { occupants[i] = options; return true; }
    }
    return false;
  }
  for (const j of active) if (j && usesGateway(j)) reserve(choices(state, j), new Set());
  let free = 0;
  while (free < cap && reserve(candidates, new Set())) free++;
  return free;
}
// 控制面任务的 gateway 字段存结算结果；调度使用与签发时相同的敏感目录判断。
function gatewayJob(j, sensitive) {
  return { executor: j.executor, model: j.model, level: j.level, pick: j.pick, policy: { sensitive } };
}
function providerIds(groups) {
  return [...new Set(Object.values(groups || {}).flat().map(c => c.ref.split('/')[0]))].sort();
}
function validEffective(e) {
  if (!e || Object.keys(e).some(k => !['n','reason','detail','memFree','cpu'].includes(k)) ||
      !Number.isSafeInteger(e.n) || e.n < 0 || e.n > 8 ||
      !(e.memFree === null || Number.isSafeInteger(e.memFree) && e.memFree >= 0) ||
      !(e.cpu === null || Number.isFinite(e.cpu) && e.cpu >= 0 && e.cpu <= 100) ||
      typeof e.reason !== 'string' || typeof e.detail !== 'string') return false;
  if (e.reason === 'memory') {
    const perJob = Number(/按每单 ([\d.]{1,20}) GiB/.exec(e.detail)?.[1]);
    return e.memFree !== null && validGiB(perJob) && e.detail === memoryDetail(e.memFree, perJob);
  }
  return Object.hasOwn(details, e.reason) && e.detail === details[e.reason] ||
    e.reason === 'floor' && e.detail === cpuFloor || e.reason === 'gateway' && e.detail === gatewayLimit;
}
module.exports = { slots, gatewayFree, choices, candidatePeaks, peakReport, gatewayJob, providerIds, validEffective, defaults, memorySettings, validGiB, details };
