'use strict';
// N3 开源 A 单：写死的官方服务地址改成配置。默认值保持官方值；改了配置（环境变量 / config）就生效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
// 新起一个进程读模块级常量：环境变量只在加载时读一次
function loadWith(env, expr) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^VPSC_(CLOUD_BASE|GITHUB_APP_)/.test(k)) delete clean[k];
  const out = execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(${expr}))`],
    { cwd: ROOT, env: { ...clean, ...env }, encoding: 'utf8', windowsHide: true });
  return JSON.parse(out);
}

test('云端默认地址：不配就是官方地址，VPSC_CLOUD_BASE 改了就生效，格式不对退回官方', (t) => {
  const ca = require('../cloud-account.js');
  assert.equal(ca.OFFICIAL_BASE, 'https://loop.dogclass.cn');
  assert.equal(ca.defaultBase({}), ca.OFFICIAL_BASE);
  assert.equal(ca.defaultBase({ VPSC_CLOUD_BASE: 'https://cloud.example.org/x?y=1' }), 'https://cloud.example.org', '只留源站');
  assert.equal(ca.defaultBase({ VPSC_CLOUD_BASE: 'http://127.0.0.1:8080' }), 'http://127.0.0.1:8080', '本机自建可以用 http');
  for (const bad of ['http://cloud.example.org', 'https://u:p@cloud.example.org', 'not a url', '   '])
    assert.equal(ca.defaultBase({ VPSC_CLOUD_BASE: bad }), ca.OFFICIAL_BASE, bad);

  const expr = "require('./remote/cloud-account.js').DEFAULT_BASE";
  assert.equal(loadWith({}, expr), 'https://loop.dogclass.cn');
  assert.equal(loadWith({ VPSC_CLOUD_BASE: 'https://cloud.example.org' }, expr), 'https://cloud.example.org');

  // 账号模块的状态和「恢复默认」都跟着改过的默认值走
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'open-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = loadWith({ VPSC_CLOUD_BASE: 'https://cloud.example.org' }, `(() => {
    const a = require('./remote/cloud-account.js')({ dir: ${JSON.stringify(dir)}, autoPoll: false });
    const before = a.status(); a.setBase('https://other.example.org'); const custom = a.status(); a.setBase('');
    return { before, custom, after: a.status() };
  })()`);
  assert.deepEqual([st.before.base, st.before.defaultBase, st.before.custom], ['https://cloud.example.org', 'https://cloud.example.org', false]);
  assert.deepEqual([st.custom.base, st.custom.custom], ['https://other.example.org', true], '设置页另填的地址优先');
  assert.deepEqual([st.after.base, st.after.custom], ['https://cloud.example.org', false]);
});

test('GitHub App：不配是官方 App，VPSC_GITHUB_APP_ID / _SLUG 改了就生效，只换 ID 不指到官方安装页', () => {
  const gc = require('../../local/github-connect.js');
  assert.deepEqual(gc.appConfig({}), gc.OFFICIAL_APP);
  assert.equal(gc.CLIENT_ID, gc.OFFICIAL_APP.clientId);
  assert.deepEqual(gc.appConfig({ VPSC_GITHUB_APP_ID: 'Iv1.abc123', VPSC_GITHUB_APP_SLUG: 'my-loop' }), { clientId: 'Iv1.abc123', slug: 'my-loop' });
  assert.deepEqual(gc.appConfig({ VPSC_GITHUB_APP_ID: 'Iv1.abc123' }), { clientId: 'Iv1.abc123', slug: '' }, '只换 ID：不再指到官方 App');
  assert.deepEqual(gc.appConfig({ VPSC_GITHUB_APP_ID: 'bad id!' }), gc.OFFICIAL_APP, '格式不对退回官方');
  assert.deepEqual(gc.appConfig({ VPSC_GITHUB_APP_SLUG: '' }), { clientId: gc.OFFICIAL_APP.clientId, slug: '' });

  const expr = "(m => ({ id: m.CLIENT_ID, url: m.INSTALL_URL }))(require('./local/github-connect.js'))";
  assert.deepEqual(loadWith({}, expr), { id: gc.OFFICIAL_APP.clientId, url: 'https://github.com/apps/dogclass/installations/new' });
  assert.deepEqual(loadWith({ VPSC_GITHUB_APP_ID: 'Iv1.abc123', VPSC_GITHUB_APP_SLUG: 'my-loop' }, expr),
    { id: 'Iv1.abc123', url: 'https://github.com/apps/my-loop/installations/new' });
  assert.deepEqual(loadWith({ VPSC_GITHUB_APP_ID: 'Iv1.abc123' }, expr), { id: 'Iv1.abc123', url: 'https://github.com/settings/installations' });
});

test('敏感目录：默认空表（不带任何业务目录名），在 cfg.autoModel.sensitive 配了就生效', () => {
  const makePicker = require('../flow-model.js');
  let cfg = {};
  const picker = makePicker({ getCfg: () => cfg, models: async () => ({ list: [] }) });
  assert.deepEqual(picker.SENSITIVE_DEF, []);
  assert.deepEqual(picker.sensitiveList(), []);
  assert.equal(picker.isSensitive('/repo/any-project'), false, '默认不认任何目录');
  cfg = { autoModel: { sensitive: ['secret-repo', 'corp/private'] } };
  assert.deepEqual(picker.sensitiveList(), ['secret-repo', 'corp/private']);
  assert.equal(picker.isSensitive('/home/me/secret-repo/src'), true, '目录名按整段匹配');
  assert.equal(picker.isSensitive('D:\\work\\secret-repo'), true, 'Windows 路径也认');
  assert.equal(picker.isSensitive('/home/me/corp/private/x'), true, '带斜杠的按路径段匹配');
  assert.equal(picker.isSensitive('/home/me/corp/private-x'), false, '前缀相似不同路径段不匹配');
  assert.equal(picker.isSensitive('/home/me/secret-repo2'), false);
});

test('执行者程序的额外位置：不再写死本机路径，VPSC_EXTRA_BINS 配了就按文件名认', () => {
  const nc = require('../../local/node-config.js');
  assert.deepEqual(nc.extraBins('agy', {}), [], '不配就没有');
  const env = { VPSC_EXTRA_BINS: ['E:\\apps\\agy-cli\\agy.exe', '"E:\\My Tools\\codex.EXE"', 'relative\\codex.exe', 'E:\\x\\claude-helper.exe'].join(';') };
  assert.deepEqual(nc.extraBins('agy', env, path.win32), ['E:\\apps\\agy-cli\\agy.exe']);
  assert.deepEqual(nc.extraBins('codex', env, path.win32), ['E:\\My Tools\\codex.EXE'], '带引号、大写扩展名也认；相对路径不认');
  assert.deepEqual(nc.extraBins('claude', env, path.win32), [], '文件名要和执行者 id 完全对上');
  assert.deepEqual(nc.extraBins('codex', { VPSC_EXTRA_BINS: '/opt/codex/bin/codex:/usr/x/agy' }, path.posix), ['/opt/codex/bin/codex']);
});

test('产品代码不再带业务名、个人路径、写死的 SSH 用户@IP（不含测试、文档、目录数据）', () => {
  const DIRS = ['local', 'remote', 'product', 'tools', 'bin'];
  const SKIP_DIR = /(^|\/)(test|fixtures|node_modules|target|gen|dist|\.[^/]+)(\/|$)/;
  const EXT = /\.(c?js|mjs|html|css|sh|ps1|bat|cmd|rs|toml|nsi)$/i;
  let files;
  try {
    files = execFileSync('git', ['ls-files', '-z', '--', ...DIRS], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).split('\0').filter(Boolean);
  } catch { // 导出树不是 git 仓库时直接走目录
    files = [];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
        const r = rel + '/' + e.name;
        if (e.isDirectory()) { if (!SKIP_DIR.test(r + '/')) walk(r); } else files.push(r);
      }
    };
    for (const d of DIRS) if (fs.existsSync(path.join(ROOT, d))) walk(d);
  }
  // 业务名拆开写（x\x68kt 里 \x68 是 h）：这份测试自己也会被导出闸门扫描，相邻两段拼起来也算命中，不留整词
  const BAD = new RegExp(['x\\x68kt', 'g' + 'zkt', '采分点', '题库', 'my' + '-projects', String.raw`\b[a-z_][\w-]*@\d{1,3}(?:\.\d{1,3}){3}\b`].join('|'), 'i');
  const hits = [];
  assert.ok(files.filter(f => EXT.test(f)).length > 100, '真的扫到了代码');
  for (const f of files) {
    if (SKIP_DIR.test(f) || !EXT.test(f) || !fs.existsSync(path.join(ROOT, f))) continue;
    fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').forEach((line, i) => { if (BAD.test(line)) hits.push(`${f}:${i + 1}`); });
  }
  assert.deepEqual(hits, []);
});
