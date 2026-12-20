// Discuz 通用签到 · 自动探测插件
// 支持三种常见签到插件 + 首页签到链接兜底：
// 1. dsu_paulsign（最常见）：签到页取 formhash → POST operation=qiandao
// 2. k_misign：JD_sign 链接 → 确认「您的签到排名」
// 3. zqlj_sign：签到页取 formhash → 提交签到表单/链接
// 4. 兜底：首页找含 sign/qiandao 的链接跟随
// 凭据：浏览器登录目标论坛后复制的 Cookie。

const UA_DEFAULT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function normBase(s) {
  let b = String(s || '').trim().replace(/\/+$/, '');
  if (!b) throw new Error('论坛地址未配置');
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  return b;
}
function unesc(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function formhashOf(html) {
  const m = String(html).match(/name=["']formhash["'][^>]*value=["']([0-9a-fA-F]+)["']/i)
    || String(html).match(/value=["']([0-9a-fA-F]+)["'][^>]*name=["']formhash["']/i)
    || String(html).match(/formhash=([0-9a-fA-F]{6,})/i);
  return m ? m[1] : '';
}
const LOGIN_RE = /mod=logging[^"']*action=login|请先登录|您需要先登录|尚未登录/;
const ALREADY_RE = /今日已签到|您今天已经签到|今天已经签到|已签到|重复签到|已经签过/;
const SUCCESS_RE = /签到成功|恭喜.*签到|签到完成/;

function abs(base, href) {
  const h = unesc(href);
  return /^https?:\/\//i.test(h) ? h : base + '/' + h.replace(/^\/+/, '');
}

// get/post: (url, body?) => {status,text}
async function tryDsu(base, get, post) {
  const url = base + '/plugin.php?id=dsu_paulsign:sign';
  const p = await get(url);
  if (LOGIN_RE.test(p.text)) throw new Error('Cookie 已失效，请重新登录后复制新的 Cookie');
  if (ALREADY_RE.test(p.text) && !/qiandao|签到</.test(p.text.replace(/今日已签到|您今天已经签到/g, ''))) {
    // 页面明确已签且无签到按钮
    if (!/operation=qiandao/.test(p.text)) return { ok: true, message: '今日已签到，无需重复' };
  }
  const fh = formhashOf(p.text);
  if (!fh) return null; // 不是这个插件
  const r = await post(url + '&operation=qiandao&infloat=1&inajax=1',
    `formhash=${fh}&qdxq=kx&qdmode=1&todaysay=&fastreply=0`);
  if (ALREADY_RE.test(r.text)) return { ok: true, message: '今日已签到，无需重复' };
  if (SUCCESS_RE.test(r.text)) return { ok: true, message: '签到成功' };
  if (LOGIN_RE.test(r.text)) throw new Error('Cookie 已失效，请重新登录后复制新的 Cookie');
  // 部分论坛响应只回提示 XML，再打开签到页确认
  const c = await get(url);
  if (ALREADY_RE.test(c.text)) return { ok: true, message: '签到成功' };
  throw new Error('dsu_paulsign 签到失败：' + r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160));
}

async function tryMisign(base, get) {
  const url = base + '/plugin.php?id=k_misign:sign';
  let p = await get(url);
  if (p.text.includes('您的签到排名')) return { ok: true, message: '今日已签到，无需重复' };
  if (LOGIN_RE.test(p.text)) throw new Error('Cookie 已失效，请重新登录后复制新的 Cookie');
  const m = p.text.match(/<a[^>]*id=["']JD_sign["'][^>]*href=["']([^"']+)["']/i)
    || p.text.match(/href=["']([^"']*k_misign[^"']*sign[^"']*)["']/i);
  if (!m) return null;
  if (/mod=logging/i.test(m[1])) throw new Error('Cookie 已失效，请重新登录后复制新的 Cookie');
  await get(abs(base, m[1]));
  p = await get(url);
  if (p.text.includes('您的签到排名')) return { ok: true, message: '签到成功' };
  throw new Error('k_misign 签到失败：确认页未显示签到排名');
}

async function tryZqlj(base, get, post) {
  const url = base + '/plugin.php?id=zqlj_sign';
  const p = await get(url);
  if (LOGIN_RE.test(p.text)) throw new Error('Cookie 已失效，请重新登录后复制新的 Cookie');
  if (ALREADY_RE.test(p.text) && !/zqlj_sign[^"']*sign|签到</.test(p.text)) {
    // 继续走提交流程更稳妥，除非找不到 formhash
  }
  const fh = formhashOf(p.text);
  const link = p.text.match(/href=["']([^"']*zqlj_sign[^"']*)["']/i);
  if (!fh && !link) return null;
  if (ALREADY_RE.test(p.text) && !link) return { ok: true, message: '今日已签到，无需重复' };
  let r;
  if (link && /sign|qiandao/i.test(link[1])) r = await get(abs(base, link[1]));
  else r = await post(url, `formhash=${fh}&signsubmit=yes`);
  if (ALREADY_RE.test(r.text) || SUCCESS_RE.test(r.text)) return { ok: true, message: '签到成功' };
  const c = await get(url);
  if (ALREADY_RE.test(c.text)) return { ok: true, message: '签到成功' };
  throw new Error('zqlj_sign 签到失败：' + r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160));
}

async function tryHome(base, get) {
  const p = await get(base + '/');
  if (LOGIN_RE.test(p.text) && !/退出|logout/i.test(p.text)) {
    throw new Error('Cookie 已失效，请重新登录后复制新的 Cookie');
  }
  const links = [...p.text.matchAll(/href=["']([^"']*(?:sign|qiandao)[^"']*)["']/gi)]
    .map((m) => m[1]).filter((h) => !/mod=logging|register/i.test(h));
  if (!links.length) return null;
  const r = await get(abs(base, links[0]));
  if (ALREADY_RE.test(r.text) || SUCCESS_RE.test(r.text)) return { ok: true, message: '签到成功' };
  throw new Error('已跟随首页签到链接，但未识别到成功标识，请确认该论坛签到插件类型后手动选择');
}

const PLUGINS = { dsu_paulsign: tryDsu, k_misign: tryMisign, zqlj_sign: tryZqlj };

async function runDiscuz(base, plugin, get, post) {
  const order = plugin && PLUGINS[plugin] ? [plugin] : ['dsu_paulsign', 'k_misign', 'zqlj_sign'];
  for (const name of order) {
    const r = await PLUGINS[name](base, get, post);
    if (r) return r;
  }
  if (!plugin || plugin === '自动探测') {
    const r = await tryHome(base, get);
    if (r) return r;
  }
  throw new Error('未找到签到插件：该论坛可能没装 dsu_paulsign/k_misign/zqlj_sign，或签到页已改版；可改用「自定义 HTTP」适配');
}

export const discuz = {
  id: 'discuz',
  name: 'Discuz 论坛通用签到',
  desc: '通用模块：自动探测 dsu_paulsign / k_misign / zqlj_sign 签到插件，填论坛地址 + Cookie 即可。',
  execution: 'browser',
  // Docker 无头浏览器入口：打开论坛首页找含「签到」的链接真点击
  headlessJob: (creds) => ({ navigate_url: String((creds && creds.base_url) || '').replace(/\/+$/, '') + '/' }),
  browserScript: `async (params) => {
    const base = (params.base_url || '').replace(/\\/+$/, '');
    if (!base) return { ok: false, message: '未配置论坛地址' };
    const get = async (url) => { const r = await fetch(url, { credentials: 'include' }); return { status: r.status, text: await r.text() }; };
    const post = async (url, body) => { const r = await fetch(url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }); return { status: r.status, text: await r.text() }; };
    const fhOf = (h) => { const m = h.match(/name=["']formhash["'][^>]*value=["']([0-9a-fA-F]+)["']/i) || h.match(/formhash=([0-9a-fA-F]{6,})/i); return m ? m[1] : ''; };
    const already = /今日已签到|您今天已经签到|已签到|重复签到/;
    const login = /mod=logging[^"']*action=login|请先登录/;
    const plugin = params.plugin || '自动探测';
    const order = ['dsu_paulsign','k_misign','zqlj_sign'].includes(plugin) ? [plugin] : ['dsu_paulsign','k_misign','zqlj_sign'];
    for (const name of order) {
      if (name === 'dsu_paulsign') {
        const url = base + '/plugin.php?id=dsu_paulsign:sign';
        const p = await get(url);
        if (login.test(p.text)) return { ok: false, message: '登录已失效，请重新获取 Cookie' };
        if (already.test(p.text) && !/operation=qiandao/.test(p.text)) return { ok: true, message: '今日已签到，无需重复' };
        const fh = fhOf(p.text);
        if (!fh) continue;
        const r = await post(url + '&operation=qiandao&infloat=1&inajax=1', 'formhash=' + fh + '&qdxq=kx&qdmode=1&todaysay=&fastreply=0');
        if (already.test(r.text) || /签到成功/.test(r.text)) return { ok: true, message: '签到成功' };
        const c = await get(url);
        if (already.test(c.text)) return { ok: true, message: '签到成功' };
        return { ok: false, message: 'dsu_paulsign 签到失败' };
      }
      if (name === 'k_misign') {
        const url = base + '/plugin.php?id=k_misign:sign';
        let p = await get(url);
        if (p.text.includes('您的签到排名')) return { ok: true, message: '今日已签到，无需重复' };
        if (login.test(p.text)) return { ok: false, message: '登录已失效，请重新获取 Cookie' };
        const m = p.text.match(/<a[^>]*id=["']JD_sign["'][^>]*href=["']([^"']+)["']/i);
        if (!m) continue;
        const href = m[1].replace(/&amp;/g, '&');
        await get(/^https?:\\/\\//i.test(href) ? href : base + '/' + href.replace(/^\\/+/, ''));
        p = await get(url);
        if (p.text.includes('您的签到排名')) return { ok: true, message: '签到成功' };
        return { ok: false, message: 'k_misign 签到失败' };
      }
      if (name === 'zqlj_sign') {
        const url = base + '/plugin.php?id=zqlj_sign';
        const p = await get(url);
        if (login.test(p.text)) return { ok: false, message: '登录已失效，请重新获取 Cookie' };
        const fh = fhOf(p.text);
        const link = p.text.match(/href=["']([^"']*zqlj_sign[^"']*)["']/i);
        if (!fh && !link) continue;
        if (already.test(p.text) && !link) return { ok: true, message: '今日已签到，无需重复' };
        const r = link ? await get(base + '/' + link[1].replace(/&amp;/g, '&').replace(/^\\/+/, '')) : await post(url, 'formhash=' + fh + '&signsubmit=yes');
        if (already.test(r.text) || /签到成功/.test(r.text)) return { ok: true, message: '签到成功' };
        const c = await get(url);
        if (already.test(c.text)) return { ok: true, message: '签到成功' };
        return { ok: false, message: 'zqlj_sign 签到失败' };
      }
    }
    return { ok: false, message: '未找到签到插件，该论坛可能没装常见签到插件' };
  }`,
  fields: [
    { key: 'base_url', label: '论坛地址', type: 'text', required: true, placeholder: '如 https://bbs.example.com' },
    { key: 'cookie', label: 'Cookie', type: 'textarea', required: true, placeholder: '浏览器登录该论坛后，F12 → 网络 → 任一请求 → 复制请求头 Cookie' },
    { key: 'plugin', label: '签到插件（可选）', type: 'select', required: false, options: ['自动探测', 'dsu_paulsign', 'k_misign', 'zqlj_sign'] },
    { key: 'user_agent', label: 'User-Agent（可选）', type: 'text', required: false, placeholder: '留空用默认；建议与抓 Cookie 时的浏览器一致' },
  ],
  tips: '适用于 Discuz 论坛：自动探测 dsu_paulsign（最常见）、k_misign、zqlj_sign 三种签到插件。浏览器登录论坛 → F12 复制 Cookie。探测不准时可在「签到插件」里手动指定。Cookie 失效时面板会提示，重新复制一次即可。',

  async run(creds) {
    const base = normBase(creds.base_url);
    const cookie = String(creds.cookie || '').trim();
    if (!cookie) throw new Error('Cookie 未配置');
    const ua = String(creds.user_agent || '').trim() || UA_DEFAULT;
    const headers = { 'User-Agent': ua, Accept: 'text/html', Cookie: cookie, Referer: base + '/' };
    const get = async (url) => { const r = await fetch(url, { headers }); return { status: r.status, text: await r.text() }; };
    const post = async (url, body) => {
      const r = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }, body });
      return { status: r.status, text: await r.text() };
    };
    return runDiscuz(base, String(creds.plugin || '自动探测').trim(), get, post);
  },
};
