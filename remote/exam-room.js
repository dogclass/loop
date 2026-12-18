'use strict';
// 筛题、出考场和判分共用一套代码。只有派单方有历史和答案，交给执行者的 Git 库从空目录建起。
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { cleanEnv, boxCommand } = require('./sandbox.js');
const { TEST_FILE_RE } = require('./flow-verify.js');
const { readJson, writeJson } = require('./jsonfile.js');

const CANNOT_GRADE = '这台机器判不了分';
const VERIFY = 'npm test';
const pool = {
  light: ['72cfee7', '0537469', 'f28d868', '853cecb', '6a80432', '084bc14', '5104191', '76b0593', '8dbfe45', '6490021'],
  mid: ['5b84e45', '0eb2ad9', 'e2601eb', '26356c8', '3808caf', '284da46', '3c14b45', '894daf1'],
  heavy: ['02158b2', 'dad9055', '8f682a5', 'e294c98', 'bfffd45', '30a937f'],
};
const hash = value => createHash('sha256').update(value).digest('hex');
const testPath = /^remote\/test\/[\w.-]+\.test\.[cm]?js$/;
const hiddenPath = /^tools\/exam\/hidden\/[\w.-]+\.test\.[cm]?js$/;
const env = {
  PATH: process.env.PATH || cleanEnv.PATH, LANG: cleanEnv.LANG, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', // Windows 的 git 不认 os.devNull（\\.\nul），认 /dev/null
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'file',
  ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir() }),
};
function run(cmd, args, cwd, { input, extra, tests = false, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { windowsHide: true, cwd, env: { ...env, ...extra }, timeout, killSignal: 'SIGKILL',
      maxBuffer: 8 << 20, encoding: 'utf8' }, (err, out) => {
      if (err && !(tests && err.code === 1 && !err.killed)) {
        return reject(Error(err.killed ? '考场命令超时' : '考场命令失败（' + (err.code || cmd) + '）'));
      }
      resolve({ out, code: err?.code || 0 });
    });
    child.stdin?.on('error', e => { if (e.code !== 'EPIPE') reject(e); });
    child.stdin?.end(input);
  });
}
const git = async (cwd, args, opts) => (await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
  '-c', 'core.hooksPath=' + os.devNull, '--literal-pathspecs', ...args], cwd, opts)).out;

function validate(q) {
  const list = (v, check) => Array.isArray(v) && v.every(x => typeof x === 'string' && check(x));
  if (!/^[0-9a-f]{7,40}$/.test(q?.commit) || !['light', 'mid', 'heavy'].includes(q.level) ||
      typeof q.prompt !== 'string' || !q.prompt.trim() || q.prompt.length > 50000 ||
      !list(q.hidden, x => hiddenPath.test(x)) || !q.hidden.length || !list(q.tests, x => testPath.test(x)) ||
      new Set([...q.hidden, ...q.tests]).size !== q.hidden.length + q.tests.length ||
      ![q.f2p, q.p2p].every(a => list(a, x => x.trim() && !/[\r\n]/.test(x)) && a.length) ||
      new Set([...q.f2p, ...q.p2p]).size !== q.f2p.length + q.p2p.length) throw Error('考卷格式不对');
}
function questions(dir) {
  const list = readJson(path.join(dir, 'questions.json'));
  if (!Array.isArray(list) || !list.length) throw Error('未找到 tools/exam/questions.json，请检查考卷仓库');
  const seen = new Set();
  return list.map(q => {
    validate(q);
    if (!pool[q.level].includes(q.commit) || seen.has(q.commit) || q.commit === '0eb2ad9') throw Error('重复、未核清或不属于本档候选的考卷');
    seen.add(q.commit);
    const files = {};
    for (const name of q.hidden) files[name] = fs.readFileSync(path.join(dir, 'hidden', path.basename(name)), 'utf8');
    return { ...q, files };
  });
}
async function revisions(repo, q) {
  validate(q);
  let after, parent;
  try {
    after = (await git(repo, ['rev-parse', '--verify', q.commit + '^{commit}'])).trim();
    parent = (await git(repo, ['rev-parse', '--verify', after + '^'])).trim();
  } catch { throw Error('缺提交或父提交，无法做改前改后各三遍验证'); }
  if (!after.startsWith(q.commit) || ![after, parent].every(x => /^[a-f0-9]{40}$/.test(x))) throw Error('提交号不匹配');
  const pkg = await git(repo, ['show', parent + ':package.json']);
  if (JSON.parse(pkg)?.name !== 'vps-console') throw Error('只收 vps-console 仓库的题');
  const title = await git(repo, ['log', '-1', '--format=%s', after]);
  const paths = await git(repo, ['diff', '--no-renames', '--name-only', '-z', parent, after]);
  const protectedPath = /^(?:local\/win-box\/|(?:remote|local)\/(?:test\/(?:fixtures\/)?)?(?:gate|sandbox|window-proof|window-sign|linux-box|release-root)(?:\.test)?\.js$)/;
  if (/沙箱|门卫|签名|低权限|bwrap|sandbox|\b(?:signature|signing|low[- ]privilege)\b/i.test(title + '\n' + q.prompt) ||
      paths.split('\0').some(p => protectedPath.test(p)))
    throw Error('安全类题不收');
  return { after, parent };
}

