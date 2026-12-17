'use strict';
// 自动认路（N1 ①）：单子派给一个大文件夹（节点上带子项目的项目）时，判断它该落到哪个子项目。
// 有把握才直接定：任务里点名了子项目 / 路径，或者按内容只可能是某一个（比如「降噪」而这里只有一个视频文件夹）。
// 一个任务涉及几个子项目、而且每段都能各自认出来 → 拆成每个子项目一单。其余一律先问，不猜（认错会改到别的项目）。
const KIND_TEXT = { code: '代码', video: '视频', docs: '文档', folder: '文件夹' };
const WORDS = {
  video: /视频|剪辑|剪一下|降噪|渲染|镜头|片头|片尾|字幕|配音|配乐|拼接|拼起来|转码|调色|特效|ffmpeg|画面|音频|声音|分辨率|横屏|竖屏|素材/i,
  code: /代码|bug|报错|函数|接口|页面|按钮|前端|后端|测试|登录|编译|构建|数据库|api|程序|重构|样式|css|组件|服务器|部署/i,
  docs: /文档|文章|报告|表格|错别字|润色|改写|排版|ppt|word|excel|段落|周报|简历|方案/i,
};
const SPLIT = /[，,、；;。\n]+|然后|另外|同时|并且|还有|再把/;

// 「第三集」→「第3集」（到 99）：新手写中文数字，文件夹名多是阿拉伯数字
const CN = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const cnNum = (s) => { const [a, b] = s.split('十'); if (b === undefined) return s.length === 1 ? CN[s] : null; return (a ? CN[a] ?? NaN : 1) * 10 + (b ? CN[b] ?? NaN : 0); };
// 比对前统一：全角转半角、去掉所有空白（「第 3 集」对上「第3集」，N1 ⑤ 走查实测）、中文序数转数字
const lower = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  .replace(/第([零一二两三四五六七八九十]{1,3})/g, (m, d) => { const n = cnNum(d); return Number.isFinite(n) ? '第' + n : m; });
function names(child) {
  const label = lower(child.label).replace(/\\/g, '/');
  const base = label.split('/').pop();
  return [...new Set([label, base])].filter(n => n.length >= 2);
}
// 点名：任务文字里出现子项目的路径或名字。短名被长名包含（「第3集」和「宣传视频/第3集」）只算一次
function named(text, children) {
  const t = lower(text).replace(/\\/g, '/');
  const hits = [];
  for (const c of children) {
    const n = names(c).filter(n => t.includes(n)).sort((a, b) => b.length - a.length)[0];
    if (n) hits.push({ c, n });
  }
  // 名字被另一个更长的命中名字包含、且长的那个是别的子项目：只留长的（「vps」和「vps-console」）
  return hits.filter(h => !hits.some(o => o !== h && o.n.length > h.n.length && o.n.includes(h.n))).map(h => h.c);
}
function kindsOf(text) {
  return Object.keys(WORDS).filter(k => WORDS[k].test(text));
}
// 一小段文字单独能认到哪个子项目（认不出或不止一个就算没认出）
function resolve(text, children) {
  const n = named(text, children);
  if (n.length === 1) return n[0];
  if (n.length > 1) return null;
  const kinds = kindsOf(text);
  if (kinds.length !== 1) return null;
  const same = children.filter(c => c.kind === kinds[0]);
  return same.length === 1 ? same[0] : null;
}
function trySplit(prompt, children) {
  const parts = prompt.split(SPLIT).map(s => s.trim()).filter(s => s.length >= 2);
  if (parts.length < 2) return null;
  const groups = new Map();
  for (const part of parts) {
    const c = resolve(part, children);
    if (c) groups.set(c, [...(groups.get(c) || []), part]);
  }
  if (groups.size < 2) return null;
  return [...groups].map(([c, list]) => ({ id: c.id, label: c.label, part: list.join('；') }));
}

/**
 * @param {string} prompt
 * @param {{id:string,label:string,kind?:string,summary?:string}[]} children
 * @returns {{pick:string,why:string}|{split:{id:string,label:string,part:string}[],why:string}|{ask:string[],why:string}}
 */
function route(prompt, children) {
  const text = String(prompt || '');
  const all = children.map(c => c.id);
  if (!children.length) return { ask: [], why: '这个文件夹里还没认出子项目' };
  if (children.length === 1) return { pick: children[0].id, why: `这个文件夹里只有『${children[0].label}』一个子项目` };
  const hit = named(text, children);
  if (hit.length === 1) return { pick: hit[0].id, why: `任务里点名了『${hit[0].label}』` };
  if (hit.length > 1) {
    const split = trySplit(text, children);
    if (split) return { split, why: '任务涉及 ' + split.map(s => '『' + s.label + '』').join('、') + '，拆成每处一单' };
    return { ask: hit.map(c => c.id), why: '任务里提到了好几个子项目，不确定该放哪个' };
  }
  const kinds = kindsOf(text);
  if (kinds.length === 1) {
    const same = children.filter(c => c.kind === kinds[0]);
    if (same.length === 1) return { pick: same[0].id, why: `按任务内容判断（${KIND_TEXT[kinds[0]]}相关，这里只有『${same[0].label}』是${KIND_TEXT[kinds[0]]}）` };
    if (same.length > 1) return { ask: same.map(c => c.id), why: `${KIND_TEXT[kinds[0]]}相关的子项目有 ${same.length} 个，不确定是哪个` };
    return { ask: all, why: '没找到对得上的子项目' };
  }
  if (kinds.length > 1) {
    const split = trySplit(text, children);
    if (split) return { split, why: '任务涉及 ' + split.map(s => '『' + s.label + '』').join('、') + '，拆成每处一单' };
  }
  return { ask: all, why: '从任务里看不出该放在哪个子项目' };
}

// 拆出来的每一单：原话照给（上下文完整），再写明这一单只管哪一部分
function splitPrompt(prompt, s) {
  return prompt + `\n\n（自动拆单：这一单只做『${s.label}』里的部分——${s.part}。其余部分另有单子在别的子项目里做，不要碰这个文件夹以外的文件。）`;
}

module.exports = { route, splitPrompt, named, kindsOf, KIND_TEXT };
