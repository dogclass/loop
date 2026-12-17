'use strict';
const fs = require('fs');
const platform = require('./platform/index.js');
const path = require('path');
const crypto = require('crypto');
const { envFail } = require('./flow-verify.js');
const LIMIT = 64 * 1024;
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const invalid = why => { throw Error('红线规则文件不合法：' + why); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fields(value, keys, where) {
  if (!object(value) || Object.keys(value).some(k => !keys.includes(k))) invalid(where + ' 格式或字段名错误');
}
function strings(values, field) {
  if (!Array.isArray(values) || values.some(s => typeof s !== 'string' || !s.trim() || s.includes('\0'))) invalid(field + ' 应为非空字符串组成的数组');
}
function parse(text, digest = hash(text)) {
  if (Buffer.byteLength(text) > LIMIT || hash(text) !== digest) invalid('文件过大或 sha256 不符');
  let config;
  try { config = JSON.parse(text); } catch { invalid('JSON 解析失败'); }
  fields(config, ['version','remind','rules','checks'], '顶层');
  if (config.version !== 1) invalid('version 应为 1');
  if ('remind' in config) strings(config.remind, 'remind');
  const rules = config.rules === undefined ? [] : config.rules;
  if (!Array.isArray(rules) || rules.length > 50) invalid('rules 应为数组，最多 50 条');
  const ids = new Set();
  for (const r of rules) {
    fields(r, ['id','title','paths','keywords','verify','impact','risk','done','remind'], '规则');
    for (const k of ['id','title', ...['risk','remind'].filter(k => k in r)])
      if (typeof r[k] !== 'string' || !r[k].trim()) invalid(k + ' 应为非空字符串');
    if (ids.has(r.id)) invalid('id 重复');
    ids.add(r.id);
    for (const k of ['paths','keywords','verify','done']) if (k in r) strings(r[k], k);
    if (r.verify?.some(s => s.length > 500)) invalid('验收命令超过 500 字');
    if (r.paths?.some(s => /^[A-Za-z]:|^[/:]|\\/.test(s) || s.split('/').includes('..'))) invalid('paths 应为仓库相对路径');
    if ('impact' in r && typeof r.impact !== 'boolean') invalid('impact 应为布尔值');
  }
  if ('checks' in config) {
    const c = config.checks;
    fields(c, ['noNewDeps','bom','commitZh'], 'checks');
    for (const k of ['noNewDeps','commitZh']) if (k in c && typeof c[k] !== 'boolean') invalid(k + ' 应为布尔值');
    if ('bom' in c && (!object(c.bom) || Object.entries(c.bom).some(([k,v]) => !/^\.[^/.]+$/.test(k) || !['always','never','nonascii'].includes(v)))) invalid('bom 格式错误');
  }
  return { sha256: digest, rules, remind: config.remind || [], checks: config.checks || {}, pre: [], actual: [] };
}
function repoRoot(cwd, boundary) {
  let root = path.resolve(cwd);
  while (!fs.existsSync(path.join(root, '.git'))) {
    const up = path.dirname(root);
    if (up === root || up === boundary) return cwd;
    root = up;
  }
  return root;
}
function source(root) {
  try {
    const dir = path.resolve(root, '.vpsc'), file = path.join(dir, 'redlines.json');
    if (!fs.lstatSync(dir).isDirectory()) invalid('.vpsc 必须是普通目录');
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > LIMIT) invalid('需要 64KB 以内的普通文件');
    if (path.relative(fs.realpathSync.native(file), file) !== '') invalid('规则文件不能通过链接读取');
    const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
    let bytes;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size > LIMIT || opened.dev !== st.dev || opened.ino !== st.ino) invalid('文件读取期间已变');
      bytes = Buffer.alloc(LIMIT + 1);
      const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (size !== opened.size) invalid('文件读取期间已变');
      bytes = bytes.subarray(0, size);
    } finally { fs.closeSync(fd); }
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes) || bytes.length > LIMIT) invalid('需要 64KB 以内的 UTF-8 文本');
    return { text, sha256: hash(bytes) };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e.code) invalid('读取失败 ' + e.code);
    throw e;
  }
}
function load(root) {
  const data = source(root);
  return data && parse(data.text, data.sha256);
}
function pattern(glob) {
  return glob.split(/(\*\*\/|\*\*|\*)/).map(p => p === '**/' ? '(?:.*/)?' : p === '**' ? '.*' : p === '*' ? '[^/]*' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
}
function match(rules, { text = '', files = [] }) {
  const pre = [], actual = [], hits = new Map();
  const names = [...new Set(files.flatMap(f => typeof f === 'string' ? [f] : [f.from, f.path].filter(Boolean)))];
  const words = text.toLowerCase();
  const tokens = text.split(/[\s`"'，。；：、（）【】<>(),;:]+/u).filter(Boolean);
  const paths = tokens.flatMap(token => [token, token.replace(/^\p{Script=Han}+|\p{Script=Han}+$/gu, '')]).filter(Boolean);
  for (const r of rules) {
    const patterns = (r.paths || []).map(pattern);
    const globs = patterns.map(p => new RegExp('^' + p + '$', 's'));
    const mentions = text && (r.keywords?.some(k => words.includes(k.toLowerCase())) ||
      r.paths?.some(p => words.includes(p.toLowerCase())) || patterns.some(p => {
        const re = new RegExp('^' + p + '$', 'is');
        return paths.some(word => re.test(word));
      }));
    if (mentions) pre.push(r.id);
    const matched = names.filter(n => globs.some(g => g.test(n)));
    if (matched.length) { actual.push(r.id); hits.set(r.id, matched); }
  }
  return { pre, actual, hits };
}
const unique = values => [...new Set(values)];
function dispatchFields(snapshot, parents, text, verify) {
  const s = { ...snapshot, actual: [], pre: parents.length ? unique(parents.flatMap(p => p.redlines.pre)) : match(snapshot.rules, { text }).pre };
  s.inherited = unique(parents.flatMap(p => [...(p.redlines.inherited || []), ...p.redlines.actual]));
  const result = { redlines: s, redVerify: unique([...parents.flatMap(p => p.redVerify || []), ...commands(s, verify).keys()]).filter(cmd => cmd !== verify) };
  const approved = parents.filter(p => p.impact?.approvedAt);
  if (!approved.length) return result;
  if (approved.length === 1) result.impact = { ...approved[0].impact };
  else {
    const parts = approved.map(p => p.impact);
    result.impact = { text: approved.map(p => p.title + '\n' + p.impact.text).join('\n\n'), by: parts.map(i => i.by),
      at: Math.max(...parts.map(i => i.at)), approvedAt: Math.max(...parts.map(i => i.approvedAt)) };
  }
  return result;
}
const needsImpact = j => !j.impact?.approvedAt && j.redlines?.rules.some(r => r.impact && j.redlines.pre.includes(r.id));
const selected = s => s.rules.filter(r => s.pre.includes(r.id) || s.actual.includes(r.id) || s.inherited?.includes(r.id));
function commands(s, verify) {
  const list = new Map();
  for (const r of selected(s)) for (const cmd of r.verify || []) if (cmd !== verify && !list.has(cmd)) list.set(cmd, r.id);
  return list;
}
function actualFields(j, files) {
  const s = { ...j.redlines, actual: match(j.redlines.rules, { files }).actual };
  const cmds = commands(s, j.verify), previous = new Set(j.redVerify);
  const added = s.rules.filter(r => s.actual.includes(r.id) && r.verify?.some(cmd => cmds.get(cmd) === r.id && !previous.has(cmd)));
  return { redlines: s, redVerify: unique([...previous, ...cmds.keys()]), added };
}
function risk(j) {
  const why = [], files = j.files || [];
  if (files.some(f => [f.from, f.path].some(p => p === '.vpsc' || p?.startsWith('.vpsc/')))) why.push('红线：改了红线规则文件');
  const s = j.redlines;
  if (!s) return why;
  const { hits } = match(s.rules, { files });
  for (const r of s.rules) if (hits.has(r.id)) {
    if (r.risk) why.push('触犯红线「' + r.title + '」：' + r.risk + '（命中文件：' + hits.get(r.id).slice(0, 3).join('、') + '）');
    if (r.impact && !j.impact?.approvedAt) why.push('红线「' + r.title + '」要求先交影响面说明，本单没有');
  }
  if (j.mode !== 'read') for (const cmd of j.redVerify || []) {
    const r = j.redResults?.find(r => r.cmd === cmd);
    if (!r || r.code == null || envFail(r)) why.push('红线验收没跑完：' + cmd);
    else if (r.code !== 0) why.push('红线验收没通过：' + cmd);
  }
  return why.concat(j.redChecks || []);
}
function reminders(j) {
  if (!j.redlines) return '';
  const items = [...j.redlines.remind, ...selected(j.redlines).map(r => r.remind).filter(Boolean)];
  return items.length ? '\n\n本仓库红线\n' + [...new Set(items)].join('\n') : '';
}
function mergeReminders(...blocks) {
  const items = [];
  for (const b of blocks) {
    if (!b) continue;
    const body = String(b).replace(/^\n*本仓库红线\n/, '');
    for (const line of body.split('\n')) {
      if (line && !items.includes(line)) items.push(line);
    }
  }
  return items.length ? '\n\n本仓库红线\n' + items.join('\n') : '';
}
// 读封存树的 blob，避免副本里的符号链接或验收脚本改写检查依据。
async function checks(options, files, answer, read) {
  const why = [];
  for (const f of files) {
    if (f.st === 'D') continue;
    const deps = options.noNewDeps && path.posix.basename(f.path) === 'package.json';
    const bom = options.bom?.[path.posix.extname(f.path)];
    if (!deps && !bom) continue;
    const after = String(await read(f.path, false));
    if (deps) {
      const before = f.st === 'A' || f.from && path.posix.basename(f.from) !== 'package.json' ? '{}' : String(await read(f.from || f.path, true));
      // 改坏的 package.json 不能让整单生成补丁失败：记成风险交人看（原文件本来就坏的按空清单算）。
      const parsePkg = text => { try { const p = JSON.parse(text.replace(/^\uFEFF/, '')); return object(p) ? p : null; } catch { return null; } };
      const old = parsePkg(before) || {}, next = parsePkg(after);
      const runtime = pkg => new Set(['dependencies','optionalDependencies','peerDependencies'].flatMap(k => object(pkg[k]) ? Object.keys(pkg[k]) : []));
      if (!next) why.push('红线：' + f.path + ' 不是合法 JSON，没法检查依赖');
      else {
        const existing = runtime(old);
        for (const name of runtime(next)) if (!existing.has(name)) why.push('触犯红线「零依赖」：新增运行时依赖 ' + name);
      }
    }
    if (bom) {
      const has = after.startsWith('\uFEFF'), needs = bom === 'always' || bom === 'nonascii' && /[^\x00-\x7f]/.test(after.replace(/^\uFEFF/, ''));
      if (needs && !has || bom === 'never' && has) why.push('红线：文件编码 ' + f.path + (has ? ' 不应带 BOM' : ' 应带 BOM'));
    }
  }
  const commit = [...String(answer).matchAll(/^\s*提交信息[：:]([^\r\n]*)/gm)].at(-1);
  if (options.commitZh && commit && !/^\p{Script=Han}/u.test(commit[1].trim())) why.push('红线：提交信息要中文动词开头');
  return [...new Set(why)];
}
const hardBlock = j => j.redChecks?.some(s => s.startsWith('触犯红线「零依赖」'));
function atStart(root, expected) {
  const data = source(root);
  if ((data?.sha256 || '') !== (expected || '')) throw Error('本机拒绝：红线规则已变，请重新派单');
  return data && parse(data.text, data.sha256);
}
function resultRows(j, completed = []) {
  const rules = commands(j.redlines, j.verify);
  const results = new Map(completed.map(r => [r.cmd, r]));
  return j.redVerify.map(cmd => {
    const rule = rules.get(cmd) ?? j.redlines.rules.find(r => r.verify?.includes(cmd))?.id ?? '';
    const result = results.get(cmd);
    return { cmd, rule, code: result?.code ?? null, out: result?.out || '', ...(result?.sandboxSkipped && { sandboxSkipped: result.sandboxSkipped }) };
  });
}
module.exports = { dispatchFields, needsImpact, resultRows, parse, repoRoot, source, load, match, commands, actualFields, risk, reminders, mergeReminders, checks, hardBlock, atStart };
