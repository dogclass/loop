'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const backup = require('../../cloud/backup.js');

const now = () => Date.parse('2026-12-31T20:00:00Z');
const enc = text => Buffer.from(text).toString('base64');
const key = Buffer.alloc(32, 97);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-verify-'));
  const dataDir = path.join(root, 'data'), out = path.join(root, 'restore'), keyFile = path.join(root, 'fixture.key');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(keyFile, key.toString('hex'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, dataDir, out, conf: { dataDir, backup: { keyFile } } };
}

function legacy(plain) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(zlib.gzipSync(plain)), c.final()]);
  return Buffer.concat([Buffer.from('LCBK1'), iv, c.getAuthTag(), body]);
}

test('新旧 LCBK1 双向可读，OSS 流式收发，跨块二进制、中文、空文件和末尾半行均保留', async t => {
  const { root, dataDir, out, conf } = fixture(t);
  const text = '{"中文":"例😀"}\n'.repeat(5000) + '{"未完';
  const bytes = crypto.randomBytes(48 * 1024 * 3 + 2);
  fs.mkdirSync(path.join(dataDir, 'signals'));
  fs.writeFileSync(path.join(dataDir, 'signals', 'events.jsonl'), text);
  fs.writeFileSync(path.join(dataDir, '空文件'), '');
  fs.writeFileSync(path.join(dataDir, '秘密'), bytes);
  fs.writeFileSync(path.join(dataDir, 'old.tmp'), '正在写入的临时文件');
  const oldFile = path.join(root, 'old.lcbk');
  const files = { 'signals/events.jsonl': enc(text), '空文件': '', '秘密': enc(bytes) };
  const data = { v: 1, at: now(), files };
  fs.writeFileSync(oldFile, legacy(JSON.stringify(data)));
  const expected = { at: now(), files: 3, events: 5000 };
  assert.deepEqual(await backup.verify(conf, oldFile), expected);
  const objects = new Map();
  conf.backup.oss = { endpoint: 'example.invalid', accessKeyId: 'test', accessKeySecret: 'fake', bucket: 'unit' };
  const fake = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (opts.method === 'PUT') {
      assert.equal(opts.duplex, 'half');
      assert.equal(Buffer.isBuffer(opts.body), false);
      const chunks = [];
      for await (const chunk of opts.body) chunks.push(chunk);
      assert.ok(chunks.length > 1);
      const buf = Buffer.concat(chunks);
      assert.equal(opts.headers['content-length'], String(buf.length));
      objects.set(url.pathname, buf);
      return new Response('');
    }
    return new Response(objects.get(url.pathname));
  };
  const read = fs.readFileSync;
  const full = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).startsWith(dataDir + path.sep)) full.push(file);
    return read(file, ...args);
  });
  const saved = await backup.run(conf, { now, fetchImpl: fake });
  assert.deepEqual(saved.uploaded, ['loop-backup/day-01.lcbk', 'loop-backup/month-202701.lcbk']);
  const source = 'oss:' + saved.uploaded[0];
  fs.mkdirSync(out);
  assert.deepEqual(await backup.verify(conf, source, out, fake), expected);
  assert.deepEqual(await backup.read(conf, source, fake), data);
  assert.deepEqual(full, []);
  assert.deepEqual(read(path.join(out, '秘密')), bytes);
  assert.equal(read(path.join(out, 'signals', 'events.jsonl'), 'utf8'), text);
  assert.equal(fs.statSync(path.join(out, '空文件')).size, 0);
  assert.equal(saved.bytes, fs.statSync(saved.file).size);
  const buf = read(saved.file);
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(5, 17));
  d.setAuthTag(buf.subarray(17, 33));
  assert.deepEqual(JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(33)), d.final()])).toString()), data);
  assert.deepEqual(backup.unpack(buf, key), data);
  await assert.rejects(backup.verify(conf, saved.file, out), /空的/);
});

