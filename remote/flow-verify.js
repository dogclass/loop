'use strict';
// 验收命令：自动发现 + 「跑不起来」识别
//
// suggest(dir)：从目录往上找到仓库根，按项目自己写的东西推荐验收命令（最多 4 条，排前面的更可信）：
//   1. CLAUDE.md / AGENTS.md 里反引号括起来的测试 / 检查命令（项目自己说的最准）
//   2. package.json 的 test / typecheck / lint（npm 默认那句「no test specified」不算），没有 test 才推荐 build
//   3. Makefile 的 test / check、Cargo.toml、go.mod、pytest、test/ 目录下的 *.test.js
// 推荐只是推荐：页面上点一下才填进验收框并记住（存进 config.verify），主控派单时只在回复里提示，不自动套用。
//
// envFail(result)：验收命令本身跑不起来（命令不存在、缺依赖、权限）是环境问题，不是代码问题 ——
// 打回给执行者让它「修」只会白花额度（它多半会去改验收脚本或装依赖），所以直接停下交给你，写明原因。
const fs = require('fs');
const path = require('path');
const platform = require('./platform/index.js');

const READ_MAX = 4 * 1024 * 1024;
function read(f, max = READ_MAX, opts = {}) {
  const fsys = opts.fs || fs;
  let fd;
  try {
    const lst = fsys.lstatSync(f, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > BigInt(max)) return '';
    fd = opts.fs ? fsys.openSync(f, 'r') : platform.openNoFollow(f, fs.constants.O_RDONLY);
    const fst = fsys.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.size > BigInt(max)) return '';
    if (lst.ino !== 0n && (fst.dev !== lst.dev || fst.ino !== lst.ino)) return '';
    const cap = Math.min(Number(fst.size) + 1, max + 1);
    const buf = Buffer.allocUnsafe(cap);
    let total = 0;
    while (total < buf.length) {
      const n = fsys.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > max) return '';
    return buf.subarray(0, total).toString('utf8');
  } catch { return ''; } finally {
    if (fd !== undefined) try { fsys.closeSync(fd); } catch { /* 关闭已打开的文件描述符失败可忽略 */ }
  }
}
const exists = (f) => { try { return fs.existsSync(f); } catch { return false; } };

// 从 dir 往上到仓库根（有 .git 的那层），最多 6 层；没有 .git 就只看 dir
function dirsUp(dir) {
  const out = [];
  let d = path.resolve(dir);
  for (let i = 0; i < 6; i++) {
    out.push(d);
    if (exists(path.join(d, '.git'))) return out;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return [path.resolve(dir)];
}

const CMD_RE = /^(npm|pnpm|yarn|npx|node|cargo|go|pytest|python3?|make|bash|sh|deno|bun|\.\/)\b/;
const CHECK_RE = /\b(test|tests|check|lint|typecheck|tsc|verify|vet|clippy|spec)\b|自检|校验|测试/;
function fromDocs(d) {
  const out = [];
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const t = read(path.join(d, name)); if (!t) continue;
    for (const line of t.split('\n')) {
      for (const m of line.matchAll(/`([^`\n]{3,120})`/g)) {
        const cmd = m[1].trim();
        // 只看紧跟这条命令的说明（到下一条命令或句读为止）：同一行「`node server.js` 启动；`npm test` 自检」里，自检只属于 npm test
        const after = line.slice(m.index + m[0].length).split(/`|[；;。]/)[0];
        if (!CMD_RE.test(cmd) || !CHECK_RE.test(cmd + ' ' + after)) continue;
        if (/\b(install|publish|deploy|push|build:|release|rm |sudo)\b/.test(cmd)) continue; // 有副作用的不当验收
        const note = after.replace(/^[\s>*#-]+/, '').replace(/[：:；;，,。\s]+$/, '').trim().slice(0, 40);
        out.push({ cmd, why: `${name} 里写着` + (note ? `：${note}` : '') });
      }
    }
  }
  return out;
}
function fromPackage(d) {
  const t = read(path.join(d, 'package.json')); if (!t) return [];
  let p; try { p = JSON.parse(t); } catch { return []; }
  const s = (p && p.scripts) || {};
  const pm = exists(path.join(d, 'pnpm-lock.yaml')) ? 'pnpm' : exists(path.join(d, 'yarn.lock')) ? 'yarn' : 'npm';
  const runS = (k) => (k === 'test' ? `${pm} test` : `${pm} run ${k}`);
  const out = [];
  const real = (k) => s[k] && !/no test specified/i.test(s[k]);
  if (real('test')) out.push({ cmd: runS('test'), why: `package.json 的 test：${String(s.test).slice(0, 50)}` });
  for (const k of ['typecheck', 'type-check', 'lint', 'check']) if (real(k)) out.push({ cmd: runS(k), why: `package.json 的 ${k}` });
  if (!real('test') && real('build')) out.push({ cmd: runS('build'), why: 'package.json 没有 test，至少能编译过' });
  return out;
}
function fromOthers(d) {
  const out = [];
  const mk = read(path.join(d, 'Makefile'));
  for (const k of ['test', 'check']) if (new RegExp(`^${k}\\s*:`, 'm').test(mk)) out.push({ cmd: `make ${k}`, why: `Makefile 的 ${k}` });
  if (exists(path.join(d, 'Cargo.toml'))) out.push({ cmd: 'cargo test', why: 'Rust 项目（Cargo.toml）' });
  if (exists(path.join(d, 'go.mod'))) out.push({ cmd: 'go test ./...', why: 'Go 项目（go.mod）' });
  if (exists(path.join(d, 'pytest.ini')) || /\[tool\.pytest/.test(read(path.join(d, 'pyproject.toml')))) out.push({ cmd: 'pytest -q', why: 'Python 项目配了 pytest' });
  // node:test：test/*.test.js 或 */test/*.test.js（不引依赖的项目常这么放）
  for (const sub of ['test', ...listDirs(d).map((x) => path.join(x, 'test'))]) {
    let names = []; try { names = fs.readdirSync(path.join(d, sub)); } catch { continue; }
    if (names.some((n) => n.endsWith('.test.js'))) { out.push({ cmd: `node --test ${sub.split(path.sep).join('/')}/*.test.js`, why: `${sub.split(path.sep).join('/')}/ 下有 *.test.js` }); break; }
  }
  return out;
}
function listDirs(d) {
  try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !/^(\.|node_modules$|dist$|build$|target$|vendor$)/.test(e.name)).map((e) => e.name).slice(0, 40); } catch { return []; }
}

