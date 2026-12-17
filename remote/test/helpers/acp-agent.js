// 按方向回放：每个授权等客户端应答，再发下一行；录音的响应 id 换成请求 id。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [fixture, mode, trace] = process.argv.slice(2);
const rows = fs.readFileSync(path.join(__dirname, '../fixtures/acp', fixture + '.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
const stdout = process.platform === 'win32' ? process.stdout : fs.createWriteStream(null, { fd: 1 });
const write = value => stdout.write(JSON.stringify(value) + '\n');
let prompt, waiting, events, sid;
function next() {
  while (events?.length) {
    const row = events.shift();
    if (row.result && mode === 'linger') { setInterval(() => {}, 10000); return; }
    if (row.result && ['hold', 'ignore'].includes(mode)) return;
    if (row.result) row.id = prompt;
    else { row.params.sessionId = sid; if (row.id != null) waiting = row.id; }
    write(row);
    if (waiting != null) return;
  }
}
const stdin = process.platform === 'win32' ? process.stdin : fs.createReadStream(null, { fd: 0 });
require('node:readline').createInterface({ input: stdin }).on('line', line => {
  const msg = JSON.parse(line), { id, method } = msg;
  if (trace) fs.appendFileSync(trace, line + '\n');
  if (method === 'initialize') {
    if (mode === 'exit') { process.exit(17); }
    if (mode === 'tree') {
      const heartbeat = "setInterval(() => require('fs').appendFileSync(process.argv[1], '.'), 30)";
      require('child_process').spawn(process.execPath, ['-e', heartbeat, trace + '.alive'], { stdio: 'ignore' }).unref();
    }
    if (mode === 'noise') {
      stdout.write('进度行\n');
      fs.writeSync(2, 'z'.repeat(5000) + '\nprivate-marker');
    }
    write({ ...rows[0], id });
  } else if (method === 'session/new' || method === 'session/resume') {
    sid = msg.params.sessionId || rows[1].result.sessionId;
    write({ ...rows[1], id, result: { ...rows[1].result, sessionId: sid } });
  } else if (method === 'session/set_model') {
    // 名字里带 reject 的当成没有这个模型
    write(/reject/.test(msg.params.modelId) ? { jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown model' } } : { jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/prompt') {
    prompt = id; events = rows.slice(2);
    if (mode === 'privacy') {
      const update = (sessionUpdate, text) => ({ jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate, content: { type: 'text', text } } } });
      events = [update('agent_thought_chunk', '未展示的思考'), update('agent_message_chunk', '地址是 reader'),
        update('agent_message_chunk', '@'), update('agent_message_chunk', 'example.test，任务完成。'), rows.at(-1)];
    }
    if (mode === 'matrix') {
      const calls = JSON.parse(process.env.TEST_ACP_CALLS);
      events = calls.map((toolCall, i) => ({ jsonrpc: '2.0', method: 'session/request_permission', id: String(i),
        params: { sessionId: sid, toolCall, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } })).concat(rows.at(-1));
    }
    if (mode === 'reverse') events.unshift({ jsonrpc: '2.0', method: 'fs/read_text_file', params: {}, id: 99 },
      { jsonrpc: '2.0', method: 'terminal/create', params: {}, id: 100 });
    next();
  } else if (!method && id === waiting) { waiting = null; next(); }
  else if (method === 'session/cancel' && mode !== 'ignore') write({ jsonrpc: '2.0', id: prompt, result: { stopReason: 'cancelled' } });
});
