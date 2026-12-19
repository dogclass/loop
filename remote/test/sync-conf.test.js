'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const conf = require('../sync-conf.js');
const { lockConfig, checkLocked, remoteAbs, checkFolderId, checkIgnores, folderBody, deviceId, SHA, VERSION } = conf;

const DEV = Array(8).fill('ABCDEFG').join('-');
// syncthing generate 出来的默认配置（节选）：对外监听、发现、中继、NAT、自动升级全开
const DEFAULT_XML = `<configuration version="37">
    <device id="${DEV}" name="vps" compression="metadata" introducer="false">
        <address>dynamic</address>
        <paused>false</paused>
    </device>
    <gui enabled="true" tls="true" debugging="false">
        <address>0.0.0.0:8384</address>
        <apikey>old</apikey>
        <theme>default</theme>
    </gui>
    <options>
        <listenAddress>default</listenAddress>
        <listenAddress>tcp://0.0.0.0:22000</listenAddress>
        <globalAnnounceServer>default</globalAnnounceServer>
        <globalAnnounceEnabled>true</globalAnnounceEnabled>
        <localAnnounceEnabled>true</localAnnounceEnabled>
        <relaysEnabled>true</relaysEnabled>
        <startBrowser>true</startBrowser>
        <natEnabled>true</natEnabled>
        <urAccepted>0</urAccepted>
        <autoUpgradeIntervalH>12</autoUpgradeIntervalH>
        <minHomeDiskFree unit="%">1</minHomeDiskFree>
    </options>
</configuration>
`;
const tag = (xml, t) => [...xml.matchAll(new RegExp(`<${t}(\\s[^>]*)?>([^<]*)</${t}>`, 'g'))].map((m) => [(m[1] || '').trim(), m[2]]);

test('默认配置锁定后只听 127.0.0.1，发现 / 中继 / NAT / 升级都关，再锁一次不变', () => {
  assert.deepEqual(checkLocked(DEFAULT_XML, { gui: 8384, listen: 22000 }).sort(),
    ['管理口', '同步口', 'globalAnnounceEnabled', 'localAnnounceEnabled', 'relaysEnabled', 'natEnabled', '自动升级'].sort());
  const r = lockConfig(DEFAULT_XML, { gui: 8384, listen: 22000, apikey: 'k&<"y', minFreeGB: 5 });
  assert.equal(r.changed, true);
  assert.deepEqual(checkLocked(r.xml, { gui: 8384, listen: 22000 }), []);
  assert.match(r.xml, /<gui enabled="true" tls="false" debugging="false">/);
  assert.deepEqual(tag(r.xml, 'listenAddress'), [['', 'tcp://127.0.0.1:22000']]);
  assert.deepEqual(tag(r.xml, 'apikey'), [['', 'k&amp;&lt;&quot;y']]);
  assert.deepEqual(tag(r.xml, 'minHomeDiskFree'), [['unit="GB"', '5']]);
  assert.deepEqual(tag(r.xml, 'urAccepted'), [['', '-1']]);
  // 原来没有的选项补进 <options> 里
  for (const k of ['crashReportingEnabled', 'announceLANAddresses']) assert.deepEqual(tag(r.xml, k), [['', 'false']], k);
  assert.deepEqual(tag(r.xml, 'setLowPriority'), [['', 'true']]);
  // 设备块里的 <address> 不受影响
  assert.match(r.xml, /<address>dynamic<\/address>/);
  // 幂等：已锁定的再锁一次不算改动
  assert.deepEqual(lockConfig(r.xml, { gui: 8384, listen: 22000, apikey: 'k&<"y', minFreeGB: 5 }), { xml: r.xml, changed: false });
});

test('gui 没写 tls 时补上 tls="false"；不给 minFreeGB 不改剩余空间；换端口后自查按新端口核对', () => {
  const xml = DEFAULT_XML.replace(' tls="true"', '');
  const r = lockConfig(xml, { gui: 9000, listen: 23000, apikey: 'abc' });
  assert.match(r.xml, /<gui enabled="true" debugging="false" tls="false">/);
  assert.deepEqual(tag(r.xml, 'minHomeDiskFree'), [['unit="%"', '1']]);
  assert.deepEqual(checkLocked(r.xml, { gui: 9000, listen: 23000 }), []);
  assert.deepEqual(checkLocked(r.xml, { gui: 8384, listen: 22000 }), ['管理口', '同步口']);
});

