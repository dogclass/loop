'use strict';
// 控制面独有。执行机只接收已经决定好的 lock 路径，不收清单、插件程序或密钥。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readJson, writeJson } = require('./jsonfile.js');
const { runSandbox, requestFor } = require('./plugin-sandbox.js');
const manifest = require('./plugin-manifest.js');
const { verifySignature } = require('./release-manifest.js');
const LOCK = 'loop.test-lock';

function release(localControl) {
  const file = path.join(__dirname, 'plugin-release.json');
  // VPS 只安装 remote/。回环和在线更新、工具包直接共用同一份发行根，不从 VPS 文件选公钥。
  if (!localControl && fs.existsSync(file)) return readJson(file, {}) || {};
  try {
    const version = fs.readFileSync(path.join(__dirname, '../VERSION'), 'utf8').trim();
    const pin = path.join(__dirname, '../local/release-root.js');
    if (localControl && fs.existsSync(pin)) {
      const src = fs.readFileSync(pin, 'utf8');
      const pubkey = JSON.parse(src.slice(src.indexOf('=') + 1).trim().replace(/;\s*$/, ''));
      return { pubkey: typeof pubkey === 'string' ? pubkey : '', version };
    }
    // 未打包的源码也只认仓库的发行公钥。缺少公钥时不允许装任何插件。
    return { pubkey: fs.readFileSync(path.join(__dirname, '../product/update-pubkey.pem'), 'utf8'), version };
  } catch { return {}; }
}

// 内置入口是工厂，返回 { verify } 或 { run }。仅编译验过的内容，不按磁盘路径二次 require。
function builtin(m, files) {
  const cache = new Map();
  function load(name) {
    if (!files.has(name)) throw Error('引用了清单外的文件');
    if (cache.has(name)) return cache.get(name).exports;
    const mod = { exports: {} };
    cache.set(name, mod);
    const source = files.get(name).toString('utf8');
    const run = vm.compileFunction(source, ['module', 'exports', 'require'], { filename: m.id + '/' + name });
    run(mod, mod.exports, ref => {
      if (!ref.startsWith('./') && !ref.startsWith('../')) throw Error('仅允许引用插件自己的文件');
      return load(path.posix.join(path.posix.dirname(name), ref));
    });
    return mod.exports;
  }
  const core = require('./flow-verify.js');
  const api = load(m.entry)(m.id === LOCK ? core : {});
  if (typeof api?.[m.type === 'verifier' ? 'verify' : 'run'] !== 'function' ||
      m.id === LOCK && (m.type !== 'verifier' || ['lockPaths', 'missingLock', 'lockedFiles'].some(k => typeof api[k] !== 'function')))
    throw Error('插件接口无效');
  return api;
}

function verifierResult(value) {
  if (!value || typeof value.ok !== 'boolean' || typeof value.summary !== 'string' ||
      !Array.isArray(value.failures) || !value.failures.every(f => typeof f?.file === 'string' && typeof f.why === 'string') ||
      value.ok && value.failures.length) throw Error('验证器返回格式不对');
  return { ok: value.ok, failures: value.failures.map(({ file, why }) => ({ file, why })), summary: value.summary };
}

