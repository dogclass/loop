#!/usr/bin/env bash
# 以运行控制台的 VPS 用户执行。串流停下后才换钥；桌面和 agent 不需要重启。
set -eu -o pipefail
umask 077
[ "$#" = 0 ] || { echo "用法：bash rotate-fec.sh" >&2; exit 2; }
source "$(dirname -- "${BASH_SOURCE[0]}")/desktop.sh"

rotate_fec() {
  stream_stop || return 1
  cd -- "$(dirname -- "$FEC_KEY")" || return 1
  node - "$STREAM_DIR/fec.log" <<'NODE'
'use strict';
const fs = require('fs');
const { randomInt } = require('crypto');
const path = require('path');
const log = process.argv[2];
const work = '.rotate-fec';
const names = ['fec.key', 'local.json'];
const entry = work + '/entry';
const active = work + '/active';
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function sync(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// JSON.parse 先验证整份文档，再定位顶层 fec 字符串。只替换这个字面量，
// 避免重新序列化改变缩进、转义、字段顺序或大整数；重复的 fec 字段不猜。
function replaceFec(source, oldKey, newKey) {
  if (!oldKey || JSON.parse(source)?.fec !== oldKey) throw Error('配置中的纠错密钥不一致');
  const tokens = /("(?:\\.|[^"\\])*")(\s*:\s*)?|[[\]{}]/g;
  let depth = 0, value;
  for (let token; (token = tokens.exec(source));) {
    if (token[0] === '{' || token[0] === '[') depth++;
    else if (token[0] === '}' || token[0] === ']') depth--;
    else if (depth === 1 && token[2] && JSON.parse(token[1]) === 'fec') {
      if (value || source[tokens.lastIndex] !== '"') throw Error('fec 字段重复或类型错误');
      value = tokens.exec(source);
    }
  }
  if (!value) throw Error('配置缺少 fec 字符串');
  return source.slice(0, value.index) + JSON.stringify(newKey) + source.slice(value.index + value[0].length);
}

// 两次独立的 rename 中途可被断电打断。暂时让两个公开文件名经过同一个
// active 链接，一次 rename 即提交整对文件；收尾时恢复普通文件，兼容原安装脚本。
function finish() {
  if (!stat(work)) return;
  if (!stat(work).isDirectory()) throw Error('换钥暂存目录异常');
  for (const name of names) {
    if (!stat(name)?.isSymbolicLink()) continue;
    if (fs.readlinkSync(name) !== active + '/' + name) throw Error('配置链接不属于换钥脚本');
    fs.rmSync(entry, { force: true });
    fs.linkSync(active + '/' + name, entry);
    fs.renameSync(entry, name);
  }
  sync('.');
  // 强制中断后可重走收尾。只清理由本脚本创建的固定文件，不递归删除目录。
  for (const file of [entry, active, work + '/next']) fs.rmSync(file, { force: true });
  for (const slot of [work + '/old', work + '/new']) {
    if (!stat(slot)) continue;
    if (!stat(slot).isDirectory()) throw Error('换钥暂存目录异常');
    for (const name of names) fs.rmSync(slot + '/' + name, { force: true });
    fs.rmdirSync(slot);
  }
  fs.rmdirSync(work);
  sync('.');
}

function rotate() {
  finish();
  for (const name of names) {
    if (!stat(name)?.isFile()) throw Error('缺少常规配置文件');
  }
  const oldKey = fs.readFileSync('fec.key', 'utf8').replace(/\n+$/, '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let key;
  do {
    key = Array.from({ length: 20 }, () => alphabet[randomInt(alphabet.length)]).join('');
  } while (key === oldKey);
  const config = replaceFec(fs.readFileSync('local.json', 'utf8'), oldKey, key);

  fs.mkdirSync(work, { mode: 0o700 });
  try {
    fs.mkdirSync(work + '/old');
    fs.mkdirSync(work + '/new');
    for (const name of names) {
      fs.chmodSync(name, 0o600);
      fs.linkSync(name, work + '/old/' + name);
      const file = work + '/new/' + name;
      fs.writeFileSync(file, name === 'fec.key' ? key : config, { flag: 'wx', mode: 0o600 });
      sync(file);
    }
    fs.symlinkSync('old', active);
    fs.symlinkSync('new', work + '/next');
    for (const dir of [work + '/old', work + '/new', work, '.']) sync(dir);
    for (const name of names) {
      fs.symlinkSync(active + '/' + name, entry);
      fs.renameSync(entry, name);
    }
    sync('.');
    // 日志删不掉就维持旧钥；日志本来就不存在也是正常的重复执行场景。
    fs.rmSync(log, { force: true });
    sync(path.dirname(log));
    fs.renameSync(work + '/next', active);
    sync(work);
  } finally {
    finish();
  }
}

try {
  rotate();
  console.log('换钥完成：串流已停，fec.key 和 local.json 已成对更新（0600），旧 fec.log 已清除。');
} catch (e) {
  // JSON 解析异常可能引用含口令的原文，只报告固定提示和系统错误码。
  const reason = e instanceof SyntaxError ? 'local.json 不是有效的 JSON' : (e.code || e.message);
  console.error('换钥未完成：' + reason + '。修正后可重新运行。');
  process.exitCode = 1;
}
NODE
}
with_stream_lock rotate_fec
