'use strict';
// 原文只在派单机。查询、比较和转存都只用本地文件，不做模型提炼。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const platform = require('./platform/index.js');
const { writeText } = require('./jsonfile.js');
const { bj, ymd, TZ } = require('./time.js');
const { repoKey, normRepo } = require('./flow-repo.js');
const { redactStyle } = require('./flow-private-output.js');
const { lessonAsked, lessonLine, envFail, passed } = require('./flow-verify.js');
const { VERIFY_ENV_RE } = require('./flow-classify.js');
const { verifyText, body, toks, overlap, fileNames } = require('./flow-lessons.js');
const { parseRootCause } = require('./loopdata.js'); // 只复用类别解析，不调用闭环数据的记录器

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;
const time = n => Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000 - TZ;
// 判卷后的回执可能没带原始 timedOut。只认派单机超时终止时的退出码和独立末行，不把普通的 128 算成超时。
const worthy = v => lessonAsked(v) && !VERIFY_ENV_RE.test(v.out) &&
  !(v.code === 128 && /(?:^|\n)（超时，已结束）\s*$/.test(v.out));
const head = (text, n) => text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
const paths = files => (files || []).map(f => typeof f === 'string' ? f : f?.path).filter(Boolean);
const base = name => path.posix.basename(name.replace(/\\/g, '/')).toLowerCase();

// 文件、反引号标识符是独立的门槛。不要把改动清单、命令前缀或修法混入症状的 Jaccard 分母或分子。
function clues(symptom, files) {
  const text = body(symptom).replaceAll('[已打码]', ' ');
  // 实改清单可含无后缀的文件。正文只认踩坑清单支持的文件线索，避免把域名、对象属性当成文件。
  const names = new Set([...paths(files).filter(f => !f.includes('[已打码]')).map(base), ...fileNames(text)]);
  const ids = new Set([...text.matchAll(/`([a-z_$][\w$]*(?:(?:\.|::)[a-z_$][\w$]*)*)`/gi)].map(m => m[1]));
  return { names, ids, words: toks(text) };
}
function jaccard(a, b) {
  const n = overlap(a, b);
  return n ? n / (a.size + b.size - n) : 0;
}
// 同一条月档记录会被窗口轮询多次。月档失效时，不再引用的记录连同词元一起回收。
const parsed = new WeakMap();
function rowClues(row) {
  if (!parsed.has(row)) parsed.set(row, clues(row.symptom, row.files));
  return parsed.get(row);
}
function rank(rows, { repo, q, files, category, limit, include }, mode) {
  repo = normRepo(repo);
  q = String(q || '').trim();
  const query = clues(q, files), search = mode === 'search', matches = [];
  for (const row of rows) {
    const same = row.repo === repo;
    if (!search && repo && !same || category && row.category !== category) continue;
    if (mode === 'prompt' && (row.source === 'lesson' || row.signalKind === 'mail')) continue;
    let score = 0;
    if (q || !search) {
      const target = rowClues(row);
      const file = overlap(query.names, target.names), id = overlap(query.ids, target.ids);
      const similarity = jaccard(query.words, target.words);
      if (mode === 'prompt' && (!(file || id) || similarity < 0.3)) continue;
      score = similarity + (file ? 1 : 0) + (id ? 0.5 : 0);
      if (search) {
        const text = [row.symptom, row.fix, ...row.files, row.commit].join(' ');
        score += jaccard(query.words, toks(text)) + Number(text.toLowerCase().includes(q.toLowerCase()));
      }
      if (!score) continue;
    }
    if (!include || include(row)) matches.push({ row, same, score });
  }
  matches.sort((a, b) => b.same - a.same || b.score - a.score || b.row.t - a.row.t);
  return matches.slice(0, limit).map(m => m.row);
}

