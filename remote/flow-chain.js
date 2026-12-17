'use strict';
// N1 ③ 视频「多个镜头单 → 合并 / 拼接 / 渲染单」：下游单自动拿到上游各单的输出。
// 用户没填上游时，任务里说了「拼起来 / 合并 / 上一步 / 刚才那几个」这类话，就把同一台电脑、同一个文件夹里
// 最近一批单（最新那张往前 30 分钟内建的，最多 20 张；没做完的等它做完，做完的直接拿输出）接成上游。
// 纯函数：只挑单，等待和带输出由 flow.js 的 waitFor / 节点 spec.inputs 完成。
const WORDS = /拼(?:起来|接|成|到一起|在一起)|合并|合成|串(?:起来|成|联)|接(?:起来|在一起|到一起)|连(?:起来|成)|汇总|上一步|刚才(?:的|那|做)|前面(?:几|的|那)|这几(?:个|单|段|条)/;
const WINDOW = 30 * 60 * 1000, RECENT = 12 * 3600 * 1000, MAX = 20;
const DEAD = new Set(['failed', 'rejected', 'cancelled', 'conflict', 'batched']);
const DONE = new Set(['done', 'applied', 'awaiting']);
const successful = up => up?.status === 'done' || up?.status === 'applied';
const shotConcat = j => j.recipe?.id === 'concat' && j.recipe.useInputs === true;
const concatRoot = j => j.recipe?.id === 'concat' && !j.relayFor && !j.reconcatOf;
const sameFolder = (j, up) => up && up.node === j.node && up.project === j.project;
const delivered = j => successful(j) && !j.outputsDropped && !j.reverted && j.outputs?.some(o => o.path && o.size !== 0);
// 首次手选可无损保留原容器，重拼固定交 MP4。恢复原样不改变当时交过全片的事实。
const madeFull = j => successful(j) && !j.recipeRun?.issues?.length && j.outputs?.some(o => o.size > 0 &&
  (o.path === '拼接.mp4' || !j.reconcatOf && !j.recipe?.useInputs && /^拼接\.(?:mov|mkv|wav|flac|mp3|m4a)$/.test(o.path)));

// 原单的 shots 是唯一可改的片单。已发出的重拼单只读派出那一刻的快照，避免后来换片改变开跑签名。
// 手选文件在前，随后每个上游单占一位（一单的多个输出仍放一起）。老单只在第一次读时从 waitFor 还原。
function initialShots(jobs, j) {
  const files = j.recipe.latest ? j.recipeRun?.takes : j.recipe.files;
  const shots = (files || []).map((path, i) => ({ path, ...(j.recipe.latest && j.recipeRun?.takeNames?.[i] && { take: j.recipeRun.takeNames[i] }) }));
  if (j.recipe.useInputs !== false) for (const original of j.waitFor || []) {
    const up = upstream(jobs, original);
    shots.push({ original, source: sameFolder(j, up) ? up.id : original });
  }
  return shots;
}
function shotPlan(shots) {
  return shots.map(s => s.file ? { file: s.file } : s.path ? { path: s.path } : { job: s.source });
}
const shotIds = plan => plan.flatMap(s => s.job ? [s.job] : []);
function inputIds(j) {
  if (j.shotPlan) return shotIds(j.shotPlan);
  return shotConcat(j) && j.shots ? shotIds(shotPlan(j.shots)) : j.waitFor || [];
}

// at 是展开每单所有输出之后的位置。补片共用原拼接单的输出目录，不能把两份补片并在同一个输入组里。
function copies(j, inputs) {
  const list = [];
  let at = 0;
  for (const part of j.shotPlan || []) {
    if (part.file) list.push({ at, job: j.reconcatOf, file: part.file });
    at += part.job ? inputs.find(i => i.job === part.job)?.files.length || 0 : 1;
  }
  return list;
}

