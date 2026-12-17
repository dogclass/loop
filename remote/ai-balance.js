'use strict';
const { createHash } = require('crypto');

const official = {
  deepseek: { url: 'https://api.deepseek.com/user/balance', parse: deepseek },
  'moonshotai-cn': { url: 'https://api.moonshot.cn/v1/users/me/balance', parse: moonshot },
};

function deepseek(data) {
  const row = data?.balance_infos?.[0];
  // 金额沿用供应商的十进制字符串，只取余额字段。
  const money = v => typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v);
  if (typeof data?.is_available !== 'boolean' || !['CNY','USD'].includes(row?.currency) ||
      ![row.total_balance,row.granted_balance,row.topped_up_balance].every(money)) return { error: 'invalid_response' };
  return { available: data.is_available, currency: row.currency, total: row.total_balance, granted: row.granted_balance, toppedUp: row.topped_up_balance };
}

function moonshot(result) {
  if (result?.code !== 0 || result.status !== true) return { error: 'invalid_response' };
  const { available_balance, voucher_balance, cash_balance } = result.data || {};
  if (![available_balance, voucher_balance, cash_balance].every(Number.isFinite) || voucher_balance < 0) return { error: 'invalid_response' };
  return { available: available_balance > 0, currency: 'CNY', total: String(available_balance),
    granted: String(voucher_balance), toppedUp: String(cash_balance) };
}

async function query(adapter, key, request, signal) {
  try {
    const response = await request(adapter.url, { method: 'GET', redirect: 'error', signal,
      headers: { authorization: 'Bearer ' + key } });
    if (response.status !== 200) {
      await response.body?.cancel();
      return { error: response.status === 401 || response.status === 403 ? 'invalid_key' : 'provider_error' };
    }
    return adapter.parse(await response.json());
  } catch (e) {
    return { error: signal.aborted ? 'timeout' : e instanceof SyntaxError ? 'invalid_response' : 'network_error' };
  }
}

module.exports = function balances({ deepseekKey, providerKey = provider => provider === 'deepseek' ? deepseekKey?.() : '', request = fetch, now = Date.now, signalFor = ms => AbortSignal.timeout(ms) }) {
  const cache = new Map();
  return async (provider, fresh, key) => {
    if (provider === 'zhipuai') return { message: '余额请到官网查看', consoleUrl: 'https://bigmodel.cn/finance/overview' };
    if (!Object.hasOwn(official, provider)) return null;
    key ??= providerKey(provider);
    if (!key) return { error: 'no_key' };
    const identity = createHash('sha256').update(key).digest('hex'), at = now();
    const last = cache.get(provider);
    if (last) {
      const same = identity === last.identity;
      if (last.pending || at - last.start < 60000) {
        if (!same) return { error: 'rate_limited' };
        if (last.pending) return last.pending;
        return last.value.error ? last.value : { ...last.value, cached: true };
      }
      if (same && !fresh && !last.value.error && at - last.value.at < 600000) return { ...last.value, cached: true };
    }
    const entry = { identity, start: at };
    entry.pending = query(official[provider], key, request, signalFor(10000)).then(value => {
      entry.value = value.error ? value : { ...value, at: now(), cached: false };
      entry.pending = null;
      return entry.value;
    });
    cache.set(provider, entry);
    return entry.pending;
  };
};
