'use strict';
const { capsOf } = require('../remote/executor-caps.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const platform = require('../remote/platform/index.js');
const { readJson, writeJson } = require('../remote/jsonfile.js');

// 每个运行只恢复直属父单的数据。不同账号、项目、隔离方式和 OpenCode 供应商各用一个目录。
function session(dir, spec, project, isolation, cwd, owner) {
  const { accounts, resume, credentialFiles } = capsOf(spec.executor);
  let credentials;
  if (accounts.homeEnv === 'CODEX_HOME') {
    const profile = !spec.accountSlot && process.env.CODEX_HOME || require('../remote/node-proto.js').accountHome(owner, spec.executor, spec.accountSlot || 'default');
    credentials = path.join(profile, credentialFiles[0]);
  } else if (accounts.homeEnv === 'CLAUDE_CONFIG_DIR') {
    const profile = spec.accountSlot ? require('../remote/node-proto.js').accountHome(owner, spec.executor, spec.accountSlot) : path.join(dir, 'claude-node');
    credentials = path.join(profile, credentialFiles[0]);
  } else {
    credentials = path.join(require('../remote/opencode-auth.js').storeDir(owner), 'auth.json');
  }
  // 同名槽位重新登录或默认登录目录变化时，沿用 VPS 的文件身份判定。
  const st = fs.statSync(credentials, { throwIfNoEntry: false });
  const key = [spec.board.ticket, spec.project, project.path, spec.subdir, spec.executor, spec.accountSlot || '',
    isolation, !!spec.taint, credentials, st?.ino, st?.mtimeMs, spec.gateway?.group,
    resume.scope === 'provider' && spec.model.split('/')[0]];
  const scope = path.join(dir, 'board-sessions', crypto.createHash('sha256').update(JSON.stringify(key)).digest('hex'));
  const folder = id => path.join(scope, crypto.createHash('sha256').update(id).digest('hex'));
  function transfer(from, to, sid, saving, sensitive) {
    const names = accounts.homeEnv === 'CODEX_HOME' ? ['sessions'] : ['opencode.db', 'opencode.db-wal'];
    const paths = names.map(name => [name, name]);
    if (accounts.homeEnv === 'CLAUDE_CONFIG_DIR') {
      // Claude 按运行 cwd 编码目录名。每次换临时副本都要把这一份 transcript 放到新目录。
      const file = sid + '.jsonl', live = path.join('projects', cwd.replace(/[^a-z0-9]/gi, '-'), file);
      paths.splice(0, paths.length, saving ? [live, file] : [file, live]);
    }
    let bytes = 0, count = 0;
    function copy(relative, target, depth) {
      const src = path.join(from, relative), dest = path.join(to, target);
      const st = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!st) return;
      if (++count > 2000 || depth > 10 || fs.realpathSync.native(src) !== path.resolve(src)) throw Error();
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(src)) copy(path.join(relative, name), path.join(target, name), depth + 1);
      } else if (st.isFile() && (resume.scope === 'provider' || src.endsWith('.jsonl'))) {
        if (st.nlink !== 1 || (bytes += st.size) > 64 * 1024 * 1024) throw Error();
        const fd = platform.openNoFollow(src, fs.constants.O_RDONLY);
        try {
          const data = fs.readFileSync(fd);
          if (sensitive?.(data) || !platform.inside(dest, to)) throw Error();
          fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
          fs.writeFileSync(dest, data, { flag: 'wx', mode: 0o600 }); // guard:ok 独占新临时副本，整目录随后发布
        } finally { fs.closeSync(fd); }
      }
    }
    for (const [name, target] of paths) copy(name, target, 0);
  }
  return {
    restore(home) {
      if (!spec.board.parent) return;
      const parent = folder(spec.board.parent), saved = readJson(path.join(parent, 'session.json'), null);
      if (!/^[\w.-]{1,200}$/.test(saved?.sid || '')) return;
      try { if (home) transfer(parent, home, saved.sid, false); return saved.sid; } catch { return; }
    },
    save(home, sid, sensitive) {
      if (!/^[\w.-]{1,200}$/.test(sid || '') || sensitive(sid)) return;
      const target = folder(spec.id);
      fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
      const staging = fs.mkdtempSync(path.join(scope, '.save-'));
      try {
        if (home) transfer(home, staging, sid, true, sensitive);
        if (writeJson(path.join(staging, 'session.json'), { sid })) fs.renameSync(staging, target);
      } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    },
  };
}
module.exports = { session };
