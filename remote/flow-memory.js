'use strict';
// 工程记忆由派单方拼装。导出和预览都只走这里的字段清单，不拷贝原文件、事件、单号或诊断证据。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { repoKey, normRepo } = require('./flow-repo.js');
const { readJson, writeJson } = require('./jsonfile.js');
const { privateOutput, redactStyle } = require('./flow-private-output.js');
const { ROOT_CAUSES, lockPaths } = require('./flow-verify.js');
const { definition } = require('./flow-rules.js');
const { KEEP_N } = require('./flow-lessons.js');
const red = require('./redlines.js');
const { ymd, TZ } = require('./time.js');

const LIMIT = 768 * 1024; // 给 1 MiB 窗口请求留出签名、仓库键等外层字段
const SECTIONS = ['rules', 'lessons', 'verify', 'locks', 'rootcause'];
const MASK = '[已打码]';
const fault = (message, status = 400) => Object.assign(Error(message), { status });
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const time = t => Number.isSafeInteger(t) && t >= 0 && t <= 8640000000000000 - TZ;
const slash = s => s.replace(/\\/g, '/');
const base = repo => path.posix.basename(slash(repo));
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// 栈帧、命令和自由文本中的无引号路径。参数分隔符必须截断一个路径，否则
// “仓库内文件 --cwd=/别处”会被误认成同一个仓库内的相对路径。
const pathStart = String.raw`(?:file:\/\/(?:\/[a-z]:)?|(?<!\w)[a-z]:[\\/]|\\\\|~[\w.-]*[\\/]|(?<![\w./-])(?:\.\.)?[\\/])`;
const pathChar = String.raw`[^\s"'\x60<>|&=:,，;；、。！？：）】」]`;
const nameChar = String.raw`(?![\\/~]|\.\.[\\/])${pathChar}`;
// 允许 “Alice Mary Brown\src” 这样的带空格目录，但空格后另起的绝对路径仍须单独核对。
const pathText = new RegExp(String.raw`${pathStart}${pathChar}+(?:(?:[ \t]+(?:${nameChar})+)+[\\/]${pathChar}*)*`, 'gi');

