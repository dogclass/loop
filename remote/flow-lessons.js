'use strict';
// 踩坑清单：按仓库记「之前没过的地方」，以后往同一个仓库派写单，自动在任务说明后面附上，同样的错别再犯，少返工。
//   来源三种：审查没过（自动预审 / 流程审查「不通过」时审查者列的必须改项）、
//            验收没过又改好了（同一单内或返工 / 续做的下一单验收转过，环境类失败不记）、主控手记（MCP lessons add）。
//   验收教训先原样记「挂在哪 + 修好时改了哪些文件」（by: raw），再由轻量模型只看窄证据核对改写成「怎么修好」（by: model），
//   改写出的名字必须在证据里出现过；合并始终按原文 key 比，不受改写影响。
//   存 ~/.config/vpsc/flow/lessons.json（0600）：{ <仓库目录>: [{ id, t, title, text, src, kind?, n?, files?, cmd?, key?, by?, scope?, conf? }] }
//   相似的不新开一条，给旧条目次数 +1（不会越滚越长）；常驻条目（窗口批过的规则）一直留着，其余每个仓库最多 30 条、30 天。
//   派单先对后缀、目录、平台，审查类、验收类各取 2 条（没范围可比时各 5 条），按相关度和把握 → 次数 → 时间挑。
//   常驻规矩和被认可的做法各自另算。把握只看一次过、提醒过还犯、连续没用上、多久没附过，不让模型猜。
//   看效果：附上后那一关一次就过 ok +1，连着 3 次算学会、不再附（又犯了放回来）；附了还照犯 recur +1，
//   在主控的 rules candidates 里列成 stubborn，交给主控升红线 / 测试；规则生效后关键词对得上的零散条目标 covered 不再附。
//   主控可以用 MCP 的 lessons 工具看、记、删（记错了的、过时的）。
const fs = require('fs');
const path = require('path');
const { writeJson } = require('./jsonfile.js');
const { redactStyle } = require('./flow-private-output.js');
const { normRepo } = require('./flow-repo.js');

const KEEP_N = 30, KEEP_MS = 30 * 864e5, ATTACH_N = 5, SCOPED_N = 2, SAME = 0.6, LEARN_N = 3, EV_N = 3;
// 一份小证据合计约 600 字以内：挂在哪 200、文件 3 个各 80、执行者那句 200
const smallEv = ev => ({ fail: String(ev.fail || '').slice(0, 200), files: (ev.files || []).slice(0, 3).map(f => String(f).slice(0, 80)),
  ...(ev.said && { said: String(ev.said).slice(0, 200) }) });

