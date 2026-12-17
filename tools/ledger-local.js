#!/usr/bin/env node
'use strict';
const os = require('os');
const path = require('path');
const { collect, projectDir } = require('../local/ledger.js');
const root = path.resolve(__dirname, '..');
if (require.main === module) {
  collect({ dir: projectDir(root, os.homedir()), stateDir: path.join(root, '.state') })
    .then(r => console.log('本机用量已按天汇总，共 ' + r.days.length + ' 天'))
    .catch(() => { console.error('本机用量汇总失败'); process.exitCode = 1; });
}
module.exports = { collect, projectDir };
