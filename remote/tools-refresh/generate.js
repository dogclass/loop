'use strict';

const path = require('node:path');
const { readJson, writeText } = require('../jsonfile.js');
const { classify } = require('../tools-taxonomy.js');
const { parsePinnedInstallSpec } = require('../tools.js');
function installSpec(e, member) {
  if (e.kind !== 'mcp') {
    const m = member || e;
    return {
      kind: 'skill',
      name: m.name,
      dirName: m.dirName,
      subdir: m.subdir || '',
      commit: e.commit,
      repo: e.repo
    };
  }
  return {
    kind: 'mcp',
    name: e.name,
    ...(e.repo && {
      repo: e.repo
    }),
    transport: e.transport,
    ...(e.transport === 'http' ? {
      url: e.url
    } : {
      command: e.command,
      args: e.args
    })
  };
}
function validateEntry(e) {
  if (e.kind !== 'mcp' && !e.repo) throw Error('Skill 缺少来源仓库');
  if (e.kind === 'set') {
    if (!Array.isArray(e.members) || !e.members.length) throw Error('套装缺少成员');
    for (const m of e.members) parsePinnedInstallSpec(installSpec(e, m));
  } else {
    const parsed = parsePinnedInstallSpec(installSpec(e));
    if (parsed.transport === 'stdio' && (!/^\d+\.\d+\.\d+$/.test(parsed.pin) || e.pin !== parsed.pin)) {
      throw Error('目录只收锁定到 x.y.z 的正式版');
    }
  }
}
function generate(data) {
  return data.map(source => {
    const e = classify(source);
    validateEntry(e);
    const flags = new Set(e.flags || []);
    if (/Cookie/i.test(e.notes || '')) flags.add('cookie');
    if (e.transport === 'http' && (e.setup?.needsLogin || ['oauth', 'header', 'query'].includes(e.auth))) flags.add('unverifiedTools');
    return {
      ...e,
      trust: e.channel === 'official' ? 'official' : 'community',
      status: e.status || 'listed',
      pin: e.pin || 'http',
      repo: e.repo || '',
      license: e.license || '',
      flags: [...flags],
      firstSeen: e.firstSeen || e.checkedAt,
      updatedAt: e.updatedAt || e.checkedAt,
      scores: {
        ...e.scores,
        imputed: Array.isArray(e.scores.imputed) ? !!e.scores.imputed.length : !!e.scores.imputed
      }
    };
  });
}
if (require.main === module) {
  const data = readJson(process.argv[2] || path.resolve(__dirname, '../../docs/catalog-research/v2/candidates-v2.json'));
  const rows = generate(data.items || data);
  const output = '[\n' + rows.map(e => JSON.stringify(e)).join(',\n') + '\n]\n';
  if (!writeText(process.argv[3] || path.resolve(__dirname, '../tools-catalog-data.json'), output)) throw Error('种子目录写入失败');
}
module.exports = {
  generate,
  installSpec,
  validateEntry
};
