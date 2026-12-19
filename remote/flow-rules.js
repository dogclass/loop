'use strict';
// 打回理由按仓库存。同类由主控判断，草稿要在窗口点头才会生效。
const path = require('path');
const { randomUUID } = require('crypto');
const { writeJson, readJson } = require('./jsonfile.js');
const { summary, jobClass } = require('./flow-ledger.js');
const { remote } = require('./flow-nodes.js');
const { normRepo, repoKey } = require('./flow-repo.js');

const { absolutize } = require('./reldate.js');
const { redactStyle, privateOutput } = require('./flow-private-output.js');
const pinned = form => form === 'lesson' || form === 'practice';
const DAY = 864e5;
// 规则指纹（2e ② M4）：标题 + 正文 + 形式
const ruleFp = r => require('crypto').createHash('sha256').update([r.form, r.title, r.text].map(s => String(s ?? '')).join('\n')).digest('hex').slice(0, 12);
const names = { reject: '你拒绝', rework: '你返工', verify: '验收没过', review: '审查没过' };
const failures = { rejected: '改动被拒绝', failed: '派单失败', cancelled: '派单已取消', done: '派单结束，没有合入改动' };
const describe = e => ({ ...e, sourceName: e.type === 'praise' ? '你认可' : names[e.kind] });
function matches(rule, e) {
  return e.type !== 'praise' && rule.form !== 'practice' && normRepo(rule.repo) === normRepo(e.repo) &&
    rule.keywords.some(k => e.reason.toLowerCase().includes(k.toLowerCase()));
}
function field(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > max) throw Error(name + '要填，最多 ' + max + ' 字');
  return value.trim();
}
function target(repo) {
  if (path.isAbsolute(repo) || path.win32.isAbsolute(repo)) return { cwd: repo };
  if (repo.startsWith('node:')) {
    const [node, project] = repo.slice(5).split('/');
    return { node, project };
  }
  const cut = repo.indexOf(':');
  return { node: repo.slice(0, cut), project: repo.slice(cut + 1) };
}
// 规则对应的踩坑清单仓库键，和常驻条目（approve 里的 lessonRepo）同一个算法
function lessonKey(r) {
  if (r.lessonRepo) return r.lessonRepo;
  const location = target(r.repo);
  return location.cwd || repoKey(location);
}
function definition({ form, title, text, keywords, verify }, read = field) {
  if (!['lesson','redline','test','practice'].includes(form)) throw Error('规则形式要选踩坑、红线、测试或好做法');
  if (!Array.isArray(keywords) || !keywords.length || keywords.length > 8 || keywords.some(k => typeof k !== 'string' || [...k.trim()].length < 2))
    throw Error('关键词要填 1 到 8 个，每个至少 2 字');
  return { form, title: read(title, '标题', 60), text: read(text, '规矩', 600), keywords: keywords.map(k => k.trim()),
    ...(form === 'redline' && verify && { verify: field(verify, '验收命令', 500) }) };
}