test('配置缺少 <gui> 或 <options> 时报错，自查发现被改回对外', () => {
  assert.throws(() => lockConfig('<configuration><options></options></configuration>', { gui: 1, listen: 2, apikey: 'a' }), /没有 <gui>/);
  assert.throws(() => lockConfig('<configuration><gui enabled="true"></gui></configuration>', { gui: 1, listen: 2, apikey: 'a' }), /没有 <options>/);
  const locked = lockConfig(DEFAULT_XML, { gui: 8384, listen: 22000, apikey: 'a' }).xml;
  assert.deepEqual(checkLocked(locked.replace('<relaysEnabled>false', '<relaysEnabled>true'), { gui: 8384, listen: 22000 }), ['relaysEnabled']);
  assert.deepEqual(checkLocked(locked.replace('tls="false"', 'tls="true"'), { gui: 8384, listen: 22000 }), ['管理口']);
  assert.deepEqual(checkLocked(locked.replace('</options>', '<listenAddress>quic://0.0.0.0:22000</listenAddress></options>'), { gui: 8384, listen: 22000 }), ['同步口']);
});

test('remoteAbs 只接受主目录下、不是程序自己用的目录，统一成绝对路径', () => {
  const home = '/home/u';
  assert.equal(remoteAbs('~/work/视频/', home), '/home/u/work/视频');
  assert.equal(remoteAbs('/home/u/a//b/../c', home), '/home/u/a/c');
  assert.equal(remoteAbs('~\\work\\x', home), '/home/u/work/x');
  for (const bad of ['~', '/home/u', '/home/user2/x', '/home/u/../etc', '/etc/passwd', 'work', '', '~/a\nb'])
    assert.throws(() => remoteAbs(bad, home), /主目录/, JSON.stringify(bad));
  for (const bad of ['~/.ssh', '~/.config/vpsc', '~/vps-console/sync', '~/snap/x'])
    assert.throws(() => remoteAbs(bad, home), /程序自己用的/, bad);
});

test('文件夹 ID 与忽略规则只接受单一、安全的值', () => {
  for (const ok of ['vpsc-0123456', 'a', 'A_b-1.2', '-x']) assert.doesNotThrow(() => checkFolderId(ok), ok);
  for (const bad of ['', '..', 'a..b', 'a/b', '.hidden', 'x'.repeat(65), 'constructor', '__proto__', 'a b', null, 5])
    assert.throws(() => checkFolderId(bad), /ID 无效/, String(bad));
  assert.doesNotThrow(() => checkIgnores(['*.tmp', '!keep', '// 注释', '(?d).DS_Store']));
  assert.doesNotThrow(() => checkIgnores([]));
  for (const bad of ['*.tmp', [1], ['a\nb'], ['a\rb'], ['a\0'], ['#include other'], ['  #INCLUDE x']])
    assert.throws(() => checkIgnores(bad), /换行或引用/, JSON.stringify(bad));
});

test('folderBody 建暂停的双设备文件夹，VPS 一端按 GB 留空间，本机一端忽略权限', () => {
  const x = { local: DEV, remote: DEV.replace(/A/g, 'B') };
  const r = folderBody('vpsc-0123456', '素材', '/home/u/work', 'receiveonly', x, 'remote');
  assert.deepEqual(r.devices, [{ deviceID: x.local }, { deviceID: x.remote }]);
  assert.equal(r.paused, true);
  assert.equal(r.ignorePerms, false);
  assert.deepEqual(r.minDiskFree, { value: 5, unit: 'GB' });
  assert.deepEqual(r.versioning, { type: 'trashcan', params: { cleanoutDays: '30' }, cleanupIntervalS: 3600 });
  const l = folderBody('vpsc-0123456', '素材', 'D:/work', 'sendonly', x, 'local');
  assert.equal(l.ignorePerms, true);
  assert.deepEqual(l.minDiskFree, { value: 1, unit: '%' });
});

test('设备 ID 格式与固定版本的哈希', () => {
  assert.ok(deviceId.test(DEV));
  for (const bad of [DEV.toLowerCase(), DEV.slice(0, -1), DEV + '-ABCDEFG', DEV.replace('A', '1')]) assert.ok(!deviceId.test(bad), bad);
  assert.match(VERSION, /^v\d+\.\d+\.\d+$/);
  for (const [k, v] of Object.entries(SHA)) assert.match(v, /^[0-9a-f]{64}$/, k);
});