function createRegistry({ dataDir, builtinDir = path.join(__dirname, 'plugins'), pubkey, appVersion, platform = process.platform, localControl = false }) {
  const root = release(localControl);
  pubkey ??= root.pubkey;
  appVersion ??= root.version;
  const stateFile = path.join(dataDir, 'plugin-state.json'), installed = path.join(dataDir, 'plugins');
  let current;
  const saved = () => ({ ...readJson(stateFile, {}) });
  function scan(state = saved(), change) {
    const rows = [], active = new Map(), reserved = new Set([LOCK]);
    function inspect(dir, id, version, runtime, issue) {
      const row = { id, name: id, version: version || '', type: '', runtime, signed: false, enabled: false, reason: '' };
      rows.push(row);
      if (issue) { row.reason = issue; return; }
      let m;
      try {
        m = manifest.readManifest(dir);
        if (typeof m?.name === 'string') row.name = m.name.slice(0, 100);
        if (!version && manifest.version(m?.version)) row.version = m.version;
        if (['signal', 'verifier'].includes(m?.type)) row.type = m.type;
        manifest.verifyPluginManifest(m, pubkey);
        row.signed = true;
        manifest.checkTarget(m, { id, version, runtime, platform, appVersion });
        if (runtime === 'sandbox' && reserved.has(id)) throw Error('不能覆盖内置插件');
        const files = manifest.verifiedFiles(dir, m);
        // 旧窗口上点的启用不能初始化升级后的另一个版本。
        const enabled = change?.id === id ? change.enabled && change.version === m.version
          : runtime === 'builtin' ? state[id] !== false : state[id] === m.version;
        if (!enabled) return;
        let api;
        if (runtime === 'builtin') {
          const old = current?.active.get(id);
          try { api = old?.m.sig === m.sig ? old.api : builtin(m, files); }
          catch { throw Error('内置插件入口加载失败'); }
        }
        row.enabled = true;
        active.set(id, { m, api, dir });
      } catch (e) {
        // 签名有效但类型权限或包内容错误时，应同时展示签名有效和拒绝原因。
        row.signed ||= verifySignature('plugin', m, pubkey);
        row.reason = e.message;
      }
    }
    function dirs(dir, id, runtime) {
      try {
        const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (!entry) return [];
        if (!entry.isDirectory()) throw Error();
        return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch { inspect(dir, id, '', runtime, '插件目录不可读或是链接'); return []; }
    }
    for (const item of dirs(builtinDir, 'builtin', 'builtin')) {
      reserved.add(item.name);
      inspect(path.join(builtinDir, item.name), item.name, undefined, 'builtin',
        !item.isDirectory() || !manifest.validId(item.name) ? '内置插件目录无效' : '');
    }
    if (!rows.some(row => row.id === LOCK))
      inspect(builtinDir, LOCK, '', 'builtin', '内置验收测试锁目录缺失，请检查安装包');
    for (const item of dirs(installed, 'plugins', 'sandbox')) {
      const dir = path.join(installed, item.name);
      if (!item.isDirectory() || !manifest.validId(item.name)) {
        inspect(dir, item.name, '', 'sandbox', '插件目录无效');
        continue;
      }
      const before = rows.length;
      for (const v of dirs(dir, item.name, 'sandbox')) {
        inspect(path.join(dir, v.name), item.name, v.name, 'sandbox',
          !v.isDirectory() || !manifest.version(v.name) ? '插件版本目录无效' : '');
      }
      if (before === rows.length) inspect(dir, item.name, '', 'sandbox', '插件版本目录缺失');
    }
    return { rows, active };
  }

  function list() { current = scan(); return current.rows; }
  function setEnabled(id, version, enabled) {
    if (!manifest.validId(id) || !manifest.version(version) || typeof enabled !== 'boolean') throw Error('插件开关参数不对');
    // 同一编号只启用用户看过的一个外置版本，内置插件随应用升级并保留停用选择。
    const state = saved();
    const next = scan(state, { id, version, enabled });
    const row = next.rows.find(p => p.id === id && p.version === version);
    if (row?.reason) throw Error('插件不可用：' + row.reason);
    if (!row || !enabled && row.runtime === 'sandbox' && state[id] && state[id] !== version)
      throw Error('插件不可用或版本已变更，请刷新后重试');
    state[id] = enabled && version;
    if (!writeJson(stateFile, state, 2, { durable: true })) throw Error('插件开关保存失败');
    current = next;
    return current.rows;
  }
  function active() { current ??= scan(); return current.active; }
  function enabledVersion(id) { return active().get(id)?.m.version; }
  function verifiers() { return [...active().values()].filter(p => p.m.type === 'verifier').map(p => p.m.id); }
  // 不常驻缓存外置插件正文。同步派单、判风险和异步验收都复核实际使用的包。
  function recheck({ m, dir }) {
    try {
      // readManifest 会核对包根本身。上次扫描过的 plugins/ 和外置编号目录也可能被替换。
      const parents = m.runtime === 'builtin' ? [builtinDir] : [installed, path.dirname(dir)];
      if (!parents.every(p => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory()))
        throw Error('插件目录不存在或是链接');
      const latest = manifest.verifyPluginManifest(manifest.readManifest(dir), pubkey);
      if (latest.sig !== m.sig) throw Error('清单已变更，请刷新');
      return manifest.verifiedFiles(dir, m);
    } catch (e) {
      current = undefined;
      throw Error('插件校验失败：' + e.message);
    }
  }
  function testLock() {
    const plugin = active().get(LOCK);
    if (!plugin) return;
    try { recheck(plugin); } catch { return; } // 失效时不下发锁，列表重扫给出具体原因
    return plugin.api;
  }
  async function run(id, input, { secrets = {}, timeoutMs, imapHost, signal } = {}) {
    const plugin = active().get(id);
    if (!plugin) throw Error('插件未启用或校验不通过');
    const { m, api } = plugin;
    const files = recheck(plugin);
    if (id === manifest.MAIL) {
      // 先按原清单复验，再为本次沙箱生成精确的单一目标。请求正文、插件都不能另选主机。
      const permissions = { ...m.permissions, net: [manifest.mailAuthority(imapHost)] };
      return runSandbox({ ...m, permissions }, files, { ...input, host: imapHost }, { dataDir, timeoutMs, secrets, signal });
    }
    const verify = m.type === 'verifier';
    const result = api ? await api[verify ? 'verify' : 'run'](requestFor(m, input, secrets))
      : await runSandbox(m, files, input, { dataDir, timeoutMs, secrets });
    return verify ? verifierResult(result) : result;
  }
  return { list, setEnabled, enabledVersion, verifiers, testLock, run };
}

// agent 始终传入注册表。只嵌入工作流库、没有插件宿主的调用方沿用原有纯函数，
// 绝不从未签名的插件目录加载代码。传了注册表时，锁不可用或停用均不回退。
function workflow(registry) {
  const core = require('./flow-verify.js');
  const lock = () => registry ? registry.testLock() : core;
  const paths = value => value === undefined || Array.isArray(value) && !value.length ? [] : lock()?.lockPaths(value) || [];
  const effective = job => job.lock?.length && lock() ? job.lock : undefined;
  const lockedFiles = (job, files) => job.lock?.length ? lock()?.lockedFiles(job.lock, files) || [] : [];
  function applicable(job, node) {
    const all = registry ? registry.verifiers() : [LOCK];
    const ids = all.filter(id => id !== LOCK);
    // 锁定失败保留原有的返工指令，不让插件目录排序决定结果。执行机自己先查锁。
    if (!node && job.lock?.length && all.includes(LOCK)) ids.unshift(LOCK);
    return ids;
  }
  async function check(ids, job, files, cwd) {
    for (const id of ids) {
      if (!registry) return core.lockResult(job.lock, files, job.verifyBase);
      const result = await registry.run(id, { cwd, files, base: job.verifyBase, job });
      if (!result.ok) {
        const out = result.summary || result.failures.map(f => f.file + '：' + f.why).join('、') || '验证器未通过';
        return { ...core.baseFields(job.verifyBase), ...(id === LOCK ? { locked: true } : { verifier: id }),
          code: 1, at: Date.now(), out: out.slice(0, 6000) };
      }
    }
  }
  return { paths, effective, lockedFiles, applicable, check, missingLock: (paths, exists) => lock()?.missingLock(paths, exists) || '' };
}

module.exports = { LOCK, createRegistry, verifierResult, workflow };
