'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const board = require('../../remote/board.js');

test('紧急新信号共享今日成单数，按来源每天额外放行二十张', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urgent-signal-')), beats = [];
  let now = Date.UTC(2026, 0, 1), sequence = 0;
  const options = { dir, now: () => now, verifyWindow() {}, signalBeat: (ok, note) => beats.push({ ok, note }) };
  let api = board(options);
  t.after(async () => { await api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const configure = async fields => {
    const [code] = await api.handle('/board/signals', 'POST', new URLSearchParams(), () => fields, 'console');
    assert.equal(code, 200);
  };
  const stats = async source => (await api.handle('/board/signals', 'GET', new URLSearchParams(), () => null, 'console'))[1].sources[source];
  const send = async (severity, source = 'risk', repeat) => {
    const id = 'event-' + ++sequence;
    const { outcome } = await api.signal({ id, source, at: now, fingerprint: repeat || id, severity,
      kind: 'alert', title: '测试信号', summary: '等待处理', metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] });
    return outcome;
  };
  await configure({ source: 'risk', dailyCap: 1 });
  assert.equal(await send('info'), 'created');
  for (const level of ['info', 'warn']) assert.equal(await send(level), 'cap');
  for (let i = 0; i < 20; i++) assert.equal(await send('urgent'), 'created');
  assert.equal((await stats('risk')).created, 21);
  await configure({ source: 'risk', enabled: false });
  assert.equal(await send('urgent'), 'disabled');
  await configure({ source: 'risk', enabled: true });
  await api.close(); api = board(options);
  assert.equal(await send('urgent'), 'cap');
  assert.equal(await send('urgent'), 'cap');
  assert.equal(await send('urgent', 'risk', 'event-1'), 'repeat');
  const row = await stats('risk');
  assert.deepEqual([row.created, row.skipped, row.capped], [21, 5, 4]);
  assert.equal(beats.filter(b => !b.ok && b.note.includes('紧急信号也到上限')).length, 1);
  assert.match(api.needs().find(n => n.id === 'risk').title, /紧急信号也到上限 21 张/);
  await configure({ source: 'appeal', enabled: false, dailyCap: 0 });
  assert.equal(await send('urgent', 'appeal'), 'disabled');
  await configure({ source: 'appeal', enabled: true });
  assert.equal(await send('urgent', 'appeal'), 'created');
  now += 86400000;
  assert.equal(await send('urgent'), 'created');
  assert.equal(await send('info'), 'cap');
  assert.equal((await stats('risk')).created, 1);
  assert.doesNotMatch(api.needs().find(n => n.id === 'risk').title, /紧急/);
});
