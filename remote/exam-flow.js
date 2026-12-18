'use strict';
const { capsOf } = require('./executor-caps.js');
// 保留原派单入口的目录、隔离、节点批准和验收检查。控制面上的考场不会作为普通项目开放。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { exam } = require('./exam.js');
const { levels } = require('./exam-advice.js');
const { routeMap, usesGateway } = require('./flow-gateway.js');
const { readJson, writeJson } = require('./jsonfile.js');
const platform = require('./platform/index.js');

const projectId = () => 'exam-' + randomUUID().slice(0, 24);
const unregister = (settings, dir, id, cwd) => settings.update(dir, cfg => ({
  projects: cfg.projects.filter(p => p.id !== id || p.path !== cwd),
}), true);
async function register({ id = projectId(), dir, node, executor, cwd, verify, signal, describe, settings, delay = wait }) {
  const project = { id, label: '模型重考临时副本', path: cwd, verify: [verify], executors: [executor],
    copyIgnored: [], copyUntracked: false, copyDeps: false };
  // 不标记 trusted，仍由用户通过原来的「允许开跑」核对。锁内增删自己这一项，保留同期设置。
  await settings.update(dir, cfg => {
    if (cfg.name !== node || !cfg.enabled) throw Error('本机节点未开启');
    return { projects: [...cfg.projects, project] };
  }, true);
  const close = () => unregister(settings, dir, id, cwd);
  try {
    for (let i = 0; i < 60; i++) {
      signal.throwIfAborted();
      const info = describe(node);
      if (info.online && info.projects?.some(p => p.id === id && p.path === cwd)) return { id, close };
      await delay(500);
    }
    throw Error('本机节点没有确认重考项目');
  } catch (e) { await close(); throw e; }
}

function connect({ HOME, CONF_DIR, getCfg, saveCfg, localControl, nodeOnly, nodes, accounts, picker,
  executors, models, create, cancel, patchFile, jobs, readUsage, now, overrides }) {
  const local = nodeOnly && localControl, node = local ? getCfg().defaultNode : 'vps';
  const gatewayDir = local ? platform.nodeGatewayDir(CONF_DIR) : undefined;
  const leases = new WeakMap();
  const mirror = batch => path.join(HOME, 'vpsc-exam-' + batch);
  const remove = dir => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  async function recover(batch) {
    const found = jobs().filter(j => j.exam && j.examBatch === batch && /^[a-z0-9]+$/.test(j.id));
    for (const j of found) await fs.promises.rm(patchFile(j), { force: true });
    const paid = found.filter(j => capsOf(j.executor).providerCredentials);
    const tmp = mirror(batch);
    if (!fs.lstatSync(tmp, { throwIfNoEntry: false })?.isDirectory()) return paid;
    const owner = readJson(path.join(tmp, '.exam.json'));
    if (owner?.batch !== batch) return paid;
    if (local && owner.project) {
      const settings = require('../local/node-config.js');
      const cwd = path.join(tmp, 'project');
      if (settings.read(CONF_DIR).projects.some(p => p.id === owner.project && p.path === cwd))
        await unregister(settings, CONF_DIR, owner.project, cwd);
    }
    await remove(tmp);
    return paid;
  }
  async function catalog() {
    if (nodeOnly && !local || local && !nodes.describe(node).online) return [];
    const list = [];
    for (const e of executors()) {
      const executor = e.id, paid = capsOf(executor).providerCredentials;
      if (!e.installed || !e.loggedIn && !paid) continue;
      const routes = !paid ? null : local ? routeMap(nodes.describe(node).gateway) : picker.routesFor(executor, '');
      const src = await models(executor).catch(() => null);
      const raw = src?.list || [];
      const chosen = getCfg().autoModel || {};
      const current = new Set([chosen.top?.[executor]?.model, ...Object.values(chosen.tiers?.[executor] || {})]);
      const ids = raw.filter(m => !m.free && (!m.old || current.has(m.id)) && !picker.isFree(executor, m.id) &&
        !m.id.startsWith('vpsc/') && (e.loggedIn || !paid)).map(m => m.id);
      for (const ref of routes?.keys() || []) if (!ref.startsWith('group/')) ids.push('vpsc/' + ref);
      if (!ids.length) continue;
      const table = await picker.table(executor, '', routes, raw);
      const defaults = Object.fromEntries(levels.map(l => [l, table[l]?.model || '']));
      list.push({ executor, paid, models: ids, defaults });
    }
    return list;
  }
  async function quota({ executor, model, level }) {
    // 回环节点只报是否支持指定账号，额度由同机控制面直接查询。
    if (!accounts || local && (getCfg().nodeAccounts === false || !nodes.describe(node).accountSlots))
      return { reason: '执行者没有可核对的账号额度' };
    const job = { node, executor, model, pick: { level }, mode: 'write', exam: true };
    const r = await accounts.select(job, { wait: true, stale: 0 });
    return { slot: r.slot, fit: r.ranked.some(a => a.slot === r.slot && a.fit), week: r.weekLeft, reason: r.reason };
  }
  async function dispatch({ arena, signal, batch, executor, model, account, amount, level, prompt, verify }) {
    // CONF_DIR 是受保护目录，两种形态都只把无历史、无答案的起点镜像交给普通派单。
    const tmp = mirror(batch), id = projectId();
    await fs.promises.mkdir(tmp, { mode: 0o700 });
    const cwd = path.join(tmp, 'project');
    let project;
    const release = async () => {
      try { if (project) await project.close(); }
      finally { await remove(tmp); }
    };
    try {
      if (!writeJson(path.join(tmp, '.exam.json'), { batch, project: local ? id : null })) throw Error('未能登记重考副本');
      await fs.promises.cp(arena.cwd, cwd, { recursive: true, errorOnExist: true, force: false });
      if (local) project = await register({ id, dir: CONF_DIR, node, executor, cwd, verify, signal, describe: nodes.describe,
        settings: require('../local/node-config.js') });
      signal.throwIfAborted();
      const gateway = usesGateway({ executor, model });
      const j = await create({ node, ...(project && { project: project.id }), cwd, executor, model, account, level, prompt,
        title: '模型重考 · ' + model, mode: 'write', verify, retries: 0, pre_review: false, needs_approval: true,
        batch: false, ...(gateway && { budget_amount: amount }) }, { exam: batch, temporaryVerify: true, signal });
      leases.set(j, release);
      return j;
    } catch (e) { await release(); throw e; }
  }
  async function patch(j) {
    if (!j.sha256 && !j.files?.length) return null;
    const bytes = await fs.promises.readFile(patchFile(j));
    if (createHash('sha256').update(bytes).digest('hex') !== j.sha256) throw Error('考试补丁摘要不符');
    return bytes;
  }
  async function cleanup(j) {
    try {
      if (j.sha256) await fs.promises.rm(patchFile(j), { force: true });
    } finally { await leases.get(j)?.(); leases.delete(j); }
  }
  return exam({ CONF_DIR, getCfg, saveCfg, catalog, quota, dispatch, cancel, patch, cleanup, recover, readUsage, now, gatewayDir, ...overrides });
}
module.exports = { connect, register };
