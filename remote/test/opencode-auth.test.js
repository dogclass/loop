'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { format } = require('node:util');
const { createHash } = require('node:crypto');
const { readKey } = require('../opencode-auth.js');
const flow = require('../flow.js');
const makeAi = require('../ai.js');
const { opencodeEntry } = require('../../local/win-box/job-home.js');

const providers = ['deepseek', 'zhipuai', 'moonshotai-cn'];
const marker = 'TEST-ONLY-PLACEHOLDER';
const keyOf = p => marker + '-' + p;

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-auth-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const prior = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = path.join(home, '数据');
  t.after(() => { if (prior === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prior; });
  const store = path.join(process.env.XDG_DATA_HOME, 'opencode');
  fs.mkdirSync(store, { recursive: true });
  const logs = [];
  for (const method of ['log','warn','error','info','debug']) t.mock.method(console, method, (...args) => logs.push(format(...args)));
  t.after(() => assert.ok(!logs.join('\n').includes(marker)));
  const settings = { HOME: home, CONF_DIR: path.join(home, 'conf'), edition: 'loop', loop: true, localControl: true };
  const f = flow(settings, { noTimers: true });
  const requested = [];
  const api = makeAi({ ...settings, flow: f, balanceRequest: async (url, opts) => {
    const provider = { 'https://api.deepseek.com/user/balance': 'deepseek', 'https://api.moonshot.cn/v1/users/me/balance': 'moonshotai-cn' }[url];
    requested.push(provider);
    assert.ok(opts.headers.authorization === 'Bearer ' + keyOf(provider));
    const data = provider === 'deepseek' ? { is_available: true, balance_infos: [{ currency: 'CNY',
      total_balance: '4', granted_balance: '1', topped_up_balance: '3' }] } :
      { code: 0, status: true, data: { available_balance: 4, voucher_balance: 1, cash_balance: 3 } };
    return { ok: true, status: 200, json: async () => ({ ...data, internal: marker }) };
  } });
  async function cards(active) {
    const response = await api.handle('/ai/accounts', 'GET', new URLSearchParams({ tool: 'opencode' }));
    assert.ok(!JSON.stringify(response).includes(marker));
    assert.equal(response[0], 200);
    const rows = response[1].providers;
    assert.deepEqual(rows.map(r => r.provider), providers);
    for (const r of rows) {
      assert.equal(r.loggedIn, active.includes(r.provider));
      if (r.provider === 'zhipuai') assert.deepEqual(r.balance, { message: '余额请到官网查看', consoleUrl: 'https://bigmodel.cn/finance/overview' });
      else if (r.loggedIn) assert.equal(r.balance.total, '4');
      else assert.deepEqual(r.balance, { error: 'no_key' });
    }
    return rows;
  }
  return { home, store, dbFile: path.join(store, 'opencode.db'), authFile: path.join(store, 'auth.json'), cards, f, requested };
}

test('三家的旧版登录按条目判断，缺文件、坏文件、错类型时不回显凭据', async t => {
  const { cards, requested, authFile, dbFile } = fixture(t);
  await cards([]);
  fs.writeFileSync(authFile, '{' + marker);
  await cards([]);
  fs.writeFileSync(authFile, JSON.stringify({ deepseek: { type: 'api', key: ' ' }, zhipuai: { type: 'key', key: marker },
    other: { type: 'api', key: marker } }));
  await cards([]);
  fs.writeFileSync(authFile, JSON.stringify({ zhipuai: { type: 'api', key: keyOf('zhipuai') } }));
  await cards(['zhipuai']);
  fs.writeFileSync(authFile, JSON.stringify(Object.fromEntries(providers.map(p => [p, { type: 'api', key: keyOf(p) }]))));
  const rows = await cards(providers);
  assert.deepEqual(rows.map(r => r.models), [['deepseek/deepseek-flash'], ['zhipuai/glm-5.3-flash','zhipuai/glm-5.3'], ['moonshotai-cn/kimi-k3']]);
  assert.deepEqual(rows.map(r => r.defaultModel), rows.map(r => r.models[0]));
  assert.deepEqual(requested.sort(), ['deepseek','moonshotai-cn']);
  assert.equal(fs.existsSync(dbFile), false);
});