function suggest(dir) {
  const ups = dirsUp(dir), seen = new Set(), out = [];
  const add = (list, d) => {
    for (const x of list) {
      // 推荐命令出自上层目录时，先 cd 过去（npm 会自己往上找 package.json，其余工具不一定）
      const rel = path.relative(path.resolve(dir), d).split(path.sep).join('/');
      const cmd = rel && !/^(npm|pnpm|yarn) /.test(x.cmd) ? `cd ${rel} && ${x.cmd}` : x.cmd;
      if (seen.has(cmd)) continue;
      seen.add(cmd); out.push({ cmd, why: x.why + (rel ? `（在 ${rel}）` : '') });
    }
  };
  for (const d of ups) add(fromDocs(d), d);
  for (const d of ups) add(fromPackage(d), d);
  for (const d of ups) add(fromOthers(d), d);
  return out.slice(0, 4);
}

// N1 ④ 能自动拿来当检查的常见测试入口（只认这些，不跑项目文档里写的任意命令）
const COMMON = /^(?:cd [\w./-]+ && )?(?:(?:npm|pnpm|yarn) (?:test|run (?:typecheck|type-check|lint|check))|cargo test|go test \.\/\.\.\.|pytest -q|make (?:test|check)|node --test [\w./*-]+)$/;
const commonEntry = cmd => typeof cmd === 'string' && COMMON.test(cmd.trim());

function hintText(j) {
  if (j.verify?.trim() || (!j.noVerify && !j.verifyHint?.length)) return '';
  if (j.recipe) return ''; // 视频模板单不跑验收，新手也看不懂这句（N2 ⑦ 走查）
  const cmds = (j.verifyHint || []).map(x => x.cmd + '（' + x.why + '）');
  return '这个目录没设验收命令（改完不会自动检查）' + (cmds.length ? '；推荐：' + cmds.join('；') : '') +
    '。派单时带 verify 参数，或在控制台保存目录验收命令';
}

// 验收结果 → 是不是「命令本身跑不起来」；是的话返回一句原因，否则 ''
const ENV_RES = [
  [/command not found|not recognized as an internal or external command|No such file or directory.*\b(npm|node|npx|pnpm|yarn|python3?|pytest|cargo|go|make)\b/i, '命令不存在'],
  [/Cannot find module '(?![./])[^']+'|ERR_MODULE_NOT_FOUND.*(?:package|node_modules)|ModuleNotFoundError: No module named|could not determine executable to run/i, '缺依赖（没装或副本里没带上）'],
  [/npm ERR! Missing script|ERR_PNPM_NO_SCRIPT|error Command "[^"]+" not found|No rule to make target/i, '验收命令写的脚本不存在'],
  [/EACCES|Permission denied/i, '没有权限'],
];
function envFail(res) {
  if (!res || res.locked || res.code === 0) return '';
  if (res.code === 127) return '命令不存在（退出码 127）';
  const out = String(res.out || '');
  for (const [re, why] of ENV_RES) if (re.test(out)) return why;
  return '';
}

// 锁使用仓库根相对路径，与 Git 差异清单对齐（即使从子目录派单）。
function lockPaths(value = []) {
  if (!Array.isArray(value) || value.length > 20) throw Error('锁定的验收路径须为数组，最多 20 个');
  const paths = value.map(p => {
    if (typeof p !== 'string' || !p.trim() || p.includes('..') || /[\\\0]|^\/|^[A-Za-z]:/.test(p))
      throw Error('锁定的验收文件须用仓库相对路径，不能含 ..');
    return path.posix.normalize(p).replace(/\/$/, '');
  });
  return [...new Set(paths)];
}
async function missingLock(lock, exists) {
  for (const p of lock) if (!await exists('HEAD:' + (p === '.' ? '' : p))) return p;
  return '';
}
const LOCK_TEST_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^/]+$/i;
const PKG_JSON_RE = /(?:^|\/)package\.json$/i;
function testScriptChanged(basePkg, curPkg) {
  let b, c;
  try { b = JSON.parse(String(basePkg || '')); } catch { b = null; }
  try { c = JSON.parse(String(curPkg || '')); } catch { return Boolean(b?.scripts?.test !== undefined); }
  return (b?.scripts?.test ?? null) !== (c?.scripts?.test ?? null);
}
function patchChangesTestScript(patchText, filePath) {
  const lines = String(patchText || '').split(/\r?\n/);
  let inPkg = !filePath;
  for (const l of lines) {
    if (l.startsWith('diff --git ')) {
      inPkg = filePath ? l.includes(' b/' + filePath) || l.endsWith(' ' + filePath) : PKG_JSON_RE.test(l);
      continue;
    }
    if (!inPkg) continue;
    if ((l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))) {
      if (/"test"\s*:/.test(l)) return true;
    }
  }
  return false;
}
function lockedFiles(lock, files, opts = {}) {
  if (!lock?.length) return [];
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  // 测试目录 / *.spec.* 只锁改动和删除：新加的测试文件影响不到锁定的那几条（它们单独跑），执行者照常可以补测试。
  // package.json 只在能比出 scripts.test 变了时才锁；拿不到前后内容时交给 verifyRound 按 git 基线再核一次。
  return [...new Set(files.flatMap((f) => [f.from, f.path].filter((raw) => {
    const p = norm(raw);
    if (!p) return false;
    if (lock.some((l) => l === '.' || p === l || p.startsWith(l + '/'))) return true;
    if (LOCK_TEST_RE.test(p)) return f.st !== 'A' && f.st !== 'C';
    if (PKG_JSON_RE.test(p)) {
      if (typeof opts.testScriptChanged === 'boolean') return opts.testScriptChanged;
      if (typeof opts.readBase === 'function' && typeof opts.readCurrent === 'function') {
        return testScriptChanged(opts.readBase(p), opts.readCurrent(p));
      }
      if (typeof opts.patch === 'string') return patchChangesTestScript(opts.patch, p);
      return false;
    }
    return false;
  })))];
}
function lockResult(lock, files, base, opts = {}) {
  const hits = lockedFiles(lock, files, opts);
  if (hits.length) return { ...baseFields(base), locked: true, code: 1, at: Date.now(),
    out: '不许改验收文件 ' + hits.join('、').slice(0, 5900) + '，改回原样，改代码让它通过' };
}

// 验收前只列出基线差异和新文件；依赖和节点素材此时还要供命令使用。
async function changed(git, base, exclude) {
  const names = String(await git('diff', '--no-ext-diff', '--no-textconv', '-M', '--name-status', '-z', base, '--', '.', ...exclude)).split('\0');
  const files = [];
  for (let i = 0; names[i];) {
    const st = names[i++][0], from = ['R','C'].includes(st) ? names[i++] : '';
    files.push({ st, from, path: names[i++] });
  }
  const added = String(await git('ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...exclude)).split('\0');
  return files.concat(added.filter(Boolean).map(path => ({ st: 'A', path })));
}
async function runRed(results, run, allowed) {
  for (const row of results) {
    if (allowed && !allowed.includes(row.cmd)) { row.out = '红线验收命令不在允许清单：' + row.cmd; continue; }
    let result;
    try { result = await run(row.cmd); }
    catch (e) { row.out = e.message.slice(-3000); throw e; }
    const skipped = tapList(result).skipped.length;
    if (skipped) row.sandboxSkipped = skipped;
    row.code = result.code;
    row.out = result.out.slice(-3000);
    const why = envFail(result);
    if (why || result.timeout) {
      if (result.timeout || !envFail(row)) row.code = null;
      throw Object.assign(Error('红线验收命令 ' + row.cmd + ' 跑不起来：' + (why || '超时')), { redEnv: true });
    }
  }
}
// 非 Codex 执行者的沙箱关了嵌套用户空间（安全台账 #50），要开沙箱的测试在它那里跑不起来；验收沙箱能跑。
const ENV_NOTE = '\n验收环境能跑全部测试（包括要开嵌套沙箱的）。你这边跑不了某条测试不代表它是环境问题：按上面的报错原文找原因去修，不要为了过验收去改原有测试，也不要停下来要授权。';
// 验收教训（排期 2c）：主验收是代码挂了（不是环境、超时）才请执行者修好后留一句教训，交给轻量模型核对改写后进踩坑清单。
const LESSON_ASK = '修好后，在回复末尾单独写一行「教训：根因是……；以后……」（一句话：坏在哪、以后怎么避免，只写这次真改过的地方）。';
const ROOT_CAUSES = ['env', 'logic', 'spec', 'test', 'dep', 'config', 'perf', 'security', 'ui', 'other', 'unknown'];
const ROOT_CAUSE_ASK = '再单独写一行「根因类别：<英文词>」，只选一个：' + ROOT_CAUSES.join('、') + '。';
const lessonAsk = collect => LESSON_ASK + (collect ? '\n' + ROOT_CAUSE_ASK : '');
const lessonAsked = main => Boolean(main?.code) && !main.locked && !main.timeout && !main.timedOut && !envFail(main);
// 从执行者回复里取最后一行「教训：……」；没写回空串
function lessonLine(answer) {
  const m = [...String(answer || '').matchAll(/^[ \t>*_-]*(?:\*\*)?教训(?:\*\*)?[：:][ \t]*(.+?)[ \t]*\r?$/gm)];
  return m.length ? m.at(-1)[1].replace(/\*\*$/, '').trim().slice(0, 300) : '';
}
function retryPrompt(cmd, main, redResults = [], collect = false) {
  if (main?.locked) return main.out;
  const { fixPrompt } = require('./node-proto.js');
  const reasons = [];
  if (main?.code) {
    if (main.base?.code && !main.fallback) reasons.push(main.out + '\n请修好这些验收问题。' + ENV_NOTE);
    else reasons.push(fixPrompt(cmd, main.code, main.fallback && !main.out.startsWith(FAIL_HEAD) ? '输出认不出失败名单，只能按退出码判' : keepHead(main.out)));
  }
  for (const row of redResults) {
    if (row.code != null && row.code !== 0)
      reasons.push('红线验收「' + row.rule + '」：' + fixPrompt(row.cmd, row.code, row.out));
  }
  if (reasons.length && lessonAsked(main)) reasons.push(lessonAsk(collect));
  return reasons.join('\n\n');
}
function attachRed(j, { redlines, redVerify, added }, log) {
  j.redlines = redlines;
  j.redVerify = redVerify;
  for (const rule of added) log('补挂红线验收：规则 ' + rule.title);
}

function passed(j) {
  const main = j.verifyResult ? j.verifyResult.code === 0 : null;
  if (!j.redVerify?.length || j.mode === 'read') return main;
  if (main === false || j.redResults?.some(r => r.code != null && r.code !== 0)) return false;
  if (j.verify && main === null || j.redVerify.some(cmd => j.redResults?.find(r => r.cmd === cmd)?.code == null)) return null;
  return true;
}

// 从完整的 TAP 清单取名。只要少了一段，就退回按退出码判，不能把缺失当成通过。
// 报错原文压成一段，返工提示里用：前 2 行，加上第一条像「Error: …」的关键行（常埋在日志和栈后面），最多 300 字。
const KEY_ERR = /\b\w*Error\b:|Cannot find module/;
function errText(lines) {
  const all = lines.map(l => l.trim()).filter(Boolean);
  const head = all.slice(0, 2), key = all.find(l => KEY_ERR.test(l));
  if (key && !head.includes(key)) head.push(key); else if (all[2]) head.push(all[2]);
  const s = head.join(' / ');
  return s.length > 300 ? s.slice(0, 299) + '…' : s;
}
// 「1 subtest failed」「test failed」只说挂了、不说为什么，不当原因。
const GENERIC_ERR = /^(\d+ subtests? failed|test failed)$/;
function yamlValue(v) {
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replaceAll("''", "'");
  if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
  return v;
}
function tapList(result) {
  const groups = new Map(), skipped = [];
  const prefix = result.root && result.root.replaceAll('\\', '/') + '/';
  let diagnostic, valid = !result.truncated && !result.timedOut;
  // 失败的报错原文：结果行后面的 YAML 里的 error；加载就失败的测试文件，原文在结果行前面的 # 注释里。
  let lastFail, comments = [], block;
  const setErr = text => {
    if (!lastFail || !text || GENERIC_ERR.test(text)) return;
    lastFail.group.details.set(lastFail.name, text);
  };
  let reportedTests = null;
  for (const line of result.out.split(/\r?\n/)) {
    const tm = /^(?:#|ℹ)\s*tests\s+(\d+)\s*$/.exec(line.trim());
    if (tm) reportedTests = Number(tm[1]);
    if (diagnostic !== undefined) {
      if (line === diagnostic + '...') { if (block) setErr(errText(block.lines)); block = diagnostic = undefined; continue; }
      if (block) {
        if (line.length - line.trimStart().length > block.indent || !line.trim()) { block.lines.push(line); continue; }
        setErr(errText(block.lines)); block = undefined;
      }
      const field = /^( +)error: ?(.*)$/.exec(line);
      if (field && field[1] === diagnostic) {
        if (/^[|>][-+]?$/.test(field[2])) block = { indent: field[1].length, lines: [] };
        else setErr(errText([yamlValue(field[2])]));
      }
      continue;
    }
    const yaml = /^( +)---$/.exec(line);
    if (yaml) { diagnostic = yaml[1]; continue; }
    if (/^\s*#/.test(line) && !/^\s*# Subtest:/.test(line)) { comments.push(line.replace(/^\s*# ?/, '')); if (comments.length > 40) comments.shift(); continue; }
    const specSkip = /^\s*﹣ (.+?) \(.*?ms\) # .*开不了嵌套沙箱/.exec(line);
    if (specSkip) skipped.push(specSkip[1]);
    if (/^\s*Bail out!/i.test(line)) valid = false;
    const row = /^( *)(not ok|ok) (\d+) - (.+)$/.exec(line);
    const plan = /^( *)1\.\.(\d+)(?:\s|$)/.exec(line);
    if (!row && !plan) continue;
    const indent = (row || plan)[1].length;
    let group = groups.get(indent);
    if (!group) groups.set(indent, group = { count: 0, fails: [], skips: [], details: new Map() });
    if (plan) {
      if (group.plan !== undefined) valid = false;
      group.plan = Number(plan[2]);
      continue;
    }
    // 只数条数、不核序号：Node 18 把加载就失败的测试文件按它自己的序号插在中间（78 → 10 → 80），
    // 序号对不上不代表丢了行；丢没丢靠最后条数和 1..N 对得上。
    group.count++;
    let name = row[4].replace(/\s+# (SKIP|TODO)\b.*$/i, '');
    if (prefix && name.replaceAll('\\', '/').startsWith(prefix)) name = name.replaceAll('\\', '/').slice(prefix.length);
    // TAP 先报子用例，再报父用例；父名从结果行取，不依赖可选的 # Subtest 注释。
    for (const [depth, child] of groups) if (depth > indent) {
      if (child.count !== child.plan) valid = false;
      for (const n of child.fails) group.fails.push(name + ' > ' + n);
      for (const [n, text] of child.details) group.details.set(name + ' > ' + n, text);
      for (const n of child.skips) group.skips.push(name + ' > ' + n);
      groups.delete(depth);
    }
    lastFail = undefined;
    if (row[2] === 'not ok' && !/ # (TODO|SKIP)\b/i.test(row[4])) {
      group.fails.push(name);
      lastFail = { group, name };
      setErr(comments.find(c => /^\w*Error\b.*?:/.test(c)));
    }
    comments = [];
    if (/ # SKIP\b.*开不了嵌套沙箱/i.test(row[4])) {
      group.skips.push(name);
      skipped.push(name);
    }
  }
  const top = groups.get(0);
  const complete = valid && diagnostic === undefined && groups.size === 1 && top?.count && top.count === top.plan;
  const parsed = Boolean(complete && (result.code === 0 || top.fails.length));
  const tests = Number.isInteger(reportedTests) ? reportedTests : (complete ? top.count : null);
  return { fails: parsed ? top.fails : [], parsed, skipped: complete ? top.skips : skipped, details: parsed ? top.details : new Map(), tests };
}
function baseResult(r) {
  const { parsed, fails, tests } = tapList(r);
  return { code: r.code, fails, parsed, at: r.at, ...(Number.isInteger(tests) && { tests }) };
}
const AUTO_BASE_MS = 3 * 60e3;
const BASE_SKIPPED = '起点验收超时，已跳过，以轮末验收为准';
// 取消等待中的单不能中止别人的验收，也不必等它跑完才收掉自己的副本。
async function waitBase(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) throw Error('已取消');
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(Error('已取消'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([promise, stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}
function baseCache(now = Date.now) {
  const entries = new Map(), pending = new Map();
  return async function get(parts, run, opts = {}) {
    const [repo, commit, cmd, lock] = parts;
    const { spec, signal, validate, onStart, onSkip } = opts;
    const auto = spec?.verifySource === 'auto';
    const timeout = auto ? Math.min(AUTO_BASE_MS, spec.timeouts.verifyMs) : spec?.timeouts.verifyMs;
    const key = JSON.stringify([repo, commit, cmd, [...(lock || [])].sort()]);
    // 完整的结果可以共用，进行中的验收要按时限隔开，自动检查不能排在十分钟的手写命令后面。
    const running = JSON.stringify([key, timeout]);
    for (const [k, v] of entries) if (now() - v.at >= 6 * 3600e3) entries.delete(k);
    if (signal?.aborted) throw Error('已取消');
    if (entries.has(key)) return entries.get(key);
    const shared = pending.get(running);
    const current = shared || { listeners: new Set() };
    try {
      // 只在命令真正启动后计时。共用同一份检查的单也能看到进度，命中历史缓存则不显示。
      if (onStart) {
        if (current.startedAt != null) onStart(current.startedAt);
        else current.listeners.add(onStart);
      }
      if (shared) return await waitBase(shared.result, signal);
      const started = () => {
        current.startedAt = now();
        for (const notify of current.listeners) notify(current.startedAt);
        current.listeners.clear();
      };
      current.result = Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return run(timeout, started);
      }).then(r => {
        signal?.throwIfAborted();
        if (r.timedOut) throw Error('起点验收超时');
        const value = baseResult({ ...r, at: now() });
        validate?.(value);
        entries.set(key, value);
        return value;
      }).catch(e => {
        // throwIfAborted 也可能直接抛出取消原因（字符串）。共享的调用方据此接手。
        if (signal?.aborted) throw Error('已取消');
        throw e;
      }).finally(() => pending.delete(running));
      pending.set(running, current);
      return await current.result;
    } catch (e) {
      if (signal?.aborted) throw Error('已取消');
      if (shared && e?.message === '已取消') return get(parts, run, opts);
      if (!auto || e?.message !== '起点验收超时') throw e;
      onSkip?.(BASE_SKIPPED);
      return undefined;
    } finally { current.listeners.delete(onStart); }
  };
}

// 从仓库根直接传参数。空格、引号和 Windows 命令行里的特殊字符都只是文件名。
function lockArgs(lock = []) {
  const paths = lock.filter(p => /\.(?:test|spec)\.(?:js|cjs|mjs)$/.test(p));
  return paths.length ? ['--test', '--', ...paths.map(p => './' + p)] : [];
}
function baseFields(base) {
  return base ? { base: { code: base.code, n: base.fails.length }, newFails: [] } : {};
}
function newFailures(before, after) {
  // 不同文件也可能起了相同的用例名，不能用一条旧失败抵掉两条。
  const remaining = new Map();
  for (const name of before) remaining.set(name, (remaining.get(name) || 0) + 1);
  return after.filter(name => {
    const n = remaining.get(name);
    if (!n) return true;
    remaining.set(name, n - 1);
    return false;
  }).slice(0, 25);
}
// 没有起点名单可比（起点没跑、超时或认不出）时，失败名单放在最前面：只给输出末尾的话，
// 全量测试里挂的那几条常被截掉，返工的人不知道该修哪条（第 5 批 A 单第 1 轮）。
const FAIL_HEAD = '这次挂的用例（共 ', TAIL_MARK = '\n\n输出末尾：\n';
function failFirst(r, current) {
  const tail = r.out.slice(-6000);
  if (!r.code || !current.parsed || !current.fails.length) return tail;
  const head = [FAIL_HEAD + current.fails.length + ' 条）：', ...current.fails.slice(0, 25).map(name =>
    '- ' + (name.length > 160 ? name.slice(0, 159) + '…' : name)
    + (current.details.has(name) ? '\n  报错：' + current.details.get(name) : ''))].join('\n').slice(0, 3000);
  return head + TAIL_MARK + tail.slice(-(6000 - head.length - TAIL_MARK.length));
}
// fixPrompt 只取最后 3000 字：带失败名单的输出先压到 3000 字以内，名单保住、末尾少给一些。
function keepHead(out, max = 3000) {
  const i = out.startsWith(FAIL_HEAD) ? out.indexOf(TAIL_MARK) : -1;
  if (i < 0 || out.length <= max) return out;
  const head = out.slice(0, Math.min(i, 1800));
  return head + TAIL_MARK + out.slice(i + TAIL_MARK.length).slice(-(max - head.length - TAIL_MARK.length));
}
async function judgeRound(base, r, lock, runLocked, opts = {}) {
  if (opts?.files?.length) {
    if (lock?.length) {
      const hit = lockResult(lock, opts.files, base, opts);
      if (hit) return hit;
    } else {
      const pkgPaths = [...new Set(opts.files.flatMap((f) => [f.from, f.path]).filter(Boolean).map((p) => String(p).replace(/\\/g, '/')).filter((p) => PKG_JSON_RE.test(p)))];
      for (const pkgPath of pkgPaths) {
        const pkgChanged = typeof opts.testScriptChanged === 'boolean' ? opts.testScriptChanged
          : (typeof opts.readBase === 'function' && typeof opts.readCurrent === 'function'
            ? testScriptChanged(opts.readBase(pkgPath), opts.readCurrent(pkgPath))
            : (typeof opts.patch === 'string' ? patchChangesTestScript(opts.patch, pkgPath) : false));
        if (pkgChanged) return { ...baseFields(base), locked: true, code: 1, at: r.at || Date.now(), out: `不许改 ${pkgPath} 的 scripts.test，请改回原样` };
      }
    }
  }
  const current = tapList(r);
  const res = { code: r.code, out: r.out.slice(-6000), at: r.at,
    ...baseFields(base),
    ...(current.skipped.length && { sandboxSkipped: current.skipped.length }) };
  // 用例数比起点少：不判验收失败，只记下来进合并风险表（examRisks），单子停在等批准、窗口核对后才能批
  const testsDropped = Number.isInteger(base?.tests) && base.tests > 0 && Number.isInteger(current.tests) && current.tests < base.tests;
  if (testsDropped) res.testsDrop = { base: base.tests, current: current.tests };
  if (!base || !base.code) return { ...res, out: failFirst(r, current) };
  if (!base.parsed || !current.parsed) return { ...res, out: failFirst(r, current), fallback: true };
  res.newFails = newFailures(base.fails, current.fails);
  // 起点就挂、这次还挂着的条数。验收先行的锁定测试起点必挂，做完就过了，不该算进风险。
  if (!res.newFails.length) res.stillFail = current.fails.length;
  // 每条新挂的带上报错原文前几行：执行者自己的沙箱可能跑不了这条测试，只看名字会猜成环境问题。
  const messages = res.newFails.map(name => '新挂的：' + (name.length > 160 ? name.slice(0, 159) + '…' : name)
    + (current.details.has(name) ? '\n  报错：' + current.details.get(name) : ''));
  res.code = messages.length ? r.code || 1 : 0;
  const args = lockArgs(lock);
  if (args.length) {
    const locked = await runLocked(args);
    const list = tapList(locked);
    const skipped = new Set([...current.skipped, ...list.skipped]);
    if (skipped.size) res.sandboxSkipped = skipped.size;
    if (locked.code) {
      res.code = locked.code;
      messages.push('锁定测试没过：' + (list.parsed && list.fails.length ? list.fails.join('、') : '退出码 ' + locked.code + '，没认出具体用例'));
    }
  }
  res.out = messages.join('\n').slice(0, 6000);
  return res;
}
function verifyLog(r) {
  if (r.base?.code && !r.code && !r.fallback) return '验收通过（起点本来就挂的 ' + r.base.n + ' 条不算，这次没新挂）';
  const prefix = r.fallback ? '起点验收就没过、输出认不出失败名单，只能按退出码判。' : '';
  return prefix + (r.code ? '验收没通过（退出码 ' + r.code + '）' + (r.base?.code && !r.fallback ? '\n' + r.out : '') : '验收通过');
}
const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
function examRisks(result, files, redResults = []) {
  const risks = [];
  if (result?.base?.code && result.stillFail && result.code === 0 && !result.fallback)
    risks.push('起点验收就有 ' + result.stillFail + ' 条测试挂、这次还挂着（这单没修也没加重），合入前看一眼');
  const changed = files.filter(f => !['A','C'].includes(f.st)).map(f => f.from || f.path).filter(p => TEST_FILE_RE.test(p));
  if (changed.length) risks.push('改了原有测试：' + changed.slice(0, 8).join('、'));
  const drop = result?.testsDrop;
  if (drop && Number.isInteger(drop.base) && Number.isInteger(drop.current) && drop.current < drop.base) {
    const gone = files.filter(f => f.st === 'D' || f.st === 'R' && !TEST_FILE_RE.test(f.path)).map(f => f.from || f.path).filter(p => TEST_FILE_RE.test(p));
    const edited = changed.filter(p => !gone.includes(p));
    const where = [gone.length && '删了测试文件：' + gone.slice(0, 8).join('、'), edited.length && '改过的测试文件：' + edited.slice(0, 8).join('、')]
      .filter(Boolean).join('；') || '没动测试文件，可能是验收命令少跑了用例';
    risks.push(`用例数下降 ${drop.base - drop.current} 条（起点 ${drop.base} 条，本次 ${drop.current} 条；${where}）`);
  }
  const skipped = redResults.reduce((n, r) => n + (r.sandboxSkipped || 0), result?.sandboxSkipped || 0);
  if (skipped) risks.push('验收里有 ' + skipped + ' 条要沙箱的测试没跑（这台机器开不了嵌套沙箱），可能藏回归');
  return risks;
}

// 内置改名检查（定案 11 / F18）：模板「批量改名」自带的自动检查，满足「可改文件的定时任务要有自动检查」那条规则。
// 不是命令：本机、执行机、VPS 三条执行路径认出这个名字，就在控制进程里直接核对副本，不经 shell、不用进允许清单。
// 改完核对三件事：文件总数没变；每个文件的内容哈希都还在（按内容配对，只是换了名字 / 位置）；没有新建、删除或改内容。
const RENAME_CHECK = '内置检查：只改名字';
const isBuiltin = (cmd) => cmd === RENAME_CHECK;
// 和 git 存对象同一种算法：内容一样哈希就一样，能直接拿去和基线树里的对象号比
function blobId(file, algo) {
  const st = fs.lstatSync(file);
  const h = require('crypto').createHash(algo);
  if (st.isSymbolicLink()) { const t = Buffer.from(fs.readlinkSync(file)); return h.update('blob ' + t.length + '\0').update(t).digest('hex'); }
  if (!st.isFile()) return '';
  h.update('blob ' + st.size + '\0');
  const fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(n === buf.length ? buf : buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}
// git：在副本上跑 git 的函数（和 changed() 用的同一个，带基线元数据和排除项）；work：副本目录；base：基线提交
async function renameCheck(git, base, work, exclude = []) {
  const files = await changed(git, base, exclude);
  const gone = [], added = [];
  for (const f of files) {
    if (f.st === 'D') gone.push(f.path);
    else if (f.st === 'A' || f.st === 'C') added.push(f.path);
    else if (f.st === 'R') { gone.push(f.from); added.push(f.path); }
    else { gone.push(f.path); added.push(f.path); } // 原地改（M / T）：旧内容和新内容各算一份，内容一样（只改了权限位）照样配得上
  }
  const tree = new Map();
  if (gone.length) {
    for (const row of String(await git('ls-tree', '-r', '-z', '--full-tree', base)).split('\0')) {
      const m = /^\d+ blob ([0-9a-f]{40,64})\t(.+)$/s.exec(row);
      if (m) tree.set(m[2], m[1]);
    }
  }
  const algo = [...tree.values()][0]?.length === 64 ? 'sha256' : 'sha1';
  const real = fs.realpathSync(work);
  const idOf = (p) => {
    try {
      const file = path.join(work, p);
      const dir = fs.realpathSync(path.dirname(file));
      if (dir !== real && !dir.startsWith(real + path.sep)) return ''; // 上层目录被换成了链到副本外的链接：不读
      return blobId(file, algo);
    } catch { return ''; }
  };
  const left = new Map(); // 内容哈希 → 原来叫这个内容的文件名（可能好几个，同内容的文件算几份就配几份）
  for (const p of gone) { const id = tree.get(p) || ''; if (!left.has(id)) left.set(id, []); left.get(id).push(p); }
  const pairs = [], extra = [];
  for (const p of added) {
    const id = idOf(p), from = id && left.get(id)?.shift();
    if (from) pairs.push([from, p]); else extra.push(p);
  }
  const missing = [...left.values()].flat();
  const renamed = pairs.filter(([a, b]) => a !== b);
  if (!missing.length && !extra.length) {
    const head = renamed.length ? '改名检查通过：改了 ' + renamed.length + ' 个文件的名字或位置，文件总数没变，内容一字没改' : '改名检查通过：这次没有改任何文件';
    const list = renamed.slice(0, 8).map(([a, b]) => a + ' → ' + b);
    return { code: 0, out: [head, ...list, ...(renamed.length > 8 ? ['…还有 ' + (renamed.length - 8) + ' 个'] : [])].join('\n'), at: Date.now() };
  }
  const names = (l) => l.slice(0, 10).join('、') + (l.length > 10 ? ' 等 ' + l.length + ' 个' : '');
  const edited = extra.filter((p) => missing.includes(p)); // 同一个名字前后都在、内容对不上：原地改了内容
  const lost = missing.filter((p) => !edited.includes(p)), fresh = extra.filter((p) => !edited.includes(p));
  const diff = added.length - gone.length;
  const lines = ['改名检查没通过：批量改名只能换文件名或位置，不能改内容，也不能新建或删除文件。'];
  if (diff) lines.push('文件总数变了：' + (diff > 0 ? '多了 ' + diff : '少了 ' + -diff) + ' 个文件');
  if (edited.length) lines.push('这些文件的内容被改了：' + names(edited));
  if (lost.length) lines.push('这些原文件改完后找不到同样内容的文件（被删了或内容被改了）：' + names(lost));
  if (fresh.length) lines.push('这些文件在原来的文件里找不到同样的内容（新建的或改过内容）：' + names(fresh));
  return { code: 1, out: lines.join('\n'), at: Date.now() };
}
module.exports = { RENAME_CHECK, isBuiltin, renameCheck, TEST_FILE_RE, READ_MAX, readSafe: read, testScriptChanged, patchChangesTestScript, baseResult, baseCache, lockArgs, judgeRound, verifyLog, examRisks, suggest, commonEntry, hintText, lockPaths, missingLock, lockedFiles, lockResult, envFail, passed, changed, runRed, retryPrompt, attachRed, LESSON_ASK, ROOT_CAUSES, ROOT_CAUSE_ASK, lessonAsk, lessonAsked, lessonLine, baseFields };
