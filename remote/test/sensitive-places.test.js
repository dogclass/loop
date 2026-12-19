'use strict';
// 审计 A1-17(2a)：写到控制台配置目录、~/.ssh、浏览器配置目录的改动进合并风险表；私密打码范围不变，普通项目文件不受影响。
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const places = require('../sensitive-places.js');
const proto = require('../node-proto.js');
const { isPrivatePath } = require('../actions.js');
const flow = require('../flow');
const { testWindow } = require('./fixtures/window.js');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const kinds = (root, rels, platformName) => places.lexicalHits(root, rels.map(p => ({ path: p })), platformName).map(h => h.kind);

test('按路径字面认三处运行位置的敏感目录，普通项目文件不算', () => {
  // VPS / 执行机（Linux）
  assert.deepEqual(kinds('/home/u', ['.config/vpsc/flow/jobs.json', '.vpsc-node/node.json', '.ssh/authorized_keys',
    '.config/google-chrome/Default/Preferences', '.config/microsoft-edge/Default/Cookies', '.mozilla/firefox/x/prefs.js', 'snap/chromium/common/x'], 'linux'),
  ['conf', 'conf', 'ssh', 'browser', 'browser', 'browser', 'browser']);
  assert.deepEqual(kinds('/home/u/.ssh', ['config'], 'linux'), ['ssh'], '项目本身就在 ~/.ssh 里');
  // 本机 Windows（大小写、反斜杠、回环与控制台数据目录）
  assert.deepEqual(kinds('C:\\Users\\U', ['AppData\\Local\\Google\\Chrome\\User Data\\Default\\Preferences', 'APPDATA/LOCAL/Microsoft/Edge/User Data/Local State',
    'AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\a\\prefs.js', 'AppData\\Roaming\\VPSCLoop\\control\\flow\\jobs.json', 'AppData/Roaming/VPSConsole/config.json', '.SSH\\id_ed25519'], 'win32'),
  ['browser', 'browser', 'browser', 'conf', 'conf', 'ssh']);
  // macOS
  assert.deepEqual(kinds('/Users/u', ['Library/Application Support/Google/Chrome/Default/Preferences'], 'darwin'), ['browser']);
  // 反例：普通项目文件、名字只是相近的文件
  assert.deepEqual(kinds('/home/u/work/app', ['src/index.js', 'ssh.js', 'docs/.sshrc', 'config/vpsc.json', 'chrome/ext.js'], 'linux'), []);
  assert.deepEqual(kinds('C:\\Users\\u\\code\\app', ['src\\a.js', 'AppData\\notes.md'], 'win32'), []);
  assert.equal(places.riskText([]), '');
  assert.match(places.riskText([{ path: '.ssh/config', kind: 'ssh' }]), /敏感位置.*\.ssh\/config（~\/\.ssh）/);
});

test('按真实路径核对：软链 / 目录联接指进配置目录也算；配置目录盖住主目录时不误伤', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'places-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(dir, 'home'), conf = path.join(dir, 'state', 'control'), work = path.join(home, 'work', 'app');
  for (const d of [path.join(conf, 'proj'), work, path.join(home, '.ssh')]) fs.mkdirSync(d, { recursive: true });
  const link = path.join(home, 'work', 'link');
  fs.symlinkSync(path.join(conf, 'proj'), link, 'junction');
  const own = places.localPlaces({ confDirs: [conf], home });
  const hit = (root, rel) => places.hits(root, [{ path: rel }], own).map(h => h.kind);
  assert.deepEqual(hit(link, 'a.txt'), ['conf'], '项目路径是指进配置目录的链接');
  assert.deepEqual(hit(conf, 'flow/jobs.json'), ['conf']);
  assert.deepEqual(hit(home, '.ssh/authorized_keys'), ['ssh']);
  assert.deepEqual(hit(work, 'src/index.js'), [], '普通项目文件不受影响');
  // 测试和自定义部署可能把配置目录设成主目录本身：这时不把整个主目录当配置目录
  const wide = places.localPlaces({ confDirs: [home], home });
  assert.deepEqual(places.hits(work, [{ path: 'src/index.js' }], wide), []);
});

