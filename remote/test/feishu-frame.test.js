'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode, assemble } = require('../feishu-frame.js');

test('pbbp2 全字段往返，uint64 保真，按 message_id 乱序拼片', () => {
  const f = { seqID: 18446744073709551615n, logID: 9007199254740993n, service: 17, method: 1,
    headers: { type: 'event', message_id: 'm', sum: '2', seq: '1' }, payloadEncoding: 'raw',
    payloadType: 'application/json', logIDNew: 'log', payload: Buffer.from('乙') };
  assert.deepEqual(decode(encode(f)), f);
  const join = assemble();
  assert.equal(join(f), null);
  assert.equal(join(f), null);
  assert.equal(join({ ...f, headers: { ...f.headers, seq: '0' }, payload: Buffer.from('甲') }).toString(), '甲乙');
  assert.throws(() => join({ ...f, headers: { ...f.headers, seq: '4' } }));
  assert.throws(() => decode(Buffer.from([0x42, 0xff, 1])));
});