// 只跟控制面自己记的父子关系。请求体里的 parent 只是标签，不能借它把一张无关单塞进别人的全片。
function shotParent(j) {
  return j?.parent && (j.relayFor || j.ledgerParent === j.parent && ['redo', 'rework', 'handoff'].includes(j.ledgerStep)) ? j.parent : '';
}
function shotRoots(jobs, job) {
  const ids = new Set();
  if (job.outputsDropped || job.reverted) ids.add(job.id);
  let id = shotParent(job);
  while (id && !ids.has(id)) {
    ids.add(id);
    id = shotParent(jobs.find(p => p.id === id && sameFolder(job, p)));
  }
  if (!ids.size) return [];
  return jobs.filter(root => root !== job && root.id !== job.reconcatOf && root.shotsChecked && sameFolder(root, job) &&
    root.shots?.some(s => s.original && [s.original, s.source, s.last, s.relay].some(id => ids.has(id))));
}
function shotFamilies(jobs, root, members) {
  const families = root.shots.map(row => ({ row }));
  const byId = new Map();
  for (const f of families) {
    const s = f.row;
    if (!s.original) continue;
    for (const id of [s.original, s.source, s.last, s.relay]) if (id) byId.set(id, f);
  }
  for (const job of jobs) {
    if (!sameFolder(root, job) || job === root || job.reconcatOf === root.id) continue;
    let f = byId.get(job.id);
    if (!f && shotParent(job)) {
      f = byId.get(job.parent);
      if (f) byId.set(job.id, f);
    }
    if (!f) continue;
    members?.add(job);
    // 同一位先后有过几份成品，不能因为新片被撤回而自动捡回上次已判坏的旧片。
    if (job.id === f.row.source) { f.current = job; f.success = null; }
    if (job.relayFor === root.id) f.relay = job;
    if (delivered(job)) f.success = job;
    f.last = job;
  }
  return families;
}

// 合批后认实际产出文件的单。等批准的仍要等，只有拼接可以在某个镜头失败后继续。
function upstream(jobs, id) {
  const up = jobs.find(p => p.id === id);
  return up?.status === 'batched' ? jobs.find(p => p.id === up.batchedInto) : up;
}
function dependencies(jobs, j) {
  const pending = [];
  let failed;
  for (const id of (shotConcat(j) ? inputIds(j) : j.waitFor || [])) {
    const up = upstream(jobs, id);
    if (successful(up)) continue;
    if (!up || ['failed', 'rejected', 'cancelled'].includes(up.status)) {
      if (shotConcat(j)) continue;
      failed ||= id;
    }
    pending.push(id);
  }
  return { pending, failed };
}

// jobs：控制面全部单；want：{ node, project, prompt }。返回 { ids, why } 或 null
function pick(jobs, want, now = Date.now()) {
  if (!want.node || want.node === 'vps' || !want.project || !WORDS.test(String(want.prompt || ''))) return null;
  // 产出过文件的单（只读单也能往 输出/ 写），或还没做完的写单
  const same = jobs.filter(j => j.node === want.node && j.project === want.project &&
    !DEAD.has(j.status) && !j.reverted && !j.outputsDropped && now - (j.createdAt || 0) < RECENT &&
    (j.outputs?.length || j.mode === 'write' && !DONE.has(j.status)));
  // 文件夹里从没产出过文件（不是视频文件夹那种做法），说「合并」多半是改代码，不接
  if (!same.length || !jobs.some(j => j.node === want.node && j.project === want.project && j.outputs?.length) &&
    !want.media) return null;
  const newest = Math.max(...same.map(j => j.createdAt || 0));
  let batch = same.filter(j => (j.createdAt || 0) >= newest - WINDOW).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-MAX);
  // 最新那单是模板单时，「上一步」只认紧挨着的、同一个模板的那一串（N2 ⑦ 走查：先降噪、再改尺寸两单，说「拼起来」只拼改尺寸的两单）
  const kind = j => j.recipe?.id || '';
  if (kind(batch[batch.length - 1])) {
    let i = batch.length - 1;
    while (i > 0 && kind(batch[i - 1]) === kind(batch[batch.length - 1])) i--;
    batch = batch.slice(i);
  }
  const waiting = batch.filter(j => !['done', 'applied'].includes(j.status)).length; // 等批准的也要等（waitFor 只认做完 / 已合入）
  const why = `接着上一步做：拿 ${batch.length} 单的输出当输入` + (waiting ? `（还有 ${waiting} 单没做完或等你批准，好了再开跑）` : '');
  return { ids: batch.map(j => j.id), why };
}

