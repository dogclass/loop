'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mod = require('../../cloud/signals.js');
const { openStore } = require('../../cloud/store.js');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signals-index-'));
  const spaces = new Set(['a', 'b']);
  const f = { time: Date.UTC(2026, 11, 3) };
  f.open = () => {
    f.store?.close();
    f.store = openStore(dir, mod.reduce, mod.initial, { copy: false });
    f.s = mod.createSignals({ store: f.store, secret: 'test', now: () => f.time,
      spaces: { get: id => spaces.has(id), roleIn: (uid, id) => uid === id ? 'owner' : null, idsOf: uid => [uid] },
      conf: { quota: { monthly: 1, sources: 4, firstClose: 0 } } });
  };
  f.open();
  t.after(() => { f.store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.make = (id, name = 'web') => f.s.createSource({ id }, id, name);
  f.send = (src, body) => f.s.ingest(src.source.id, src.key, body);
  f.feed = id => f.s.feed({ id }, id, '', 100, '2');
  f.purge = id => { spaces.delete(id); return f.s.housekeep(); };
  return f;
}

test('R1211-P6 旧快照重建空间索引，按空间拉取、列源、补发、到期均不扫描其他空间的问题', t => {
  const f = fixture(t);
  const a = f.make('a'), b = f.make('b'), a2 = f.make('a', 'app');
  const p = f.send(a, { title: '问题一' }), other = f.send(b, { title: '问题二' });
  f.send(b, { title: '问题二' });
  f.s.setLive({ id: 'a' }, a.source.id, 'merge');
  f.s.fixed({ id: 'a' }, p.id);
  f.store.compact(); f.open();
  f.feed('a');
  const probs = f.store.state().probs, original = probs[other.id];
  let scans = 0;
  Object.defineProperty(probs, other.id, { enumerable: true, configurable: true, get() { scans++; return original; } });
  f.time += 3600000;
  assert.ok(f.send(a2, { title: '另一个' }).held);
  assert.equal(f.feed('a').quota.held, 1);
  f.s.adminGrant('a', { signals: 1, reason: '补发' });
  assert.equal(f.feed('a').quota.held, 0);
  assert.equal(f.feed('a').items.at(-1).source, 'app');
  assert.deepEqual(f.s.listSources({ id: 'a' }, 'a').map(x => [x.problems, x.lastAt]), [[1, f.time - 3600000], [1, f.time]]);
  f.time += 7 * 864e5;
  assert.equal(f.feed('a').items.at(-1).verify.result, 'gone');
  assert.ok(original.open);
  assert.equal(scans, 0);
  f.s.sealDue();
  assert.equal(original.open, null);
  assert.equal(f.feed('b').items.length, 2);
  f.s.deleteSource({ id: 'a' }, a.source.id);
  assert.deepEqual(f.s.listSources({ id: 'a' }, 'a').map(x => x.problems), [1]);
  f.time += 31 * 864e5;
  f.s.housekeep();
  assert.equal(f.s.listSources({ id: 'a' }, 'a')[0].problems, 0);
  f.open();
  assert.equal(f.feed('a').items.length, 0);
});

test('R1211-S11 删除源、注销和清理旧快照都清除发版历史，保留别的空间', t => {
  const f = fixture(t), a = f.make('a'), b = f.make('b'), extra = f.make('a', 'app');
  for (const src of [a, b, extra]) f.send(src, { kind: 'release', version: 'v1' });
  const rels = () => Object.keys(f.store.state().rels).sort();
  f.s.deleteSource({ id: 'a' }, extra.source.id);
  assert.deepEqual(rels(), [a.source.id, b.source.id].sort());
  assert.equal(f.purge('a').purged, 1);
  assert.deepEqual(rels(), [b.source.id]);
  f.store.state().rels.legacy = [{ version: 'retired', at: f.time }];
  f.store.compact(); f.open();
  assert.equal(f.s.housekeep().swept, true);
  f.open();
  assert.deepEqual(rels(), [b.source.id]);
  assert.ok(!fs.readFileSync(f.store.file, 'utf8').includes('retired'));
});
