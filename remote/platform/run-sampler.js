'use strict';
const fs = require('node:fs');
const os = require('node:os');
const interval = 15000;
function counters(platform = process.platform, read = fs.readFileSync, system = os) {
  let memFree = null, total = 0, idle = 0;
  if (platform === 'linux') {
    const match = /^MemAvailable:\s+(\d+) kB$/m.exec(read('/proc/meminfo', 'utf8'));
    if (match) memFree = Number(match[1]) * 1024;
    const times = read('/proc/stat', 'utf8').split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
    // guest / guest_nice 已经包括在 user / nice 中；iowait 算空闲。
    idle = times[3] + times[4]; total = times.reduce((a,b) => a + b, 0);
  } else {
    memFree = system.freemem();
    for (const { times } of system.cpus()) {
      idle += times.idle; total += Object.values(times).reduce((a,b) => a + b, 0);
    }
  }
  return { memFree, total, idle };
}
function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function sampler(read = counters, now = Date.now) {
  const history = [];
  let previous, last = -Infinity, value;
  return running => {
    const at = now();
    if (at >= last && at - last < interval) return value;
    last = at;
    let raw;
    try { raw = read(); } catch { /* 采不到时跳过该项。 */ }
    const total = raw?.total - previous?.total, idle = raw?.idle - previous?.idle;
    const cpu = total > 0 && idle >= 0 && idle <= total ? 100 * (1 - idle / total) : null;
    previous = raw;
    history.push({ memFree: raw?.memFree, cpu });
    if (history.length > 3) history.shift();
    const free = median(history.map(x => x.memFree));
    const cpuSamples = history.map(x => x.cpu);
    value = {
      memFree: free === null ? null : Math.round(free),
      cpu: cpuSamples.length === 3 && cpuSamples.every(Number.isFinite) ? median(cpuSamples) : null,
      sampledRunning: running
    };
    return value;
  };
}
module.exports = { counters, sampler, interval };
