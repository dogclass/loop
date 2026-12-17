'use strict';
// 本机节点 → 控制面的进度事件缓冲（每单一份）。
// 有界：断网 / 控制面重启时事件会攒着，超过条数或字节上限就丢可替代的进度（日志、回答快照、用量），记丢弃数，
// 连上后补一句「略去 N 条」；状态、会话号不丢（控制面靠它们推进单子）。
// 最近一步摘要（act）只有最新那条有用：队尾还没发出去的 act 直接换成新的，断网久了也不会攒一堆。
// 文字按协议上限截断（remote/node-proto.js checkEvents：超了整批 400，节点会丢掉这一单），截断不切开 UTF-16 代理对。
const { EVENT_TEXT_MAX, EVENT_BATCH } = require('../remote/node-proto.js');

const MAX_ITEMS = 500;
const MAX_BYTES = 4 << 20;
const DROPPABLE = new Set(['log', 'answer', 'tok', 'budget', 'act']);
const size = (e) => Buffer.byteLength(JSON.stringify(e)) + 1;

// 去掉落单的代理对半边（截断或上游 slice 留下的）
const whole = (s) => s.replace(/^[\uDC00-\uDFFF]/, '').replace(/[\uD800-\uDBFF]$/, '');
// 留开头（日志）/ 留结尾（回答：最新的话在后面）
function clipHead(s, max) { return s.length <= max ? whole(s) : whole(s.slice(0, max - 1)) + '…'; }
function clipTail(s, max) { return s.length <= max ? whole(s) : '…' + whole(s.slice(s.length - (max - 1))); }

function clipEvent(e) {
  const max = EVENT_TEXT_MAX[e.kind];
  if (!max || typeof e.text !== 'string') return e;
  return { ...e, text: e.kind === 'answer' ? clipTail(e.text, max) : clipHead(e.text, max) };
}

function createEventQueue({ maxItems = MAX_ITEMS, maxBytes = MAX_BYTES, now = Date.now } = {}) {
  let items = [], sizes = [], bytes = 0, dropped = 0, sent = 0; // sent：最近一批取走、还没 ack 的条数
  const add = (e) => { const n = size(e); items.push(e); sizes.push(n); bytes += n; };
  return {
    get length() { return items.length; },
    get bytes() { return bytes; },
    get dropped() { return dropped; },
    // 返回 false 表示缓冲满、这条丢了
    push(item) {
      const e = clipEvent(item);
      if (e.kind === 'act' && items.length > sent && items[items.length - 1].kind === 'act') {
        const n = size(e);
        bytes += n - sizes[sizes.length - 1];
        items[items.length - 1] = e; sizes[sizes.length - 1] = n;
        return true;
      }
      if (DROPPABLE.has(e.kind) && (items.length >= maxItems || bytes + size(e) > maxBytes)) { dropped++; return false; }
      add(e);
      return true;
    },
    // 取一批（不出队，发成功再 ack）：不超过协议的条数 / 字节上限，至少一条
    batch() {
      if (dropped) { add({ kind: 'log', text: `和控制面断开期间缓冲满了，略去 ${dropped} 条进度`, at: now() }); dropped = 0; }
      const out = []; let total = 256;
      for (let i = 0; i < items.length; i++) {
        total += sizes[i];
        if (out.length && (total > EVENT_BATCH.bytes || out.length === EVENT_BATCH.items)) break;
        out.push(items[i]);
      }
      sent = out.length;
      return out;
    },
    ack(n) {
      for (let i = 0; i < n; i++) bytes -= sizes[i];
      items.splice(0, n); sizes.splice(0, n); sent = 0;
    },
    clear() { items = []; sizes = []; bytes = 0; dropped = 0; sent = 0; },
  };
}

module.exports = { createEventQueue, clipEvent, clipHead, clipTail, MAX_ITEMS, MAX_BYTES };