test('SQLite 不可用或库坏了时回退到旧文件，两处均坏也可打开账号页', async t => {
  const { cards, authFile, dbFile } = fixture(t);
  fs.writeFileSync(dbFile, marker);
  fs.writeFileSync(authFile, '{' + marker);
  await cards([]);
  fs.writeFileSync(authFile, JSON.stringify({ zhipuai: { type: 'api', key: keyOf('zhipuai') } }));
  await cards(['zhipuai']);
  const load = Module._load;
  t.mock.method(Module, '_load', function(name, ...args) {
    if (name === 'node:sqlite') throw Error(marker);
    return load.call(this, name, ...args);
  });
  await cards(['zhipuai']);
  fs.writeFileSync(authFile, '{}');
  await cards([]);
});

test('只读启用的数据库凭据：账号卡片、隔离派单、DeepSeek 判档和余额共用同一把当前凭据', async t => {
  const { cards, home, store, f, authFile, dbFile, requested } = fixture(t);
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch {
    fs.writeFileSync(dbFile, '');
    assert.ok(!readKey(store, 'deepseek'));
    await cards([]);
    return;
  }
  const db = new sqlite.DatabaseSync(dbFile);
  try {
    db.exec('CREATE TABLE credential (integration_id TEXT, active INTEGER, value TEXT)');
    const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?)');
    insert.run('other', 1, JSON.stringify({ type: 'key', key: marker }));
    for (const p of providers) insert.run(p, 0, JSON.stringify({ type: 'key', key: marker }));
    await cards([]);
    insert.run('zhipuai', 1, JSON.stringify({ type: 'api', key: marker }));
    insert.run('moonshotai-cn', 1, '{' + marker);
    await cards([]);
    db.exec('DELETE FROM credential WHERE active = 1');
    for (const p of providers) insert.run(p, 1, JSON.stringify({ type: 'key', key: keyOf(p) }));
  } finally { db.close(); }
  fs.writeFileSync(authFile, '{}');
  const probe = require('../../local/node-executor.js').probe;
  const checked = await probe('opencode', 'fixture', home, home, true, undefined, async (_, args) => {
    assert.deepEqual(args, ['--version']);
    return { code: 0, stdout: 'fixture' };
  });
  assert.deepEqual(checked, { installed: true, loggedIn: true });
  fs.writeFileSync(authFile, JSON.stringify({ deepseek: { type: 'api', key: marker + '-旧凭据' } }));
  const digest = () => createHash('sha256').update(fs.readFileSync(dbFile)).digest('hex');
  const before = digest(), opened = [];
  const Database = sqlite.DatabaseSync;
  t.mock.method(sqlite, 'DatabaseSync', function(file, options) {
    opened.push(options?.readOnly === true);
    return new Database(file, options);
  });
  await cards(providers);
  for (const p of providers) assert.ok(opencodeEntry(home, p)?.key === keyOf(p));
  assert.deepEqual(requested.sort(), ['deepseek','moonshotai-cn']);
  let calls = 0;
  t.mock.method(global, 'fetch', async (url, opts) => {
    calls++;
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.ok(opts.headers.authorization === 'Bearer ' + keyOf('deepseek'));
    assert.equal(opts.redirect, 'error');
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ level: 'light', action: '查', why: '只读' }) } }] }) };
  });
  const sized = await f.size({ prompt: '看进展', mode: 'read' });
  assert.ok(!JSON.stringify(sized).includes(marker));
  assert.equal(sized?.level, 'light');
  assert.equal(calls, 1);
  t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({
    choices: [{ message: { content: JSON.stringify({ level: 'light', action: '查', why: keyOf('deepseek') }) } }]
  }) }));
  assert.ok(await f.size({ prompt: '看进展', mode: 'read' }) === null);
  t.mock.method(global, 'fetch', async () => { throw Error(marker); });
  assert.equal(await f.size({ prompt: '看进展', mode: 'read' }), null);
  const note = f._t.beatMod.state().router.note;
  assert.ok(!note.includes(marker));
  assert.match(note, /DeepSeek 请求失败/);
  assert.ok(opened.length > 0 && opened.every(Boolean));
  assert.equal(digest(), before);
});
