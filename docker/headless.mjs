// 无头浏览器签到执行器（Docker 版可选组件，HEADLESS_BROWSER=1 时启用）。
//
// 为什么单独放 docker/：puppeteer-core + Chromium 只在 Docker 镜像里有，
// CF Worker 构建路径绝不能碰到它。runner 通过 env.HEADLESS_SIGN 拿到
// 这个函数（docker/server.mjs 注入），src/ 里没有任何浏览器依赖。
//
// 流程：注入账号 Cookie → 打开站点页面 → 收集锚点挑签到入口
// （src/lib/headless-sign.js 的 pickSignTarget）→ 真点击 → 等待后按
// 页面文案判定；失败保存截图到数据目录 screenshots/ 供排查。

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseCookieString, pickSignTarget, classifyPage, headlessResult } from '../src/lib/headless-sign.js';

const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const NAV_TIMEOUT = Number(process.env.HEADLESS_TIMEOUT_MS || 45000);

// job: { navigate_url, domain }；creds: { cookie, user_agent, base_url }
// 返回 { ok, message, detail? }，与站点 run() 同形。
export async function headlessSign(job, creds, opts = {}) {
  let puppeteer;
  try {
    puppeteer = (await import('puppeteer-core')).default;
  } catch {
    return { ok: false, message: '无头浏览器组件未安装：镜像需以 INSTALL_HEADLESS=1 构建（见 docker/README.md）' };
  }
  const url = job.navigate_url || job.sign_url || '';
  if (!url) return { ok: false, message: '无头浏览器签到：站点未提供页面地址' };
  const dataDir = opts.dataDir || dirname(process.env.DB_PATH || '/data/checkin.sqlite');
  const shotDir = join(dataDir, 'screenshots');

  let browser;
  const shot = async (page, tag) => {
    try {
      mkdirSync(shotDir, { recursive: true });
      const p = join(shotDir, `${tag}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
      await page.screenshot({ path: p, fullPage: false });
      return p;
    } catch { return ''; }
  };
  try {
    browser = await puppeteer.launch({
      executablePath: CHROMIUM_PATH,
      headless: 'new',
      // NAS 容器里没有沙箱所需的权限/命名空间，关掉沙箱是这类部署的常态；
      // 只访问用户自己配置的站点，风险面可控。--disable-dev-shm-usage 防 /dev/shm 太小崩溃。
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    const page = await browser.newPage();
    if (creds.user_agent) await page.setUserAgent(String(creds.user_agent));
    await page.setViewport({ width: 1280, height: 900 });

    // 注入 Cookie：域名取目标 URL 的 host，逐个 setCookie（值不进日志）
    const host = new URL(url).hostname;
    const cookies = parseCookieString(creds.cookie).map((c) => ({
      ...c, domain: host, path: '/', secure: url.startsWith('https:'),
    }));
    if (cookies.length) await page.setCookie(...cookies);

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    await new Promise((r) => setTimeout(r, 2500)); // 等 WAF JS 挑战/页面脚本跑完

    const readState = async () => {
      const text = await page.evaluate(() => document.documentElement.innerHTML + '\n' + (document.body?.innerText || ''));
      return classifyPage(text);
    };
    let state = await readState();
    if (state === 'signed') return headlessResult('signed');
    if (state === 'login' || state === 'waf') {
      return headlessResult(state, { screenshotPath: await shot(page, state) });
    }

    // 收集锚点 → 纯函数挑入口 → 按 href 在页面里真点击
    const anchors = await page.evaluate(() =>
      [...document.querySelectorAll('a[href]')].map((a) => ({
        href: a.href, text: a.innerText || a.textContent || '',
        id: a.id || '', className: String(a.className || ''),
        imgSrc: a.querySelector('img')?.src || '',
      })));
    const target = pickSignTarget(anchors);
    if (!target) return headlessResult('no-target', { screenshotPath: await shot(page, 'no-target') });

    const clicked = await page.evaluate((href) => {
      const a = [...document.querySelectorAll('a[href]')].find((x) => x.href === href);
      if (!a) return false;
      a.scrollIntoView();
      a.click();
      return true;
    }, target.href);
    if (!clicked) await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
    await new Promise((r) => setTimeout(r, 3000));

    state = await readState();
    if (state === 'unknown') {
      // 点完可能跳了新页/弹了提示，回导航页复查服务端状态（吾爱 qds→wbs 靠这个）
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
      state = await readState();
    }
    if (state === 'signed' || state === 'success') return headlessResult(state);
    return headlessResult(state === 'unknown' ? 'unknown' : state,
      { screenshotPath: await shot(page, state) });
  } catch (e) {
    return { ok: false, message: '无头浏览器签到失败：' + String((e && e.message) || e).slice(0, 200) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
