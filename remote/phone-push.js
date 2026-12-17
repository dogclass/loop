'use strict';
// 手机提醒。白名单只有三个本机算出的整数。标题、文件、任务编号、失败原因都不加入请求。
const path = require('node:path');
const ZERO = { waiting: 0, done: 0, failed: 0 };
const informational = new Set(['notice', 'step', 'node-away', 'login', 'sched', 'patrol', 'rules', 'board', 'github-cap', 'signal-cap', 'cloud-quota']);
const success = j => j.status === 'done' || j.status === 'applied';
const count = n => Number.isSafeInteger(n) ? Math.min(1000000, Math.max(0, n)) : 0;

function countsOf(summary, done) {
  const approvals = new Set(), other = new Set(), failed = new Set();
  for (const n of summary.needs || []) {
    const id = n.job || n.id || n;
    if (n.kind === 'failed' || n.kind === 'conflict') failed.add(id);
    else if (n.kind === 'approve' || n.kind === 'pipe' && n.wait === 'approve') approvals.add(id);
    // 需要处理的新类型（包括缺镜头的拼接单）跟随 needs，不能按标题猜。
    else if (!informational.has(n.kind)) other.add(id);
  }
  for (const j of summary.items || []) {
    if (j.status === 'awaiting') approvals.add(j.id || j);
    if (j.status === 'failed' || j.status === 'conflict') failed.add(j.id || j);
  }
  for (const id of approvals) other.delete(id);
  for (const id of failed) other.delete(id);
  return { waiting: count(Math.max(count(summary.awaiting), approvals.size) + other.size), done: count(done), failed: count(failed.size) };
}

module.exports = function phonePush({ dir, platform, handle, call, now = Date.now, token }) {
  const file = path.join(dir, 'phone-push.json');
  let on;
  try { on = JSON.parse(platform.privateRead(file, 0o600)).on === true; }
  catch (e) { on = e.code === 'ENOENT'; } // 首次默认开；读不懂上次的选择时先不发
  let identity = '', since = now(), finished = null, done = 0, revision = 0;
  let latest, sending = false, sent = '', retryAt = 0, delay = 30000;
  const online = new Map();

  // 现版 summary.items 只有在跑和待批准的单。单子消失也可能是取消，不能据此猜「做完」。
  // 固定读取本机最近的状态，不接受手机指定路径或参数，只用成功的编号在内存去重。
  async function completed(summary, stamp) {
    if (Number.isSafeInteger(summary.done)) return summary.done;
    const rows = summary.items || [];
    if (rows.some(success)) return rows.filter(success).length;
    const start = now();
    let result;
    try { result = await handle('/flow/status', 'GET', new URLSearchParams(), null, 'client'); }
    catch { return done; } // 读不到完成记录也照常报等待和失败
    if (stamp !== revision || result?.[0] !== 200 || !Array.isArray(result[1]?.jobs)) return done;
    const current = new Set();
    for (const j of result[1].jobs) if (success(j) && j.id && !current.has(j.id)) {
      current.add(j.id);
      const at = j.appliedAt || j.endedAt;
      // 最近列表的旧单可能随删除又出现，不能把它当新完成。
      if (!finished?.has(j.id) && (at ? at >= since : finished)) done++;
    }
    finished = current; since = start;
    return done;
  }

  // 每次只留最新一份；不等网络再给手机回话。老云端和网络故障最多每五分钟再试一次。
  async function report() {
    if (sending || !latest || latest.signature === sent || now() < retryAt || !identity || identity !== token()) return;
    const request = latest, who = identity;
    sending = true;
    try {
      await call('POST', '/v1/relay/counts', request.value, 8000);
      if (who === identity) { sent = request.signature; retryAt = 0; delay = 30000; }
    } catch {
      if (who === identity) { retryAt = now() + delay; delay = Math.min(300000, delay * 2); }
    } finally {
      sending = false;
      if (latest !== request) void report();
    }
  }
  function update(value) {
    const signature = JSON.stringify(value);
    if (signature !== latest?.signature) latest = { value, signature };
    void report();
    return signature;
  }
  function set(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(Error('请选择开启或关闭手机提醒'), { status: 400 });
    if (enabled === on) return { pushOn: on };
    try { platform.privateWrite(file, JSON.stringify({ on: enabled })); }
    catch { throw Error('没能保存手机提醒设置，请检查磁盘空间和写入权限'); }
    on = enabled; revision++;
    if (!on) {
      online.clear(); finished = null; done = 0;
      if (latest) { retryAt = 0; update(ZERO); } // 撤掉还在合并等待的提醒，不再读单子
    } else since = now();
    return { pushOn: on };
  }
  async function cycle(ids, queue, fresh) {
    if (!on) return;
    const who = token(), stamp = revision;
    if (who !== identity) {
      if (identity) since = now();
      identity = who; latest = null; sent = ''; retryAt = 0; delay = 30000;
      finished = null; done = 0; online.clear();
    }
    try {
      const [code, summary] = await handle('/flow/summary', 'GET', new URLSearchParams(), null, 'relay');
      if (code !== 200 || !summary || stamp !== revision) return;
      const value = countsOf(summary, await completed(summary, stamp));
      if (stamp !== revision || who !== token()) return;
      const signature = update(value);
      // 同一份数字也走现有的端到端加密消息，在线手机无需依赖浏览器推送。
      for (const id of online.keys()) if (!ids.includes(id)) online.delete(id);
      for (const id of ids) if (online.get(id) !== signature || fresh(id)) {
        queue(id, { k: 'counts', ...value }); online.set(id, signature);
      }
    } catch { /* 本机读数失败不影响看板和批单，下一轮再看 */ }
  }
  return { cycle, set, enabled: () => on };
};
module.exports.countsOf = countsOf;
