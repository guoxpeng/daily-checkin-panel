// Cookie 自动续测试：node test/cookie-sync.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectSyncDomains, accountDomain, mergeCookie, syncDue } from '../src/lib/cookie-sync.js';
import { encryptJSON, decryptJSON } from '../src/crypto.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok -', name); };
const KEY = 'k'.repeat(24);
const ENC_KEY = Buffer.alloc(32, 7).toString('base64');

await t('域名清单：去重、只启用、只带 cookie 凭据、base_url 优先', async () => {
  const sites = { wuaipojie: { domain: 'www.52pojie.cn' }, misign: {}, v2board: { domain: 'x.example.com' } };
  const domains = collectSyncDomains([
    { site: 'wuaipojie', enabled: 1, credsObj: { cookie: 'a=b' } },
    { site: 'wuaipojie', enabled: 1, credsObj: { cookie: 'a=c' } },
    { site: 'misign', enabled: 1, credsObj: { cookie: 'a=b', base_url: 'https://bbs.Example.com/forum' } },
    { site: 'misign', enabled: 0, credsObj: { cookie: 'a=b', base_url: 'https://off.example.com' } },
    { site: 'v2board', enabled: 1, credsObj: { email: 'a@b.c', password: 'x' } },
  ], sites);
  assert.deepEqual(domains, ['52pojie.cn', 'bbs.example.com']);
  assert.equal(accountDomain({}, { cookie: 'a=b', site_url: 'https://www.foo.cn/x' }), 'foo.cn');
});

await t('mergeCookie：覆盖同名、保留其余、未变化标记', async () => {
  assert.deepEqual(mergeCookie('a=1; b=2', 'a=9'), { merged: 'a=9; b=2', changed: true });
  assert.equal(mergeCookie('a=1', 'a=1').changed, false);
});

// ---- 路由级 ----
function makeDb(accounts) {
  const kv = new Map([['external_api_key', KEY], ['schema_version', '99']]);
  const prepare = (sqlRaw) => {
    const sql = String(sqlRaw).replace(/\s+/g, ' ').trim();
    const stmt = {
      _a: [],
      bind(...a) { stmt._a = a; return stmt; },
      async first() {
        if (/FROM settings WHERE key/i.test(sql)) { const v = kv.get(stmt._a[0]); return v === undefined ? null : { value: v }; }
        return null;
      },
      async all() {
        if (/FROM accounts/i.test(sql)) return { results: accounts.filter((x) => x.enabled).map((x) => ({ ...x })) };
        return { results: [] };
      },
      async run() {
        const a = stmt._a;
        if (/^UPDATE accounts SET creds/i.test(sql)) { const r = accounts.find((x) => x.id === a[2]); if (r) { r.creds = a[0]; r.updated_at = a[1]; } }
        if (/^UPDATE accounts SET meta/i.test(sql)) { const r = accounts.find((x) => x.id === a[1]); if (r) r.meta = a[0]; }
        if (/settings/i.test(sql) && /INSERT/i.test(sql)) kv.set(a[0], a[1]);
        return { meta: { changes: 1 } };
      },
    };
    return stmt;
  };
  return { prepare, batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

const worker = (await import('../src/index.js')).default;
async function setup() {
  const accounts = [{ id: 1, site: 'wuaipojie', enabled: 1, creds: '', meta: '{}', updated_at: 0 }];
  const db = makeDb(accounts);
  const env = { DB: db, ENCRYPT_KEY: ENC_KEY };
  accounts[0].creds = await encryptJSON(env, db, { cookie: 'auth=OLD; other=1', user_agent: 'UA' });
  const call = async (method, path, body, key = KEY) => {
    const res = await worker.fetch(new Request('https://panel.example' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Api-Key': key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env, {});
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return { accounts, db, env, call };
}

await t('GET domains：只给域名；API Key 错误拒绝', async () => {
  const { call } = await setup();
  const r = await call('GET', '/api/external/cookie-sync/domains');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.domains, ['52pojie.cn']);
  assert.equal((await call('GET', '/api/external/cookie-sync/domains', undefined, 'wrong')).status, 401);
});

await t('POST 回传：更新凭据并记录时间，其余字段不动', async () => {
  const { accounts, db, env, call } = await setup();
  const r = await call('POST', '/api/external/cookie-sync', { domain: 'www.52pojie.cn', cookie: 'auth=NEW' });
  assert.equal(r.status, 200);
  assert.equal(r.json.updated, true);
  const creds = await decryptJSON(env, db, accounts[0].creds);
  assert.equal(creds.cookie, 'auth=NEW; other=1');
  assert.equal(creds.user_agent, 'UA');
  assert.ok(JSON.parse(accounts[0].meta).cookie_synced_at > 0);
});

await t('POST 回传：未变化不写库', async () => {
  const { accounts, call } = await setup();
  const before = accounts[0].creds;
  const r = await call('POST', '/api/external/cookie-sync', { domain: '52pojie.cn', cookie: 'auth=OLD; other=1' });
  assert.equal(r.json.updated, false);
  assert.equal(accounts[0].creds, before);
});

await t('POST 回传：非清单域名与错误 Key 拒绝', async () => {
  const { call } = await setup();
  assert.equal((await call('POST', '/api/external/cookie-sync', { domain: 'evil.example.com', cookie: 'auth=X' })).status, 403);
  assert.equal((await call('POST', '/api/external/cookie-sync', { domain: '52pojie.cn', cookie: 'auth=X' }, 'wrong')).status, 401);
});

await t('syncDue：48h 内/已过期续、还长不续、未知有效期每天一次、force 兜底', async () => {
  const now = Date.now();
  const jwt = (expSec) => 'h.' + Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url') + '.s';
  assert.equal(syncDue({ token: jwt((now + 47 * 3600e3) / 1000) }, {}, now).due, true);
  assert.equal(syncDue({ token: jwt((now + 72 * 3600e3) / 1000) }, {}, now).due, false);
  assert.equal(syncDue({ token: jwt((now - 3600e3) / 1000) }, {}, now).due, true);
  assert.equal(syncDue({ cookie: 'a=b' }, {}, now).due, true);
  assert.equal(syncDue({ cookie: 'a=b' }, { cookie_synced_at: now - 3600e3 }, now).due, false);
  assert.equal(syncDue({ token: jwt((now + 72 * 3600e3) / 1000) }, {}, now, true).due, true);
});

await t('扩展 background：无周期扫描，签到执行时同步 + 登录失效 force 重试', async () => {
  const bg = readFileSync(new URL('../public/ext-src/background.js', import.meta.url), 'utf8');
  assert.doesNotMatch(bg, /COOKIE_SYNC_ALARM|syncCookiesToPanel/);
  assert.match(bg, /syncDomainCookie\(panelUrl, apiKey, jobHost\)/);
  assert.match(bg, /syncDomainCookie\(panelUrl, apiKey, jobHost, true\)/);
  assert.match(bg, /chrome\.cookies\.getAll\(\{ domain \}\)/);
});

console.log(`\ncookie-sync: ${n} 项全部通过`);
