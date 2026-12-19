'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { isolatedModule } = require('./fixtures/isolated-module.js');
const { partialWrite } = require('./fixtures/partial-write.js');

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-state-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(home, '工作区'), bin = path.join(home, 'vps-console/cloudcli/bin/cloudcli');
  fs.mkdirSync(root);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  const conf = path.join(home, 'workbench.json'), account = path.join(home, 'wb-account'), env = path.join(home, 'cloudcli.env');
  const calls = [];
  let serve;
  const http = {
    createServer(fn) { serve = fn; return Object.assign(new EventEmitter(), { listen() {} }); },
    request(opts, reply) {
      const req = new EventEmitter();
      req.end = () => reply(Object.assign(Readable.from(['{}']), { statusCode: 200 }));
      return req;
    },
  };
  const make = isolatedModule(require.resolve('../workbench.js'), { os: { homedir: () => home }, http },
    { setInterval: () => ({ unref() {} }) });
  const open = () => make({
    CONF_DIR: home, listSlotNames: async () => ['default', 'two'], slotPaths: slot => ({ dir: path.join(home, slot) }),
    run: async (_, args) => { calls.push(args[1]); return { code: 0, stdout: 'inactive' }; },
  });
  const request = (url, body) => new Promise(resolve => {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      url, method: body ? 'POST' : 'GET', headers: { host: '127.0.0.1:3002', authorization: 'Bearer test' },
    });
    serve(req, { writeHead(status) { this.status = status; }, end(data) { resolve([this.status, String(data)]); } });
  });
  return { home, root, conf, account, env, calls, open, request };
}

test('工作台配置和环境写入失败不启动，账号写入失败不报切换成功', async t => {
  const { root, conf, account, env, calls, open, request } = fixture(t);
  fs.writeFileSync(conf, '{"synced":["旧项目"]}');
  fs.writeFileSync(env, 'WORKSPACES_ROOT="previous"\n');
  fs.writeFileSync(account, 'default\n');
  await partialWrite(t, conf, () => assert.rejects(open().start(root), /工作台配置保存失败/));
  await partialWrite(t, env, () => assert.rejects(open().start(root), /环境文件保存失败/));
  assert.deepEqual(calls, []);
  const wb = open();
  assert.equal((await wb.start(root)).root, root);
  assert.ok(calls.includes('start'));
  assert.equal(JSON.parse(fs.readFileSync(conf)).root, root);
  assert.equal(fs.readFileSync(env, 'utf8'), 'WORKSPACES_ROOT=' + JSON.stringify(root) + '\n');
  const change = () => request('/vpsc/api/account', { slot: 'two' });
  await partialWrite(t, account, async () => {
    const [status, body] = await change();
    assert.equal(status, 500);
    assert.match(JSON.parse(body).error, /工作台账号保存失败/);
  });
  assert.equal((await wb.status()).account, 'default');
  assert.equal((await change())[0], 200);
  assert.equal(fs.readFileSync(account, 'utf8'), 'two\n');
  if (process.platform !== 'win32') for (const f of [conf, env, account]) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('工作台登录遇到浏览器禁用存储仍清除令牌片段，再跳到手动登录页', async t => {
  const { open, request } = fixture(t);
  open();
  const [status, html] = await request('/vpsc-login.html');
  assert.equal(status, 200);
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  for (const blocked of [false, true]) {
    const saved = {}, actions = [];
    require('node:vm').runInNewContext(script, {
      URLSearchParams, location: { hash: '#t=secret&tp=123&to=/project', replace: url => actions.push(['go', url]) },
      history: { replaceState: (_, __, url) => actions.push(['clear', url]) },
      localStorage: { setItem(k, v) { if (blocked) throw Error('禁止存储'); saved[k] = v; } },
    });
    assert.deepEqual(saved, blocked ? {} : { 'auth-token': 'secret', 'vpsc-ttyd': '123' });
    const to = blocked ? '/' : '/project';
    assert.deepEqual(actions, [['clear', to], ['go', to]]);
  }
});

test('聊天导出保留自定义忽略规则，半截 Markdown 不覆盖旧文件也不推进索引', async t => {
  const { home, root, open, conf } = fixture(t);
  const chat = path.join(home, 'default/projects/demo/session.jsonl');
  const dir = path.join(root, '.chats'), md = path.join(dir, '历史.md'), ignore = path.join(dir, '.gitignore');
  fs.mkdirSync(path.dirname(chat), { recursive: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(chat, JSON.stringify({ type: 'user', cwd: root, message: { content: '新内容' } }));
  fs.writeFileSync(md, '原内容');
  fs.writeFileSync(ignore, '我的规则\n');
  fs.writeFileSync(conf, JSON.stringify({ root, chats: { [chat]: { root, file: md, mtime: 0 } } }));
  const wb = open(), write = fs.promises.writeFile;
  const broken = t.mock.method(fs.promises, 'writeFile', async (f, text, opts) => {
    if (!f.startsWith(md + '.')) return write(f, text, opts);
    assert.equal(opts.flag, 'wx');
    assert.equal(opts.mode, 0o600);
    await write(f, text.slice(0, 5), opts);
    throw Error('磁盘满');
  });
  await assert.rejects(wb.exportChats(true), /磁盘满/);
  broken.mock.restore();
  assert.equal(fs.readFileSync(md, 'utf8'), '原内容');
  assert.equal(JSON.parse(fs.readFileSync(conf)).chats[chat].mtime, 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.gitignore', '历史.md']);
  await wb.exportChats(true);
  assert.match(fs.readFileSync(md, 'utf8'), /新内容/);
  assert.equal(fs.readFileSync(ignore, 'utf8'), '我的规则\n');
  assert.equal(JSON.parse(fs.readFileSync(conf)).chats[chat].mtime, fs.statSync(chat).mtimeMs);
});
