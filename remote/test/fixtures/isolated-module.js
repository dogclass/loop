'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

// 只在被测模块里替换家目录、网络、子进程或定时器，不改全局环境或 require 缓存。
function isolatedModule(file, mocks = {}, globals = {}) {
  const load = createRequire(file), mod = { exports: {} };
  const localRequire = name => Object.hasOwn(mocks, name) ? mocks[name] : load(name);
  if (globals.process?.argv?.[1] === file) localRequire.main = mod;
  const source = fs.readFileSync(file, 'utf8').replace(/^#!.*\n/, '');
  compileFunction(source, ['module', 'require', '__dirname', ...Object.keys(globals)], { filename: file })(
    mod, localRequire, path.dirname(file), ...Object.values(globals));
  return mod.exports;
}
module.exports = { isolatedModule };