module.exports = function rootCauses({ DIR, now = Date.now, redact = s => s, jobs = () => [] }) {
  const dir = path.join(DIR, 'rootcause');
  function clean(value, job) {
    // 样式检测只认私钥头。和报错摘要一样先去掉整个块，再过当单、节点令牌和样式打码。
    const text = String(value ?? '')
      .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, '[已打码]')
      // 旧教训或检查点可能只剩尾标记，无法确定正文起点，连同前缀一起遮掉。
      .replace(/^[\s\S]*-----END [^-\r\n]*PRIVATE KEY-----/i, '[已打码]');
    return redactStyle(redact(text, job));
  }
  const cache = new Map();
  const warn = () => console.error('根因库读写失败，请检查本机磁盘空间和目录权限');
  function oldestMonth() {
    const d = bj(now());
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1)).toISOString().slice(0, 7);
  }
  function months(clean = true) {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return [];
    if (!st.isDirectory()) throw Error('根因库目录无效');
    const oldest = oldestMonth();
    const files = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !MONTH.test(e.name)) continue;
      const file = path.join(dir, e.name);
      if (e.name.slice(0, 7) >= oldest) files.push(file);
      else if (clean) { fs.unlinkSync(file); cache.delete(file); }
    }
    return files;
  }
  function regular(file) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error('根因库文件无效');
    return st;
  }
  // 按月缓存解析过的行，坏行单独跳过。
  const unchanged = (old, st) => old && st && old.size === st.size && old.mtimeMs === st.mtimeMs && old.ino === st.ino;
  const remember = (file, st, rows) => cache.set(file, { rows, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
  function read(file) {
    const st = regular(file), old = cache.get(file);
    if (!st) return [];
    if (unchanged(old, st)) return old.rows;
    const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
    let text;
    try { text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (typeof r?.id === 'string' && time(r.t) && ['verify', 'signal', 'review', 'lesson'].includes(r.source) &&
            typeof r.repo === 'string' && typeof r.symptom === 'string' && typeof r.fix === 'string' &&
            (r.commit == null || typeof r.commit === 'string') && [r.firstAt, r.fixAt, r.goneAt].every(t => t == null || time(t)) &&
            Array.isArray(r.files) && r.files.every(f => typeof f === 'string')) rows.push(r);
      } catch { /* 半行 */ }
    }
    remember(file, st, rows);
    return rows;
  }
  const all = () => months().flatMap(read);
  function append(row) {
    if (!row.repo || !row.symptom || all().some(r => r.id === row.id || row.source === 'lesson' && r.repo === row.repo &&
        (r.symptom === row.symptom || r.source === 'verify' && row.job && r.job === row.job))) return;
    appendMonth(ymd(row.t).slice(0, 7), [row]);
  }
  function appendMonth(month, rows) {
    if (!fs.existsSync(dir)) platform.privateDir(dir);
    const file = path.join(dir, month + '.jsonl'), st = regular(file);
    let prefix = '';
    if (st?.size) {
      const fd = platform.openNoFollow(file, fs.constants.O_RDONLY), last = Buffer.alloc(1);
      try { fs.readSync(fd, last, 0, 1, st.size - 1); } finally { fs.closeSync(fd); }
      if (last[0] !== 10) prefix = '\n';
    }
    const line = prefix + rows.map(r => JSON.stringify(r)).join('\n') + '\n', fd = platform.privateAppendFd(file);
    try {
      fs.appendFileSync(fd, line);
      const old = cache.get(file), after = fs.fstatSync(fd);
      if (unchanged(old, st) && after.ino === st.ino && after.size === st.size + Buffer.byteLength(line)) {
        old.rows.push(...rows);
        remember(file, after, old.rows);
      } else cache.delete(file);
    } finally { fs.closeSync(fd); }
  }
  // 工程记忆按原月份写回，沿用月档的文件检查、凭证过滤和保留期。不借用本机的单号。
  function importRows(repo, rows) {
    const batches = new Map();
    for (const r of rows) {
      const month = ymd(r.t).slice(0, 7);
      if (month < oldestMonth() || month > ymd(now()).slice(0, 7)) throw Error('根因记录超出最近 12 个月');
      if (!batches.has(month)) batches.set(month, []);
      batches.get(month).push({ id: 'import:' + randomUUID(), t: r.t, repo: normRepo(repo), job: '', root: '',
        source: r.source, category: r.category, symptom: head(clean(r.symptom), 600), fix: head(clean(r.fix), 300),
        files: r.files.map(f => clean(f)), ...(r.commit && { commit: clean(r.commit) }),
        ...(r.signalKind && { signalKind: clean(r.signalKind) }),
        ...Object.fromEntries(['firstAt', 'fixAt', 'goneAt'].filter(k => time(r[k])).map(k => [k, r[k]])) });
    }
    for (const [month, batch] of batches) appendMonth(month, batch);
  }
  // 迟到的提交号和云端回执改原来那一行，不能把旧记录搬到新月份、延长保留期。
  function update(job, fields, source) {
    for (const file of months()) {
      const rows = read(file);
      const match = r => r.job === job && (!source || r.source === source) && r.source !== 'lesson';
      if (!rows.some(match)) continue;
      const text = rows.map(r => JSON.stringify(match(r) ? { ...r, ...fields } : r)).join('\n') + '\n';
      if (!writeText(file, text)) throw Error('根因库补记失败');
      cache.delete(file);
    }
  }
  function failure(j, v = j.verifyResult) {
    if (!j.verify || j.exam || j.triage === 'env' || j.budgetStop || !worthy(v)) return '';
    return verifyText(clean(j.verify, j), clean(v.out, j));
  }
  // 关账本时 ledgerBase 可能只有上一单。沿内部父链找，已被淘汰的上游以现存累计为准。
  function chainRoot(j) {
    const seen = new Set();
    while (j.ledgerParent && !seen.has(j.id)) {
      seen.add(j.id);
      const parent = jobs().find(p => p.id === j.ledgerParent);
      if (!parent) break;
      j = parent;
    }
    return clean(j.ledgerTotal?.root || j.ledgerBase?.root || j.id, j);
  }
  // 所有入口先对完整的字符串打码，再截取教训、回复末尾和文件名。只写明列的字段。
  function record(j, fixed, source, symptom, signal, fixAt) {
    if (j.status !== 'applied' || j.mode !== 'write' || j.exam || j.reverted || j.triage === 'env' ||
        j.budgetStop || envFail(j.verifyResult) || j.redResults?.some(envFail)) return;
    if (source === 'verify' && (!symptom || passed(j) !== true || fixed.verifyResult?.code !== 0)) return;
    const rounds = (fixed.rounds || []).filter(r => !fixed.usedRound || r.n <= fixed.usedRound);
    // 最后一次失败后的第一轮通过才是修好轮；之后还可能为审查或红线改过别处。
    const failed = rounds.findLast(r => r.verify?.code);
    const round = source === 'verify'
      ? rounds.find(r => !r.dropped && r.n > (failed?.n || 0) && r.verify?.code === 0)
      : rounds.findLast(r => !r.dropped && (fixed.usedRound ? r.n === fixed.usedRound : r.final));
    const answer = clean(round?.answer || fixed.answer, fixed).trim();
    const job = clean(j.id, j), repo = clean(repoKey(j), j);
    const files = paths(round?.deltaFiles || round?.files || fixed.files).map(f => clean(f, fixed));
    append({ id: source + ':' + job, t: now(), repo, job, root: chainRoot(j),
      source, symptom: head(clean(symptom, fixed), 600), category: parseRootCause(answer),
      fix: lessonLine(answer) || answer.slice(-300).replace(/^[\uDC00-\uDFFF]/, ''), files: [...new Set(files)].slice(0, 20),
      ...(j.commit && { commit: clean(j.commit, j) }),
      ...(signal && { signalKind: clean(signal.kind, j), ...(time(signal.firstAt) && { firstAt: signal.firstAt }), fixAt: time(fixAt) ? fixAt : now() }) });
  }
  function archive(repo, x) {
    const src = x.fixJob || (x.kind === 'lead' ? '' : x.src);
    const j = src && jobs().find(y => y.id === src);
    repo = clean(normRepo(repo), j);
    const id = 'lesson:' + clean(x.id, j), job = clean(src, j);
    const symptom = head(clean(x.key || x.text, j), 600);
    // 2c 在等批准时就有了教训，未合入的修复不能借淘汰进入根因库。
    if (x.fixJob && (j?.status !== 'applied' || passed(j) !== true || j.usedRound || j.triage === 'env')) return;
    append({ id, t: now(), repo, job, root: j ? chainRoot(j) : job,
      source: 'lesson', symptom, category: 'unknown', fix: head(clean(x.ev?.at(-1)?.said || x.text, j), 300),
      files: paths(x.files).slice(0, 20).map(f => clean(f, j)) });
  }
  function prompt(opts) {
    if (!opts.repo || !opts.q) return '';
    const hits = rank(all(), { ...opts, limit: 2 }, 'prompt');
    if (!hits.length) return '';
    const clip = (s, n) => head(s.replace(/\s+/g, ' ').trim(), n);
    const lines = hits.map(r => {
      opts.used?.(r);
      return '- ' + clip(r.symptom, 110) + ' → ' + clip(r.fix, 170);
    });
    return '\n\n## 以前类似的问题，仅供参考\n' + lines.join('\n');
  }
  // 附加信息写不上不影响合并、看板回执或派单。转存失败要把教训留给下次重试。
  function safe(fn, fallback) {
    try { return fn(); } catch { warn(); return fallback; }
  }
  const maintain = () => safe(months);
  maintain();
  return {
    maintain, worthy, memoryRows: () => months(false).flatMap(read), importRows, oldestMonth, failure: (j, v) => safe(() => failure(j, v), ''),
    verify: (j, fixed, symptom) => safe(() => record(j, fixed, 'verify', symptom)),
    signal: (j, s, fixAt) => safe(() => record(j, j, 'signal', s.summary, s, fixAt)),
    gone: (job, at) => time(at) && safe(() => update(clean(job), { goneAt: at }, 'signal')),
    commit: j => j.commit && safe(() => update(clean(j.id, j), { commit: clean(j.commit, j) })),
    archive: (repo, x) => safe(() => { archive(repo, x); return true; }, false),
    search: opts => rank(all(), { ...opts, limit: Math.min(100, Math.max(1, Math.floor(Number(opts.limit) || 20))) }, 'search'),
    similar: opts => safe(() => rank(all(), { ...opts, limit: 3 }, 'similar'), []),
    prompt: opts => safe(() => prompt(opts), ''),
  };
};

// 只在派单机的通用文件接口拦截，包含目录本身和替换月档时的临时文件。
module.exports.checkRootCauseFile = (conf, file) => {
  if (platform.inside(file, path.join(conf, 'flow', 'rootcause')))
    throw Object.assign(Error('根因库请在窗口查询'), { status: 403 });
};
