'use strict';

const fs = require('node:fs');
const path = require('node:path');
const policy = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools-policy.json'), 'utf8'));
const params = Object.assign({}, ...policy.rules.map(r => r.params));
const hits = entry => [...(entry?.malicious || []), ...(entry?.advisories || [])];
const lockedPin = entry => entry?.kind === 'mcp' ? entry.pin : entry?.commit || entry?.pin;
const levels = Object.fromEntries(policy.rules.filter(r => r.level).map(r => [r.id, r.level]));

function validPolicy(value) {
  const string = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
  if (!Number.isSafeInteger(value?.version) || value.version < 1 || !Array.isArray(value.rules) ||
      !value.rules.length || value.rules.length > 128) return false;
  const seen = new Set();
  return value.rules.every(rule => {
    if (!rule || typeof rule !== 'object' || Object.keys(rule).some(key =>
      !['id', 'group', 'level', 'title', 'text', 'params'].includes(key)) || !string(rule.id, 80) || !/^[A-Z][A-Z0-9-]*$/.test(rule.id) ||
        seen.has(rule.id) || !['hard', 'channel', 'anomaly'].includes(rule.group) ||
        !string(rule.title, 120) || !string(rule.text, 2000) ||
        rule.level !== undefined && !string(rule.level, 80)) return false;
    seen.add(rule.id);
    if (rule.params === undefined) return true;
    return rule.params !== null && typeof rule.params === 'object' && !Array.isArray(rule.params) &&
      Object.keys(rule.params).length <= 64 && Object.entries(rule.params).every(([k, v]) =>
        /^[a-zA-Z][a-zA-Z0-9]{0,79}$/.test(k) && Number.isFinite(v));
  });
}

function limitInventory(rows) {
  const seen = new Map();
  return rows.filter(({ id, pin }) => {
    if (!seen.has(id)) seen.set(id, new Set());
    const pins = seen.get(id);
    if (pins.size >= params.nodePins || pins.has(pin)) return false;
    pins.add(pin);
    return true;
  });
}

module.exports = { policy, params, levels, hits, lockedPin, limitInventory, validPolicy };