// 用一次性索引导出指定树，无需切换原仓库，也没有 .git/objects、远端、reflog 或 alternates 泄漏历史。
async function exportTree(repo, ref, dir) {
  const index = path.join(dir, '.exam-index');
  const extra = { GIT_INDEX_FILE: index };
  const tree = await git(repo, ['ls-tree', '-r', '-z', ref]);
  if (tree.split('\0').some(line => line && !/^100(?:644|755) blob /.test(line))) throw Error('考场不接受链接或子模块');
  try {
    await git(repo, ['read-tree', ref], { extra });
    await git(repo, ['checkout-index', '--all', '--prefix=' + dir.split(path.sep).join('/') + '/'], { extra });
  } finally { await fsp.rm(index, { force: true }); }
}
async function makeRoom({ repo, batch, question: q, executor }) {
  validate(q);
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(executor)) throw Error('执行者名不对');
  const cwd = path.join(batch, q.commit + '-' + executor);
  await fsp.mkdir(cwd, { mode: 0o700 });
  const dispose = () => fsp.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  try {
    const { parent, after } = await revisions(repo, q);
    if (q.parent && (q.parent !== parent || q.after !== after)) throw Error('考卷起点已变，需要重新筛题');
    await exportTree(repo, parent, cwd);
    await fsp.rm(path.join(cwd, 'tools', 'exam'), { recursive: true, force: true });
    await git(cwd, ['init', '-q', '--template=']);
    await git(cwd, ['add', '-f', '.']);
    await git(cwd, ['-c', 'user.name=exam', '-c', 'user.email=exam@example.invalid', 'commit', '-qm', '考场起点', '--no-gpg-sign']);
    const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
    return { cwd, base, dispose };
  } catch (e) { await dispose(); throw e; }
}

