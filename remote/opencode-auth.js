'use strict';
const fs = require('node:fs');
const path = require('node:path');

const presets = {
  deepseek: ['deepseek/deepseek-flash'],
  zhipuai: ['zhipuai/glm-5.3-flash', 'zhipuai/glm-5.3'],
  'moonshotai-cn': ['moonshotai-cn/kimi-k3'],
};

// 更早的实验版 SQLite 会忽略 readOnly 选项，不能拿用户的库试开。
const [major, minor] = process.versions.node.split('.').map(Number);
const canOpenReadOnly = major >= 24 || (major === 23 && minor >= 2) || (major === 22 && minor >= 12);

function storeDir(home, xdg = process.env.XDG_DATA_HOME) {
  return path.join(xdg || path.join(home, '.local/share'), 'opencode');
}

function apiKey(entry, type) {
  return entry?.type === type && typeof entry.key === 'string' ? entry.key.trim() : '';
}

// 新版优先，只查本家的启用行。旧 Node、坏库或无条目都继续读旧版文件。
function readKey(store, provider) {
  if (!Object.hasOwn(presets, provider)) return '';
  const file = path.join(store, 'opencode.db');
  if (canOpenReadOnly && fs.existsSync(file)) {
    try {
      const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
      try {
        const row = db.prepare('SELECT value FROM credential WHERE integration_id = ? AND active = 1 LIMIT 1').get(provider);
        const key = row && apiKey(JSON.parse(row.value), 'key');
        if (key) return key;
      } finally { db.close(); }
    } catch { /* 凭据解析的错误可能带原文，不输出。 */ }
  }
  try {
    const data = fs.readFileSync(path.join(store, 'auth.json'), 'utf8').replace(/^\uFEFF/, '');
    return apiKey(JSON.parse(data)?.[provider], 'api');
  } catch { return ''; }
}

module.exports = { canOpenReadOnly, presets, readKey, storeDir };
