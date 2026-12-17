'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { fork } = require('node:child_process');
const platform = require('./platform/index.js');
const { writeJson } = require('./jsonfile.js');
const { flowGateway, usesGateway, request, adminHeaders } = require('./flow-gateway.js');
const { freeProxy } = require('./sandbox.js');
const { privateText } = require('./gateway.js');

function secure(dir) {
  platform.privateDir(dir);
  const file = path.join(dir, 'token');
  if (!fs.existsSync(file)) platform.privateWrite(file, randomBytes(32).toString('hex'), { exclusive: true });
  if (!platform.readGatewaySecret(file).trim()) throw Error('节点网关管理凭据无效');
}
function launch({ dir, port }) {
  return fork(require.resolve('./gateway.js'), [], { execArgv: [], windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'],
    env: { ...process.env, VPSC_GATEWAY_CHILD: '1', VPSC_GATEWAY_DIR: dir, VPSC_GATEWAY_PORT: String(port) } });
}
function supervise(stateDir, { secure: protect = secure, launch: spawn = launch, later = setTimeout, changed = () => {} } = {}) {
  const dir = platform.nodeGatewayDir(stateDir), file = path.join(dir, 'gateway.json');
  let child, timer, actualPort, controlPort, stopped = false, retryMs = 1000, routes, status = { state: 'unconfigured' }, stamp = '';
  // gateway.json 的指纹：回环 AI 账号页改了 Key（local/payg-keys.js）就让子进程马上重读，不重启（在途的单不受影响）
  const mark = () => { try { const s = fs.statSync(file); return s.mtimeMs + ':' + s.size; } catch { return ''; } };
  const publish = (next, groups) => { status = next; routes = groups; changed(next); };
  function retry() {
    if (!stopped && !timer) {
      timer = later(() => { timer = null; ensure(); }, retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
      timer.unref();
    }
  }
  function ensure() {
    if (stopped) return;
    if (!fs.existsSync(file)) {
      if (child) { actualPort = undefined; child.kill(); }
      if (status.state !== 'unconfigured') publish({ state: 'unconfigured' });
      return;
    }
    if (child && stamp && mark() !== stamp) {
      stamp = mark();
      try { child.send?.({ type: 'reload' }); } catch { /* 子进程正退出：下一轮按退出处理 */ }
    }
    if (child || timer) return;
    try {
      protect(dir);
      stamp = mark();
      const config = JSON.parse(privateText(file, 20 << 20)), port = config.port ?? 7695;
      controlPort = config.planControlPort;
      if (controlPort !== undefined && (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535)) throw Error();
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error();
      const c = child = spawn({ dir, port }); // guard:ok 不是子进程：起网关的本地函数
      c.on('message', m => {
        if (child !== c || stopped || !Number.isInteger(m?.port) || m.port < 1 || m.port > 65535) return;
        actualPort = m.port; retryMs = 1000;
        publish(m.error ? { state: 'error' } : { state: 'running', port: m.port }, m.gateway);
      });
      const exited = () => {
        if (child !== c) return;
        child = null; actualPort = undefined;
        if (fs.existsSync(file)) { publish({ state: 'error' }); retry(); }
        else publish({ state: 'unconfigured' });
      };
      c.once('error', exited); c.once('exit', exited);
    } catch { publish({ state: 'error' }); retry(); }
  }
  function stop() {
    stopped = true; actualPort = undefined; clearTimeout(timer); timer = null;
    if (child) { const c = child; child = null; c.kill(); }
  }
  return { dir, ensure, stop, planControlPort: () => controlPort, port: () => actualPort, status: () => status, routes: () => routes };
}

// 只持久化本单编号、尝试次数、签发阶段和结算。重启不需要找回 bearer。
function nodeLeases({ dir, port, loopback, now = Date.now, openProxy = freeProxy, call, log = () => {} }) {
  const file = path.join(dir, 'gateway-leases.json');
  let rows;
  try { rows = JSON.parse(privateText(file)); }
  catch (e) { if (e.code !== 'ENOENT') throw Error('节点网关回收记录无法读取'); rows = []; }
  const active = new Set();
  const save = () => writeJson(file, rows.map(({ id, attempt, gatewayLease, gatewayTracePending, gateway }) =>
    ({ id, attempt, ...(gatewayLease && { gatewayLease }), ...(gatewayTracePending && { gatewayTracePending }), ...(gateway && { gateway }) })));
  const manager = flowGateway({ dir, port, openProxy, call, node: true, loopback, now, save, beat() {}, log });
  const find = s => rows.find(j => j.id === s.id && j.attempt === s.attempt);
  async function start(s, signal) {
    if (!usesGateway(s)) return;
    if (signal.aborted || !s.gateway || find(s) || rows.some(j => j.id === s.id && j.gatewayLease)) throw Error('节点网关尚未就绪');
    let policy = s.gateway;
    if (s.budget && s.attempt > 1) {
      // 已吊销 key 的消费仍在本机网关，以同一 runId 核对，控制面离线也不会重给整笔预算。
      const used = await (call || request)('GET', '/_vpsc/usage?runId=' + encodeURIComponent(s.id), adminHeaders(dir), undefined, port());
      if (!Number.isFinite(used.amount) || used.amount < 0 || !Number.isSafeInteger(used.tokens) || used.tokens < 0)
        throw Error('本机拒绝：无法核对本单网关预算');
      policy = { ...policy, amountBudget: policy.amountBudget === null ? null : Math.max(0, policy.amountBudget - used.amount),
        tokenBudget: Math.max(0, policy.tokenBudget - used.tokens) };
      if (signal.aborted) throw Error('已取消');
    }
    if (s.budget && (policy.amountBudget === 0 || policy.tokenBudget === 0)) throw Error('本机拒绝：到预算');
    const j = { id: s.id, attempt: s.attempt, model: s.model, executor: s.executor, policy,
      startedAt: now(), tmp: loopback ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-gw-')) };
    rows.push(j); active.add(j);
    const cancel = () => { j.cancelled = true; void manager.finish(j); };
    signal.addEventListener('abort', cancel, { once: true });
    j.detach = () => signal.removeEventListener('abort', cancel);
    await manager.start(j);
    return manager.connection(j);
  }
  async function finish(s) {
    const j = find(s);
    if (!j) return;
    try { await manager.finish(j); }
    finally {
      j.detach?.(); active.delete(j);
      if (j.tmp) { fs.rmSync(j.tmp, { recursive: true, force: true }); delete j.tmp; }
    }
    if (!j.gatewayLease && !j.gateway) { rows = rows.filter(r => r !== j); save(); }
    return j.gateway;
  }
  async function recover() {
    for (const j of rows) if (!active.has(j) && (j.gatewayLease || j.gatewayTracePending)) await finish(j);
  }
  function receipts() {
    const batch = [];
    let size = 0;
    for (const j of rows) {
      if (active.has(j) || !j.gateway) continue;
      const receipt = { id: j.id, attempt: j.attempt, gateway: j.gateway };
      size += Buffer.byteLength(JSON.stringify(receipt));
      if (batch.length && size > 512 * 1024) break;
      batch.push(receipt);
      if (batch.length === 50) break;
    }
    return batch;
  }
  function acknowledge(list, sent) {
    if (!list?.length) return;
    rows = rows.filter(j => {
      const same = s => s.id === j.id && s.attempt === j.attempt;
      return !j.gateway || j.gatewayTracePending || !list.some(same) ||
        j.gateway.trace && sent && !sent.find(same)?.gateway.trace;
    });
    if (!save()) throw Error('节点网关结算保存失败');
  }
  return { start, finish, recover, receipts, acknowledge };
}
module.exports = { supervise, nodeLeases };
