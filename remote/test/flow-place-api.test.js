'use strict';
// N1 ① 派给大文件夹：VPS 按节点公布的子项目自动认路——直接定 / 先问（placeAsk）/ 选了再派 / 拆单 / 「改」换子项目 / 重做沿用
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const flow = require('../flow.js');

const kids = [
  { id: 'demo1.vps-console-1a2b', label: 'vps-console', path: '/big/vps-console', parent: 'demo1', kind: 'code', summary: '控制台' },
  { id: 'demo1.shop-site-3c4d', label: 'shop-site', path: '/big/shop-site', parent: 'demo1', kind: 'code' },
  { id: 'demo1.5e6f', label: '宣传视频/第3集', path: '/big/宣传视频/第3集', parent: 'demo1', kind: 'video', summary: '4 个音视频，12.0 GB' },
];
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'place-test-')), conf = path.join(home, 'conf');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const f = flow({ HOME: home, CONF_DIR: conf, edition: 'personal' }, { noTimers: true, offlineExecutors: true });
  t.after(async () => { f._t.saveNow(); await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const call = (p, b, query) => f.handle(p, b ? 'POST' : 'GET', new URLSearchParams(query), () => b, 'console');
  await f.nodes.register({ action: 'add', name: 'worker' });
  await f.nodes.handle('worker', '/node/hello', { node: 'worker', v: 1, version: 'test', requiresApproval: false, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, executors: [{ id: 'cursor' }], projects: [{ id: 'demo1', label: 'demo1', path: '/big' }, ...kids, { id: 'solo', label: 'solo', path: '/solo' }] });
  const job = more => call('/flow/jobs', { node: 'worker', project: 'demo1', executor: 'cursor', mode: 'read', model: 'demo', ...more });
  return { f, call, job };
}

test('节点公布的子项目要挂在本清单里的大文件夹下，类型合法', () => {
  const proto = require('../node-proto.js');
  const hello = projects => ({ v: 1, node: 'w', version: 't', platform: 'linux', concurrency: 1, requiresApproval: false, executors: [], projects });
  assert.ok(proto.checkHello(hello([{ id: 'demo1', label: 'd', path: '/big' }, kids[0]])));
  assert.throws(() => proto.checkHello(hello([kids[0]])), /parent/);
  assert.throws(() => proto.checkHello(hello([{ id: 'demo1', label: 'd', path: '/big' }, { ...kids[0], kind: 'exe' }])), /kind/);
  assert.throws(() => proto.checkHello(hello([{ id: 'demo1', label: 'd', path: '/big', kind: 'code' }])), /kind/);
});

test('点名或按内容有把握 → 直接落到子项目，单上写为什么；写单一律等批准', async t => {
  const { job } = await fixture(t);
  const [code, j] = await job({ prompt: '检查 vps-console 的登录页' });
  assert.equal(code, 200, j.error);
  assert.equal(j.project, 'demo1.vps-console-1a2b'); assert.equal(j.cwd, 'node:worker/demo1.vps-console-1a2b');
  assert.deepEqual(j.place, { from: 'demo1', why: '任务里点名了『vps-console』', auto: true, label: 'vps-console' });
  const [, v] = await job({ prompt: '给视频降噪' });
  assert.equal(v.project, 'demo1.5e6f'); assert.match(v.place.why, /按任务内容判断/);
  const [, solo] = await job({ project: 'solo', prompt: '看看' });
  assert.equal(solo.place, undefined, '普通项目不认路');
});

test('没把握 → 400 + placeAsk 列表；带 place 选了再派；选错的子项目拒绝', async t => {
  const { job } = await fixture(t);
  const [code, r] = await job({ prompt: '修一个登录报错的 bug' });
  assert.equal(code, 400);
  assert.deepEqual(r.placeAsk.choices.map(c => c.id), ['demo1.vps-console-1a2b', 'demo1.shop-site-3c4d']);
  assert.equal(r.placeAsk.choices[0].summary, '控制台');
  assert.match(r.error, /「demo1」里有 3 个子项目.*选一个再开跑.*vps-console＝demo1\.vps-console-1a2b/);
  const [ok, j] = await job({ prompt: '修一个登录报错的 bug', place: 'demo1.shop-site-3c4d' });
  assert.equal(ok, 200, j.error);
  assert.equal(j.project, 'demo1.shop-site-3c4d'); assert.deepEqual(j.place, { from: 'demo1', why: '你选的', auto: false, label: 'shop-site' });
  assert.equal((await job({ prompt: 'x', place: 'solo' }))[0], 400);
});

test('涉及几个子项目且每段认得出 → 拆成每处一单，互相记着', async t => {
  const { job, call } = await fixture(t);
  const [code, first] = await job({ prompt: '检查 vps-console 的按钮，第3集看看片头' });
  assert.equal(code, 200, first.error);
  assert.equal(first.placeSplit.length, 2);
  assert.equal(first.project, 'demo1.vps-console-1a2b');
  const [, second] = await call('/flow/job', null, { id: first.placeSplit[1] });
  assert.equal(second.project, 'demo1.5e6f'); assert.match(second.title, /· 第3集$/);
  assert.match(second.prompt, /自动拆单：这一单只做『宣传视频\/第3集』里的部分——第3集看看片头/);
  assert.deepEqual(second.placeSplit, first.placeSplit);
});

test('「改」：换到另一个子项目重派，原单取消；不是大文件夹的单不能改', async t => {
  const { job, call } = await fixture(t);
  const [, j] = await job({ prompt: '检查 vps-console 的登录页' });
  const [code, n] = await call('/flow/action', { id: j.id, action: 'move', project: 'demo1.shop-site-3c4d' });
  assert.equal(code, 200, n.error);
  assert.equal(n.project, 'demo1.shop-site-3c4d'); assert.deepEqual(n.place, { from: 'demo1', why: '你改到这里', auto: false, label: 'shop-site' });
  assert.equal((await call('/flow/action', { id: j.id, action: 'move', project: 'demo1.5e6f' }))[0], 200, '原单已取消也能再改');
  assert.equal((await call('/flow/action', { id: j.id, action: 'move', project: j.project }))[0], 400, '改到原处不行');
  const [ask, list] = await call('/flow/action', { id: n.id, action: 'move' });
  assert.equal(ask, 400);
  assert.deepEqual(list.placeAsk.choices.map(c => c.label), ['vps-console', '宣传视频/第3集'], '不带子项目 → 列出别的子项目给界面选');
  assert.equal((await call('/flow/action', { id: n.id, action: 'move', project: 'solo' }))[0], 400);
  const [, solo] = await job({ project: 'solo', prompt: '看看' });
  assert.equal((await call('/flow/action', { id: solo.id, action: 'move', project: 'demo1.5e6f' }))[0], 400);
});
