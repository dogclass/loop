'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const makeBalance = require('../ai-balance.js');
const makeFlow = require('../flow.js');
const makeAi = require('../ai.js');

test('DeepSeek 余额只返回公开字段，十分钟缓存，强刷和失败重试至少隔一分钟', async t => {
  let time = 1000000, calls = 0, key = '', mode = 'ok', release;
  const marker = 'TEST-ONLY-' + randomUUID(), logs = [];
  for (const name of ['log','warn','error']) t.mock.method(console,name,(...args) => logs.push(args.join(' ')));
  const info = { currency: 'CNY', total_balance: '2.50', granted_balance: '0.10', topped_up_balance: '2.40' };
  const query = makeBalance({ deepseekKey: () => key, now: () => time,
    signalFor(ms) { assert.equal(ms,10000); return mode === 'timeout' ? AbortSignal.abort() : new AbortController().signal; },
    async request(url, opts) {
      calls++;
      assert.equal(url,'https://api.deepseek.com/user/balance');
      assert.equal(opts.method,'GET'); assert.equal(opts.redirect,'error');
      assert.ok(opts.headers.authorization === 'Bearer ' + key);
      if (mode === 'pending') await new Promise(r => { release = r; });
      if (mode === 'network' || opts.signal.aborted) throw Error(marker);
      if (mode === '401') return { status: 401, ok: false, json: async () => ({ error: marker }) };
      return { status: 200, ok: true, json: async () => ({ is_available: true, private: marker, balance_infos: [
        { ...info, ...(mode === 'malformed' && { total_balance: marker }), extra: marker }] }) };
    } });
  const get = async (fresh = false) => {
    const r = await query('deepseek',fresh);
    assert.ok(!JSON.stringify(r).includes(marker));
    return r;
  };
  assert.deepEqual(await get(),{ error: 'no_key' }); assert.equal(calls,0);
  key = marker; mode = 'pending';
  const pending = [get(), get(true)];
  await new Promise(r => setImmediate(r));
  assert.equal(calls,1); release();
  const [first, also] = await Promise.all(pending);
  assert.deepEqual(first,{ available: true, currency: 'CNY', total: '2.50', granted: '0.10', toppedUp: '2.40', at: time, cached: false });
  assert.equal(also.total,first.total); mode = 'ok';
  time += 59999; assert.equal((await get(true)).cached,true); assert.equal(calls,1);
  time++; assert.equal((await get(true)).cached,false); assert.equal(calls,2);
  time += 599999; assert.equal((await get()).cached,true); assert.equal(calls,2);
  time++; assert.equal((await get()).cached,false); assert.equal(calls,3);
  for (const [next, error] of [['401','invalid_key'],['timeout','timeout'],['network','network_error'],['malformed','invalid_response']]) {
    time += 60000; mode = next;
    assert.deepEqual(await get(true),{ error });
    const before = calls;
    assert.deepEqual(await get(true),{ error }); assert.equal(calls,before);
  }
  assert.ok(!logs.join(' ').includes(marker));
});