// N2 ⑦ 只说了「把这几个拼起来」、没有别的要求：直接用「拼接」模板（几秒、不用 AI）。多说了任何要求（加转场、配乐……）仍交给 AI。
const PLAIN_CONCAT = /^(?:请|麻烦)?(?:帮我|帮忙)?(?:把|将)?(?:这几个|这几段|这几条|这些|刚才(?:的|那几个|做的)?|上一步(?:的)?|前面(?:的|那几个)?|它们)?(?:的)?(?:视频|镜头|片子|片段|成品|输出)?(?:都|全部)?(?:按顺序)?(?:拼起来|拼接(?:起来)?|拼成一个(?:视频|片子)?|拼到一起|拼在一起|合并(?:起来|成一个(?:视频|片子)?)?|接起来|串起来|连起来)(?:吧|一下)?[。.!！~～]*$/;
// names：这一单所在文件夹的叫法（「宣传视频/第3集」拆成段），句子里点名文件夹不算额外要求（「把宣传视频第3集拼起来」）
const plainConcat = (prompt, names = []) => {
  let s = String(prompt || '').replace(/\s+/g, '');
  const parts = names.flatMap(n => [String(n || '').replace(/[\\/\s]+/g, ''), ...String(n || '').split(/[\\/]/)]).map(x => x.replace(/\s+/g, '')).filter(x => x.length >= 2);
  for (const p of [...new Set(parts)].sort((a, b) => b.length - a.length)) s = s.split(p).join('');
  s = s.replace(/^((?:请|麻烦)?(?:帮我|帮忙)?(?:把|将)?)(?:里|里面|中)?的?/, '$1');
  return PLAIN_CONCAT.test(s);
};
const VIDEO = /\.(?:mp4|mov|mkv|webm|m4v|avi|ts)$/i;
// 上一步全是视频：模板单（还没做完的也算，模板只出视频）或做完且输出全是视频的单
function videoSteps(jobs, ids) {
  return ids.length > 0 && ids.every(id => {
    const up = upstream(jobs, id);
    if (!up) return false;
    if (up.recipe?.id) return true;
    return successful(up) && up.outputs?.length > 0 && up.outputs.every(o => VIDEO.test(String(o.path || '')));
  });
}

// 带给节点的输入清单：上游（合批的认合进去那张）在同一台电脑、同一个文件夹里产出过的文件，合计最多 200 个
function inputs(jobs, j, { successfulOnly = shotConcat(j) } = {}) {
  if (j.recipe?.id === 'concat' && j.recipe.useInputs === false) return []; // 手选拼接的 waitFor 只约束开跑时间
  const list = [];
  let total = 0;
  for (const id of inputIds(j)) {
    const up = upstream(jobs, id);
    if (successfulOnly && (!successful(up) || up.reverted)) continue; // 失败的镜头也可能留下半截输出
    if (!up?.outputs?.length || up.outputsDropped || up.node !== j.node || up.project !== j.project || list.some(x => x.job === up.id)) continue;
    const paths = up.outputs.map(o => o.path).filter(p => typeof p === 'string' && p);
    // 拼接不能静默截掉最后几段、也不能把超过上限的好片误派给 AI。
    if (shotConcat(j) && total + paths.length + (j.recipe.files?.length || 0) > 200)
      throw Error('拼接一次最多处理 200 个文件，请分批拼接');
    const files = paths.slice(0, 200 - total);
    if (!files.length) continue;
    total += files.length;
    list.push({ job: up.id, files });
    if (list.length >= MAX) break;
  }
  return list;
}

