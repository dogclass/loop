'use strict';
const { setTimeout: delay } = require('node:timers/promises');

async function waitFor(cond, opts = {}) {
  const { timeout = 5000, step = 10, message = '等待条件成立超时' } = typeof opts === 'string' ? { message: opts } : opts;
  const end = Date.now() + timeout;
  for (;;) {
    const val = await cond();
    if (val) return val;
    const left = end - Date.now();
    if (left <= 0) throw new Error(typeof message === 'function' ? message() : message);
    await delay(Math.min(step, left));
  }
}

module.exports = { waitFor };
