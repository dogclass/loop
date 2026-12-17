'use strict';
// README 截图工具（tools/readme-shots.js）里不靠浏览器的部分：APNG 拼帧、假数据的改动和批注对得上
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { apng, crc32 } = require('../readme-shots.js');
const FAKE = require('../readme-shots-data.js');

// 造一张 w×h 的纯色 RGB PNG
function png(w, h, rgb) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, () => Buffer.from(rgb))])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function parse(buf) {
  const out = [];
  for (let at = 8; at < buf.length;) {
    const n = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + n);
    out.push({ type, data, crcOk: buf.readUInt32BE(at + 8 + n) === crc32(buf.subarray(at + 4, at + 8 + n)) });
    at += 12 + n;
  }
  return out;
}

test('O8 APNG：acTL 帧数对、fcTL / fdAT 序号连续、每帧延时照给、所有块 CRC 对、帧数据能解开', () => {
  const frames = [png(4, 3, [255, 0, 0]), png(4, 3, [0, 255, 0]), png(4, 3, [0, 0, 255])].map((p, i) => ({ png: p, ms: 500 + i * 100 }));
  const out = apng(frames);
  assert.deepEqual([...out.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const cs = parse(out);
  assert.ok(cs.every((c) => c.crcOk));
  assert.deepEqual(cs.map((c) => c.type), ['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'fcTL', 'fdAT', 'IEND']);
  assert.equal(cs[1].data.readUInt32BE(0), 3);
  const seq = cs.filter((c) => c.type === 'fcTL' || c.type === 'fdAT').map((c) => c.data.readUInt32BE(0));
  assert.deepEqual(seq, [0, 1, 2, 3, 4]);
  assert.deepEqual(cs.filter((c) => c.type === 'fcTL').map((c) => c.data.readUInt16BE(20)), [500, 600, 700]);
  const second = zlib.inflateSync(cs[5].data.subarray(4));
  assert.deepEqual([...second.subarray(1, 4)], [0, 255, 0]);
});

test('O8 假数据：改动是合法的统一 diff（@@ 行数和内容对上），文件列表的加减行数从 diff 算出，批注挂在加的那行上', () => {
  const lines = FAKE.PATCH.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(lines[i]); if (!m) continue;
    let old = 0, neu = 0, j = i + 1;
    for (; j < lines.length && /^[ +-]/.test(lines[j]) && !/^(---|\+\+\+) /.test(lines[j]); j++) { if (lines[j][0] !== '+') old++; if (lines[j][0] !== '-') neu++; }
    assert.equal(old, Number(m[2]), lines[i]); assert.equal(neu, Number(m[4]), lines[i]);
  }
  const plus = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length, minus = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
  assert.equal(FAKE.FILES.reduce((s, f) => s + f.add, 0), plus);
  assert.equal(FAKE.FILES.reduce((s, f) => s + f.del, 0), minus);
  assert.match(lines[FAKE.NOTE_LINE], /^\+ {2}const size/);
});

test('O8 假数据：只认识的接口回数据，其余回 undefined（截图工具回 404，前端按读不到处理）', () => {
  const st = FAKE.initial();
  assert.equal(FAKE.route(st, 'GET', '/api/vps/flow/status', new URLSearchParams(), null).jobs.length, 0, '新装：没有单');
  st.fresh = false;
  const s = FAKE.route(st, 'GET', '/api/vps/flow/status', new URLSearchParams(), null);
  assert.ok(s.jobs.some((j) => j.status === 'awaiting') && s.jobs.some((j) => j.status === 'running'));
  assert.equal(FAKE.route(st, 'GET', '/api/vps/flow/job', new URLSearchParams('id=j-a2'), null).patch, FAKE.PATCH);
  assert.equal(FAKE.route(st, 'GET', '/api/vps/nope', new URLSearchParams(), null), undefined);
  assert.equal(FAKE.route(st, 'GET', '/api/whatever', new URLSearchParams(), null), undefined);
});