test('对象恢复与流式恢复先核对完整归档，拒绝跨平台路径、重复项、前缀冲突、坏日志和非法编码', async t => {
  const { root, conf, out } = fixture(t);
  const src = path.join(root, 'bad.lcbk');
  for (const invalid of ['../x', 'x/../y', 'x//y', '/y', './y', 'x\\y', 'C:/y', 'C:y', 'x:y', 'x.', 'nul.txt', 'x\u0000y', 'a/.. ']) {
    const data = { v: 1, at: now(), files: { valid: enc('ok'), [invalid]: '' } };
    assert.throws(() => backup.restore(data, out), /可疑路径/);
    assert.equal(fs.existsSync(out), false);
  }
  for (const files of [{ a: '', 'a/b': '' }, { 'a/b': '', a: '' }, { a: '', A: '' }, { 'x.jsonl': enc('ok\n{}') }, { ok: 'invalid' }]) {
    const data = { v: 1, at: now(), files: { valid: enc('ok'), ...files } };
    assert.throws(() => backup.restore(data, out), /冲突|坏了|Base64/);
    fs.writeFileSync(src, legacy(JSON.stringify(data)));
    await assert.rejects(backup.verify(conf, src, out), /冲突|坏了|Base64/);
    assert.equal(fs.existsSync(out), false);
  }
  const dup = legacy('{"v":1,"at":1,"files":{"a":"","a":""}}');
  fs.writeFileSync(src, dup);
  await assert.rejects(backup.verify(conf, src, out), /重复/);
  assert.throws(() => backup.unpack(dup, key), /重复/);
  assert.equal(fs.existsSync(out), false);
});

test('认证失败不解压、不创建目标，恢复中断清理本次暂存，原有空目录不受影响', async t => {
  const { root, conf, out } = fixture(t);
  const file = path.join(root, 'sealed');
  const data = { v: 1, at: now(), files: { a: enc('hello'), 'b/test': enc('ok') } };
  const buf = legacy(JSON.stringify(data));
  buf[17] ^= 0xff;
  fs.writeFileSync(file, buf);
  const gunzip = zlib.createGunzip;
  let opened = 0;
  t.mock.method(zlib, 'createGunzip', (...args) => { opened++; return gunzip(...args); });
  await assert.rejects(backup.verify(conf, file, out), /密钥不对/);
  assert.equal(opened, 0);
  assert.equal(fs.existsSync(out), false);
  fs.mkdirSync(out);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (String(name).endsWith(path.join('b', 'test'))) throw Error('磁盘满');
    return open(name, ...args);
  });
  assert.throws(() => backup.restore(data, out), /磁盘满/);
  assert.deepEqual(fs.readdirSync(out), []);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('.loop-restore-')), false);
});

test('不能覆盖空目录时仍可还原，替换失败放回原目录，目标有新文件时绝不移动它', t => {
  const { root, out } = fixture(t);
  const data = { v: 1, at: now(), files: { a: enc('hello') } };
  fs.mkdirSync(out);
  const orig = fs.statSync(out), rename = fs.renameSync;
  let fail = true, concurrent = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === out && !from.endsWith('.empty')) {
      if (fs.existsSync(out)) {
        if (concurrent) fs.writeFileSync(path.join(out, 'new'), '已有文件');
        throw Object.assign(Error('目标已存在'), { code: 'EEXIST' });
      }
      if (fail) throw Error('替换中断');
    }
    return rename(from, to);
  });
  assert.throws(() => backup.restore(data, out), /替换中断/);
  assert.equal(fs.statSync(out).ino, orig.ino);
  assert.deepEqual(fs.readdirSync(out), []);
  fail = false;
  backup.restore(data, out);
  assert.equal(fs.readFileSync(path.join(out, 'a'), 'utf8'), 'hello');
  rename(out, path.join(root, 'first'));
  fs.mkdirSync(out);
  concurrent = true;
  assert.throws(() => backup.restore(data, out), /空的/);
  assert.equal(fs.readFileSync(path.join(out, 'new'), 'utf8'), '已有文件');
  assert.equal(fs.readdirSync(root).some(n => n.startsWith('.loop-restore-')), false);
});

