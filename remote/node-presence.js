'use strict';
const path = require('path');
const { TZ, ymd } = require('./time.js');
const { readJson, writeJson } = require('./jsonfile.js');

const HOUR = 3600e3, DAY = 24 * HOUR, TICK = 60000;
function classify(days, today) {
  const cutoff = ymd(today);
  const valid = days.filter(d => d.day < cutoff && d.observed >= 12 * HOUR)
    .sort((a, b) => b.day.localeCompare(a.day)).slice(0, 2);
  return valid.length === 2 && valid.every(d => d.online < d.observed - 2 * HOUR);
}

function accumulate(totals, start, end) {
  while (start < end) {
    const day = ymd(start);
    const stop = Math.min(end, (Math.floor((start + TZ) / DAY) + 1) * DAY - TZ);
    totals[day] = (totals[day] || 0) + stop - start;
    start = stop;
  }
}
const validDay = key => typeof key === 'string' && /^\d{4}-\d\d-\d\d$/.test(key);
const totalsOK = obj => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.entries(obj).every(([day, ms]) => validDay(day) && Number.isSafeInteger(ms) && ms >= 0);

function track(dir, now) {
  const file = path.join(dir, 'node-presence.json');
  const saved = readJson(file, null);
  const valid = totalsOK(saved?.observed) && saved.nodes && typeof saved.nodes === 'object' &&
    !Array.isArray(saved.nodes) && Object.values(saved.nodes).every(n => n && validDay(n.since) && (n.before === undefined || Number.isSafeInteger(n.before) && n.before >= 0) && totalsOK(n.online));
  const observed = valid ? saved.observed : {};
  const nodes = new Map(valid ? Object.entries(saved.nodes) : []);
  let lastTick = now(), timer;
  function flush() {
    clearTimeout(timer); timer = null;
    return writeJson(file, { observed, nodes: Object.fromEntries(nodes) });
  }
  function dirty() {
    if (!timer) timer = setTimeout(flush, 1000).unref();
  }
  function register(name, at = now()) {
    if (!nodes.has(name)) {
      const since = ymd(at), midnight = Date.parse(since + 'T00:00:00+08:00');
      const before = (observed[since] || 0) + Math.max(0, at - Math.max(lastTick, midnight, at - 2 * TICK));
      nodes.set(name, { since, before, online: {} });
      dirty();
    }
    return nodes.get(name);
  }
  function seen(name, previous, at, lease) {
    const n = register(name, at);
    if (Number.isFinite(previous) && previous < at && at - previous <= lease) {
      accumulate(n.online, previous, at); dirty();
    }
  }
  function tick(names, localName) {
    const at = now(), start = Math.max(lastTick, at - 2 * TICK);
    for (const name of names) register(name, start);
    if (localName) accumulate(register(localName, start).online, start, at);
    accumulate(observed, start, at);
    lastTick = at;
    const cutoff = ymd(at - 13 * DAY);
    for (const totals of [observed, ...Array.from(nodes.values(), n => n.online)]) {
      for (const day of Object.keys(totals)) if (day < cutoff) delete totals[day];
    }
    dirty();
  }
  function describe(name, sameMachine) {
    const n = nodes.get(name), at = now(), today = ymd(at);
    const cutoff = ymd(at - 13 * DAY), week = ymd(at - 6 * DAY);
    const days = n ? [...new Set([...Object.keys(observed), ...Object.keys(n.online)])]
      .filter(day => day >= cutoff && day >= n.since && day <= today).sort()
      .map(day => ({ day, observed: Math.max(0, (observed[day] || 0) - (day === n.since ? n.before || 0 : 0)), online: n.online[day] || 0 })) : [];
    return { oftenOffline: !sameMachine && classify(days, today), presence: { days: days.filter(d => d.day >= week) } };
  }
  function remove(name) { if (nodes.delete(name)) flush(); }
  return { register, seen, tick, describe, remove, flush };
}
module.exports = { classify, track, TICK };