test('节点回报的敏感位置只能是本单改到的文件、类别固定', () => {
  const bytes = Buffer.from('diff --git a/a b/a\n');
  const base = { v: 1, id: 'j1', attempt: 1, status: 'ok', answer: '', rounds: 1, verifies: [],
    files: [{ st: 'M', path: 'a', add: 1, del: 0, bin: false }], patch: bytes.toString('base64'), sha256: hash(bytes) };
  assert.ok(proto.checkResult({ ...base, places: [{ path: 'a', kind: 'ssh' }] }));
  assert.throws(() => proto.checkResult({ ...base, places: [{ path: 'b', kind: 'ssh' }] }), /places/);
  assert.throws(() => proto.checkResult({ ...base, places: [{ path: 'a', kind: 'home' }] }), /places/);
  assert.throws(() => proto.checkResult({ ...base, places: [{ path: 'a', kind: 'ssh', x: 1 }] }), /places/);
});

test('私密打码范围不扩：配置目录、浏览器配置仍在差异视图里可见（.ssh 原本就在私密名单里，不变）', () => {
  for (const p of ['.config/vpsc/flow/jobs.json', '.config/google-chrome/Default/Preferences', 'AppData/Roaming/VPSCLoop/config.json']) assert.equal(isPrivatePath(p), false, p);
  assert.equal(isPrivatePath('.ssh/config'), true);
});

test('VPS 本机单：写进控制台配置目录（含链接）进风险表，MCP 批不了，签名窗口核对后可批；普通项目不受影响', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'places-flow-'));
  const conf = path.join(dir, 'conf'), store = path.join(conf, 'flow');
  fs.mkdirSync(store, { recursive: true });
  const repos = { inConf: path.join(conf, 'proj'), viaLink: path.join(dir, 'link'), plain: path.join(dir, 'work') };
  const rows = [];
  for (const [id, cwd] of Object.entries(repos)) {
    let real = cwd;
    if (id === 'viaLink') { real = path.join(conf, 'proj2'); fs.mkdirSync(real); fs.symlinkSync(real, cwd, 'junction'); }
    else fs.mkdirSync(cwd);
    const patch = gitRepo(real, { text: 'before\n' }, { autocrlf: false, patch: { text: 'after\n' } });
    fs.writeFileSync(path.join(store, id + '.patch'), patch);
    rows.push({ id, sha256: hash(patch), status: 'awaiting', root: cwd, cwd, executor: 'codex', mode: 'write', files: [{ path: 'text' }], log: '' });
  }
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify(rows));
  const f = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true }), sign = testWindow(conf);
  t.after(() => { f._t.saveNow(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const risk = async id => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id }), null, 'console'))[1].risk || [];
  const sha = id => rows.find(r => r.id === id).sha256;
  for (const id of ['inConf', 'viaLink']) {
    assert.match((await risk(id)).join('；'), /敏感位置.*控制台配置目录/, id);
    const [no, err] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id, action: 'approve', sha256: sha(id) }), 'mcp');
    assert.equal(no, 403, id);
    assert.match(err.error, /敏感位置|控制台/);
    assert.equal(fs.readFileSync(path.join(repos[id], 'text'), 'utf8'), 'before\n');
  }
  assert.doesNotMatch((await risk('plain')).join('；'), /敏感位置/);
  const [ok, r] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => sign({ id: 'inConf', action: 'approve', sha256: sha('inConf') }), 'console');
  assert.equal(ok, 200, r.error);
  assert.equal(r.status, 'applied');
  assert.equal(fs.readFileSync(path.join(repos.inConf, 'text'), 'utf8'), 'after\n');
});