// 做完却没有输出（或输出已恢复掉）也算缺镜头，不能让重拼把少了一段的片子当全片。
function missingShots(jobs, j, list) {
  if (!shotConcat(j)) return [];
  const missing = [];
  for (const job of inputIds(j)) {
    const up = upstream(jobs, job);
    if (up && list.some(i => i.job === up.id)) continue;
    const title = up?.node === j.node && up.project === j.project ? up.title : '';
    missing.push({ job, title: String(title || '').slice(0, 60) });
  }
  return missing;
}

// 回执不能替控制面指定要重跑哪张单。只认这次实际派出的单和文件，同名的补片还得核对目录。
function problemShots(jobs, j, plan = j.shotPlan || shotPlan(j.shots || initialShots(jobs, j))) {
  const issues = j.recipeRun?.issues || [], shots = [];
  // 旧单可能已没有上游记录。要判断的是当时那次拼接，下一次开跑再由 missingShots 核对现有文件。
  if (madeFull(j) || successful(j) && !issues.length && !j.pendingConcat && !j.concat) return [];
  for (const [index, part] of plan.entries()) {
    const up = part.job && upstream(jobs, part.job);
    const same = sameFolder(j, up);
    const missing = part.job && (!same || !delivered(up));
    const bad = issues.filter(i => {
      if (part.file) return i.job === j.reconcatOf && i.file === part.file;
      if (part.path) return !i.job && i.file === part.path;
      if (i.job !== part.job && i.job !== up?.id) return false;
      return i.file ? same && up.outputs?.some(o => o.path === i.file) : missing;
    });
    if (!missing && !bad.length) continue;
    const probe = bad.filter(i => i.file).map(i => '「' + i.file + '」' + i.reason).join('；');
    const reason = probe || (same && up.error) || bad[0]?.reason || '上一步没有交出成品';
    shots.push({ num: index + 1, up: same ? up : null, reason, probe });
  }
  return shots;
}

// 类型由节点给出。没有详细类型时保留原话，只认程序自己发出的授权和登录提示。
function shotFailure(j, text) {
  const kind = j?.nodeFailure?.kind;
  const raw = text || '上一步没有交出成品';
  if (j?.recipeRun?.needsLogin) return { reason: raw, action: 'login' };
  if (kind === 'codex_quota' || kind === 'agy_quota' || kind === 'free_limit' || kind === 'pay') {
    const reason = kind === 'free_limit' ? '免费额度用完了' : kind === 'pay' ? '账号余额不足' : 'AI 账号额度用完了';
    return { reason, action: 'quota' };
  }
  if (kind === 'budget') return { reason: '这次用完了给这一单的预算', action: 'retry' };
  const knownMessage = !kind || kind === 'executor';
  if (kind === 'auth' || knownMessage && /执行者登录过期|还没登录 AI 账号|执行者未通过检测/.test(raw))
    return { reason: 'AI 账号没登录或登录过期了', action: 'login' };
  if (knownMessage && /项目未允许这个执行者|未开放项目|文件夹.*(?:未授权|没允许|还没授权)/.test(raw))
    return { reason: '这个文件夹还没有授权', action: 'authorize' };
  if (kind === 'infra' && raw === '网络或执行超时') return { reason: '网络不通或处理超时', action: 'retry' };
  if (kind === 'executor' && raw === '执行者失败') return { reason: 'AI 处理这个镜头时报错了', action: 'retry' };
  return { reason: raw, action: 'retry' };
}

module.exports = { pick, inputs, WORDS, MAX, shotConcat, plainConcat, videoSteps, dependencies, missingShots, problemShots,
  concatRoot, initialShots, shotPlan, shotIds, inputIds, copies, shotRoots, shotFamilies, shotFailure, delivered, madeFull };
