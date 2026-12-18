// 由安卓的 Rust 启动代码注入。m.js 在装入电脑界面前取走入口，启动凭据只用于第一次固定公钥。
// 网页版、iOS 和旧安装包没有这个入口，不会向电脑索取地址。
;(function (proof) {
  'use strict';
  if (!/^[a-f0-9]{64}$/.test(proof) || window !== window.top || location.hostname !== 'tauri.localhost' || location.port ||
      !['http:', 'https:'].includes(location.protocol) || !['/', '/index.html'].includes(location.pathname)) return;

  globalThis.LoopPhoneDirect = function ({ phone, session, rand, seal, unseal, refresh, invalid }) {
    const invoke = globalThis.__TAURI__.core.invoke;
    let routes, selected, scanning, timer, label, pending, sequence = 0, refreshed = 0, stopped = false;
    const active = () => !stopped && !document.hidden;
    function select(slot) {
      selected = slot;
      if (label) label.textContent = slot == null ? '云端中转' : '家里直连';
    }
    function show() {
      const head = document.querySelector('.lp-head');
      if (!head) return;
      label = document.createElement('span');
      label.setAttribute('role', 'status');
      Object.assign(label.style, { flex: 'none', fontSize: '12px', whiteSpace: 'nowrap', color: 'var(--muted)' });
      select(selected);
      head.append(label);
    }
    // 原生命令本身有连接和总时限。IPC 没有回话时也能及时改走中继。
    async function native(cmd, args, ms) {
      let limit;
      try {
        return await Promise.race([invoke(cmd, args), new Promise((_, reject) => {
          limit = setTimeout(() => reject(Error('直连超时')), ms);
        })]);
      } finally { clearTimeout(limit); }
    }
    async function exchange(current, slot, op, fields, check) {
      const n = rand(18), probe = op === 'ping';
      const data = await seal({ ...fields, op, n, t: Date.now() });
      check?.();
      if (!active() || current !== routes) throw Error('直连已切换');
      const raw = await native('phone_direct', { session, serial: current.serial, slot, data, probe }, probe ? 2000 : 5000);
      const result = await unseal(raw);
      if (stopped || current !== routes || result?.n !== n || !Array.isArray(result.items) ||
          !result.items.length || result.items.length > 3 || !result.items.every(m => probe
            ? m?.k === 'pong' : m?.rid === fields.rid && ['response', 'ack', 'working', 'reset', 'failed'].includes(m.k)))
        throw Error('直连回话不匹配');
      return result.items;
    }
    // 只让无副作用的探测竞速。同级最先通过验密的胜出，局域网都不可用时才试 Tailscale。
    async function choose(current, skip, firstTier) {
      for (let tier = firstTier; tier <= 1; tier++) {
        if (!active() || routes !== current) return;
        const slots = current.tiers.map((_, i) => i).filter(i => !skip?.has(i) && current.tiers[i] === tier);
        if (!slots.length) continue;
        try {
          return await Promise.any(slots.map(async i => { await exchange(current, i, 'ping'); return i; }));
        } catch { /* 本级不可达，继续试下一级 */ }
      }
      return null;
    }
    function scan(skip, firstTier = 0) {
      if (!active() || !routes?.tiers.length || !skip && scanning) return scanning;
      // 正文失败后重新择路。先前的定时探测即使迟到，也不能把刚刚失败的地址选回来。
      const current = routes;
      const task = choose(current, skip, firstTier).then(slot => {
        if (active() && current === routes && scanning === task) select(slot);
      }).finally(() => { if (scanning === task) scanning = null; });
      return scanning = task;
    }
    async function install(grant, serial) {
      const prefix = ['loop-direct:v1', phone, session, serial, ''].join('|');
      if (stopped || typeof grant?.body !== 'string' || !grant.body.startsWith(prefix) || routes && serial <= routes.serial) return;
      const { body, key, sig } = grant;
      try {
        const tiers = await native('phone_direct_routes', { proof: serial === 0 ? proof : '', body, key, sig }, 1500);
        if (stopped || !Array.isArray(tiers) || !tiers.every(t => t === 0 || t === 1) || routes && serial <= routes.serial) return;
        // 原生已验签并替换清单。原样续期时保持当前线路，避免每分钟短暂跳回中继。
        const list = body.slice(prefix.length);
        if (list !== routes?.list) select(null);
        routes = { serial, tiers, list };
        scanning = null;
        await scan();
      } catch { if (!routes || serial > routes.serial) select(null); }
    }
    // 换网、电脑重启、通知丢失后仍会从加密中继重新取清单。旧的回复不能覆盖新清单。
    function ask() {
      if (!active() || !routes) return;
      const ref = rand(18);
      refreshed = Date.now();
      pending = { ref, serial: ++sequence };
      refresh({ session, serial: sequence }, ref).catch(e => { if (e.status === 401) invalid(); });
    }
    function take(m) {
      if (m.k === 'routesChanged') ask();
      if (m.k === 'routes' && pending && pending.ref === m.ref) {
        const { serial } = pending;
        pending = null;
        void install(m.direct, serial);
      }
    }
    function tick() {
      clearTimeout(timer);
      if (!active()) return;
      if (Date.now() - refreshed >= 60000 || Date.now() < refreshed) ask();
      else void scan();
      timer = setTimeout(tick, 15000);
    }
    async function start(grant) {
      refreshed = Date.now();
      await install(grant, 0);
      if (active() && routes) timer = setTimeout(tick, 15000);
    }
    function visibility() {
      clearTimeout(timer);
      if (active() && routes) { ask(); void scan(); timer = setTimeout(tick, 15000); }
    }
    async function send(op, fields, check) {
      if (selected == null || !active()) return;
      // 同一请求只串行发送。换路只换外层随机数和时间，原分片、rid 和内层请求 id 原样保留。
      const current = routes, failed = new Set();
      while (selected != null && current === routes && active()) {
        const slot = selected;
        try { return await exchange(current, slot, op, fields, check); }
        catch {
          check?.(); // 原请求在等待期间已经取消或超时，不能再让另一条路线发出去。
          if (current !== routes) return;
          failed.add(slot);
          select(null);
          // 小探测通了，大包仍可能失败。优先再选一条局域网线路，再给 Tailscale 一次机会。
          if (failed.size >= 3 || failed.size === 2 && current.tiers[slot] === 1) return;
          await scan(failed, failed.size === 2 ? 1 : 0);
        }
      }
    }
    function stop() {
      stopped = true; routes = pending = null;
      clearTimeout(timer); select(null);
      invoke('phone_direct_clear', { session }).catch(() => { /* 原生端还有清单有效期 */ });
    }
    return { start, send, stop, take, visibility, show };
  };
})('__LOOP_DIRECT_BOOT__');