// 词元：英文 / 数字 / 路径按整词和拆开的段，中文按相邻两字
function toks(s) {
  const out = new Set(), low = String(s || '').toLowerCase();
  for (const w of low.match(/[a-z0-9_./-]{3,}/g) || []) {
    out.add(w);
    for (const p of w.split(/[./_-]/)) if (p.length >= 3) out.add(p);
  }
  for (const run of low.match(/[一-鿿]+/g) || []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  return out;
}
function overlap(a, b) { let n = 0; for (const x of a) if (b.has(x)) n++; return n; }
// 验收教训的前缀（命令）条条一样，比的时候去掉，只比挂在哪
// 测试报告里的耗时 (12.3ms) 每次都不一样，也去掉
const body = s => String(s || '').replace(/^验收「[^」]*」曾挂在：/, '').replace(/\(\d+(?:\.\d+)?\s*m?s\)/g, ' ');
// 机械门禁（2f H1）：词元像、但数字 / 反引号里的名字 / 否定极性词对不上的，是两条不同的教训
//   （「重试 3 次」≠「重试 5 次」，「必须加锁」≠「别加锁」）。TAP 的 not ok 序号和 (12.3ms) 耗时不算，免得同一用例并不上。
const POLAR = /必须|不|别|禁|勿|仅|\bnot\b|n't\b|\bnever\b|\bmust\b/gi;
function marks(s) {
  const t = s.replace(/\bnot ok \d+\b/gi, ' ');
  return { low: t.toLowerCase(), nums: new Set(t.match(/\d+(?:\.\d+)*/g)),
    polar: new Set((t.match(POLAR) || []).map(w => /n't$/i.test(w) ? 'not' : w.toLowerCase())),
    ticks: [...t.matchAll(/`([^`\n]+)`/g)].map(m => m[1].trim().toLowerCase()).filter(Boolean) };
}
const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));
function similar(a, b) {
  const A = toks(body(a)), B = toks(body(b));
  if (!A.size || !B.size) return false;
  const n = overlap(A, B);
  if (n / (A.size + B.size - n) < SAME) return false;
  const x = marks(body(a)), y = marks(body(b));
  return sameSet(x.nums, y.nums) && sameSet(x.polar, y.polar) && x.ticks.every(w => y.low.includes(w)) && y.ticks.every(w => x.low.includes(w));
}
const group = x => x.kind === 'practice' ? 'practice' : x.kind === 'verify' ? 'verify' : 'review';

// 只在双方都有线索时才比较。不从仓库名、任务类型、失败输出路径或控制面所在平台猜节点的平台。
const PLATFORMS = ['win32', 'linux', 'darwin'];
function evidencePlatform(text, machine) {
  const hits = [];
  if (/\bpowershell\b|\.(?:ps1|bat)\b/i.test(text)) hits.push('win32');
  if (/\b(?:bwrap|apt)\b/i.test(text)) hits.push('linux');
  if (/\b(?:xcrun|sw_vers|xcodebuild)\b/.test(text)) hits.push('darwin');
  return hits.length === 1 && (machine === undefined || machine === hits[0]) ? hits[0] : '';
}
const slash = s => String(s || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const normPath = s => slash(s).toLowerCase();
const firstThree = values => [...new Set(values.filter(Boolean))].slice(0, 3);
const extOf = f => path.posix.extname(f).toLowerCase();
function dirOf(f) {
  const d = path.posix.dirname(f);
  return d === '.' || d === '/' ? '' : d;
}
function dirMatch(a, b) {
  const x = normPath(a), y = normPath(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}
const extMatch = (exts, ext) => exts.some(e => String(e).toLowerCase() === ext);
function evidenceScope(files, platform) {
  const paths = files.map(slash);
  return { exts: firstThree(paths.map(extOf).filter(ext => /^\.[\w+-]+$/.test(ext) && ext.length <= 200)),
    dirs: firstThree(paths.map(dirOf).filter(d => d.length <= 200)), platform };
}
// 一次审查可能分别指出两个文件里的问题。只从实改清单里挑该项点名的文件，没点名才用整单。
function reviewFiles(files, text) {
  const line = slash(text).toLowerCase();
  const named = files.filter(f => line.includes(slash(f).toLowerCase()));
  if (named.length) return named;
  for (const f of files) {
    const base = path.posix.basename(slash(f)).toLowerCase();
    if (base.length >= 3 && line.includes(base)) named.push(f);
  }
  return named.length ? named : files;
}

const KNOWN_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.css', '.scss', '.less', '.html', '.htm', '.vue', '.svelte', '.svg',
  '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini', '.conf', '.xml',
  '.md', '.markdown', '.txt', '.rst', '.csv', '.sql',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.py', '.rb', '.php', '.go', '.rs', '.java', '.kt', '.swift', '.cs', '.cpp', '.cc', '.cxx', '.hpp',
  '.service', '.timer', '.webmanifest', '.nsi',
]);
const PATH_ONLY_EXTS = new Set(['.c', '.h']);
// 真实改过的文件（返工 / 续做单）用来做范围排除和加分；任务说明里的文件 / 目录线索只用来加分和收窄条数，不排除；验收命令不参与。
function jobScope(job) {
  const actual = [], clues = [];
  for (const item of job.files || []) {
    const f = slash(typeof item === 'string' ? item : item?.path || '');
    if (!f) continue;
    const ext = extOf(f), dir = dirOf(f);
    if (ext || dir) actual.push({ ext, dir: dir.toLowerCase() });
  }
  const source = String(job.text || '').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ').replace(/\\/g, '/');
  for (const raw of source.match(/[`"'][^\s`"']+[`"']|(?<!\S)[\w@.+*一-鿿-]+\/[\w@.+*/一-鿿-]*|[A-Za-z0-9_@.+*/-]+/g) || []) {
    const s = raw.replace(/^[`"']+|[`"']+$/g, '').replace(/\.+$/, '').replace(/(\.[\w+-]+)[一-鿿]+$/, '$1');
    if (!s || (!s.includes('.') && !s.includes('/'))) continue;
    if (s.endsWith('/')) {
      const dir = slash(s);
      if (dir && !/^\.{1,2}(?:\/|$)/.test(dir) && !dir.startsWith('/') && /[a-z一-鿿]/i.test(dir)) {
        clues.push({ ext: '', dir: dir.toLowerCase() });
      }
      continue;
    }
    const f = slash(s);
    if (!f) continue;
    const hasSlash = f.includes('/');
    const ext = extOf(f);
    if (!ext || !(KNOWN_EXTS.has(ext) || hasSlash && PATH_ONLY_EXTS.has(ext))) continue;
    const base = path.posix.basename(f, ext);
    if (!base || !/[a-z0-9一-鿿]/i.test(base)) continue;
    const dir = dirOf(f);
    clues.push({ ext, dir: dir.toLowerCase(), name: path.posix.basename(f).toLowerCase() });
  }
  return { actual, clues, platform: PLATFORMS.includes(job.platform) ? job.platform : '' };
}
function clueMatches(scope, f) {
  const hasExt = Boolean(scope.exts?.length && f.ext);
  const hasDir = Boolean(scope.dirs?.length && f.dir);
  if (!hasExt && !hasDir) return false;
  if (hasExt && !extMatch(scope.exts, f.ext)) return false;
  if (hasDir && !scope.dirs.some(d => dirMatch(d, f.dir))) return false;
  return true;
}
// -1 不适用（只凭平台不同或真实改过的文件排除），0 没有可比或未命中，1 文件 / 目录范围对得上（平台不算对上）。
function matchScope(scope, job) {
  if (!scope) return 0;
  if (scope.platform && job.platform && scope.platform !== job.platform) return -1;
  let matched = false;
  if (job.actual.length) {
    let paths = job.actual;
    if (scope.exts?.length && paths.some(f => f.ext)) {
      paths = paths.filter(f => !f.ext || extMatch(scope.exts, f.ext));
      if (!paths.some(f => f.ext)) return -1;
      matched = true;
    }
    if (scope.dirs?.length && paths.some(f => f.dir)) {
      if (!paths.some(f => scope.dirs.some(d => dirMatch(d, f.dir)))) return -1;
      matched = true;
    }
  }
  if (!matched && job.clues.length && job.clues.some(f => clueMatches(scope, f))) matched = true;
  return matched ? 1 : 0;
}

const clampConf = n => Math.min(100, Math.max(10, Math.round(n * 100))) / 100;
const baseConf = x => Number.isFinite(x.conf) ? clampConf(x.conf) : 0.5;
// 前 14 天不减，之后每满一周少 0.05。衰减只影响这次查看和排序，不改反馈攒下的把握。
function confidence(x, now) {
  const weeks = Math.max(0, Math.floor((now - (x.lastShown ?? x.t ?? now) - 14 * 864e5) / (7 * 864e5)));
  return clampConf(baseConf(x) - weeks * 0.05);
}

// 验收输出里挑出挂掉的那一两行，写成一条教训
const FAIL_RE = /\bfail(?:ed|ure|ing)?\b|\berror\b|\bnot ok\b|\bassert|\bexpected\b|[✗✖×]|失败|报错|错误/i;
function verifyText(cmd, out) {
  const lines = String(out || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    .filter(l => !/^at\s|node_modules|^[-=#*\s]*$/.test(l));
  let picks = lines.filter(l => FAIL_RE.test(l) && !/^#?\s*(fail|failed|errors?|failures)\s*[:=]?\s*\d+$/i.test(l)).slice(0, 2);
  if (!picks.length) picks = lines.slice(-1);
  const what = picks.map(l => l.slice(0, 160)).join('；').slice(0, 200);
  if (what.length < 6) return '';
  return `验收「${String(cmd || '').trim().slice(0, 60)}」曾挂在：${what}`;
}
// 退路（2c ④）：模型没用上时，原样记「挂在哪 + 修好那轮改了哪些文件」
function fallbackText(failText, files = []) {
  const names = [...new Set(files.map(f => String(f || '').trim()).filter(Boolean))].slice(0, 3);
  return names.length ? `${failText}；修好时改了 ${names.join('、')}`.slice(0, 300) : failText;
}
// 机械核对（2c ③）：模型改写的那句里提到的文件名 / 标识符都得在证据里出现过，长度有上限；没过就丢，回 { why }
const LESSON_MAX = 160;
function checkLesson(text, evidence) {
  const s = String(text || '').replace(/\s+/g, ' ').trim(), len = [...s].length;
  if (!s) return { why: '模型没回' };
  if (s.includes('不成立')) return { why: '模型判不成立' };
  if (len < 8 || len > LESSON_MAX) return { why: '长度不对' };
  const ev = String(evidence || '').toLowerCase();
  const names = [...s.matchAll(/`([^`]{2,80})`/g)].map(m => m[1].trim());
  for (const w of s.replace(/`[^`]*`/g, ' ').match(/[A-Za-z_$][\w$./:-]*[\w$]/g) || [])
    if (/[._/$:\d-]|[a-z][A-Z]/.test(w)) names.push(w);
  const miss = names.find(n => !ev.includes(n.toLowerCase()));
  return miss ? { why: '提到了证据里没有的「' + miss.slice(0, 40) + '」' } : { text: s };
}

// 正文指纹（2e ② M4）：删的时候带上，正文在你看过之后被合并 / 改写过就对不上，不删错
const fingerprint = text => require('crypto').createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 12);
const fault = (status, message) => Object.assign(Error(message), { status });

// redact：调用方注入的凭证打码（flow.js 给节点令牌原文），和按样式认的一起，在这里统一过（2f H2）
// onFull(repo, n)：自动记的新条目把满额的旧条目挤掉了 n 条（过期的不算），flow.js 拿去发告知卡（2e ② M4）
// archive 只接自动淘汰的教训，手动「忘掉」和停用规则不留副本。
module.exports = function lessons({ DIR, redact = s => s, onFull = () => {}, archive = () => true }) {
  const FILE = path.join(DIR, 'lessons.json');
  // 落盘前统一打码，不靠调用方记得（审查打回那条原样进来、模型改写的结果也没人过）。先打码再截断：截断会把凭证切成半截，样式就认不出了
  const clean = v => {
    let s = String(v ?? '');
    try { s = String(redact(s)); } catch { /* 注入的检测还没就绪（启动早期）：只按样式打码 */ }
    return redactStyle(s);
  };
  const cleanEv = ev => ({ fail: clean(ev.fail), files: (ev.files || []).map(clean), said: ev.said && clean(ev.said) });
  // 手记只接受明确指定的范围，不从正文猜。旧文件里的范围也和正文一样先打码。
  function cleanScope(value, strict = false) {
    const invalid = () => { if (strict) throw fault(400, '适用范围请填文件后缀、目录（各最多 3 个）或运行平台'); };
    if (!value || typeof value !== 'object' || Array.isArray(value)) { invalid(); return; }
    function names(key, normalize) {
      const items = value[key] ?? [];
      if (!Array.isArray(items) || items.length > 3) { invalid(); return []; }
      return firstThree(items.map(item => {
        const name = typeof item === 'string' && normalize(clean(item).trim());
        if (!name || name.length > 200 || /[\r\n\0]/.test(name)) { invalid(); return ''; }
        return name;
      }));
    }
    if (value.platform && !PLATFORMS.includes(value.platform)) invalid();
    return { exts: names('exts', s => /^\.[\w+-]+$/.test(s) && s.toLowerCase()), dirs: names('dirs', slash),
      platform: PLATFORMS.includes(value.platform) ? value.platform : '' };
  }
  const scrub = x => {
    for (const k of ['text', 'key', 'title', 'cmd']) if (typeof x[k] === 'string') x[k] = clean(x[k]);
    if (Array.isArray(x.files)) x.files = x.files.map(clean);
    if (Array.isArray(x.ev)) x.ev = x.ev.map(e => ({ ...e, ...smallEv(cleanEv(e || {})) }));
    if (x.scope) x.scope = cleanScope(x.scope);
  };
  let db = {};
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { db = {}; }
  // 以前没打码就写进去的，读进来扫一遍，下次落盘时一并打码
  for (const rows of Object.values(db)) if (Array.isArray(rows)) for (const x of rows) if (x && typeof x === 'object') scrub(x);
  // 文件很小，同步写：连着两次异步写会抢同一个 .tmp
  const save = () => { writeJson(FILE, db); }; // 写不上下次再说
  const norm = (s) => String(s || '').replace(/\s+/g, '').replace(/[`*_#>]/g, '').slice(0, 200);
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

  // 从审查回复里抠出「必须改的地方」：列表项（- / * / 1. / 1、），去掉结论行；没有列表就取结论前最后一段
  function extract(ans) {
    const lines = String(ans || '').split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !/^结论[：:]/.test(l.replace(/^\**/, '')));
    let items = lines.filter((l) => /^([-*•]|\d+[.、)])\s*/.test(l)).map((l) => l.replace(/^([-*•]|\d+[.、)])\s*/, ''));
    if (!items.length) items = lines.slice(-3);
    return items.map((l) => l.slice(0, 300)).filter((l) => l.length >= 6).slice(0, 6);
  }

  // 记一批：相似的并进旧条目（次数 +1、时间刷新），返回新记 + 并入的条数。kind：缺省=审查，verify=验收，lead=主控手记
  // attached：犯错的这一单当时附了哪几条。并进的正好是附过的 → 提醒了还犯（recur +1，ok 清零）；学会了又犯也放回轮换
  // keys：和 items 一一对应的比对用原文（验收教训按「挂在哪」比，改写过的说法不影响合并）；by：model 模型改写 / raw 原样
  // ev：验收教训的一份小证据（挂在哪、改了哪些文件、执行者那句），每条留最近 EV_N 份，复犯时拿来重新提炼（2c ⑤）
  // refuseFull：满了而且要新开一条时直接拒（手记用，一条都不挤）；自动记的照挤，挤掉了回调 onFull
  function put(repo, { title, answer, items, keys, src, external, kind, files, cmd, attached, by, ev, refuseFull, scope, platform, failure, fixJob }) {
    const texts = repo ? items ? items.map(clean) : extract(clean(answer)) : [];
    if (!texts.length) return [];
    const manual = scope == null ? undefined : cleanScope(scope, true);
    const supplied = (files || []).filter(f => typeof f === 'string' && f).map(clean);
    const full = ev && cleanEv(ev), proof = full && smallEv(full), command = clean(cmd);
    if (refuseFull && live(repo).length >= KEEP_N && texts.some((text, i) => !findSame(repo, kind, keys?.[i] ? clean(keys[i]) : text)))
      throw fault(409, '这个仓库的踩坑清单满了（最多 ' + KEEP_N + ' 条），先合并相似的或删掉过时的几条再记');
    const list = db[repo] || (db[repo] = []);
    const touched = [];
    for (const [i, text] of texts.entries()) {
      const key = keys?.[i] ? clean(keys[i]) : text;
      const same = findSame(repo, kind, key);
      const paths = answer ? reviewFiles(supplied, text) : supplied;
      // 老条目不在加载时猜范围。下次并入时，连同以前留底的文件一起算。
      let range = manual;
      if (!range && kind !== 'lead' && same?.kind !== 'lead') {
        const evidence = [command, failure || full?.fail || key, same?.cmd, ...(same?.ev || []).map(e => e.fail)];
        // 先看打过码的完整路径再截证据，长文件名的后缀也要算进去。
        const names = [...paths, ...(full?.files || []), ...(same?.files || []), ...(same?.ev || []).flatMap(e => e.files || [])];
        range = evidenceScope(names, evidencePlatform(evidence.join('\n'), platform));
      }
      if (same) {
        same.lastShown ??= same.t; // 只合并、没附过时，不用这次的新时间冲掉衰减
        same.n = (same.n || 1) + 1; same.t = Date.now();
        if (range) same.scope = range;
        same.conf = baseConf(same);
        const again = Boolean(attached?.includes(same.id));
        if (again) {
          same.recur = (same.recur || 0) + 1;
          same.conf = clampConf(same.conf + 0.1); same.misses = 0; same.lastShown = Date.now();
        }
        if (again || same.learned) { same.ok = 0; delete same.learned; }
        if (proof) same.ev = [...(same.ev || []), proof].slice(-EV_N);
        touched.push({ row: same, merged: true, again }); continue;
      }
      const row = { id: newId(), t: Date.now(), title: clean(title).slice(0, 60), text, src: String(src || ''), ...(fixJob && { fixJob }),
        ...(typeof external === 'boolean' && { external }), ...(kind && { kind }), ...(key !== text && { key }), ...(by && { by }), ...(proof && { ev: [proof] }),
        ...(paths.length && { files: paths.slice(0, 10).map(f => f.slice(0, 200)) }), ...(cmd && { cmd: command.slice(0, 200) }), ...(range && { scope: range }), conf: 0.5 };
      list.push(row); touched.push({ row, merged: false });
    }
    prune(repo); save();
    return touched;
  }
  const add = (repo, fields) => put(repo, fields).length;
  // 后台核对改写完，把条目换成改写后的说法（这时条目可能已被删 / 过期，找不到就算了）
  function refine(repo, id, text, by) {
    const row = (db[repo] || []).find(x => x.id === id);
    if (!row) return false;
    if (!row.key) row.key = row.text;
    row.text = clean(text).slice(0, 300); row.by = by;
    save();
    return true;
  }
  // 派单预览、签名也会调 attach，不能在那里记时间。执行过才记，即使没跑验收或预审也算附过，不计成反馈。
  function markShown(repo, ids, at = Date.now()) {
    const rows = (db[repo] || []).filter(x => !x.pinned && ids?.includes(x.id) && !(x.lastShown >= at));
    for (const x of rows) x.lastShown = at;
    if (rows.length) save();
  }
  // 附上之后这一单这一关（g：review 预审 / verify 首轮验收）一次就过了 → ok +1；连着 LEARN_N 次就算学会，不再附
  function outcome(repo, ids, g, passed, failure = '') {
    const rows = (db[repo] || []).filter(x => !x.pinned && group(x) === g && ids?.includes(x.id));
    if (!rows.length) return 0;
    // 审查先合并，验收要等修好才合并（可能在下一单）。用同一套合并门禁辨认原坑，避免又加又扣。
    const keys = !passed && failure ? g === 'review' ? extract(clean(failure)) : [clean(failure)] : [];
    const repeated = new Set(keys.map(key => findSame(repo, g, key)));
    for (const x of rows) {
      x.shown = (x.shown || 0) + 1; x.lastShown = Date.now();
      if (passed) {
        x.ok = (x.ok || 0) + 1; if (x.ok >= LEARN_N) x.learned = true;
        x.conf = clampConf(baseConf(x) + 0.15); x.misses = 0;
      } else if (repeated.has(x)) x.misses = 0;
      else {
        x.misses = (x.misses || 0) + 1;
        if (x.misses >= 3) x.conf = clampConf(baseConf(x) - 0.1);
      }
    }
    save();
    return rows.length;
  }
  // 附了还照犯的：一句提示管不住，交给主控考虑升成红线 / 测试（rules candidates 里带上）
  function stubborn(repo) {
    return list(repo).filter(x => !x.pinned && x.recur > 0 && !x.covered && group(x) !== 'practice')
      .map(({ id, repo, kind, text, n, recur, title }) => ({ id, repo, kind: kind || 'review', text, n: n || 1, recur, title }));
  }
  // 规则生效后，关键词对得上的零散教训由规则接管：标 covered，不再附、不再算「照犯」
  function cover(repo, keywords, ruleId) {
    const keys = (keywords || []).map(k => String(k).toLowerCase()).filter(Boolean);
    const rows = (db[repo] || []).filter(x => !x.pinned && !x.covered && group(x) !== 'practice' && keys.some(k => x.text.toLowerCase().includes(k)));
    for (const x of rows) x.covered = ruleId;
    if (rows.length) save();
    return rows.length;
  }
  // 主控手记一条：返回 { id, merged, n }
  function note(repo, { text, title, scope }) {
    repo = String(repo || '').trim(); text = String(text || '').trim();
    if (!repo || repo.length > 500) throw Error('要写明是哪个仓库');
    if ([...text].length < 6 || [...text].length > 300) throw Error('教训写 6 到 300 字');
    const [{ row, merged }] = put(repo, { items: [text], title: String(title || '主控记下').trim(), src: 'lead', external: false, kind: 'lead', scope, refuseFull: true });
    return { id: row.id, merged, n: row.n || 1 };
  }
  // 预览已逐条比过。导入不做模糊合并、不覆盖或挤掉本地教训，也不能从文件设置常驻。
  function importRows(repo, rows) {
    if (!rows.length) return;
    repo = normRepo(repo);
    const count = Object.keys(db).filter(r => normRepo(r) === repo).reduce((n, r) => n + live(r).length, 0);
    if (count + rows.length > KEEP_N) throw fault(409, '这个仓库最多留 ' + KEEP_N + ' 条近期教训，还能导入 ' + Math.max(0, KEEP_N - count) + ' 条');
    // 无法在本机核实的文字仍是外部来源，不附到没有沙箱的单子。
    const content = x => JSON.stringify([x.kind || 'review', x.title, x.text, x.files || [], x.scope?.dirs, x.scope?.exts, x.scope?.platform]);
    const local = new Set(list().filter(x => !x.pinned && x.external === false).map(content));
    const added = rows.map(x => ({ id: require('crypto').randomUUID(), t: Date.now(), title: clean(x.title), text: clean(x.text),
      kind: x.kind, src: 'import', external: !local.has(content(x)), conf: 0.5, ...(x.files?.length && { files: x.files.map(clean) }),
      ...(x.scope && { scope: cleanScope(x.scope, true) }) }));
    const next = { ...db, [repo]: [...(db[repo] || []), ...added] };
    if (!writeJson(FILE, next)) throw Error('导入的教训没写进去');
    db = next;
  }
  function pin(repo, { id, title, text, external, form }) {
    const rows = db[repo] || [];
    if (rows.some(x => x.id === id)) return;
    const next = { ...db, [repo]: [...rows, { id, t: Date.now(), title: clean(title), text: clean(text), external, pinned: true, ...(form === 'practice' && { kind: form }) }] };
    if (!writeJson(FILE, next)) throw Error('常驻踩坑没写进去');
    db = next;
  }
  // 没过期的非常驻条目（占满额的那些）
  function live(repo) {
    const cut = Date.now() - KEEP_MS;
    return (db[repo] || []).filter(x => !x.pinned && !x.archivePending && x.t >= cut);
  }
  function findSame(repo, kind, key) {
    const g = kind === 'verify' ? 'verify' : 'review';
    return live(repo).find(x => group(x) === g && (norm(x.key || x.text) === norm(key) || similar(x.key || x.text, key)));
  }
  function prune(repo) {
    const rows = db[repo] || [], kept = live(repo), over = Math.max(0, kept.length - KEEP_N);
    const active = [...kept.slice(-KEEP_N), ...rows.filter(x => x.pinned)];
    // 转存失败的原条目留在文件里供下次重试，但不再附进提示。
    const pending = rows.filter(x => !active.includes(x) && !archive(repo, x));
    const changed = rows.length !== pending.length + active.length || pending.some(x => !x.archivePending);
    for (const x of pending) x.archivePending = true;
    db[repo] = [...pending, ...active];
    if (!db[repo].length) delete db[repo];
    if (over) { try { onFull(repo, over); } catch { /* 告知卡发不出去不挡记教训 */ } }
    return { active, changed };
  }
  function maintain() {
    let changed = false;
    for (const repo of Object.keys(db)) {
      if (!Array.isArray(db[repo]) || db[repo].some(x => !x || typeof x !== 'object')) continue;
      if (prune(repo).changed) changed = true;
    }
    if (changed) save();
  }

  // 和这一单的相关度：条目的字、文件名和任务说明重叠多少；验收命令一样再加分
  function score(x, job, jobToks, hasHints) {
    if (!jobToks.size && !hasHints) return 0;
    const mine = toks([x.text, x.title, ...(x.files || [])].join(' '));
    let s = mine.size ? overlap(mine, jobToks) / Math.sqrt(mine.size) : 0;
    if (x.files?.some(f => { const base = path.posix.basename(slash(String(f))).toLowerCase(); return base.length >= 3 && job.text.toLowerCase().includes(base); })) s += 2;
    if (x.cmd && job.verify && x.cmd === job.verify) s += 1;
    return s;
  }

  // 附给执行者的几段（没有就空串）。job = { text: 标题 + 任务说明, verify, files: 返工前改的文件, platform }
  function attach(repo, include = () => true, used, job = {}) {
    if (!repo || !db[repo]) return '';
    const { active, changed } = prune(repo);
    if (changed) save();
    const ctx = { text: String(job.text || ''), verify: String(job.verify || '') }, jobToks = toks(ctx.text);
    const rows = active.filter(x => x.pinned || !x.learned && !x.covered).filter(include).reverse();
    const hints = jobScope(job), now = Date.now();
    function rankedSection(g, max, title) {
      const candidates = rows.filter(x => !x.pinned && group(x) === g)
        .map(x => ({ x, match: matchScope(x.scope, hints) })).filter(r => r.match >= 0);
      const scoped = candidates.some(r => r.match > 0);
      const weighted = scoped || hints.actual.length > 0 || hints.clues.length > 0;
      // 没线索时沿用原来的同分顺序（清单倒序），合并刷新过的时间不影响它。
      const ranked = candidates.map(({ x, match }) => ({
        x, s: score(x, ctx, jobToks, weighted) * (weighted ? 0.5 + confidence(x, now) : 1) + (match > 0 ? 1 : 0),
      }))
        .sort((a, b) => b.s - a.s || (b.x.n || 1) - (a.x.n || 1) || (weighted ? b.x.t - a.x.t : 0))
        .map(r => r.x);
      return section(ranked, scoped ? SCOPED_N : ATTACH_N, max, title);
    }
    function section(pick, limit, max, title, cutFirst) {
      let out = '';
      for (const x of pick.slice(0, limit)) {
        const times = [x.n > 1 && `犯过 ${x.n} 次`, x.recur > 0 && '提醒过还犯，务必注意'].filter(Boolean).join('，');
        let line = `- ${x.text}${times ? `（${times}）` : ''}\n`;
        if (out.length + line.length > max) {
          if (!cutFirst || out) break;
          line = line.slice(0, max - 2).replace(/[\uD800-\uDBFF]$/, '') + '…\n';
        }
        out += line;
        if (used) used(x);
      }
      return out ? '\n\n## ' + title + '（自动附上，供参考；和这次任务无关的忽略）\n' + out : '';
    }
    return section(rows.filter(x => x.pinned && group(x) !== 'practice'), ATTACH_N, 1500, '这个仓库定下的规矩') +
      rankedSection('review', 1500, '这个仓库之前审查没过的地方') +
      rankedSection('verify', 1000, '这个仓库之前验收没过、后来改好的地方') +
      section(rows.filter(x => group(x) === 'practice'), 3, 600, '这个仓库之前被认可的做法', true);
  }

  function list(repo) {
    const repos = repo ? [repo] : Object.keys(db), now = Date.now();
    return repos.flatMap(r => (db[r] || []).filter(x => !x.archivePending)
      .map(x => ({ repo: r, ...x, ...(!x.pinned && { conf: confidence(x, now) }), fp: fingerprint(x.text) })));
  }
  // fp：列表里给的正文指纹；带了就核对，对不上（看过之后被合并 / 改写了）不删。不带的老调用照旧
  function forget(id, fp) {
    for (const r of Object.keys(db)) {
      const i = db[r].findIndex((x) => x.id === id);
      if (i >= 0) {
        if (fp && fp !== fingerprint(db[r][i].text)) throw fault(409, '这条已经改过（合并或改写），刷新再看');
        const next = { ...db, [r]: db[r].filter(x => x.id !== id) };
        if (!next[r].length) delete next[r];
        if (!writeJson(FILE, next)) throw Error('踩坑条目没删掉');
        db = next;
        return true;
      }
    }
    return false;
  }
  return { add, put, refine, note, importRows, markShown, outcome, stubborn, cover, pin, attach, list, forget, maintain, extract, verifyText, fallbackText, checkLesson };
};
module.exports.toks = toks;
module.exports.overlap = overlap;
module.exports.body = body;
module.exports.fileNames = text => jobScope({ text }).clues.map(f => f.name).filter(Boolean);
module.exports.verifyText = verifyText;
module.exports.fingerprint = fingerprint;
module.exports.KEEP_N = KEEP_N;
module.exports.fallbackText = fallbackText;
module.exports.checkLesson = checkLesson;
module.exports.similar = similar;