test('同日重跑失败不覆盖完整本机备份，OSS 报错明确失败且仍能本地验证', async t => {
  const { dataDir, conf } = fixture(t);
  fs.writeFileSync(path.join(dataDir, 'secret'), 'fixture');
  const r = await backup.run(conf, { now });
  const before = fs.readFileSync(r.file);
  const rename = fs.renameSync;
  let fail = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === r.file && fail) throw Error('替换失败');
    return rename(from, to);
  });
  await assert.rejects(backup.run(conf, { now }), /替换失败/);
  assert.deepEqual(fs.readFileSync(r.file), before);
  assert.deepEqual(fs.readdirSync(path.dirname(r.file)), [path.basename(r.file)]);
  fail = false;
  conf.backup.oss = { bucket: 'bucket', endpoint: 'example.invalid', accessKeyId: 'test', accessKeySecret: 'fixture' };
  await assert.rejects(backup.run(conf, { now, fetchImpl: async () => new Response('', { status: 403 }) }), /HTTP 403/);
  const response = new Response('missing', { status: 404 });
  await assert.rejects(backup.verify(conf, 'oss:missing', null, async () => response), /HTTP 404/);
  assert.ok(response.bodyUsed);
  assert.deepEqual(await backup.verify(conf, r.file), { at: now(), files: 1, events: 0 });
});

test('每月 1 号的月备份只留最近 6 份：传好新的再删第 6～17 个月前的，删不掉只记下不算失败；本机最多留 180 份', async t => {
  assert.equal(backup.MONTH_KEEP, 6);
  assert.deepEqual(backup.expiredMonths('2027-01-01').slice(0, 3), ['202607', '202606', '202605']);
  assert.equal(backup.expiredMonths('2027-01-01').at(-1), '202508');
  assert.equal(backup.expiredMonths('2027-03-01')[0], '202609');
  assert.equal(backup.expiredMonths('2027-01-01').length, 12);
  const { dataDir, conf } = fixture(t);
  fs.writeFileSync(path.join(dataDir, 'secret'), 'fixture');
  conf.backup.oss = { bucket: 'unit', endpoint: 'example.invalid', accessKeyId: 'test', accessKeySecret: 'fixture' };
  const calls = [];
  let deny = false;
  const fake = async (url, opts) => {
    const method = opts.method || 'GET';
    if (method === 'PUT') for await (const _ of opts.body) { /* 读完 */ }
    calls.push(method + ' ' + decodeURIComponent(url.pathname));
    if (method === 'DELETE') {
      assert.match(opts.headers.authorization, /^OSS test:/);
      return new Response(null, { status: deny ? 403 : 204 });
    }
    return new Response('');
  };
  // 1 号：先传 day / month，再删 12 个过期月
  const first = await backup.run(conf, { now, fetchImpl: fake });
  assert.deepEqual(calls.slice(0, 2), ['PUT /loop-backup/day-01.lcbk', 'PUT /loop-backup/month-202701.lcbk']);
  assert.equal(calls.length, 2 + 12);
  assert.equal(calls[2], 'DELETE /loop-backup/month-202607.lcbk');
  // 留下的 6 份：202608～202701
  assert.ok(calls.slice(2).every(c => c.startsWith('DELETE /loop-backup/month-') && !/2026(0[89]|1[0-2])|202701/.test(c)));
  assert.equal(first.pruned.length, 12);
  assert.deepEqual(first.pruneFailed, []);
  // 不是 1 号：不删
  calls.length = 0;
  const mid = await backup.run(conf, { now: () => Date.parse('2027-01-14T20:00:00Z'), fetchImpl: fake });
  assert.deepEqual(calls, ['PUT /loop-backup/day-15.lcbk']);
  assert.deepEqual(mid.pruned, []);
  // 没有删除权限：备份照样算成功，失败的键都交回去
  deny = true; calls.length = 0;
  const denied = await backup.run(conf, { now, fetchImpl: fake });
  assert.deepEqual(denied.uploaded, ['loop-backup/day-01.lcbk', 'loop-backup/month-202701.lcbk']);
  assert.equal(denied.pruned.length, 0);
  assert.equal(denied.pruneFailed.length, 12);
  assert.match(denied.pruneFailed[0], /month-202607\.lcbk.*HTTP 403/);
  // 本机 keep 配得再大也只留 180 份
  const dir = path.dirname(first.file);
  for (let i = 0; i < 185; i++) fs.writeFileSync(path.join(dir, String(20200101 + i) + '.lcbk'), '');
  conf.backup.keep = 1000; delete conf.backup.oss;
  await backup.run(conf, { now });
  assert.equal(fs.readdirSync(dir).filter(n => /^\d{8}\.lcbk$/.test(n)).length, 180);
});