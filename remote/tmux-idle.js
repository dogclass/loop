'use strict';
const path = require('path');
const { readJson, writeJson } = require('./jsonfile.js');

const prefix = /^(sh|cc|cx|cxl|ag|wbag)-/;

module.exports = function idlePatrol({ CONF_DIR, run, now = Date.now, log = console.log }) {
  const policyFile = path.join(CONF_DIR, 'tmux-idle-policy.json'), logFile = path.join(CONF_DIR, 'tmux-idle-log.json');
  const valid = h => Number.isInteger(h) && h >= 0 && h <= 720;
  let hours = readJson(policyFile, { hours: 24 })?.hours;
  let records = readJson(logFile, []), running = false;
  if (!valid(hours)) hours = 0;
  if (!Array.isArray(records)) records = [];

  async function tick() {
    if (!hours || running) return;
    running = true;
    try {
      const list = await run('tmux', ['list-sessions', '-F', '#{session_id}\t#{session_name}\t#{session_attached}\t#{session_created}\t#{session_activity}']);
      if (list.code) return;
      for (const line of list.stdout.split('\n')) {
        const [id, listedName, attached, created, activity] = line.split('\t');
        // 工作流单由执行器直接启动子进程。这里的前缀只属于可接回的网页终端。
        if (!/^\$\d+$/.test(id) || !prefix.test(listedName) || attached !== '0') continue;
        if (![created, activity].every(s => /^[1-9]\d*$/.test(s))) continue;
        const at = now(), limit = at - hours * 3600000;
        if (!hours || created * 1000 >= limit || activity * 1000 >= limit) continue;
        // 用不可重命名的会话 ID 定位，在 tmux 自己的队列里复核快照。改成非白名单名字、重连、刚活动都放过。
        const same = (field, value) => '#{==:#{session_' + field + '},' + value + '}';
        const allowed = `#{m/r:${prefix.source},#{session_name}}`;
        const condition = `#{&&:#{&&:${allowed},${same('attached', 0)}},#{&&:${same('created', created)},${same('activity', activity)}}}`;
        const target = "'" + id + "'";
        const result = await run('tmux', ['if-shell', '-F', '-t', id, condition,
          "display-message -p -t " + target + " '#{session_name}\t#{pane_current_command}' ; kill-session -t " + target]);
        if (result.code || !result.stdout) continue;
        const [name, pane] = result.stdout.trimEnd().split('\t');
        const command = pane || '未知', idleSeconds = Math.floor(at / 1000) - Number(activity);
        log('结束闲置终端 ' + name + '，闲置 ' + idleSeconds + ' 秒，命令 ' + command);
        records = [{ at, name, idleSeconds, command }, ...records].slice(0, 20);
        if (!writeJson(logFile, records)) log('闲置终端巡查记录保存失败');
      }
    } finally { running = false; }
  }
  async function handle(p, method, body) {
    if (p === '/tmux/idle-policy') {
      if (method === 'POST') {
        const next = (await body())?.hours;
        if (!valid(next)) return [400, { error: '闲置阈值须为 0–720 的整数小时' }];
        if (!writeJson(policyFile, { hours: next })) return [500, { error: '巡查配置保存失败' }];
        hours = next;
      } else if (method !== 'GET') return [405, { error: '请读取或保存巡查配置' }];
      return [200, { hours }];
    }
    if (p === '/tmux/idle-log' && method === 'GET') return [200, { records }];
    return null;
  }
  return { tick, handle };
};
