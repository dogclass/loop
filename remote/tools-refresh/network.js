'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('../jsonfile.js');
const digest = value => createHash('sha256').update(value).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const day = 86400000;
function network({
  dir,
  fetchFn = globalThis.fetch,
  github,
  now = Date.now,
  wait = sleep,
  budget = github.budget
}) {
  const missingCommitTtl = require('../tools-policy.js').params.missingCommitDays * day;
  const cache = path.join(dir, 'tools-refresh-cache');
  fs.mkdirSync(cache, {
    recursive: true,
    mode: 0o700
  });
  const last = new Map();
  let remaining = budget, requests = 0;
  const exhausted = new Map();
  async function readBody(res, max) {
    if (Number(res.headers.get('content-length')) > max) throw Error('响应过大');
    const reader = res.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks = [];
    let bytes = 0;
    try {
      while (true) {
        const {
          done,
          value
        } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > max) {
          await reader.cancel();
          throw Error('响应过大');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, bytes);
  }
  async function get(url, {
    body,
    raw,
    range,
    optional,
    requestLimit = Infinity, reportQuota, ttl = 20 * 3600000
  } = {}) {
    const host = new URL(url).hostname;
    const gh = host === 'api.github.com';
    const file = path.join(cache, digest(JSON.stringify([url, body, raw, range])));
    const hit = readJson(file);
    const reportedCommit = optional === 'reportedCommit';
    if (reportedCommit && hit?.missingUntil > now()) return null;
    if (hit && !hit.missingUntil && now() - hit.at < ttl) return range ? Buffer.from(hit.value, 'base64') : hit.value;
    const resource = url.includes('/search/') ? 'search' : url.endsWith('/graphql') ? 'graphql' : 'core';
    if (gh && (remaining <= 0 || requests >= requestLimit || exhausted.get(resource) > now())) throw Object.assign(Error('GitHub 额度用完'), {
      limited: true
    });
    if (reportQuota) {
      if (reportQuota.left <= 0) throw Object.assign(Error('上报版本核查额度用完'), { limited: true });
      reportQuota.left--;
    }
    const interval = host === 'pypistats.org' ? 1200 : host === 'api.github.com' && url.includes('/search/') ? github.authenticated ? 2200 : 6300 : 180;
    await wait(Math.max(0, (last.get(host) || 0) + interval - now()));
    last.set(host, now());
    if (gh) {remaining--; requests++;}
    const opts = {
      method: body ? 'POST' : 'GET',
      headers: {
        'User-Agent': 'tools-catalog-refresh',
        ...(body && {
          'Content-Type': 'application/json'
        }),
        ...(range && {
          Range: 'bytes=' + range.join('-')
        })
      },
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
      ...(body && {
        body: JSON.stringify(body)
      })
    };
    const res = await (gh ? github.request : fetchFn)(url, opts);
    const left = res.headers?.get('x-ratelimit-remaining');
    if (gh && left != null && /^\d+$/.test(left)) {
      const bucket = res.headers.get('x-ratelimit-resource') || resource;
      if (bucket === 'core') remaining = Math.min(remaining, Number(left));
      if (Number(left) === 0) exhausted.set(bucket, Number(res.headers.get('x-ratelimit-reset')) * 1000 || now() + 60000);
    }
    // 仓库转手后 REST 返回 api.github.com/repositories/<数字>，只跟这类跳转。
    if (gh && res.status === 301) {
      const loc = new URL(res.headers.get('location'), url);
      if (loc.origin !== 'https://api.github.com' || !/^\/repositories\/\d+(?:\/|$)/.test(loc.pathname)) throw Error('仓库跳转待核对');
      return get(loc.href, {
        optional, requestLimit, reportQuota,
        ttl
      });
    }
    if (res.status === 429 || gh && res.status === 403 && (reportQuota || remaining <= 0 || exhausted.get(resource) > now() || res.headers?.get('retry-after'))) throw Object.assign(Error(gh ? 'GitHub 限流' : host + ' 限流'), {
      limited: true
    });
    function missing() {
      if (reportedCommit && !writeJson(file, { missingUntil: now() + missingCommitTtl }))
        throw Error('刷新缓存写入失败');
      return null;
    }
    if (optional && res.status === 404) return missing();
    if (optional === 'reportedCommit' && gh && res.status === 422 && /\/commits\/[0-9a-f]{40}$/.test(url)) {
      const error = JSON.parse((await readBody(res, 8192)).toString('utf8'));
      if (/^No commit found for SHA/i.test(error.message)) return missing();
    }
    if (!res.ok || range && res.status !== 206) throw Error(host + ' HTTP ' + res.status);
    const bytes = await readBody(res, range ? range[1] - range[0] + 1 : 32 * 1024 * 1024);
    const value = range ? bytes.toString('base64') : raw ? bytes.toString('utf8') : JSON.parse(bytes.toString('utf8'));
    if (!writeJson(file, {
      at: now(),
      value
    })) throw Error('刷新缓存写入失败');
    return range ? Buffer.from(value, 'base64') : value;
  }
  function client(requestLimit = Infinity, reportQuota) {
    const read = (url, options) => get(url,{...options,requestLimit,reportQuota});
    return {get:read, gh:(route,options)=>read('https://api.github.com'+route,options), now,
      authenticated:github.authenticated, remaining:()=>Math.min(remaining, requestLimit-requests), used:()=>requests,
      slice(allowance, { allHosts = false } = {}) {
        // 上报预算只统计这个子客户端的实际出网，和目录自查共用 GitHub 官方剩余额度。
        if (allHosts) return client(requestLimit, { left: allowance });
        return client(Math.min(requestLimit, requests + allowance));
      }};
  }
  return client();
}
module.exports = {
  network,
  digest,
  day
};