test('回环和 VPS 余额路由读取本机 OpenCode 登录，换密钥不复用旧余额', async t => {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(),'balance-')), CONF_DIR = path.join(HOME,'conf');
  t.after(() => fs.rmSync(HOME,{ recursive: true, force: true }));
  const xdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = path.join(HOME,'本机数据');
  t.after(() => { if (xdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = xdg; });
  for (const loop of [false,true]) {
    const file = path.join(loop ? process.env.XDG_DATA_HOME : path.join(HOME,'.local/share'), 'opencode/auth.json');
    fs.mkdirSync(path.dirname(file),{ recursive: true });
    const settings = { HOME, CONF_DIR, localControl: loop, loop, edition: loop ? 'loop' : 'personal' };
    const flow = makeFlow(settings,{ noTimers: true });
    const marker = 'TEST-ONLY-' + randomUUID();
    let n = 0;
    const api = makeAi({ ...settings, flow, balanceRequest: async (_,opts) => {
      n++; assert.ok(opts.headers.authorization === 'Bearer ' + marker);
      return { status: 200, ok: true, json: async () => ({ is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0', granted_balance: '0', topped_up_balance: '0' }] }) };
    } });
    const get = (provider = 'deepseek') => api.handle('/ai/balance','GET',new URLSearchParams({ provider, fresh: '1' }));
    assert.equal((await get('unknown'))[0],400);
    if (!loop) {
      assert.equal((await api.handle('/ai/accounts','GET',new URLSearchParams({ tool: 'opencode' })))[0],400);
      for (const id of ['zhipuai','moonshotai-cn']) assert.deepEqual(await get(id),[400,{ error: 'unsupported_provider' }]);
      assert.equal(n,0);
    }
    fs.writeFileSync(file,JSON.stringify({ deepseek: { type: 'api', key: marker } }));
    const [status,r] = await get(); assert.equal(status,200); assert.equal(r.available,false); assert.equal(n,1);
    fs.writeFileSync(file,JSON.stringify({ deepseek: { type: 'api', key: 'TEST-ONLY-' + randomUUID() } }));
    assert.deepEqual((await get())[1],{ error: 'rate_limited' }); assert.equal(n,1);
    fs.writeFileSync(file,'{}');
    assert.deepEqual(await get(),[200,{ error: 'no_key' }]);
  }
});

test('Kimi 国内站和 DeepSeek 拒绝重定向、超时、非 200 与坏响应，只返回标准字段', async t => {
  const marker = 'TEST-ONLY-BALANCE-PLACEHOLDER', logs = [];
  for (const name of ['log','warn','error']) t.mock.method(console, name, (...args) => logs.push(require('node:util').format(...args)));
  for (const provider of ['deepseek', 'moonshotai-cn']) {
    for (const [mode, error] of [['redirect','network_error'], ['timeout','timeout'], ['503','provider_error'], ['201','provider_error'],
      ['403','invalid_key'], ['bad','invalid_response'], ['ok',null]]) {
      let seen, cancelled = false;
      const signal = mode === 'timeout' ? AbortSignal.abort() : new AbortController().signal;
      const query = makeBalance({ now: () => 100, signalFor(ms) {
        assert.equal(ms, 10000);
        return signal;
      }, async request(url, opts) {
        seen = { url, opts };
        if (mode === 'redirect' || opts.signal.aborted) throw new TypeError(marker);
        if (Number(mode)) return { status: Number(mode), ok: mode === '201', body: { cancel: async () => { cancelled = true; } },
          json: () => assert.fail('不应读取错误正文') };
        const money = mode === 'bad' ? marker : '0';
        const data = provider === 'deepseek' ? { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: money,
          granted_balance: '0', topped_up_balance: '-2' }] } : { code: 0, status: true, data: {
          available_balance: mode === 'bad' ? marker : 0, voucher_balance: 0, cash_balance: -2 } };
        return { ok: true, status: 200, json: async () => ({ ...data, private: marker }) };
      } });
      const r = await query(provider, true, marker);
      assert.ok(!JSON.stringify(r).includes(marker));
      assert.deepEqual(r, error ? { error } : { available: false, currency: 'CNY', total: '0', granted: '0', toppedUp: '-2', at: 100, cached: false });
      const expected = provider === 'deepseek' ? 'https://api.deepseek.com/user/balance' : 'https://api.moonshot.cn/v1/users/me/balance';
      assert.equal(seen.url, expected);
      assert.equal(seen.opts.method, 'GET');
      assert.equal(seen.opts.redirect, 'error');
      assert.equal(seen.opts.signal, signal);
      assert.ok(seen.opts.headers.authorization === 'Bearer ' + marker);
      assert.equal(cancelled, Boolean(Number(mode)));
    }
  }
  assert.ok(!logs.join('\n').includes(marker));
});