// 所有开放文本和路径都走同一个出口。先打码再认识路径，不能截断了密钥才开始找。
function scrubber(root, redact) {
  const dir = slash(root || '').replace(/\/+$/, '');
  const windows = /^(?:[a-z]:|\/\/)/i.test(dir);
  const prefix = windows ? dir.toLowerCase() : dir;
  function secrets(value) {
    const s = String(value ?? '')
      .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, MASK)
      .replace(/^[\s\S]*-----END [^-\r\n]*PRIVATE KEY-----/i, MASK)
      .replace(/(?:\bdiff --git |GIT binary patch|--- [^\n]*\n\+\+\+ |@@ -\d+(?:,\d+)? \+\d+)[\s\S]*/g, MASK);
    // 除了现有的精确凭据和样式检测，也处理无引号赋值、命令行参数、设备令牌和带用户信息或查询串的 URL。
    return redactStyle(redact(s)
      .replace(/\b(?:lc1_|lr1_|gsk_)[\w-]{12,}|\b[a-f\d]{64}\b/gi, MASK)
      .replace(/\b(?!file:)[a-z][\w+.-]*:\/\/[^\s'"<>]+/gi, MASK)
      .replace(/(?:(?<![\w.-])[\w.-]{0,64}(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|account|user(?:name)?)|--(?:pass|key)|-u\b|用户名|账号|帐号|密码|口令|密钥|令牌)["']?(?:\s*[:=：是为]\s*|[ \t]+)(?:"(?:\\.|[^"\\\r\n])*"?|'[^'\r\n]*'?|[^\s,，;；&"'<>]+)/gi, MASK)
      .replace(/\bkey\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,，;；&"'<>]+)/gi, MASK)
      .replace(/[\w.+-]+@[\w.-]+(?=[:/])/g, MASK));
  }
  // 两端可能是不同操作系统。对节点只用报到的项目目录作前缀，绝不在派单机上打开文件。
  function relative(value) {
    let s = slash(value);
    if (/^file:\/\//i.test(s)) {
      try { s = decodeURIComponent(s.replace(/^file:(?:\/\/(?=\/))?/i, '').replace(/^\/(?=[a-z]:\/)/i, '')); }
      catch { return ''; }
    }
    const cmp = windows ? s.toLowerCase() : s;
    if (prefix && cmp === prefix) return '.';
    if (prefix && cmp.startsWith(prefix + '/')) s = s.slice(dir.length + 1);
    if (/^(?:\/|[a-z]:|~|[\w+.-]+:\/\/)/i.test(s) || s.split('/').includes('..') || /[\0\r\n]|[\s=;:&|]\//.test(s)) return '';
    return s && path.posix.normalize(s).replace(/\/$/, '');
  }
  const files = list => [...new Set((list || []).map(f => relative(secrets(f))).filter(Boolean))];
  function text(value) {
    return secrets(value)
      .replace(/\bnode:[\w.-]+\/([\w.-]+)/g, '$1')
      .replace(/(["'\x60])((?:file:\/\/|[a-z]:[\\/]|[\\/]|~[\\/])[^"'\x60\r\n]*)\1/gi,
        (_, q, f) => q + (relative(f) || MASK) + q)
      .replace(pathText, f => relative(f) || MASK);
  }
  return { text, files };
}

function portable(data, redact) {
  const { text, files } = scrubber(data.root, redact);
  const file = {
    v: 1, kind: 'loop.memory', repo: text(base(data.repo)) || 'repo', exportedAt: data.exportedAt,
    rules: data.rules.map(r => ({ form: r.form, title: text(r.title).trim(), text: text(r.text).trim(),
      keywords: r.keywords.map(k => text(k).trim()), ...(r.form === 'redline' && r.verify && { verify: text(r.verify).trim() }) })),
    lessons: data.lessons.map(x => {
      const paths = files(x.files);
      return { title: text(x.title), text: text(x.text), kind: ['verify', 'lead'].includes(x.kind) ? x.kind : 'review',
        ...(paths.length && { files: paths }), ...(x.scope && { scope: {
          dirs: files(x.scope.dirs), exts: [...new Set(x.scope.exts.map(e => text(e).toLowerCase()))], platform: x.scope.platform || '' } }) };
    }),
    verify: data.verify.map(text), locks: files(data.locks),
    rootcause: data.rootcause.map(r => ({ t: r.t, source: r.source, symptom: text(r.symptom), category: r.category,
      fix: text(r.fix), files: files(r.files), ...(/^[\da-f]{7,40}$/i.test(r.commit || '') && { commit: text(r.commit) }),
      ...(r.signalKind && { signalKind: text(r.signalKind) }),
      ...Object.fromEntries(['firstAt', 'fixAt', 'goneAt'].filter(k => time(r[k])).map(k => [k, r[k]])) })),
  };
  // 教训和根因存入时就会遮掉部分凭据。按最终文件统计，不能漏报这些已有标记。
  const json = JSON.stringify(file);
  if (privateOutput(json)) throw fault('工程记忆里仍含可能的凭据，请核对后再试');
  return { file, masked: json.split(MASK).length - 1 };
}

// 导入的对象不直接展开到存储。先逐层拒绝额外字段、非字符串、非法路径和超限的集合，再投影并打码。
function validate(file, oldest, today) {
  const bad = why => { throw fault('工程记忆文件格式不对，' + why); };
  const fields = (x, keys, label) => {
    if (!object(x) || Object.keys(x).some(k => !keys.includes(k))) bad(label + '含未知字段或类型不对');
  };
  const str = (s, max, label, { empty, units } = {}) => {
    // 派单命令与月档摘要的上限按 JS 字符串长度计算。预览时就拒绝，不在写入时改变用户核对过的内容。
    if (typeof s !== 'string' || !empty && !s.trim() || s.length > max && (units || [...s].length > max) ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s) || /[\ud800-\udfff]/u.test(s))
      bad(label + '应为不超过 ' + max + ' 字的文本');
  };
  const array = (list, max, label) => {
    if (!Array.isArray(list) || list.length > max) bad(label + '应为数组，最多 ' + max + ' 条');
  };
  const paths = (list, max, len = 1024) => {
    array(list, max, '路径');
    for (const f of list) {
      str(f, len, '路径', { units: true });
      if (/^[~/]|[\\:\r\n]/.test(f) || f.split('/').includes('..') || path.posix.normalize(f) !== f)
        bad('文件和目录须为仓库相对路径');
    }
  };
  if (!object(file) || file.kind !== 'loop.memory') bad('需要 loop.memory 文件');
  if (file.v !== 1) throw fault('不支持这个工程记忆文件版本，请使用第 1 版');
  if (Buffer.byteLength(JSON.stringify(file)) > LIMIT) throw fault('工程记忆文件过大，最多 768 KiB', 413);
  fields(file, ['kind', 'v', 'repo', 'exportedAt', ...SECTIONS], '顶层');
  str(file.repo, 255, '仓库名');
  if (/[\\/:|\r\n]/.test(file.repo) || ['.', '..'].includes(file.repo) || !time(file.exportedAt)) bad('仓库名或导出时间不对');
  array(file.rules, 2000, '规矩');
  for (const r of file.rules) {
    fields(r, ['form', 'title', 'text', 'keywords', 'verify'], '规矩');
    str(r.title, 60, '标题'); str(r.text, 600, '规矩');
    array(r.keywords, 8, '关键词');
    for (const k of r.keywords) str(k, 200, '关键词');
    if (r.verify !== undefined) {
      if (r.form !== 'redline') bad('只有红线可以带验收命令');
      str(r.verify, 500, '红线验收命令');
    }
    definition(r);
  }
  array(file.lessons, KEEP_N, '近期教训');
  for (const x of file.lessons) {
    fields(x, ['title', 'text', 'kind', 'files', 'scope'], '教训');
    str(x.title, 60, '教训标题', { empty: true }); str(x.text, 300, '教训');
    if (!['verify', 'lead', 'review'].includes(x.kind)) bad('教训类型不对');
    if (x.files !== undefined) paths(x.files, 10, 200);
    if (x.scope !== undefined) {
      fields(x.scope, ['dirs', 'exts', 'platform'], '教训范围');
      paths(x.scope.dirs, 3, 200);
      array(x.scope.exts, 3, '后缀');
      if (x.scope.exts.some(e => typeof e !== 'string' || !/^\.[\w+-]{1,199}$/.test(e)) ||
          !['', 'win32', 'linux', 'darwin'].includes(x.scope.platform)) bad('教训范围不对');
    }
  }
  array(file.verify, 1, '验收命令');
  for (const v of file.verify) str(v, 500, '验收命令', { units: true });
  paths(file.locks, 20);
  lockPaths(file.locks);
  array(file.rootcause, 5000, '根因记录');
  for (const r of file.rootcause) {
    fields(r, ['t', 'source', 'symptom', 'category', 'fix', 'files', 'commit', 'signalKind', 'firstAt', 'fixAt', 'goneAt'], '根因记录');
    if (!time(r.t) || [r.firstAt, r.fixAt, r.goneAt].some(t => t !== undefined && !time(t))) bad('根因时间不对');
    if (ymd(r.t).slice(0, 7) < oldest || ymd(r.t).slice(0, 7) > today) bad('根因记录超出最近 12 个月');
    if (!['verify', 'signal', 'review', 'lesson'].includes(r.source) || !ROOT_CAUSES.includes(r.category)) bad('根因来源或类别不对');
    str(r.symptom, 600, '症状', { units: true });
    str(r.fix, 300, '修法', { empty: true, units: true });
    paths(r.files, 20);
    if (r.commit !== undefined && (typeof r.commit !== 'string' || !/^[\da-f]{7,40}$/i.test(r.commit))) bad('提交号不对');
    if (r.signalKind !== undefined) str(r.signalKind, 80, '信号类型');
  }
}

function compare(local, incoming) {
  const rows = [];
  for (const kind of SECTIONS) {
    const key = x => kind === 'rules' ? JSON.stringify([x.form, x.title]) : kind === 'lessons' ? x.title : kind === 'verify' ? 'cmd' : JSON.stringify(x);
    const present = new Map(local[kind].map(x => [key(x), { current: x }]));
    const seen = new Set(local[kind].map(x => JSON.stringify(x)));
    for (const item of incoming[kind]) {
      const json = JSON.stringify(item), id = key(item), other = present.get(id);
      const state = seen.has(json) ? 'same' : other ? 'conflict' : 'new';
      rows.push({ index: rows.length, kind, item, state, ...(state === 'conflict' && other) });
      if (!other) present.set(id, { current: item, inFile: true });
      seen.add(json);
    }
  }
  return rows;
}

module.exports = function memory({ DIR, HOME, products, rules, lessons, rootCause, getCfg, saveVerify,
  projects, projectDir, nodeOnly, redact = s => s, now = Date.now }) {
  const plans = new Map();
  // 老模块在首次启动时允许用空库兜底。导入不能把损坏的原件当空库覆盖。
  function readStore(name) {
    const file = path.join(DIR, name), st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return {};
    const data = st.isFile() && readJson(file, null);
    if (!object(data)) throw fault(name + ' 读不出，请先检查原文件', 409);
    return data;
  }
  function loadLocks() {
    const raw = readStore('locks.json');
    try {
      return Object.fromEntries(Object.entries(raw).map(([repo, paths]) => {
        if (!normRepo(repo) || !Array.isArray(paths)) throw Error();
        return [normRepo(repo), lockPaths(paths)];
      }));
    } catch { throw fault('测试锁登记读不出，请检查 locks.json', 409); }
  }
  function saveLocks(repo, paths) {
    const next = { ...loadLocks(), [repo]: lockPaths(paths) };
    if (!writeJson(path.join(DIR, 'locks.json'), next)) throw Error('测试锁登记没写进去');
  }
  function applied(j) {
    if (j.status !== 'applied' || j.reverted || j.exam || !j.lock?.length) return;
    const repo = repoKey(j);
    if (repo) saveLocks(repo, j.lock);
  }
  function savedVerify(repo) {
    const { verify } = getCfg();
    return verify[repo] ?? Object.entries(verify).find(([key]) => normRepo(key) === repo)?.[1] ?? '';
  }
  function last(target) {
    const repo = repoKey(target);
    return { repo, locks: loadLocks()[repo] || [], verify: savedVerify(repo) };
  }
  // 本机单跳同时有节点项目号和真实目录，旧登记可能用其中任一写法。
  function locksFor(targets) {
    const locks = loadLocks();
    return [...new Set(targets.flatMap(target => locks[repoKey(target)] || []))];
  }
  function snapshot(requested, refresh = false) {
    const locks = loadLocks();
    // 导出、预览和确认只读原有数据，不顺带触发打回规则的维护写入。
    const listed = rules.list(refresh), recent = lessons.list(), causes = rootCause.memoryRows(), cfg = getCfg();
    const seen = new Map(), nodes = new Map();
    function add(key, product = '') {
      const repo = normRepo(key);
      if (repo && !seen.has(repo)) seen.set(repo, { repo, name: base(repo), product, pending: 0 });
      return seen.get(repo);
    }
    for (const r of products.settings().repos) add(r.repo, r.product);
    for (const { node, project } of projects()) {
      const repo = repoKey({ node, project: project.id });
      nodes.set(repo, project);
      add(repo).label = project.label;
    }
    for (const k of [...Object.keys(cfg.verify), ...Object.keys(locks)]) add(k);
    for (const r of [...listed.rules, ...recent, ...causes]) add(r.repo);
    for (const d of listed.drafts) {
      const entry = add(d.repo);
      if (entry && d.status === 'pending') entry.pending++;
    }
    // VPS 可以先选一个还没派过单的目录，仍由派单的项目边界校验。文件中的 repo 只作来源说明。
    let repo = normRepo(requested);
    if (refresh && nodeOnly && repo && !seen.has(repo)) {
      // Code 会话只传本机目录，优先定位已登记的那个项目。
      const matched = [...nodes].find(([, p]) => normRepo(p.path) === repo);
      if (matched) repo = matched[0];
    }
    if (requested && !seen.has(repo)) {
      if (nodeOnly || repo.startsWith('node:')) throw fault('请先选择已登记的项目');
      repo = add(projectDir(requested)).repo;
    }
    const repos = [...seen.values()].sort((a, b) => a.repo.localeCompare(b.repo));
    repo ||= repos.find(r => r.pending)?.repo || repos[0]?.repo || '';
    const own = x => repo && normRepo(x.repo) === repo;
    const project = nodes.get(repo), verify = savedVerify(repo);
    return { repo, repos, project, root: repo.startsWith('node:') ? project?.path : repo,
      rules: listed.rules.filter(own), drafts: listed.drafts.filter(own), lessons: recent.filter(own),
      verify: verify ? [verify] : [], locks: locks[repo] || [], rootcause: causes.filter(own) };
  }
  function page(requested) {
    const s = snapshot(requested, true);
    const view = { repo: s.repo, repos: s.repos, allowDir: !nodeOnly, limit: LIMIT, rules: s.rules, drafts: s.drafts,
      lessons: s.lessons, verify: s.verify, locks: s.locks };
    if (!s.repo) return view;
    try {
      if (s.repo.startsWith('node:')) {
        if (!s.project) throw Error('节点没有上报这个项目，暂时读不到红线');
        if (s.project.redlinesError) throw Error(s.project.redlinesError);
        const r = s.project.redlines;
        view.redlines = r && red.parse(r.text, r.sha256);
      } else view.redlines = red.load(projectDir(red.repoRoot(projectDir(s.repo), HOME)));
    } catch (e) { view.redlinesError = e.message; }
    return view;
  }
  function bundle(s) {
    // 常驻教训对应已同意的规则。只携带一次，否则会绕过目标仓库的草稿审批。
    const rules = [...s.rules, ...s.drafts.filter(d => d.status === 'pending')];
    return portable({ ...s, rules, lessons: s.lessons.filter(x => !x.pinned), exportedAt: now() }, redact);
  }
  function check(file) {
    validate(file, rootCause.oldestMonth(), ymd(now()).slice(0, 7));
  }
  function act({ action, id, values, windowProof }) {
    if (action === 'memory-preview') check(values?.file);
    const s = snapshot(id);
    if (!s.repo || s.repo !== id) throw fault('请重新选择目标仓库');
    if (action === 'memory-export') {
      const mine = bundle(s);
      check(mine.file);
      return mine;
    }
    const key = windowProof.key;
    // 只在内存暂存已经打码的预览。令牌一次性使用，签名另绑定仓库、令牌和逐条勾选的序号。
    for (const [k, plan] of plans) if (plan.until <= now()) plans.delete(k);
    // 排除页面上随时间变化的生效天数、置信度。即使两份文本打码后相同也核对本地原值。
    const version = hash([s.root, s.repo, s.rules.map(({ stats, ...r }) => r), s.drafts,
      s.lessons.map(({ conf, ...x }) => x), s.verify, s.locks, s.rootcause]);
    if (action === 'memory-preview') {
      const incoming = portable(values.file, redact);
      check(incoming.file);
      const rows = compare(bundle(s).file, incoming.file), token = randomUUID();
      if (plans.size >= 8) plans.delete(plans.keys().next().value);
      plans.set(token, { key, repo: id, rows: structuredClone(rows), version, until: now() + 10 * 60000 });
      return { token, repo: id, from: incoming.file.repo, rows, masked: incoming.masked };
    }
    if (action !== 'memory-import') throw fault('工程记忆操作不对');
    const plan = plans.get(values?.token);
    if (!plan || plan.repo !== id || plan.key !== key || plan.version !== version) throw fault('预览已过期或目标仓库有变化，请重新预览', 409);
    const selected = values.selected;
    if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
        selected.some(i => !Number.isInteger(i) || !plan.rows[i] || plan.rows[i].state === 'same')) throw fault('请逐条勾选要写入的新增或冲突项');
    const pick = kind => selected.map(i => plan.rows[i]).filter(r => r.kind === kind).map(r => r.item);
    const adding = pick('locks'), merged = adding.length && lockPaths([...s.locks, ...adding]);
    const causes = pick('rootcause');
    // 确认可能跨月，再核一次根因的保留期。
    check({ v: 1, kind: 'loop.memory', repo: 'import', exportedAt: now(), rules: pick('rules'), lessons: pick('lessons'),
      verify: pick('verify'), locks: adding, rootcause: causes });
    // 所有候选写入目标都检查过，才开始写第一项。实际落盘仍走各自的模块。
    const drafts = pick('rules'), notes = pick('lessons'), [cmd] = pick('verify');
    if (drafts.length) readStore('rules.json');
    if (notes.length) readStore('lessons.json');
    if (cmd) readStore('config.json');
    plans.delete(values.token);
    lessons.importRows(id, notes);
    rules.importDrafts(id, drafts);
    rootCause.importRows(id, causes);
    if (adding.length) saveLocks(id, merged);
    if (cmd) saveVerify(id, cmd);
    return { written: selected.length };
  }
  return { page, applied, last, locksFor, act };
};
module.exports.LIMIT = LIMIT;
