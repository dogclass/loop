'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const templates = new Map();
let root;
function templateDir() {
  if (!root) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-git-templates-'));
    process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  }
  return fs.mkdtempSync(path.join(root, 'repo-'));
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name), to = path.join(dest, entry.name);
    // 锁文件不进副本：后台 Git（如自动维护）拿着的锁随时会消失，复制到一半就 ENOENT
    if (entry.name.endsWith('.lock')) continue;
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

function fileKey(files) {
  return Object.keys(files).sort().map(name => [name, createHash('sha256').update(files[name]).digest('hex')]);
}

function writeFiles(dir, files) {
  for (const [name, contents] of Object.entries(files)) {
    if (path.isAbsolute(name) || name.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw Error('夹具文件必须在工作区内');
    }
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

// message 为 null 时保留未出生的 HEAD；localAuthor 区分 git config 和只在 commit 时传 -c。
function gitRepo(dir, files, {
  message = 'base', name = 'test', emailUser = 'test', localAuthor = false, autocrlf,
  branch, gpgSign, env = process.env, patch,
} = {}) {
  const key = JSON.stringify([fileKey(files), message, name, emailUser, localAuthor, autocrlf, branch, gpgSign,
    Object.keys(env).sort().map(k => [k, env[k]])]);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let template = templates.get(key);
  if (!template) {
    const repo = templateDir();
    git(repo, 'init', '-q', ...(branch ? ['-b', branch] : []));
    const email = emailUser + '@' + 'example.invalid';
    const commitConfig = [];
    if (localAuthor) {
      git(repo, 'config', 'user.name', name);
      git(repo, 'config', 'user.email', email);
    } else {
      commitConfig.push('-c', 'user.name=' + name, '-c', 'user.email=' + email);
    }
    if (autocrlf !== undefined) git(repo, 'config', 'core.autocrlf', String(autocrlf));
    if (gpgSign !== undefined) commitConfig.push('-c', 'commit.gpgsign=' + gpgSign);
    writeFiles(repo, files);
    if (message !== null) {
      const empty = !Object.keys(files).length;
      if (!empty) git(repo, 'add', '.');
      // 新版 Git 提交后会在后台跑自动维护（--detach），模板被复制时它可能还在写；只对这次提交关掉，不写进副本的配置
      git(repo, ...commitConfig, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', ...(empty ? ['--allow-empty'] : []), '-qm', message);
    }
    template = { repo, patches: new Map() };
    templates.set(key, template);
  }
  copyDir(template.repo, dir);
  // 固定补丁只在第一个副本上生成，原始模板始终干净。
  if (patch) {
    const patchKey = JSON.stringify(fileKey(patch));
    if (!template.patches.has(patchKey)) {
      writeFiles(dir, patch);
      const diff = git(dir, 'diff', '--full-index');
      git(dir, 'restore', '--', ...Object.keys(patch));
      template.patches.set(patchKey, diff);
    }
    return template.patches.get(patchKey);
  }
}

module.exports = { gitRepo };
