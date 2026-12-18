'use strict';
// 静态手机壳。send / take 的外层沿用 m.js 的配对密钥和长轮询。这里不接触云端地址或凭据。
(() => {
  const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { fatal: true });
  const PART = 180 * 1024, WINDOW = 3, MAX = 16 << 20;
  // 即便两次发送都到了电脑而手机收不到回话，两组窗口合计仍小于 2 MiB。
  const OUTSTANDING = 2;
  const id = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const error = (message, code, status, data) => Object.assign(Error(message), { code, status, data });
  const pc = data => error(data?.code === 'pc_only' && data.error || '这一步要到电脑上做', 'pc_only', 403, data);
  const revoked = () => error('这台手机的配对已失效，请在电脑上重新扫码。', 'revoked', 401);
  const broken = () => error('收到的内容不完整，请刷新后再试。', 'integrity');
  const uncertain = '不确定有没有成功，请先刷新核对';
  const timeout = write => error(write ? uncertain : '等了很久还没收到回复，请检查手机和电脑的网络。', 'timeout', 504);
  const offline = () => error('电脑还没有回应，请确认电脑联网、回环还开着。', 'offline', 503);
  function base64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(s);
  }
  function bytes(s) {
    const raw = atob(s), a = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i);
    return a;
  }
  async function sha256(a) {
    const hash = await crypto.subtle.digest('SHA-256', a);
    return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  }
  function route(url) {
    const p = url.split('?')[0];
    if (p.startsWith('/api/vps/')) return p.slice(8);
    if (/^\/api\/(?:flow|board)\//.test(p)) return p.slice(4);
    return p;
  }

  function channel({ tiers, send, remember, received, duplicate, progress, onRevoke, onWriteTimeout, onChange }) {
    const queue = [], reads = new Map(), waiting = [];
    const byAction = new Set(Object.keys(tiers).filter(k => k.includes('#')).map(k => k.split('#')[0]));
    let active, busy = false, stopped, timer, away = false, lastPull = 0, paused = false, visibility = 0;
    let revision = 0;
    function invalidate() { reads.clear(); revision++; }
    function level(method, url, action) {
      if (typeof method !== 'string' || typeof url !== 'string') return 'pc';
      const path = route(url);
      if (!/^\/[\w-]+(?:\/[\w-]+)*$/.test(path)) return 'pc';
      let key = method.toUpperCase() + ' ' + path;
      if (byAction.has(key)) {
        if (typeof action !== 'string' || !/^[\w.-]{1,80}$/.test(action)) return 'pc';
        key += '#' + action;
      }
      return Object.hasOwn(tiers, key) ? tiers[key] : 'pc';
    }
    function can(method, path, action) { return !stopped && ['view', 'act'].includes(level(method, path, action)); }

    // 同一时间只允许一批在途。断线后优先续收已有的窗口，只有电脑已丢失传输状态才从第 0 片重发。
    // rid 只标记这次传输。每项请求的 id（包括写入回执）跨窗口、断线和手机重启不变。
    function link(online, seenAt) {
      // 电脑再次拉取就会取走之前排队的全部消息。即使应答在断网时过期，也不会永远占着名额。
      if (online && lastPull && seenAt > lastPull) waiting.length = 0;
      if (seenAt) lastPull = seenAt;
      if (online && away) { waiting.length = 0; resume(); }
      if (away !== (online === false)) invalidate();
      away = online === false;
    }
    function take(m) {
      if (m.k === 'changed' && !stopped) { invalidate(); onChange?.(); return; }
      if (!['ack', 'response', 'working', 'failed', 'reset'].includes(m.k)) return;
      const at = waiting.lastIndexOf(m.rid);
      if (at >= 0) { waiting.splice(0, at + 1); away = false; }
      if (!active || m.rid !== active.rid) return;
      if (active.inbox.length < WINDOW * 2) active.inbox.push(m);
      active.wake?.();
    }
    function resume() { active?.wake?.(); }
    function pause(hidden) {
      if (paused === hidden || stopped) return;
      paused = hidden;
      visibility++;
      invalidate();
      resume();
      if (!paused && queue.length && !busy) schedule();
    }
    function stop(e = revoked()) {
      stopped = e;
      invalidate();
      clearTimeout(timer);
      for (const item of queue.splice(0)) item.fail(e);
      if (active) { for (const item of active.batch) item.fail(e); resume(); }
    }
    async function transfer(batch, writes) {
      const input = enc.encode(JSON.stringify(batch.map(b => b.req)));
      if (input.length > MAX) throw error('内容太大，请分开发送。', 'too_large', 413);
      if (writes.length) {
        await remember?.(writes, batch[0].recovery);
        batch[0].saved = true; // 写操作始终单独一批
      }
      const hash = await sha256(input);
      for (let attempt = 0; attempt < 3; attempt++) {
        const x = active = { rid: id(), inbox: [], batch };
        function check() {
          if (stopped) throw stopped;
          if (batch.every(b => b.done)) throw Object.assign(timeout(), { notRelayed: true });
        }
        function wait(ms) {
          return new Promise(resolve => {
            const t = ms && setTimeout(() => x.wake(), ms);
            x.wake = () => { clearTimeout(t); x.wake = null; resolve(); };
          });
        }
        let part = 0, out, outHash, next = 0, end = 0, retries = 0;
        for (;;) {
          check();
          if (paused) { await wait(); continue; }
          // 电脑突然离线或用户反复关闭预览时，也不能让下一批请求不断占用云端队列。
          // 一台电脑最多三部手机，每部至多两条未确认的消息。收到迟到的回话也退还名额。
          if (away || waiting.length >= OUTSTANDING) throw offline();
          waiting.push(x.rid);
          try {
            if (out) {
              end = Math.min(next + WINDOW, Math.ceil(out.length / PART));
              await send('next', { rid: x.rid, sha256: outHash, next }, check);
            } else {
              const data = base64(input.subarray(part * PART, (part + 1) * PART));
              if (writes.length) batch[0].sent = true;
              await send('request', { rid: x.rid, part, data, size: input.length, sha256: hash }, check);
            }
          } catch (e) {
            if (e.status === 429 || e.status && e.status < 500 || e.notRelayed) waiting.pop();
            if (e.status === 401 || e.code === 'revoked') { stop(); onRevoke?.(); throw stopped; }
            if (e.code === 'offline' || e.status && e.status !== 429 && e.status < 500) throw e;
            // 发出后手机断网，电脑可能已经收到。先等现有回话，再用新随机数重传同一片。
          }
          let reset = false;
          for (;;) {
            check();
            if (!x.inbox.length) {
              const before = visibility;
              await wait(paused ? 0 : 10000);
              // 切回前台先让长轮询按原序号补回缺片。切换本身不算超时、也不触发重发。
              if (before !== visibility && !x.inbox.length) continue;
            }
            check();
            const m = x.inbox.shift();
            if (!m) {
              if (++retries > 2) throw timeout();
              break;
            }
            if (m.k === 'reset') { reset = true; break; }
            if (m.k === 'failed') throw error(m.message, m.code || 'failed', 502);
            if (m.k === 'working') { retries = 0; continue; }
            if (m.k === 'ack') {
              if (out || m.next <= part) continue;
              if (m.next !== part + 1 || m.next * PART >= input.length) throw broken();
              retries = 0;
              part = m.next;
              break;
            }
            if ((part + 1) * PART < input.length || !Number.isInteger(m.part) || !Number.isSafeInteger(m.size) ||
                m.size <= 0 || m.size > MAX || typeof m.data !== 'string' || m.data.length > PART * 4 / 3) throw broken();
            if (!out) {
              outHash = m.sha256;
              out = new Uint8Array(m.size);
              end = Math.min(WINDOW, Math.ceil(out.length / PART));
            }
            if (m.sha256 !== outHash || m.size !== out.length) throw broken();
            if (m.part !== next) continue; // 重复片丢弃，缺片由下一次确认从断点补
            const piece = bytes(m.data);
            if (piece.length !== Math.min(PART, out.length - next * PART)) throw broken();
            out.set(piece, next++ * PART);
            retries = 0;
            if (batch[0].req.kind === 'files') progress?.(Math.min(out.length, next * PART), out.length);
            if (next * PART >= out.length) {
              if (await sha256(out) !== outHash) throw broken();
              const replies = JSON.parse(dec.decode(out));
              if (!Array.isArray(replies) || replies.length !== batch.length ||
                  replies.some((r, i) => r?.id !== batch[i].req.id || !Number.isInteger(r.status))) throw broken();
              check();
              return replies;
            }
            if (next === end) break;
          }
          if (reset) break;
        }
      }
      throw timeout();
    }
    async function drain() {
      if (busy || stopped || paused) return;
      busy = true;
      while (queue.length && !stopped && !paused) {
        const split = queue.findIndex(b => b.alone);
        const size = split === 0 ? 1 : split < 0 ? 16 : Math.min(16, split);
        const batch = queue.splice(0, size).filter(b => !b.done);
        if (!batch.length) continue;
        const writes = batch.filter(b => b.write).map(b => b.req);
        try {
          if (away || waiting.length >= OUTSTANDING) throw offline();
          const replies = await transfer(batch, writes);
          if (writes.length && replies[0].body?.code !== 'uncertain') await received?.(writes);
          for (const [i, r] of replies.entries()) {
            if (stopped) throw stopped;
            if (r.body?.code === 'revoked') { stop(); onRevoke?.(); break; }
            if (r.body?.code === 'pc_only' || r.status === 403) batch[i].fail(pc(r.body));
            else batch[i].ok(r);
          }
        } catch (e) {
          const first = batch[0];
          if (first.saved && !first.sent && !first.recovery) await received?.(writes);
          for (const b of batch) b.fail(e);
        }
        finally { active = null; }
      }
      busy = false;
    }
    function schedule() {
      if (!busy && !paused) { clearTimeout(timer); timer = setTimeout(drain, 12); }
    }
    function submit(req, { signal, timeout: ms } = {}, recovery = false) {
      if (stopped) return Promise.reject(stopped);
      if (signal?.aborted) return Promise.reject(signal.reason);
      const write = !req.kind && level(req.method, req.path, req.body?.action) === 'act';
      if (queue.length >= 100) return Promise.reject(timeout(write));
      if (write && !recovery && duplicate?.(req)) return Promise.reject(error(uncertain, 'uncertain'));
      if (write) invalidate(); // 写入之后读同一个地址也不能复用写入前那一批
      const alone = !!req.kind || req.encoding === 'base64' || !!req.headers?.range || write;
      return new Promise((resolve, reject) => {
        const b = { req, write, alone, recovery, ok: value => finish(resolve, value), fail: e => finish(reject, e) };
        const abort = () => b.fail(signal.reason);
        const limit = setTimeout(() => b.fail(timeout(write)), ms || (write || req.kind ? 120000 : 45000));
        function finish(f, value) {
          if (b.done) return;
          b.done = true;
          clearTimeout(limit);
          signal?.removeEventListener('abort', abort);
          // 发出去以后才有可能已生效。只用已存下的原编号继续核对，不能重发排队时就过期的操作。
          if (f === reject && b.sent && !stopped && (['timeout', 'offline'].includes(value?.code) || value?.name === 'TimeoutError')) {
            value = timeout(true);
            if (!recovery) onWriteTimeout?.(req);
          }
          f(value);
          if (active?.batch.every(b => b.done)) resume();
        }
        signal?.addEventListener('abort', abort, { once: true });
        queue.push(b);
        schedule();
      });
    }
    async function call(url, opts = {}) {
      if (stopped) throw stopped;
      const method = (opts.method || 'GET').toUpperCase(), path = route(url);
      const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
      const req = { id: opts.requestId || id(), method, path, query };
      if (typeof req.id !== 'string' || !/^[\w-]{16,64}$/.test(req.id)) throw error('操作编号不对，请重新打开。', 'invalid', 400);
      req.body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
      if (!can(method, path, req.body?.action)) throw pc();
      if (req.body instanceof Blob || req.body instanceof ArrayBuffer || ArrayBuffer.isView(req.body)) {
        if ((req.body.size ?? req.body.byteLength) > MAX * 3 / 4) throw error('文件太大，请分开发送。', 'too_large', 413);
        const v = req.body instanceof Blob ? await req.body.arrayBuffer() : req.body;
        req.body = base64(ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v));
        req.encoding = 'base64';
      } else if (req.body && typeof req.body === 'object') req.body = JSON.parse(JSON.stringify(req.body));
      const range = new Headers(opts.headers).get('range');
      if (range) req.headers = { range };
      if (method !== 'GET' || opts.signal || range || opts.requestId || req.body !== undefined) return submit(req, opts);
      // 界面几个地方同一时刻读同一页时共用一次请求，不缓存上次的结果。
      if (!reads.has(url)) {
        const pending = submit(req, opts).finally(() => { if (reads.get(url) === pending) reads.delete(url); });
        reads.set(url, pending);
      }
      return reads.get(url);
    }
    async function request(url, opts) {
      const r = await call(url, opts);
      if (r.status < 200 || r.status >= 300) throw error(r.body?.error || '电脑没能完成这一步。', r.body?.code, r.status, r.body);
      return r.body;
    }
    async function raw(url, opts = {}) {
      const r = await call(url, opts);
      const body = opts.method?.toUpperCase() === 'HEAD' || r.status === 204 || r.status === 304 ? null :
        r.encoding === 'base64' ? bytes(r.body) : JSON.stringify(r.body);
      return new Response(body, { status: r.status, headers: r.headers });
    }
    async function files(hashes) {
      const r = await submit({ id: id(), kind: 'files', hashes });
      if (r.status !== 200) throw broken();
      return r.body;
    }
    return { can, request, fetch: raw, files, take, resume, pause, link, stop,
      get revision() { return revision; }, invalidate,
      recover: req => level(req.method, req.path, req.body?.action) === 'act' ? submit(req, {}, true) : Promise.reject(pc()) };
  }
  globalThis.LoopPhoneShell = { channel, sha256, base64, bytes, id, broken, uncertain };
})();
