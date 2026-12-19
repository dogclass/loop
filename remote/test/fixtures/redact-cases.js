'use strict';
// 打码同源样例（审计 C3-5）。云端 cloud/redact.js、cloud/logmask.js，客户端 remote/board.js、local/public/board.js，
// 节点 remote/flow-private-output.js 都拿这一份测：改任何一边的规则，两边的测试都要过。
// secret：打码后不能再出现的原文片段。

// 连接串里的 user:pass@（任意协议）
const URL_SECRETS = [
  { text: 'ECONNREFUSED postgres://app:hunter2pass@10.0.0.5:5432/prod', secret: 'hunter2pass' },
  { text: 'mysql://root:hunter2pass@localhost/shop', secret: 'hunter2pass' },
  { text: 'amqp://guest:Pa55w0rd!x@mq-01:5672/', secret: 'Pa55w0rd!x' },
  { text: 'redis://:r3disSecret@cache.internal:6379/0', secret: 'r3disSecret' },
  { text: 'uri=mongodb+srv://svc:Mongo%40Pass9@cluster0.ab1cd.mongodb.net/db', secret: 'Mongo%40Pass9' },
  { text: 'jdbc:postgresql://u_ser:pgPw.123@db.example.com/app', secret: 'pgPw.123' },
  { text: 'git clone https://deploy:gitTok3nValue@git.example.com/team/repo.git', secret: 'gitTok3nValue' },
];

// Cookie / Set-Cookie 头：多组、带空格、JSON 里
const COOKIE_SECRETS = [
  { text: 'Set-Cookie: connect.sid=s%3Aabcdefghijklmnop.qrstuv; Path=/; HttpOnly', secret: 'abcdefghijklmnop' },
  { text: 'Cookie: a=1; connect.sid=sessXYZ987; theme=dark', secret: 'sessXYZ987' },
  { text: 'request headers {"cookie":"uid=42; sess_v=ckVAL55"} failed', secret: 'ckVAL55' },
  { text: 'cookie:sid=noSpace777', secret: 'noSpace777' },
];

// 手机号：3-4-4 空格 / 横线分组、+86、前后挨着非数字
const PHONES = [
  { text: '下单失败 手机 138 0013 8000', secret: '0013 8000' },
  { text: '手机 138-0013-8000 收不到', secret: '0013-8000' },
  { text: '联系 +86 139 1234 5678', secret: '1234 5678' },
  { text: '+86-150-1234-5678', secret: '1234-5678' },
  { text: '8613912345678', secret: '3912345678' },
  { text: '电话：15012345678。', secret: '15012345678' },
  { text: '13812345678-张三', secret: '13812345678' },
];

// 反例：所有规则都不该动、客户端也不该拒收（不含邮箱 / IP / 身份证 / 银行卡这类本来就该打的）
const KEEP = [
  'GET https://example.com:8080/api?page=2#top', // 带端口的正常链接
  'https://example.com:8080/users/@alice/profile', // 端口 + 路径里有 @
  'http://localhost:3000/login?next=/home#a@b', // 查询串、锚点里有 @
  '订单 20261211123456 已关闭', // 14 位订单号
  '订单号 ORD20261218138001380001', // 订单号里夹着 138 开头的一截
  '耗时 1733900000000 毫秒时间戳', // 13 位
  '版本 1.2.9 发布于 2026-12-18 12:30:45',
  '区号 010-12345678 转 8001',
  'uuid 3f2a9c1e-77b0-4c1d-9e8a-2b6f0c4d1a5e',
  'uuid 13812345-6789-4c1d-9e8a-2b6f0c4d1a5e', // 138 开头的 UUID
  '编号 7-138-0013-8000-2', // 横线数字串里的一截
  '卡号 6222 0212 3456 7890 不合法', // Luhn 不过
  '号段 12012345678 不是手机号', // 120 号段不算
  'Set-Cookie 头缺失，登录态丢了', // 只提到 Cookie，没有键值
  'cookie: 已过期，请重新登录',
  '端口 :8080，C++ 的 std::vector、a::b',
];

// 审计点名的误杀反例：带端口 + 参数里有邮箱。邮箱本身该打，链接其余部分（端口、路径）必须保住。
const PORT_EMAIL = 'https://example.com:8080/api?u=a@b.com';

// 病态输入：每条约 4000 字，单次打码不超过 50ms（H2/H3 类）
const PATHOLOGICAL = [
  'a'.repeat(4000),
  'a:'.repeat(2000),
  'x://' + 'a:'.repeat(1998),
  'x://a:' + 'b'.repeat(3994),
  'ab://'.repeat(800),
  'a@'.repeat(2000),
  'a.'.repeat(1999) + '@',
  '1'.repeat(4000),
  '1 '.repeat(2000),
  '1-'.repeat(2000),
  '138 '.repeat(1000),
  '1.'.repeat(2000),
  ':'.repeat(4000),
  'a:1'.repeat(1333),
  'cookie: ' + 'a=b; '.repeat(798),
  'cookie='.repeat(571),
  '-----BEGIN RSA PRIVATE KEY-----\n'.repeat(125),
  'password='.repeat(444),
  '{"a":'.repeat(800),
  '"' + '{'.repeat(3999), // 括号全落在（整体看的）字符串里
  '{:'.repeat(1333) + '}'.repeat(1333),
  'a'.repeat(3999) + '@',
];

module.exports = { URL_SECRETS, COOKIE_SECRETS, PHONES, KEEP, PORT_EMAIL, PATHOLOGICAL };
