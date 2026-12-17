'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const idle = require('../tmux-idle.js');
const { routeFeature, enabled, excluded } = require('../features.js');

test('巡查只结束两项时间都严格超限的无人白名单会话，结束前再次核对', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 1800000000000, cutoff = now / 1000 - 86400;
  const line = (id, name, attached = 0, created = cutoff - 1, activity = cutoff - 1) =>
    ['$' + id, name, attached, created, activity].join('\t');
  const names = ['sh-a','cc-a','cx-a','cxl-a','ag-a','wbag-a'];
  const rows = [...names.map((s,i) => line(i,s)), line(6,'team-a'), line(7,'other'), line(8,'ag-b',1),
    line(9,'ag-c',0,cutoff), line(10,'ag-d',0,1,cutoff), line(11,'ag-e',0,0), line(12,'ag-f',''),
    line(13,'ag-reconnected'), line(14,'ag-gone'), line(15,'sh-test space'), line(16,'cx-renamed')];
  const calls = [], logs = [];
  let scans = 0;
  async function run(tool, args) {
    assert.equal(tool, 'tmux');
    if (args[0] === 'list-sessions') {
      scans++;
      assert.equal(args.at(-1), '#{session_id}\t#{session_name}\t#{session_attached}\t#{session_created}\t#{session_activity}');
      return { code: 0, stdout: rows.join('\n') };
    }
    const [cmd, format, target, id, condition, action] = args;
    assert.deepEqual([cmd,format,target], ['if-shell','-F','-t']);
    const [sid,name,,created,activity] = rows.find(l => l.startsWith(id + '\t')).split('\t');
    for (const [field,value] of Object.entries({ session_created: created, session_activity: activity, session_attached: '0' }))
      assert.ok(condition.includes('#{==:#{' + field + '},' + value + '}'));
    assert.ok(condition.includes('#{m/r:^(sh|cc|cx|cxl|ag|wbag)-,#{session_name}}'));
    assert.ok(action.includes("kill-session -t '" + sid + "'") && action.includes('#{pane_current_command}'));
    calls.push(name);
    if (name === 'ag-reconnected' || name === 'cx-renamed') return { code: 0, stdout: '' };
    if (name === 'ag-gone') return { code: 1, stdout: '' };
    return { code: 0, stdout: name + '\tagy\n' };
  }
  const create = () => idle({ CONF_DIR: dir, run, now: () => now, log: msg => logs.push(msg) });
  const patrol = create(), policy = (method, hours) => patrol.handle('/tmux/idle-policy', method, async () => ({ hours }));
  assert.deepEqual(await policy('GET'), [200, { hours: 24 }]);
  for (const bad of [-1,721,'1',1.2,null,undefined]) assert.equal((await policy('POST',bad))[0], 400);
  await patrol.tick();
  assert.deepEqual(calls, [...names,'ag-reconnected','ag-gone','sh-test space','cx-renamed']);
  assert.equal(logs.length, 7);
  assert.match(logs[4], /ag-a.*86401.*agy/);
  const history = async obj => (await obj.handle('/tmux/idle-log','GET'))[1].records;
  assert.equal((await history(patrol))[0].command, 'agy');
  for (let i = 0; i < 3; i++) await patrol.tick();
  assert.equal((await history(create())).length, 20);
  assert.deepEqual(await policy('POST',720), [200,{ hours: 720 }]);
  assert.deepEqual(await policy('POST',0), [200,{ hours: 0 }]);
  await create().tick(); assert.equal(scans,4);
  assert.equal(routeFeature('/tmux/idle-policy'),'term');
  assert.ok(excluded(enabled('loop')).includes('remote/tmux-idle.js'));
});
