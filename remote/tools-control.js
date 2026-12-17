'use strict';

const path = require('node:path');
const { readJson } = require('./jsonfile.js');
const { match, catalogRow } = require('./tools-directory.js');
const { hits, limitInventory } = require('./tools-policy.js');
const tools = require('./tools.js');
const quarantine = require('./tools-quarantine.js');

// 复用已配置的 VPS SSH 回环端口和节点登记，令牌只用于指定端口的目录读取和版本上报。
function catalogPeer(confDir, fetchFn = globalThis.fetch) {
  const platform = require('./platform/index.js'),
    dir = platform.nodeGatewayDir(confDir);
  const port = readJson(path.join(dir, 'gateway.json'), {}).planControlPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return {};
  const upstream = 'http://127.0.0.1:' + port;
  return {
    upstream,
    peerFetch: (url, opts) => {
      if (url.origin !== upstream) throw Error('控制面地址不符');
      const allowed = opts.method === 'POST'
        ? ['/node/tools-inventory', '/node/tools-nominate', '/node/tools-report'].includes(url.pathname)
        : (!opts.method || opts.method === 'GET') && ['/flow/tools/catalog', '/flow/tools/catalog/item', '/flow/tools/catalog/changes', '/flow/tools/catalog/icons', '/flow/tools/catalog/policy', '/node/tools-nominations'].includes(url.pathname);
      if (!allowed) throw Error('目录同步路径无效');
      const registration = JSON.parse(platform.readGatewaySecret(path.join(dir, 'plan-node.json')));
      if (registration.v !== 1 || !/^[a-f0-9]{64}$/.test(registration.token)) throw Error('目录同步节点登记无效');
      const token = registration.token;
      return fetchFn(url, {
        ...opts,
        redirect: 'error',
        headers: {
          'x-vpsc-token': token, ...(opts.method === 'POST' && { 'content-type': 'application/json' })
        }
      });
    }
  };
}
function enrich(scanned, checks, items) {
  const rows = tools.matrix(scanned, checks),
    byKey = new Map(rows.map(row => [row.key, row]));
  for (const item of scanned.items) {
    const row = byKey.get(item.key);
    const info = catalogRow(items, item);
    if (row && info && (!row.catalog || info.latestPin)) row.catalog = info;
  }
  for (const q of scanned.quarantines || []) {
    let row = byKey.get(q.key);
    if (!row) {
      row = {
        key: q.key,
        name: q.name,
        kind: q.kind,
        pin: q.pin,
        origin: 'vpsc',
        envKeys: [],
        envCount: 0,
        args: [],
        sources: [],
        versions: {},
        cells: Object.fromEntries(tools.toolIds().map(t => [t, {
          status: 'can'
        }]))
      };
      rows.push(row);
      byKey.set(q.key, row);
    }
    const entry = items.find(e => e.id === q.id);
    if (entry) row.catalog = {
      id: entry.id,
      status: entry.status,
      ...(entry.repo && { repo: entry.repo }),
      reason: entry.reason,
      latestPin: entry.pin
    };
    row.quarantine ||= {
      at: q.at,
      advisory: q.advisory,
      tools: []
    };
    if (!row.quarantine.tools.includes(q.tool)) row.quarantine.tools.push(q.tool);
  }
  return rows;
}
function machines({
  home,
  nodes,
  localControl,
  defaultNode,
  store,
  confirm,
  audit
}) {
  const list = () => localControl ? nodes.list().filter(n => n.name === defaultNode() && n.online) : [{
    name: 'vps',
    toolsQuarantine: true
  }, ...nodes.list().filter(n => n.name !== 'vps' && n.online && n.toolsCheck)];
  async function scan(n) {
    if (n.name === 'vps') return {
      ...tools.scan(home),
      quarantines: quarantine.reports(home)
    };
    return (await nodes.toolsRequest(n.name, 'tools-scan', n.toolsQuarantine ? {
      quarantines: true
    } : {})).tools;
  }
  function installed(scanned, { forUpstream = false } = {}) {
    const entries = forUpstream
      ? (store.allItems ? store.allItems({ forNode: true }) : store.current().items)
      : (store.allItems ? store.allItems() : store.current().items);
    const rows = new Map();
    for (const item of scanned.items) {
      const pin = quarantine.installedPin(item);
      if (!/^(?:\d+\.\d+\.\d+|[0-9a-f]{40})$/.test(pin) || pin.length > 80) continue;
      const e = match(entries, item);
      if (!e) continue;
      if (forUpstream && (e.scope || 'public') === 'own') continue;
      rows.set(e.id + '@' + pin, { id: e.id, pin });
    }
    return limitInventory([...rows.values()]);
  }

  async function reportInventory(peer) {
    const node = list()[0];
    if (!node || !peer.peerFetch) return;
    const scanned = await scan(node);
    if (Object.keys(scanned.errors || {}).length) return;
    const items = installed(scanned, { forUpstream: true }).slice(0, 500);
    const response = await peer.peerFetch(new URL('/node/tools-inventory', peer.upstream), {
      method: 'POST', body: JSON.stringify({ v: 1, items }), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('目录版本上报暂时不可用');
  }

  async function inventory() {
    const versions = Object.create(null);
    const add = row => (versions[row.id] ||= new Set()).add(row.pin);
    const scanned = new Map();
    for (const n of list()) {
      try { scanned.set(n.name, installed(await scan(n))); } catch { /* 离线节点使用上次清单 */ }
    }
    for (const n of nodes.list()) {
      const rows = [...(scanned.get(n.name) || []), ...(nodes.catalogInventory?.(n.name) || [])];
      for (const row of limitInventory(rows)) add(row);
      scanned.delete(n.name);
    }
    for (const rows of scanned.values()) for (const row of rows) add(row);
    return versions;
  }
  async function disable(malicious, affected = new Set()) {
    malicious = malicious.filter(e => hits(e).length);
    if (!malicious.length) return affected.size;
    for (const n of list()) {
      if (!n.toolsQuarantine) continue;
      const seen = new Set();
      let applied = false;
      let s;
      try {
        s = await scan(n);
      } catch {
        continue;
      }
      for (const it of s.items) {
        if (it.origin !== 'vpsc' || it.source?.readonly) continue;
        const pin = quarantine.installedPin(it);
        const e = match(malicious.filter(row => hits(row).some(m => m.pin === pin)), it);
        const hit = hits(e).find(m => m.pin === pin);
        if (!hit || seen.has(it.key + pin)) continue;
        seen.add(it.key + pin);
        const ticket = {
          id: e.id,
          key: it.key,
          pin,
          advisory: hit.advisory
        };
        try {
          const res = n.name === 'vps' ? await quarantine.disable(home, ticket, {
            confirm
          }) : (await nodes.toolsRequest(n.name, 'tools-quarantine', ticket)).result;
          if (res.count) {
            applied = true;
            await audit({
              who: 'system',
              via: '目录刷新',
              act: '停用恶意插件',
              kind: 'tools',
              id: n.name,
              title: e.title,
              detail: hit.advisory
            });
          }
        } catch {/* 保留告警，节点重新上线或数据源恢复后重试 */}
      }
      if (applied) affected.add(n.name);
    }
    return affected.size;
  }
  return {
    inventory, reportInventory,
    disable
  };
}
module.exports = {
  catalogPeer,
  enrich,
  machines
};
