// Discuz 通用签到测试：node test/discuz.test.mjs（纯 mock）
import assert from 'node:assert/strict';
import { discuz } from '../src/sites/discuz.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok -', name); };
const te = new TextEncoder();
function mockFetch(routes, calls = []) {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    const r = routes.find((x) => x.match(u, init));
    if (!r) throw new Error('unexpected fetch: ' + u);
    const body = typeof r.body === 'function' ? r.body(u, init) : (r.body || '');
    const bytes = te.encode(body);
    return {
      status: r.status || 200, url: u,
      headers: { get: () => null },
      text: async () => body,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
}
const creds = { base_url: 'https://bbs.example.com', cookie: 'auth=x' };

await t('dsu_paulsign：签到成功', async () => {
  let posted = '';
  mockFetch([
    { match: (u, i) => u.includes('dsu_paulsign') && i.method === 'POST', body: (u, i) => { posted = i.body; return '恭喜您签到成功'; } },
    { match: (u) => u.includes('dsu_paulsign'), body: '<input name="formhash" value="abc12345"><a href="plugin.php?id=dsu_paulsign:sign&operation=qiandao">签到</a>' },
  ]);
  const r = await discuz.run(creds);
  assert.equal(r.ok, true); assert.match(r.message, /成功/);
  assert.match(posted, /formhash=abc12345/); assert.match(posted, /qdxq=/);
});

await t('dsu_paulsign：今日已签到', async () => {
  mockFetch([{ match: (u) => u.includes('dsu_paulsign'), body: '您今天已经签到' }]);
  const r = await discuz.run(creds);
  assert.equal(r.ok, true); assert.match(r.message, /已签到/);
});

await t('k_misign：自动探测到并成功', async () => {
  let signed = false;
  mockFetch([
    { match: (u) => u.includes('dsu_paulsign'), body: '插件不存在' },
    { match: (u) => u.includes('k_misign') && u.includes('operation'), body: () => { signed = true; return 'ok'; } },
    { match: (u) => u.includes('k_misign'), body: () => signed ? '您的签到排名：1' : '<a id="JD_sign" href="plugin.php?id=k_misign:sign&operation=qiandao">签到</a>' },
  ]);
  const r = await discuz.run(creds);
  assert.equal(r.ok, true); assert.match(r.message, /成功/);
});

await t('登录失效', async () => {
  mockFetch([{ match: () => true, body: '<a href="member.php?mod=logging&action=login">登录</a>请先登录' }]);
  await assert.rejects(discuz.run(creds), /Cookie 已失效/);
});

await t('自动探测顺序：dsu 优先于 k_misign', async () => {
  const calls = [];
  mockFetch([
    { match: (u, i) => u.includes('dsu_paulsign') && i.method === 'POST', body: '签到成功' },
    { match: (u) => u.includes('dsu_paulsign'), body: '<input name="formhash" value="deadbeef">' },
    { match: () => true, body: '' },
  ], calls);
  await discuz.run(creds);
  assert.ok(calls[0].includes('dsu_paulsign'));
  assert.ok(!calls.some((u) => u.includes('k_misign')));
});

await t('手动指定插件跳过探测', async () => {
  const calls = [];
  mockFetch([
    { match: (u) => u.includes('zqlj_sign') && u.includes('sign='), body: '签到成功' },
    { match: (u) => u.includes('zqlj_sign'), body: '<input name="formhash" value="cafebabe"><a href="plugin.php?id=zqlj_sign&sign=1">签到</a>' },
    { match: () => true, body: '' },
  ], calls);
  const r = await discuz.run({ ...creds, plugin: 'zqlj_sign' });
  assert.equal(r.ok, true);
  assert.ok(!calls.some((u) => u.includes('dsu_paulsign')));
});

console.log(`discuz: ${n} passed`);
