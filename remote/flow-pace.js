'use strict';
// N1 ③ 进度说人话：排队、等上一步、同时处理几个、大概还要多久。纯函数，只看控制面手里的单。
// 「预计」按同一台电脑、同一个文件夹最近做完的单的用时中位数估，样本不到 2 个就不说（宁可不说也不瞎报）。
const RUNNING = new Set(['preparing', 'running', 'verifying', 'settling', 'applying']);
const QUIET_MS = 10 * 60000;
const STILL_MS = 2 * 60000; // 两分钟没新的一步：改说「仍在运行 · 最近活动 N 分钟前」
const ALIVE_MS = 3 * 60000; // 执行那边每 30 秒报一次「进程还在」，三分钟没报就不算数
const DONE = new Set(['done', 'applied', 'awaiting']);
const { dependencies } = require('./flow-chain.js');
const { capsOf } = require('./executor-caps.js');

const where = j => (j.node && j.node !== 'vps' ? j.node : 'vps');
const minutes = ms => {
  const m = Math.round(ms / 60000);
  return m < 1 ? '不到 1 分钟' : m < 60 ? m + ' 分钟' : (m / 60).toFixed(1).replace(/\.0$/, '') + ' 小时';
};
function median(list) {
  const s = list.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (s.length < 2) return 0;
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
// 同一台电脑同一个文件夹最近 10 单的用时
function typical(jobs, j) {
  const done = jobs.filter(x => x !== j && where(x) === where(j) && (x.project || x.cwd) === (j.project || j.cwd) &&
    DONE.has(x.status) && x.startedAt && (x.execMs || x.endedAt))
    .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0)).slice(0, 10);
  return median(done.map(x => x.execMs || x.endedAt - x.startedAt));
}

// 返回一句话，没什么好说的返回 ''
function text(j, jobs, now = Date.now()) {
  if (j.status === 'queued' && j.waitingPick && j.waitFor?.length) {
    const left = dependencies(jobs, j).pending.length;
    return left ? `等上一步的 ${left} 单做完（或等你批准）再开跑` : '';
  }
  const here = jobs.filter(x => where(x) === where(j));
  const busy = here.filter(x => RUNNING.has(x.status)).length;
  const pc = where(j) === 'vps' ? '云端' : '这台电脑';
  const usual = typical(jobs, j);
  if (j.status === 'queued') {
    if (j.holdUntil > now || j.batchUntil > 0) return '';
    const ahead = here.filter(x => x.status === 'queued' && !x.waitingPick && x !== j && (x.createdAt || 0) < (j.createdAt || 0)).length;
    if (!busy && !ahead) return '马上开跑';
    // 前面的单刚派、还没开跑时 busy 是 0：别写「忙（正在做 0 单）」（N2V 派单时看到）
    if (!busy) return `前面还有 ${ahead} 单，排在第 ${ahead + 1} 个，马上轮到`;
    return `${pc}忙（正在做 ${busy} 单），排在第 ${ahead + 1} 个` + (usual && busy ? `，大约 ${minutes(usual * Math.ceil((ahead + 1) / Math.max(1, busy)))}后轮到` : '');
  }
  if (!RUNNING.has(j.status)) return '';
  const together = here.filter(x => RUNNING.has(x.status) && (x.project || x.cwd) === (j.project || j.cwd)).length;
  const head = together > 1 ? `正在同时处理 ${together} 个` : '';
  const elapsed = j.startedAt ? now - j.startedAt : 0;
  // N2 ③ 模板单有真实百分比（ffmpeg 进度 / 视频工具下载），比按往常耗时估的准；两分钟没更新就不信它
  const p = j.progress && j.progress.status === j.status && now - (j.progress.at || 0) < 120000 ? j.progress : null;
  if (p) {
    const left = p.etaSec === undefined ? '' : p.etaSec < 5 ? '快好了' : '还要约 ' + minutes(p.etaSec * 1000);
    return [head, `${j.status === 'preparing' ? '正在准备视频工具' : '处理中'} ${p.percent}%`, left].filter(Boolean).join('，');
  }
  // 有最近一步摘要（j.act，exec-act.js）：分清「活着、只是这一步久」和「进程也不动了」
  const live = j.status === 'running' && j.act ? actPace(j, now) : null;
  if (live !== null) {
    const usual0 = usual ? (usual > elapsed ? '预计还要 ' + minutes(usual - elapsed) : '比平时慢，还在做') : '';
    return [head, live || usual0].filter(Boolean).join('，');
  }
  // N2 ⑦ 走查：执行者卡住（比如它起的命令在等输入，要 15 分钟没输出才按卡住结束）时，只写「比平时慢，还在做」让人干等；十分钟没新动静就照实说
  const quiet = now - Math.max(j.upd || 0, j.progress?.at || 0, j.startedAt || 0);
  if (j.status === 'running' && j.startedAt && quiet >= QUIET_MS) return [head, `已经 ${minutes(quiet)}没有新动静：可能在跑很长的命令，也可能卡住了，不想等可以取消后换一个 AI 重做`].filter(Boolean).join('，');
  const eta = usual ? (usual > elapsed ? '预计还要 ' + minutes(usual - elapsed) : '比平时慢，还在做') : '';
  return [head, eta].filter(Boolean).join('，');
}

const STUCK = '可能卡住了，不想等可以取消后换一个 AI 重做';
// 在跑、有 act 时的那句；'' = 照常（报预计时间）
function actPace(j, now) {
  const a = j.act, name = capsOf(j.executor)?.name || 'AI';
  const quiet = now - Math.max(a.at || 0, a.seen || 0, j.startedAt || 0);
  const alive = Boolean(a.alive) && now - a.alive < ALIVE_MS;
  const idle = a.busy === false; // 量过 CPU 时间，没涨
  // 反重力跑 -p 不吐过程、又没读到它的 transcript：只能等它一次交回
  if (a.blind) {
    if (alive && idle && quiet >= QUIET_MS) return `已经 ${minutes(quiet)}没有新动静，${name}的进程也没在用 CPU：${STUCK}`;
    if (alive || quiet < QUIET_MS) return `仍在运行 · ${name}跑完才一次性交回结果，中途看不到过程`;
    return `已经 ${minutes(quiet)}没有新动静：${STUCK}`;
  }
  if (quiet < STILL_MS) return '';
  if (alive) {
    if (idle && quiet >= QUIET_MS) return `已经 ${minutes(quiet)}没有新动静，进程也没在用 CPU：${STUCK}`;
    return `仍在运行 · 最近活动 ${minutes(quiet)}前${a.busy ? '（进程在忙，可能在跑很久的命令）' : ''}`;
  }
  return quiet >= QUIET_MS ? `已经 ${minutes(quiet)}没有新动静：可能在跑很长的命令，也${STUCK}` : '';
}

module.exports = { text, typical, minutes, actPace };
