'use strict';
// ============================================================================
// 最近的 Claude 会话：扫各账号的 ~/.claude*/projects/*/*.jsonl，给控制台「在终端续聊」用。
// 只读每个文件的开头和结尾各 64 KB（会话记录能到几十 MB）：开头有工作目录和第一句话，
// 结尾有后来起的标题（/rename、自动标题）。不调用 claude 命令。
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const CHUNK = 64 * 1024;
const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

module.exports = function sessions({ HOME, listSlotNames, slotPaths }) {
  async function readEnds(file, size) {
    const fh = await fsp.open(file, 'r');
    try {
      const head = Buffer.alloc(Math.min(CHUNK, size));
      await fh.read(head, 0, head.length, 0);
      let tail = Buffer.alloc(0);
      if (size > CHUNK) {
        tail = Buffer.alloc(Math.min(CHUNK, size - CHUNK));
        await fh.read(tail, 0, tail.length, size - tail.length);
      }
      // 截断处的半行丢掉（开头的最后一行、结尾的第一行）
      const h = head.toString('utf8').split('\n'); if (size > CHUNK) h.pop();
      const t = tail.length ? tail.toString('utf8').split('\n').slice(1) : [];
      return { head: h, tail: t };
    } finally { await fh.close(); }
  }
  function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter((c) => c && c.type === 'text').map((c) => c.text).join(' ');
  }
  function firstPrompt(s) {
    s = String(s || '');
    if (/^\s*<local-command-(stdout|stderr|caveat)>/.test(s)) return '';
    const cmd = s.match(/<command-name>([^<]*)<\/command-name>/);
    if (cmd) { const a = s.match(/<command-args>([\s\S]*?)<\/command-args>/); return (cmd[1] + (a && a[1].trim() ? ' ' + a[1].trim() : '')).trim(); }
    return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\s+/g, ' ').trim();
  }
  function parse(head, tail) {
    let cwd = '', prompt = '', title = '', summary = '', last = '', msgs = 0;
    for (const l of head.concat(tail)) {
      let o; try { o = JSON.parse(l); } catch { continue; }
      if (o.customTitle) title = o.customTitle; // 手动起的名字优先
      else if (o.aiTitle && !title) title = o.aiTitle;
      else if (o.type === 'summary' && o.summary) summary = o.summary;
      if (o.cwd && !cwd) cwd = o.cwd;
      if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta || !o.message) continue;
      if (o.timestamp) last = o.timestamp;
      if (o.type === 'user') {
        const t = firstPrompt(textOf(o.message.content));
        if (!t) continue; // 纯工具结果
        msgs++;
        if (!prompt) prompt = t.slice(0, 80);
      }
    }
    return { cwd, title: title || summary || prompt, prompt, last, msgs };
  }

  // 最近 n 个会话（按最后修改时间），每个账号的都算；其它账号目录里链到默认账号的项目不重复算
  async function recent(n = 30) {
    const files = [];
    for (const slot of await listSlotNames()) {
      const pdir = path.join(slotPaths(slot).dir, 'projects');
      let projs = []; try { projs = await fsp.readdir(pdir, { withFileTypes: true }); } catch { continue; }
      for (const pj of projs) {
        if (!pj.isDirectory()) continue; // 符号链接（claude-wb.sh 建的）也会被跳过
        let names = []; try { names = await fsp.readdir(path.join(pdir, pj.name)); } catch { continue; }
        for (const f of names) {
          const sid = f.slice(0, -6);
          if (!f.endsWith('.jsonl') || !SID_RE.test(sid)) continue;
          const full = path.join(pdir, pj.name, f);
          const st = await fsp.stat(full).catch(() => null);
          if (st && st.isFile() && st.size > 0) files.push({ slot, sid, full, mtime: st.mtimeMs, size: st.size });
        }
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    const out = [];
    for (const f of files) {
      if (out.length >= n) break;
      let r; try { const e = await readEnds(f.full, f.size); r = parse(e.head, e.tail); } catch { continue; }
      if (!r.msgs) continue; // 只开过没说话的
      // 只有 HOME 里、还在的目录才能续聊（终端只在 HOME 里开；claude 按目录找会话）
      const ok = Boolean(r.cwd) && (r.cwd === HOME || r.cwd.startsWith(HOME + '/')) && fs.existsSync(r.cwd);
      out.push({ slot: f.slot, sid: f.sid, cwd: r.cwd, title: r.title, prompt: r.prompt, mtime: f.mtime, size: f.size, resumable: ok });
    }
    return { list: out, total: files.length };
  }
  return { recent };
};
