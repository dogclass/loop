'use strict';

const taxonomy = Object.entries({
  dev: '写代码与仓库',
  web: '浏览器与网页',
  search: '搜索与查资料',
  docs: '文件与文档',
  data: '数据与数据库',
  work: '办公与协作',
  design: '设计与前端',
  cloud: '云服务与运维',
  media: '图像音视频',
  think: '记忆与思考',
  write: '写作与内容',
  method: '做事方法',
  finance: '金融与支付',
  maps: '地图与出行',
  misc: '其他实用工具'
}).map(([id, name]) => ({
  id,
  name
}));

// v2 分类调整依据。只在原分类内识别主题，避免例如把地图组件开发文档挪进出行类。
const moves = [{
  from: ['work', 'data'],
  to: 'finance',
  test: /支付|收款|财务|记账|会计|银行|转账|支出|美股|证券|行情|财报|金融|投融资|富途|货币|交易分析|伯克希尔|游资|晨星|\b(stripe|paypal|financ\w*|trading|stock.market|accounting)\b/i
}, {
  from: ['misc'],
  to: 'maps',
  test: /地图|出行|导航|机票|航班|酒店|房源|票务|\b(travel|airbnb|navigation|maps)\b/i
}, {
  from: ['search'],
  kind: 'mcp',
  to: 'dev',
  test: /文档|开发者|仓库百科|AWS 知识库/i
}];
function category(entry, fallback) {
  const cat = taxonomy.some(t => t.id === entry.cat) ? entry.cat : fallback;
  const text = [entry.name, entry.title].filter(Boolean).join(' ');
  return moves.find(r => r.from.includes(cat) && (!r.kind || r.kind === entry.kind) && r.test.test(text))?.to || cat;
}
// write 不收裸 writ / editor / story：「Writes tests」「writing implementation」「code editor」「storybook」都是写代码，曾把 Trail of Bits 等开发套装挂进写作
const CATKW = [['write', /\b(copywrit|ghostwrit|writing style|blog|article|essay|novel|fiction|storytell|screenplay|script ?writ|seo\b|newsletter|tweet|linkedin|translat|paper|academic|thesis|citation|prose|humaniz|proofread|copy ?edit)/i], ['design', /\b(design|ui\b|ux\b|css|tailwind|figma|animation|motion|typograph|colou?r|layout|brand|logo|shadcn|visual|icon)/i], ['docs', /\b(docx|pdf|pptx|xlsx|excel|word document|powerpoint|slides?|spreadsheet|presentation)/i], ['data', /\b(data|sql|database|postgres|analytics|pandas|dataset|chart|stock|financ|trading|portfolio|statistic)/i], ['cloud', /\b(deploy|aws|azure|gcp|google cloud|cloud|kubernetes|k8s|docker|terraform|infra|devops|observab|monitor)/i], ['web', /\b(browser|scrap|crawl|playwright|puppeteer|selenium|web page)/i], ['search', /\b(search|research|literature|pubmed|arxiv|scholar|survey)/i], ['media', /\b(image|video|audio|music|speech|voice|tts|photo|gif|3d|blender|render|ffmpeg|codec|encod|transcod|subtitle)/i], ['work', /\b(email|calendar|meeting|slack|jira|notion|crm|sales|marketing|product manag|okr|hiring|resume|interview|invoice|accounting|stakeholder|roadmap)/i], ['think', /\b(memory|brainstorm|reasoning|thinking|decision|mental model|knowledge|learn)/i], ['method', /\b(planning|plan\b|tdd|test-driven|debugging|code review|methodology|guideline|checklist|verification|best practice)/i], ['dev', /\b(code\b|coding|api\b|typescript|python|react\b|refactor|git\b|tests?\b|lint|bug|compiler|sdk|librar|framework|swift|kotlin|rust\b|golang|java\b)/i]];
function guessCat(text, dflt) {
  let best = null,
    bs = 0;
  for (const [c, re] of CATKW) {
    const g = new RegExp(re.source, 'gi');
    const n = (String(text).match(g) || []).length;
    if (n > bs) {
      bs = n;
      best = c;
    }
  }
  return best || dflt;
}
function classify(entry) {
  let cat = category(entry, 'misc');
  if (!entry.members?.length) return {
    ...entry,
    cat,
    cats: [cat]
  };
  const counts = new Map();
  const members = entry.members.map(m => {
    const c = (cat === 'finance' || cat === 'maps') && m.cat === entry.cat ? cat : category(m, cat);
    counts.set(c, (counts.get(c) || 0) + 1);
    return {
      ...m,
      cat: c,
      cats: [c]
    };
  });
  const cats = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).filter(([, n]) => n >= members.length * .15).slice(0, 3).map(([c]) => c);
  if (!cats.length) cats.push(cat);
  if (!cats.includes(cat)) cat = cats[0];
  return {
    ...entry,
    cat,
    cats,
    members,
    memberCount: members.length
  };
}
module.exports = {
  taxonomy,
  classify,
  guessCat
};
