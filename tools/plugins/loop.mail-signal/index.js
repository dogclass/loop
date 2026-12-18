'use strict';
// 沙箱入口。网络只能用宿主提供的 loopConnect，通过 TLS 验证服务器后才发送 LOGIN。
const tls = require('node:tls');
const { isIP } = require('node:net');
const { once } = require('node:events');
const { message } = require('./message.js');

const MAX_UID = 0xffffffff, PREFIX = 65536, BATCH = 50;
function quote(text) {
  if (typeof text !== 'string' || !text || /[\x00-\x1f\x7f]/.test(text)) throw Error();
  return '"' + text.replace(/["\\]/g, '\\$&') + '"';
}
// 未协商 UTF8=ACCEPT 的 IMAP 文件夹名用 modified UTF-7。
function folderName(folder) {
  return folder.replace(/&|[^\x20-\x7e]+/g, s => s === '&' ? '&-' :
    '&' + Buffer.from(s, 'utf16le').swap16().toString('base64').replaceAll('/', ',').replace(/=+$/, '') + '-');
}
function uidNumber(s) {
  if (!/^[1-9]\d{0,9}$/.test(s) || Number(s) > MAX_UID) throw Error();
  return Number(s);
}

// 协议行按 CRLF 分，literal 严格按字节数读。正文中的换行、括号和伪造的完成行都没有协议含义。
function reader(stream) {
  const input = stream[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function read(size) {
    const chunks = [];
    let n = 0;
    while (size === undefined || n < size) {
      if (!buffer.length) {
        const next = await input.next();
        if (next.done) throw Error();
        buffer = next.value;
      }
      const end = size === undefined ? buffer.indexOf(10) + 1 || buffer.length : Math.min(size - n, buffer.length);
      const bytes = buffer.subarray(0, end);
      buffer = buffer.subarray(end);
      n += end;
      if (n > 2 * 1024 * 1024) throw Error();
      chunks.push(bytes);
      if (size === undefined && bytes.at(-1) === 10) {
        const line = Buffer.concat(chunks, n);
        if (line.at(-2) !== 13) throw Error();
        return line.toString('latin1', 0, n - 2);
      }
    }
    return Buffer.concat(chunks, n);
  }
  let seq = 0;
  async function command(cmd, onLine) {
    const tag = 'A' + ++seq;
    stream.write(tag + ' ' + cmd + '\r\n');
    for (;;) {
      const line = await read();
      if (line.startsWith(tag + ' ')) {
        if (!/^OK(?: |$)/i.test(line.slice(tag.length + 1))) throw Error();
        return;
      }
      if (!line.startsWith('* ') || /^\* BYE\b/i.test(line)) throw Error();
      if (onLine) await onLine(line);
    }
  }
  async function fetch(uid) {
    let result;
    await command('UID FETCH ' + uid + ' (UID BODY.PEEK[]<0.' + PREFIX + '>)', async line => {
      if (!/^\* \d+ FETCH \(/i.test(line)) return;
      const literal = /\bBODY\[\](?:<0>)? \{(\d+)\}$/i.exec(line);
      if (!literal) {
        if (/\bBODY\b|\{\d+\}$/i.test(line)) throw Error();
        return; // 服务器主动发来的标记更新
      }
      if (result || Number(literal[1]) > PREFIX) throw Error();
      const bytes = await read(Number(literal[1])), tail = await read();
      const id = /\bUID (\d+)\b/i.exec(line + ' ' + tail);
      if (!tail.endsWith(')') || !id || uidNumber(id[1]) !== uid) throw Error();
      result = bytes;
    });
    return result;
  }
  return { read, command, fetch };
}

async function receive(request) {
  const { host, account, folder, secrets, lastUid, uidValidity } = request;
  const until = Date.now() + 20000;
  let wire, socket, error = 'connect', validity = 0;
  const rows = [];
  try {
    const login = 'LOGIN ' + quote(account) + ' ' + quote(secrets.imapPassword);
    const select = 'SELECT ' + quote(folderName(folder));
    wire = await globalThis.loopConnect(host + ':993');
    const name = host.replace(/^\[|\]$/g, '');
    error = 'tls';
    socket = tls.connect({ socket: wire, host: name, servername: isIP(name) ? undefined : name,
      minVersion: 'TLSv1.2', rejectUnauthorized: true });
    // 证书不通过时 once 已拿走第一次错误，底层双工管道关闭还可能再报一次。
    socket.on('error', () => {});
    await once(socket, 'secureConnect');
    const imap = reader(socket);
    error = 'connect';
    if (!/^\* OK\b/i.test(await imap.read())) throw Error();
    error = 'login';
    await imap.command(login);
    error = 'select';
    await imap.command(select, line => {
      const match = /^\* OK \[UIDVALIDITY (\d+)\]/i.exec(line);
      if (match) validity = uidNumber(match[1]);
    });
    if (uidValidity && !validity) throw Error();
    const after = validity === uidValidity ? lastUid : 0;
    error = 'read';
    if (after < MAX_UID) {
      const ids = new Set();
      let searched = false;
      await imap.command('UID SEARCH UID ' + (after + 1) + ':*', line => {
        if (!/^\* SEARCH(?: |$)/i.test(line)) return;
        searched = true;
        for (const s of line.slice(8).trim().split(/\s+/)) {
          if (!s) continue;
          const uid = uidNumber(s);
          // n:* 的 n 超过邮箱末尾时，服务器仍可能返回最后一封。
          if (uid > after) ids.add(uid);
        }
      });
      if (!searched) throw Error();
      for (const uid of [...ids].sort((a, b) => a - b).slice(0, BATCH)) {
        const bytes = await imap.fetch(uid);
        // 过滤掉的邮件也要前进。搜索后已消失的 UID 收到 OK 空响应，按同样方式处理。
        rows.push({ uid, mail: bytes && message(bytes, request) });
        if (Date.now() >= until) break;
      }
    }
    return { uidValidity: validity, rows };
  } catch {
    // 不回显协议行、命令、登录失败详情以及 TLS 异常。前面已完整读完的 UID 仍可交付。
    return rows.length ? { error, uidValidity: validity, rows } : { error };
  } finally {
    socket?.destroy();
    wire?.destroy();
  }
}

module.exports = { receive };
if (require.main === module) {
  const request = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  receive(request).then(reply => process.stdout.write(JSON.stringify(reply)));
}
