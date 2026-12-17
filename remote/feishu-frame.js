'use strict';
// pbbp2.Frame 的前两个字段是 uint64。全程保留 BigInt，回执原样携带。
function varint(n) {
  n = BigInt.asUintN(64, BigInt(n));
  const bytes = [];
  while (n >= 128n) { bytes.push(Number(n & 127n) | 128); n >>= 7n; }
  return Buffer.from([...bytes, Number(n)]);
}
function bytes(field, value) {
  const b = Buffer.from(value);
  return Buffer.concat([Buffer.from([field * 8 + 2]), varint(b.length), b]);
}
function encode(f) {
  const parts = [];
  for (const [i, k] of ['seqID', 'logID', 'service', 'method'].entries()) parts.push(Buffer.from([(i + 1) * 8]), varint(f[k] ?? 0));
  for (const [k, v] of Object.entries(f.headers || {})) parts.push(bytes(5, Buffer.concat([bytes(1, k), bytes(2, v)])));
  for (const [i, k] of ['payloadEncoding', 'payloadType', 'payload', 'logIDNew'].entries()) if (f[k] != null) parts.push(bytes(6 + i, f[k]));
  return Buffer.concat(parts);
}
function* fields(buf) {
  let p = 0;
  function integer() {
    let n = 0n;
    for (let shift = 0n; shift < 70n && p < buf.length; shift += 7n) {
      const b = buf[p++]; n |= BigInt(b & 127) << shift;
      if (b < 128) return n;
    }
    throw Error('无效的 protobuf 整数');
  }
  while (p < buf.length) {
    const tag = Number(integer()), type = tag % 8;
    if (!tag) throw Error('无效的 protobuf 字段');
    if (!type) { yield [tag >> 3, integer()]; continue; }
    const size = type === 2 ? Number(integer()) : type === 1 ? 8 : type === 5 ? 4 : -1;
    if (size < 0 || size > buf.length - p) throw Error('无效的 protobuf 长度');
    const start = p; p += size;
    if (type === 2) yield [tag >> 3, buf.subarray(start, p)];
  }
}
function decode(buf) {
  const f = { headers: {} };
  for (const [i, v] of fields(buf)) {
    if (i >= 1 && i <= 4 && typeof v === 'bigint') f[['seqID', 'logID', 'service', 'method'][i - 1]] = i <= 2 ? v : Number(BigInt.asIntN(32, v));
    if (i === 5) {
      const h = Object.fromEntries(fields(v));
      if (Buffer.isBuffer(h[1]) && Buffer.isBuffer(h[2])) Object.defineProperty(f.headers, h[1].toString(), { value: h[2].toString(), enumerable: true, configurable: true });
    }
    if (i >= 6 && i <= 9) f[['payloadEncoding', 'payloadType', 'payload', 'logIDNew'][i - 6]] = i === 8 ? v : v.toString();
  }
  if (f.method == null || f.service == null || f.seqID == null || f.logID == null) throw Error('长连接帧缺字段');
  return f;
}
function assemble() {
  const pending = new Map();
  return ({ headers, payload }) => {
    const sum = Number(headers.sum ?? 1), seq = Number(headers.seq ?? 0), id = headers.message_id;
    if (sum === 1 && seq === 0) return payload;
    if (!id || !Number.isInteger(sum) || sum < 2 || sum > 256 || !Number.isInteger(seq) || seq < 0 || seq >= sum) throw Error('无效的分片');
    const now = Date.now();
    for (const [k, m] of pending) if (now - m.at > 60000) pending.delete(k);
    if (!pending.has(id)) {
      if (pending.size >= 16) throw Error('分片过多');
      pending.set(id, { sum, at: now, parts: new Map(), size: 0 });
    }
    const m = pending.get(id);
    if (!m.parts.has(seq)) { m.parts.set(seq, payload); m.size += payload.length; }
    if (sum !== m.sum || m.size > 4 << 20) throw Error('分片大小不对');
    if (m.parts.size < sum) return null;
    pending.delete(id);
    return Buffer.concat(Array.from({ length: sum }, (_, i) => m.parts.get(i)));
  };
}
module.exports = { encode, decode, assemble };
