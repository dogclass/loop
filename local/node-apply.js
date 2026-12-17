'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { git, contained, digest, patchBytes, zeroList, workRoot } = require('./node-work.js');
const { projectRoot, cleanEnv } = require('./node-config.js');
const proto = require('../remote/node-proto.js');
const { gitPathKey } = require('../remote/platform/paths.js');
const { writeJson } = require('../remote/jsonfile.js');

const { pinCommit, pruneRefs } = require('../remote/flow-view.js');
const filePaths = files => [...new Set(files.flatMap(f => f.from ? [f.from, f.path] : [f.path]))];
// 本机 git 没设提交人时，这一次提交用「回环 <loop@localhost>」顶上（和 node-work 首次提交同一个身份）；
// 只加在这条命令上、不写用户的 git 配置，设了 user.name / user.email 就照用用户自己的
async function identityArgs(root, env) {
  const has = async (key) => { try { return Boolean((await git(root, ['config', '--get', key], { env })).toString().trim()); } catch { return false; } };
  const [name, email] = await Promise.all([has('user.name'), has('user.email')]);
  return [...(name ? [] : ['-c', 'user.name=回环']), ...(email ? [] : ['-c', 'user.email=loop@localhost'])];
}
function versionRecord(rec, hash) {
  if (rec.hash === hash) return rec;
  const version = !rec.commit && rec.versions?.find(v => v.hash === hash);
  if (version) return { ...rec, hash, paths: version.paths };
}
async function pruneJobs(dir, config, keep) {
  const ids = new Set(keep);
  const failed = [];
  for (const project of config.projects) {
    try {
      const root = projectRoot(project.path, dir);
      if (fs.existsSync(path.join(root, '.git'))) await pruneRefs(args => git(root, args), id => ids.has(id));
    } catch { failed.push(project.id); }
  }
  if (failed.length) throw Error('未能清理项目隐藏引用：' + failed.join('、'));
}
function recordFile(dir, spec) {
  const store = path.join(dir, 'node-results');
  return path.join(store, digest(JSON.stringify([spec.id, spec.attempt])) + '.json');
}
function remember(dir, spec, project, result) {
  fs.mkdirSync(path.dirname(recordFile(dir, spec)), { recursive: true, mode: 0o700 });
  const paths = filePaths(result.files);
  const versions = result.checkpoints?.filter(r => !r.dropped && !r.final && r.sha256).map(r => ({ hash: r.sha256, paths: filePaths(r.files) }));
  if (!writeJson(recordFile(dir, spec), { hash: result.sha256, paths, ...(versions?.length && { versions: [...versions, { hash: result.sha256, paths }] }), ...(result.base && { base: result.base }), root: project.path, project: project.id }))
    throw Error('无法保存本机补丁指纹');
}
// Windows 的真索引可能保存 LF，工作区和批准的补丁保存 CRLF。临时索引只表示这次涉及的
// 工作区字节；git apply 仍在项目顶层执行，之后按项目原有属性暂存到真索引。
async function applyBytes(root, dir, paths, bytes, env) {
  const opts = { input: bytes, env };
  await git(root, ['apply', '--check', '--binary', '-'], opts);
  try {
    await git(root, ['apply', '--check', '--index', '--binary', '-'], opts);
  } catch {
    const meta = await fs.promises.mkdtemp(path.join(dir, 'apply-index-'));
    try {
      await git(meta, ['init', '--bare', '-q', '--template=']);
      await fs.promises.mkdir(path.join(meta, 'info'), { recursive: true });
      await fs.promises.writeFile(path.join(meta, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // guard:ok 本次合入的临时索引属性
      const prefix = ['--git-dir=' + meta, '--work-tree=' + root, '-c', 'core.autocrlf=false', '-c', 'core.bare=false'];
      const present = paths.filter(p => fs.existsSync(contained(root, p)));
      const pathspec = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      if (present.length) await git(root, [...prefix, 'add', '-f', ...pathspec], { input: Buffer.from(present.join('\0') + '\0'), env });
      await git(root, [...prefix, 'apply', '--index', '--binary', '-'], opts);
      await git(root, ['add', '-A', ...pathspec], { input: Buffer.from(paths.join('\0') + '\0'), env });
    } finally { await fs.promises.rm(meta, { force: true, recursive: true }); }
    return;
  }
  await git(root, ['apply', '--binary', '--index', '-'], opts);
}
function lockedPath(error, paths, root) {
  const detail = String(error.detail || '');
  if (!['EBUSY','EPERM'].includes(error.code) && !/permission denied|device or resource busy|operation not permitted|sharing violation/i.test(detail)) return;
  return paths.find(name => error.path === path.join(root, name) || detail.includes("'" + name + "'") || detail.includes(name + ':')) || '';
}
async function undoPartial(root, paths, bytes, env, reversing) {
  // 领到合入锁时这些路径均干净。仅反向应用本补丁且只处理已变动的路径。
  const input = Buffer.from(paths.join('\0') + '\0');
  const status = zeroList(await git(root, ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all'], { env }));
  const dirty = new Set(status.map(row => row.slice(3)));
  const changed = paths.filter(name => dirty.has(name));
  if (!changed.length) return;
  const include = changed.map(name => '--include=' + name.replace(/([*?\[\]\\])/g, '\\$1'));
  const args = ['apply', ...(reversing ? [] : ['-R']), '--binary', ...include];
  await git(root, [...args, '--check', '-'], { input: bytes, env });
  await git(root, [...args, '-'], { input: bytes, env });
  await git(root, ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], { input, env });
}
async function applyWithRetry(root, dir, paths, bytes, env, signal, apply, wait, reversing = false) {
  const backup = await fsp.mkdtemp(path.join(workRoot(dir), '.apply-backup-'));
  const originals = new Map();
  try {
    for (let attempt = 0; ; attempt++) {
      let writing = false;
      try {
        for (const name of paths) {
          if (originals.has(name)) continue;
          const source = contained(root, name);
          const stat = await fsp.lstat(source).catch(e => { if (e.code !== 'ENOENT') throw e; });
          // 只备份普通文件。链接由 Git 按链接处理，不跟随链接读取目标。
          if (!stat?.isFile()) continue;
          const copy = path.join(backup, String(originals.size));
          await fsp.copyFile(source, copy, fs.constants.COPYFILE_FICLONE);
          originals.set(name, copy);
        }
        signal?.throwIfAborted();
        writing = true;
        await apply(root, dir, paths, bytes, env);
        return;
      } catch (e) {
        const locked = lockedPath(e, paths, root);
        if (locked === undefined) {
          if (reversing && writing) {
            try { await undoPartial(root, paths, bytes, env, true); }
            catch { throw Error('撤销未完成，请检查本单暂存和工作区'); }
          }
          throw e;
        }
        const label = locked || paths.slice(0, 3).join('、');
        if (writing) {
          try { await undoPartial(root, paths, bytes, env, reversing); }
          catch {
            // Git 可能已移走旧文件，却未能写入新文件。反向补丁没有可匹配的后像。
            // 只补回缺失的原件，不覆盖在此期间其他程序写入的内容。
            try {
              for (const [name, copy] of originals) {
                const target = contained(root, name);
                if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
                  await fsp.copyFile(copy, target, fs.constants.COPYFILE_EXCL);
                }
              }
              await undoPartial(root, paths, bytes, env, reversing);
            } catch { throw Error('本机拒绝：合入回退未完成，请关闭占用文件后检查 ' + label); }
          }
        }
        if (attempt === 2) throw Error('本机拒绝：文件可能被占用（' + label + '），请关闭占用程序后点重试');
        await wait(75 * (attempt + 1));
      }
    }
  } finally { await fsp.rm(backup, { recursive: true, force: true, maxRetries: 3 }); }
}
const queues = new Map();
async function withProject(dir, spec, config, action) {
  const project = config.projects.find(p => p.id === spec.project);
  if (!project) throw Error('本机拒绝：项目未登记');
  const root = projectRoot(project.path, dir);
  const previous = queues.get(root) || Promise.resolve();
  const operation = previous.then(() => {
    const file = recordFile(dir, spec);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw Error('本机拒绝：没有这单的补丁记录'); }
    rec = versionRecord(rec, spec.sha256);
    if (!rec || rec.root !== root || rec.project !== project.id) throw Error('本机拒绝：补丁与本机记录不符');
    return action(root, file, rec);
  });
  const tail = operation.catch(() => {});
  queues.set(root, tail);
  try { return await operation; }
  finally { if (queues.get(root) === tail) queues.delete(root); }
}
async function markedCommit(root, marker) {
  const history = await git(root, ['reflog', '--format=%H%x09%gs']);
  const row = history.toString().split('\n').find(line => line.split('\t')[1]?.startsWith(marker + ':'));
  return row?.split('\t')[0];
}
async function requireClean(root, paths, env) {
  for (const p of paths) contained(root, p);
  const touched = paths.map(gitPathKey);
  const status = zeroList(await git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching'], { env }));
  const dirty = status.map(x => x.slice(3)).filter(name => {
    const p = gitPathKey(name);
    return touched.some(f => f === p || f.startsWith(p + '/') || p.startsWith(f + '/'));
  });
  if (dirty.length) throw Error('这些文件在本机有没提交的改动：' + dirty.slice(0, 10).join('、'));
}

async function applyJob(dir, spec, config, signal, { apply = applyBytes, wait = require('timers/promises').setTimeout, log = console.warn } = {}) {
  const reply = { v: 1, id: spec.id, attempt: spec.attempt, ok: false, conflict: true };
  try {
    proto.checkApplySpec(spec);
    const bytes = patchBytes(spec);
    const commit = await withProject(dir, spec, config, async (root, file, rec) => {
      if (rec.commit) return rec.commit;
      const marker = 'vpsc-node-' + digest(JSON.stringify([spec.id, spec.attempt, spec.sha256]));
      if (rec.applying) {
        const found = await markedCommit(root, marker);
        if (found) {
          await pinCommit(args => git(root, args), spec.id, found, log);
          rec.commit = found;
          if (!writeJson(file, rec)) throw Error('合入回执保存失败');
          return found;
        }
      }
      const env = { ...cleanEnv(), GIT_LITERAL_PATHSPECS: '1', GIT_REFLOG_ACTION: marker };
      await requireClean(root, rec.paths, env);
      signal?.throwIfAborted();
      rec.applying = true;
      if (!writeJson(file, rec)) throw Error('无法保存合入记录');
      await applyWithRetry(root, dir, rec.paths, bytes, env, signal, apply, wait);
      const input = Buffer.from(rec.paths.join('\0') + '\0');
      const pathspec = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      try { await git(root, [...await identityArgs(root, env), 'commit', '--only', '-m', spec.commitMsg, ...pathspec], { input, env }); }
      catch (e) {
        // 不显式指定 HEAD，git init 后尚无首次提交时也能只撤回这些路径。
        await git(root, ['reset', '-q', ...pathspec], { input, env });
        // 工作区也退回合入前，否则重试会被自己留下的改动挡成「本机有没提交的改动」（11-30 实测）
        let restored = true;
        try { await git(root, ['apply', '-R', '--binary', '-'], { input: bytes, env }); } catch { restored = false; }
        rec.applying = false; writeJson(file, rec);
        const why = /tell me who you are|user\.(?:name|email)|empty ident/i.test(e.detail || '') ? '本机 git 没设提交人（user.name / user.email），在项目里设好再批准'
          : /hook/i.test(e.detail || '') ? '提交钩子拒绝了这次提交' : '提交失败';
        throw Error(why + (restored ? '，已撤回本单改动' : '，已撤回暂存（工作区改动没能自动退回，请手动检查）'));
      }
      rec.commit = (await git(root, ['rev-parse', 'HEAD'])).toString().trim();
      await pinCommit(args => git(root, args), spec.id, rec.commit, log);
      if (!writeJson(file, rec)) throw Error('合入回执保存失败');
      return rec.commit;
    });
    return { v: 1, id: spec.id, attempt: spec.attempt, ok: true, commit };
  } catch (e) { return { ...reply, error: e.message }; }
}
async function revertJob(dir, spec, config, log = console.warn) {
  try {
    proto.checkRevertSpec(spec);
    let done = null;
    const commit = await withProject(dir, { ...spec, id: spec.job }, config, async (root, file, rec) => {
      if (rec.commit !== spec.commit) throw Error('本机拒绝：提交与本机记录不符');
      if (rec.revertCommit) { done = { files: [], all: true }; return rec.revertCommit; }
      // ② 按文件撤销：spec.files 只撤这几个；整单撤销时跳过之前已按文件撤掉的。回执记 revertedFiles，全撤完才算整单撤销。
      const before = Array.isArray(rec.revertedFiles) ? rec.revertedFiles : [];
      const partial = Array.isArray(spec.files) || before.length > 0;
      const env0 = { ...cleanEnv(), GIT_LITERAL_PATHSPECS: '1' };
      const delta = ['diff-tree', '--root', '-r', '--no-commit-id', '--no-ext-diff', '--no-textconv', '-M'];
      const changed = zeroList(await git(root, [...delta, '--no-renames', '--name-only', '-z', rec.commit, '--'], { env: env0 }));
      if (!changed.length || changed.some(p => !rec.paths.includes(p))) throw Error('原提交与本单路径不符');
      if (Array.isArray(spec.files) && spec.files.some(p => !changed.includes(p))) throw Error('本机拒绝：要撤的文件不在本单提交里');
      const targets = (Array.isArray(spec.files) ? [...new Set(spec.files)] : changed).filter(p => !before.includes(p)).sort();
      if (!targets.length) throw Error('这些文件已经撤销过了');
      const marker = 'vpsc-node-revert-' + digest(JSON.stringify(partial ? [spec.job, spec.attempt, spec.sha256, rec.commit, targets] : [spec.job, spec.attempt, spec.sha256, rec.commit]));
      const env = { ...env0, GIT_REFLOG_ACTION: marker };
      const run = (args, input) => git(root, args, { env, input });
      const record = async sha => {
        const all = !partial || changed.every(p => before.includes(p) || targets.includes(p));
        await pinCommit(run, spec.job + (partial ? '-undo-' + digest(targets.join('\0')).slice(0, 12) : '-undo'), sha, log);
        if (partial) {
          rec.revertedFiles = [...new Set([...before, ...targets])];
          rec.fileReverts = [...(rec.fileReverts || []), { files: targets, commit: sha }];
        }
        if (all) rec.revertCommit = sha;
        if (!writeJson(file, rec)) throw Error('撤销回执保存失败');
        done = { files: targets, all, partial };
        return sha;
      };
      const found = await markedCommit(root, marker);
      if (found) return record(found);
      try { await run(['merge-base', '--is-ancestor', rec.commit, 'HEAD']); }
      catch { throw Error('当前分支不包含本单提交'); }
      await requireClean(root, partial ? targets : rec.paths, env);
      // --root 让首次提交也能和空树比较。仅接受本单记录中出现的路径；按文件撤销时不认改名配对，只按路径取补丁。
      const bytes = partial
        ? await run([...delta.filter(x => x !== '-M'), '--no-renames', '-p', '--binary', '--src-prefix=a/', '--dst-prefix=b/', rec.commit, '--', ...targets])
        : await run([...delta, '-p', '--binary', '--src-prefix=a/', '--dst-prefix=b/', rec.commit, '--']);
      const args = ['apply', '-R', '--binary', '--index', '--whitespace=nowarn'];
      try { await run([...args, '--check', '-'], bytes); }
      catch { throw Error('本单补丁与当前文件对不上，无法撤销'); }
      const touched = partial ? targets : changed;
      await applyWithRetry(root, dir, touched, bytes, env, undefined,
        () => run([...args, '-'], bytes), require('timers/promises').setTimeout, true);
      try {
        await run([...await identityArgs(root, env), '-c', 'core.logAllRefUpdates=true', 'commit', '--only', '-m', spec.msg, '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(touched.join('\0') + '\0'));
      } catch {
        try { await run(['apply', '--index', '--binary', '--whitespace=nowarn', '-'], bytes); }
        catch { throw Error('撤销提交失败，暂存和工作区未能还原，请检查本单文件'); }
        throw Error('撤销提交失败，已还原本单暂存和工作区');
      }
      const reverted = await markedCommit(root, marker);
      if (!reverted) throw Error('无法核对撤销提交记录');
      return record(reverted);
    });
    return { id: spec.id, ok: true, commit, ...(done?.partial && { files: done.files, all: done.all }) };
  } catch (e) { return { id: spec.id, ok: false, error: e.message }; }
}
module.exports = { versionRecord, pruneJobs, recordFile, withProject, applyJob, revertJob, remember };