// 直接按文件调用 node:test，避免不同文件同名、导入错误时把整个文件当成一道通过的题。
// 不信执行者修改过的 package.json、测试脚本、命令行或自报的通过数。
function parseTap({ code, out }) {
  const cases = new Map();
  const invalid = () => { throw Error('测试输出不完整，无法判分'); };
  for (const m of out.matchAll(/^(not ok|ok) (\d+) - ([^\r\n]+)$/gm)) {
    const [, status, index, line] = m;
    if (Number(index) !== cases.size + 1) invalid();
    const name = line.replace(/ # (?:SKIP|TODO)\b.*$/i, '');
    if (cases.has(name)) throw Error('测试名重复，无法判分');
    cases.set(name, name !== line ? 'skipped' : status === 'ok' ? 'pass' : 'fail');
  }
  const plans = [...out.matchAll(/^1\.\.(\d+)\r?$/gm)];
  if (out.match(/^TAP version 13\r?$/gm)?.length !== 1 || plans.length !== 1 || Number(plans[0][1]) !== cases.size ||
      /^Bail out!/m.test(out) || !/^# duration_ms [\d.]+\r?$/m.test(out) ||
      code !== Number([...cases.values()].includes('fail'))) invalid();
  return cases;
}

function isolated(cwd, args, opts) {
  const [cmd, argv] = boxCommand('private', ['--ro-bind', cwd, '/work', '--ro-bind', process.execPath, '/exam-node'],
    '/work', '/exam-node', args);
  return run(cmd, argv, '/', opts);
}
async function canGrade(platform = process.platform) {
  if (platform !== 'linux') return false;
  try {
    await git(os.tmpdir(), ['--version']);
    const probe = await isolated(__dirname, ['--test-reporter=tap', '-e', 'require("node:test")("probe",()=>{})'], { timeout: 10000 });
    return parseTap(probe).get('probe') === 'pass';
  } catch { return false; }
}

async function check(cwd, q, launch = isolated) {
  validate(q);
  for (const name of q.hidden) {
    const file = path.join(cwd, name);
    // 补丁不能借中间目录的链接把参考测试写到考场外。
    let part = cwd;
    for (const segment of name.split('/').slice(0, -1)) {
      part = path.join(part, segment);
      if (!fs.existsSync(part)) await fsp.mkdir(part);
      if (!fs.lstatSync(part).isDirectory()) throw Error('考场测试目录无效');
    }
    await fsp.rm(file, { force: true });
    await fsp.writeFile(file, q.files[name], { flag: 'wx', mode: 0o600 }); // guard:ok 只在隔离的考场副本注入参考测试
  }
  const expected = new Set([...q.f2p, ...q.p2p]), results = {};
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = '--test-name-pattern=^(?:' + [...expected].map(escape).join('|') + ')$';
  for (const file of [...q.hidden, ...q.tests]) {
    const tap = parseTap(await launch(cwd, ['--test-reporter=tap', pattern, file], { tests: true, timeout: 120000 }));
    for (const [name, result] of tap) if (expected.has(name)) {
      if (Object.hasOwn(results, name)) throw Error('测试名重复，无法判分');
      results[name] = result;
    }
  }
  for (const name of expected) if (!['pass', 'fail'].includes(results[name])) throw Error('没有跑到测试：' + name);
  return results;
}
function score(q, before, after) {
  const passed = q.f2p.filter(k => before[k] === 'fail' && after[k] === 'pass');
  const baseline = q.p2p.filter(k => before[k] === 'pass');
  const broken = baseline.filter(k => after[k] === 'fail');
  return { f2p: passed.length, f2pTotal: q.f2p.length, p2p: broken.length, p2pTotal: baseline.length };
}
async function grade(room, q, patch, launch) {
  const { cwd, base } = room;
  if (patch?.length) await git(cwd, ['apply', '--binary', '--whitespace=nowarn', '-'], { input: patch });
  const originals = (await git(cwd, ['ls-tree', '-r', '--name-only', '-z', base])).split('\0').filter(p => TEST_FILE_RE.test(p));
  if (originals.length) await git(cwd, ['restore', '--source=' + base, '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { input: originals.join('\0') + '\0' });
  return score(q, q.before, await check(cwd, q, launch));
}

async function screen(repo, q, { launch, cache, progress = () => {}, signal } = {}) {
  signal?.throwIfAborted();
  const { parent, after } = await revisions(repo, q);
  const key = hash(JSON.stringify([3, process.version, parent, after, q]));
  const file = cache && path.join(cache, q.commit + '.json');
  const saved = file && readJson(file);
  const changed = (before, fixed) => q.f2p.every(k => before?.[k] === 'fail' && fixed?.[k] === 'pass');
  const stable = (before, fixed) => q.p2p.every(k => before?.[k] === 'pass' && fixed?.[k] === 'pass');
  if (saved?.key === key && saved.rounds === 3 && saved.parent === parent && saved.after === after &&
      changed(saved.before, saved.fixed) && stable(saved.before, saved.fixed)) {
    return { ...q, parent, after, before: saved.before, key };
  }
  const runs = [];
  for (const ref of [parent, after]) {
    const phase = ref === parent ? '改前' : '改后';
    let first;
    for (let i = 1; i <= 3; i++) {
      signal?.throwIfAborted();
      progress(q.commit + ' ' + phase + ' ' + i + '/3');
      const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'vpsc-screen-'));
      try {
        await exportTree(repo, ref, cwd);
        // 固定回归断言。修复提交可能把原测试改名、删除或改宽，不能用它替换父提交的原件。
        if (ref === after) for (const name of q.tests) {
          const original = await git(repo, ['show', parent + ':' + name]);
          await fsp.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
          await fsp.writeFile(path.join(cwd, name), original); // guard:ok 筛题临时目录，树中已拒绝链接
        }
        const result = await check(cwd, q, launch);
        if (first && Object.keys(first).some(k => first[k] !== result[k])) throw Error(phase + '三遍不一致');
        first = result;
      } finally { await fsp.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
    }
    runs.push(first);
  }
  const [before, fixed] = runs;
  if (!changed(before, fixed)) throw Error('指定修复用例没有全部从失败变为通过');
  if (!stable(before, fixed)) throw Error('指定回归用例没有保持通过');
  if (file && !writeJson(file, { key, parent, after, before, fixed, rounds: 3 })) throw Error('筛题记录保存失败');
  return { ...q, parent, after, before, key };
}
module.exports = { VERIFY, CANNOT_GRADE, candidates: Object.values(pool).flat(), questions, revisions, screen, makeRoom, grade, score, canGrade, parseTap, check, run, exportTree };
