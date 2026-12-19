'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

function agentServer(a) {
  // 运行 agent 的真实鉴权、路由和 HTTP 解析器。用内存连接代替监听端口。
  const script = require.resolve('../../agent.js'), load = require('node:module').createRequire(script);
  fs.writeFileSync(path.join(a.conf, 'token'), 'main');
  fs.writeFileSync(path.join(a.conf, 'flow-mcp.token'), 'mcp');
  let server;
  const services = () => ({ start() {}, cleanAccountTrash() {} });
  const mocks = {
    os: { ...os, homedir: () => a.home },
    http: { ...http, createServer(callback) { server = http.createServer(callback); server.listen = () => server; return server; } },
    './gate.js': { loadKey() {}, services: [], browserConnect() {} },
    './flow.js': () => ({ get nodes() { return a.f.nodes; }, handle: (...args) => a.f.handle(...args), setChatStats() {} }),
    './workbench.js': services, './notify.js': services, './push.js': services, './sessions.js': services,
    './flow-chat.js': services, './feishu-app.js': services, './shadow.js': services, './ai.js': services,
    './quota-watch.js': services, './brief.js': services, './ops.js': services,
    ...a.mocks,
  };
  require('node:vm').compileFunction(fs.readFileSync(script, 'utf8').replace(/^#!.*\n/, ''), ['require', '__dirname'])(
    id => mocks[id] || load(id), path.dirname(script));
  return server;
}
module.exports = { agentServer };
