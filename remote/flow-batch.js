'use strict';
// 十包 ⑤：小单合批 + 预审没过自动返工一轮。验收标准见 docs/acceptance/ten-packages.md「⑤」。
// 这里只放纯函数（判断能不能合、怎么合、要不要自动返工），flow.js 负责改状态、派单、存盘。
//
// 合批：主控 2 分钟内派来的同仓库、同执行者 / 模型 / 账号 / 验收命令 / 对话的小写单，合成一单跑（一个副本、一次验收、一个补丁）。
// 自动返工：主控派的写单，已自动合并或只因轻理由等批准，预审「不通过」→ 带着预审意见让原执行者返工一轮；
//   返工单（以及它的自动重试）预审再不通过就只提醒，不再转。

const { needsImpact } = require('./redlines.js');
const PROMPT_MAX = 800; // 任务说明超过这么长不算小单
const GROUP_MAX = 5; // 一批最多合几单，再多开下一批
const DEF_WIN = 120; // 默认窗口（秒）；cfg.batchWin = 0 关掉合批

// 轻理由：改动大小、验收、测试这类「做得不够好」的；其余（要求先看、删文件、二进制、密钥 / 依赖 / 部署、要授权、合批里有单被取消…）都是重理由
const LIGHT = [/^改动较大（/, /^改了 \d+ 个文件$/, /^验收没通过$/, /但没改测试$/];

const winSecs = (cfg) => {
  const v = cfg && cfg.batchWin;
  return v === undefined || v === null || v === '' ? DEF_WIN : Math.max(0, Math.min(600, Number(v) || 0));
};

// 这一单能不能进合批窗口
function batchable(j, cfg) {
  if (!winSecs(cfg)) return false;
  return j.status === 'queued' && j.mode === 'write' && j.role !== 'review' && j.from === 'claude'
    && String(j.prompt || '').length <= PROMPT_MAX
    && !needsImpact(j)
    && !j.needsApproval && !j.noBatch && !j.urgent && !j.idle && !j.budget
    && !j.pipe && !j.sched && !j.parent && !j.carry && !j.reviewOf && !j.autoReworkOf && !j.autoGen && !j.batchOf;
}

// 同一批的条件：这几样全相同
const groupKey = (j) => JSON.stringify([j.cwd, j.subdir || '', j.executor, j.model || '', j.effort || '', j.account || '', j.verify || '', [...(j.lock || [])].sort(), j.chat || '', j.cascade?.target || '', j.redlines?.sha256 || '']);

// 新单进窗口：同组已有开着的窗口（还没到点、没满）就跟它同一个截止时间，否则从现在开一个新窗口
function windowEnd(j, jobs, now, cfg) {
  const k = groupKey(j);
  const mates = jobs.filter((x) => x !== j && x.status === 'queued' && x.batchUntil > now && groupKey(x) === k);
  const byEnd = new Map();
  for (const x of mates) byEnd.set(x.batchUntil, (byEnd.get(x.batchUntil) || 0) + 1);
  for (const [end, n] of [...byEnd].sort((a, b) => a[0] - b[0])) if (n < GROUP_MAX) return end;
  return now + winSecs(cfg) * 1000;
}

// 到点的窗口：按「组 + 截止时间」分好，每组按派单先后排
function dueGroups(jobs, now) {
  const m = new Map();
  for (const j of jobs) {
    if (j.status !== 'queued' || needsImpact(j) || !(j.batchUntil > 0) || j.batchUntil > now) continue;
    const k = groupKey(j) + '|' + j.batchUntil;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(j);
  }
  return [...m.values()].map((l) => l.sort((a, b) => a.createdAt - b.createdAt));
}

function mergePrompt(list) {
  return `这一单是把同一个仓库里 ${list.length} 张小单合在一起做的：一个副本、一次验收、一个补丁。\n`
    + '逐条完成；互不相干的改动分开改，别互相牵连。某一条做不了或不该做，在回复里写明是第几条、为什么，其余照做。\n'
    + '回复里按条目编号逐条说明做了什么。\n\n'
    + list.map((j, i) => `### 第 ${i + 1} 条：${j.title}\n${String(j.prompt).trim()}`).join('\n\n');
}
const mergeTitle = (list) => ('合批 · ' + list.map((j) => j.title).join('、')).slice(0, 60);

const lightOnly = (reasons) => (reasons || []).every((r) => LIGHT.some((re) => re.test(r)));

// 预审出结论后：要不要自动返工。返回 { go: true } 或 { go: false, why }（why 写进原单日志，空串表示不用说）
function reworkDecision(t, verdict, reasons) {
  if (verdict !== '不通过') return { go: false, why: '' };
  if (t.mode !== 'write' || t.role === 'review' || t.from !== 'claude' || t.pipe) return { go: false, why: '' };
  if (t.autoReworkOf) return { go: false, why: '这单已经是自动返工过的，不再自动转，交给你看' };
  if (t.autoRework) return { go: false, why: '' }; // 已经排过
  if (t.userActed) return { go: false, why: '你已经处理过这单（批准 / 拒绝 / 返工），不自动返工' };
  if (!(t.files || []).length) return { go: false, why: '' };
  if (t.status === 'applied') return { go: true };
  if (t.status !== 'awaiting') return { go: false, why: '' };
  if (!lightOnly(reasons)) return { go: false, why: '等批准的理由里有重的（' + reasons.filter((r) => !LIGHT.some((re) => re.test(r))).slice(0, 2).join('；') + '），不自动返工' };
  return { go: true };
}

function reworkNote(reviewAnswer) {
  const s = String(reviewAnswer || '').trim();
  return '自动预审没通过。审查意见如下，逐条核对：属实的修掉；你认为不属实的，在回复里写明理由，别硬改。审查意见没提到的地方不要动。\n\n'
    + (s.length > 3500 ? '…' + s.slice(-3500) : s || '（审查员没写具体意见，请自己再核对一遍改动和验收）');
}

module.exports = { PROMPT_MAX, GROUP_MAX, DEF_WIN, LIGHT, winSecs, batchable, groupKey, windowEnd, dueGroups, mergePrompt, mergeTitle, lightOnly, reworkDecision, reworkNote };