module.exports = function rules({ DIR, getCfg, lessons, create, jobs = () => [], beat = () => {}, now = Date.now }) {
  const file = path.join(DIR, 'rules.json');
  let db = readJson(file, { events: [], drafts: [], rules: [] });
  const dispatching = new Set();
  function save(changes) {
    const next = { ...db, ...changes };
    if (!writeJson(file, next)) throw Error('打回规则没写进去，请检查磁盘和目录权限');
    db = next;
  }
  const replace = (rows, row) => rows.map(x => x.id === row.id ? row : x);
  function active(rule, at) {
    // 只存命中的时间。等原事件过期后，仍能按生效前同样长的窗口作对照。
    const before = db.events.filter(e => e.t < at && e.t >= at - 90 * DAY && matches(rule, e)).map(e => e.t);
    return { ...rule, status: 'active', effectiveAt: at, before, recurrences: [] };
  }
  function sync(cleanExpired = false) {
    let changed = false;
    const rules = db.rules.map(r => {
      if (r.status === 'active' && pinned(r.form) && !lessons.list(r.lessonRepo).some(x => x.id === r.id)) {
        changed = true;
        return { ...r, status: 'retired', retiredAt: now() };
      }
      if (r.status !== 'landing') return r;
      if (pinned(r.form)) {
        lessons.pin(r.lessonRepo, r);
        changed = true;
        return active(r, r.approvedAt);
      }
      const j = jobs().find(j => j.id === r.job);
      if (j?.status === 'applied') { changed = true; return active(r, j.appliedAt); }
      if (j && Object.hasOwn(failures, j.status) || !j && !dispatching.has(r.id)) {
        changed = true;
        const rejection = j?.status === 'rejected' && db.events.slice().reverse().find(e => e.job === j.id && ['reject', 'rework'].includes(e.kind));
        return { ...r, status: 'failed', error: rejection?.reason || (j ? summary(j.error) || failures[j.status] : '派单中断，没有找到这张单') };
      }
      return r;
    });
    // 生效的规则接管关键词对得上的零散踩坑：不再单独附、不再算「附了还犯」
    for (const r of rules) if (r.status === 'active' && r.form !== 'practice') lessons.cover?.(lessonKey(r), r.keywords, r.id);
    const cut = now() - 90 * DAY;
    const events = cleanExpired ? db.events.filter(e => e.t >= cut) : db.events;
    if (changed || events.length !== db.events.length) save({ rules, events });
  }
  function appendEvent(recent, e) {
    const oldest = recent.filter(x => x.repo === e.repo).at(-500);
    return [...recent.filter(x => x !== oldest), e];
  }
  function note(j, raw, fallback, source, kind) {
    if (getCfg().autoOpt?.rules === false) return;
    const repo = remote(j) ? j.node + ':' + j.project : j.cwd;
    const t = now();
    const reason = absolutize(redactStyle(summary(raw) || summary(fallback)), t);
    if (!repo || !reason || !Object.hasOwn(names, kind)) return;
    try {
      sync();
      const recent = db.events.filter(e => e.t >= t - 90 * DAY);
      if (recent.some(e => e.repo === repo && e.type !== 'praise' && e.job === j.id && e.reason === reason)) return;
      const e = { id: randomUUID(), t, repo, cls: jobClass(j), kind, reason, job: j.id, external: Boolean(j.taint || source) };
      const events = appendEvent(recent, e);
      const rules = db.rules.map(r => r.status === 'active' && t > r.effectiveAt && matches(r, e)
        ? { ...r, recurrences: [...r.recurrences, { t, event: e.id, job: e.job }] } : r);
      save({ events, rules });
      beat(true, '已收打回理由');
      return e;
    } catch (err) { beat(false, err.message); } // 规则文件写失败，原单仍能打回
  }
  function praise(j, note = '', source) {
    if (!['applied', 'done'].includes(j.status)) throw Error('只有已合入或已完成的任务可以记住做法');
    if (j.praised || db.events.some(e => e.type === 'praise' && e.job === j.id)) return { already: true };
    if (typeof note !== 'string' || [...note].length > 300) throw Error('认可备注最多 300 字');
    if (privateOutput(note)) throw Error('请移除认可备注中的私人信息');
    const t = now(), repo = remote(j) ? j.node + ':' + j.project : j.cwd;
    const e = { id: randomUUID(), type: 'praise', t, repo, job: j.id, title: redactStyle(summary(j.title)),
      note: absolutize(note.trim(), t), external: Boolean(j.taint || source) };
    const recent = db.events.filter(x => x.t >= t - 90 * DAY);
    save({ events: appendEvent(recent, e) });
    return { already: false };
  }
  const referenced = () => new Set(db.drafts.flatMap(d => d.events));
  function candidates({ repo, since } = {}) {
    const used = referenced(), groups = new Map(), cut = Math.max(now() - 30 * DAY, Number(since) || 0);
    for (const e of db.events) {
      if (e.t < cut || repo && e.repo !== repo || used.has(e.id)) continue;
      if (!groups.has(e.repo)) groups.set(e.repo, []);
      groups.get(e.repo).push(describe(e));
    }
    return [...groups].map(([repo, rows]) => {
      const enough = rows.filter(e => e.type !== 'praise').length >= 2;
      return { repo, events: rows.filter(e => e.type === 'praise' || enough) };
    }).filter(group => group.events.length);
  }
  function draft(b, author = '主控') {
    const { repo, form, events } = b;
    const t = now();
    const dated = (value, name, max) => absolutize(field(value, name, max), t);
    const fields = definition(b, dated), why = dated(b.why, '归纳理由', 300);
    if (!Array.isArray(events) || !events.length) throw Error('至少要引用一条事件');
    if (form !== 'practice' && events.length < 2) throw Error('至少要引用两条不同的事件');
    if (new Set(events).size !== events.length) throw Error('引用的事件重复了');
    const used = referenced(), cut = now() - 90 * DAY;
    const evidence = events.map(id => {
      const e = db.events.find(e => e.id === id && e.t >= cut);
      if (!e) throw Error('找不到规则事件 ' + id);
      if (e.repo !== repo) throw Error('事件 ' + id + ' 属于另一个仓库');
      if ((form === 'practice') !== (e.type === 'praise')) throw Error('好做法只能引用认可事件，其他形式只能引用打回事件');
      if (used.has(id)) throw Error('事件 ' + id + ' 已被引用');
      return describe(e);
    });
    const d = { id: randomUUID(), t, repo, ...fields, why, events, evidence, author, external: evidence.some(e => e.external), status: 'pending' };
    save({ drafts: [...db.drafts, d] });
    return d;
  }
  // 文件不能声明自己可信。只有派单机已经确认过来源、会写进提示词的字段逐项相同，才能沿用本机来源。
  function importDrafts(repo, rows) {
    if (!rows.length) return;
    const content = r => JSON.stringify([r.form, r.title, r.text, r.keywords, r.verify || '']);
    const local = new Set([...db.rules, ...db.drafts].filter(r => r.external === false).map(content));
    const drafts = rows.map(row => ({ id: randomUUID(), t: now(), repo: normRepo(repo), ...definition(row),
      why: '从工程记忆文件导入，请核对是否适合这个仓库。', events: [], evidence: [], author: '导入', imported: true,
      external: !local.has(content(row)), status: 'pending' }));
    save({ drafts: [...db.drafts, ...drafts] });
  }
  function pending(id) {
    const d = db.drafts.find(x => x.id === id);
    if (d?.status !== 'pending') throw Error('没有这条待处理草稿');
    return d;
  }
  function withdraw(id, author = '主控') {
    const d = pending(id);
    if (d.imported || d.author !== author) throw Error('只能撤回自己起草的规则');
    save({ drafts: replace(db.drafts, { ...d, status: 'withdrawn' }) });
    return { ok: true };
  }
  function decline(id, note) {
    const d = { ...pending(id), status: 'declined', note: String(note || '') };
    save({ drafts: replace(db.drafts, d) }); return d;
  }
  async function approve(id, executor = 'codex') {
    sync();
    const existing = db.rules.find(r => r.id === id);
    if (existing && existing.status !== 'failed') throw Error('这条规则已经处理过了');
    const d = existing ? db.drafts.find(d => d.id === id) : pending(id);
    const { repo, form, title, text, keywords, external } = d;
    const location = target(repo);
    const base = { id, repo, form, title, text, keywords, external, ...(d.imported && { imported: true }), ...(d.verify && { verify: d.verify }) };
    const accepted = r => save({ drafts: replace(db.drafts, { ...d, status: 'approved' }),
      rules: existing ? replace(db.rules, r) : [...db.rules, r] });
    if (pinned(form)) {
      // 踩坑沿用派单的 cwd，这样执行机项目原有的普通条目也会一起附上。
      const lessonRepo = lessonKey(d);
      // 先记住同意时刻；写两份文件之间重启，sync 会按同一 id 补齐常驻条目。
      accepted({ ...base, lessonRepo, status: 'landing', approvedAt: now() });
      sync();
      return db.rules.find(r => r.id === id);
    }
    const prompt = (form === 'redline' ? '在 .vpsc/redlines.json 加一条红线，只改这个文件。' : '加一个测试：现在的代码应当通过，以后再犯下面的错应当失败；不改业务代码。') +
      '\n标题：' + title + '\n关键词：' + keywords.join('、') + '\n规矩：' + text + (d.verify ? '\n红线附带的验收命令：' + d.verify : '');
    // 先落盘单号，再异步派单；重复点击不会建两张，重启后可按这个单号接着查。
    const r = { ...base, executor, job: randomUUID().replace(/-/g, ''), status: 'landing' };
    accepted(r); dispatching.add(id);
    try {
      await create({ ...location, title, prompt, executor, mode: 'write', needs_approval: true, batch: false, from: 'page',
        ...(external && { taint: { why: d.imported ? '从工程记忆文件导入的规矩' : '规则引用了外部打回意见' } }) }, { entry: 'desktop', ruleJob: r.job });
    } catch (e) {
      if (!jobs().some(j => j.id === r.job)) save({ rules: replace(db.rules, { ...r, status: 'failed', error: summary(e.message) }) });
      throw e;
    } finally { dispatching.delete(id); }
    sync(); return db.rules.find(x => x.id === id);
  }
  // fp：列表里给的规则指纹（2e ② M4），带了就核对，对不上不停用
  function retire(id, fp) {
    sync();
    const r = db.rules.find(r => r.id === id);
    if (r?.status !== 'active') throw Error('只能停用已生效的规则');
    if (fp && fp !== ruleFp(r)) throw Object.assign(Error('这条规则已经改过，刷新再看'), { status: 409 });
    if (pinned(r.form)) lessons.forget(id);
    const row = { ...r, status: 'retired', retiredAt: now() };
    save({ rules: replace(db.rules, row) }); return row;
  }
  function list(refresh = true) {
    if (refresh) sync(true);
    return { drafts: db.drafts, rules: db.rules.map(({ before = [], ...r }) => {
      const age = r.effectiveAt == null ? 0 : Math.max(0, (r.retiredAt ?? now()) - r.effectiveAt);
      return { ...r, fp: ruleFp(r), stats: { days: age / DAY, after: r.recurrences?.length || 0,
        before: before.filter(t => t >= r.effectiveAt - Math.min(age, 90 * DAY)).length } };
    }) };
  }
  // 这条教训是不是已同意规矩的常驻条目（同一 id）。主控删掉它会让 sync 把规矩改成停用，等于绕过窗口签名停用规矩。
  function guards(id) {
    return db.rules.some(r => r.id === id && (r.status === 'active' || r.status === 'landing') && pinned(r.form));
  }
  function needs() {
    const pending = db.drafts.filter(d => d.status === 'pending');
    const label = pending.some(d => d.form === 'practice') ? '规则草稿' : '打回规则草稿';
    return pending.length ? [{ kind: 'rules', id: 'rules', title: '有 ' + pending.length + ' 条' + label + '等你过目', at: pending.at(-1).t }] : [];
  }
  return { praise, note, candidates, draft, importDrafts, withdraw, decline, approve, retire, list, needs, sync, guards };
};
module.exports.definition = definition;
