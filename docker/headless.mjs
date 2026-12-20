// 无头浏览器签到执行器（Docker 版可选组件，HEADLESS_BROWSER=1 时启用）。
//
// 为什么单独放 docker/：puppeteer-core + Lightpanda 只在 Docker 镜像里有，
// CF Worker 构建路径绝不能碰到它。runner 通过 env.HEADLESS_SIGN 拿到
// 这个函数（docker/server.mjs 注入），src/ 里没有任何浏览器依赖。
//
// 引擎选 Lightpanda（lightpanda-io/browser）而不是 Chromium：只做签到，
// 二进制约 74~78MB、运行时内存约 40~60MB，Chromium 方案镜像增量
// 400~600MB 太重。代价：无图形渲染不能截图（失败改存 HTML/文本快照）、
// UA 改不掉（自报 Lightpanda/1.0，指纹弱于真 Chromium，个别 WAF 可能拦）。
//
// 流程：起 lightpanda serve（本地随机端口）→ puppeteer.connect CDP →
// 注入账号 Cookie → 打开站点页面 → 收集锚点挑签到入口
// （src/lib/headless-sign.js 的 pickSignTarget）→ 点击 → 轮询页面文案判定；
// 失败保存页面快照到数据目录 snapshots/ 供排查。进程用完必杀。

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseCookieString, pickSignTarget, classifyPage, headlessResult } from '../src/lib/headless-sign.js';

const LIGHTPANDA_PATH = process.env.LIGHTPANDA_PATH || '/usr/local/bin/lightpanda';
const NAV_TIMEOUT = Number(process.env.HEADLESS_TIMEOUT_MS || 45000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 找一个空闲本地端口给 CDP 用，避免固定端口冲突（并发签到/残留进程）。
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// 起 lightpanda serve 并等 CDP HTTP 端点就绪；超时/进程早退抛错。
async function startLightpanda() {
  const port = await freePort();
  const proc = spawn(LIGHTPANDA_PATH, ['serve', '--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-500); });
  const exited = new Promise((_, reject) => {
    proc.once('error', reject);
    proc.once('exit', (code) => reject(new Error(`lightpanda 进程退出（code=${code}）${stderr ? '：' + stderr.trim().slice(-200) : ''}`)));
  });
  const ready = (async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (r.ok) return;
      } catch { /* 还没起来，继续等 */ }
      await sleep(200);
    }
    throw new Error('lightpanda CDP 启动超时（15s）');
  })();
  try {
    await Promise.race([ready, exited]);
  } catch (e) {
    proc.kill('SIGKILL');
    throw e;
  }
  return { proc, port };
}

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
  const snapDir = join(dataDir, 'snapshots');

  let proc;
  let browser;
  let port;
  // Lightpanda 无渲染、截不了图：失败时存页面 HTML + 可见文本快照排查。
  const snapshot = async (page, tag) => {
    try {
      mkdirSync(snapDir, { recursive: true });
      const p = join(snapDir, `${tag}-${new Date().toISOString().replace(/[:.]/g, '-')}.html`);
      const html = await page.evaluate(() =>
        '<!-- url: ' + location.href + ' -->\n' + document.documentElement.outerHTML);
      writeFileSync(p, html);
      return p;
    } catch { return ''; }
  };
  try {
    ({ proc, port } = await startLightpanda());
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` });
    const page = await browser.newPage();
    // Lightpanda 的 CDP 不支持改 UA（setUserAgent 调用成功但不生效，
    // 实测 UA 恒为 Lightpanda/1.0），这里只做 best-effort 不依赖它。
    if (creds.user_agent) await page.setUserAgent(String(creds.user_agent)).catch(() => {});
    await page.setViewport({ width: 1280, height: 900 }).catch(() => {});

    // 注入 Cookie：域名取目标 URL 的 host，逐个 setCookie（值不进日志）。
    // Lightpanda CDP 的 setCookie 实测可用；单个失败不拖垮整批。
    const host = new URL(url).hostname;
    const cookies = parseCookieString(creds.cookie).map((c) => ({
      ...c, domain: host, path: '/', secure: url.startsWith('https:'),
    }));
    for (const c of cookies) await page.setCookie(c).catch(() => {});

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    await sleep(2500); // 等 WAF JS 挑战/页面脚本跑完

    const readState = async () => {
      const text = await page.evaluate(() => document.documentElement.innerHTML + '\n' + (document.body?.innerText || ''));
      return classifyPage(text);
    };
    // 点击后导航时机不确定（Lightpanda click 不保证触发 puppeteer 的
    // 导航事件），轮询文案状态直到出现确定结论或超时。
    const pollState = async (ms) => {
      const deadline = Date.now() + ms;
      let state = 'unknown';
      while (Date.now() < deadline) {
        state = await readState().catch(() => 'unknown');
        if (state !== 'unknown') return state;
        await sleep(800);
      }
      return state;
    };

    let state = await readState();
    if (state === 'signed') return headlessResult('signed');
    if (state === 'login' || state === 'waf') {
      return headlessResult(state, { snapshotPath: await snapshot(page, state) });
    }

    // 收集锚点 → 纯函数挑入口 → 在页面里点击（a.click()，Lightpanda 实测
    // 会跟随导航）；点不动就直接 goto 入口地址兜底。
    const anchors = await page.evaluate(() =>
      [...document.querySelectorAll('a[href]')].map((a) => ({
        href: a.href, text: a.innerText || a.textContent || '',
        id: a.id || '', className: String(a.className || ''),
        imgSrc: a.querySelector('img')?.src || '',
      })));
    const target = pickSignTarget(anchors);
    if (!target) return headlessResult('no-target', { snapshotPath: await snapshot(page, 'no-target') });

    const clicked = await page.evaluate((href) => {
      const a = [...document.querySelectorAll('a[href]')].find((x) => x.href === href);
      if (!a) return false;
      a.click();
      return true;
    }, target.href).catch(() => false);
    if (!clicked) await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});

    state = await pollState(8000);
    if (state === 'unknown') {
      // 点完可能跳了新页/弹了提示，回导航页复查服务端状态（吾爱 qds→wbs 靠这个）
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
      state = await pollState(5000);
    }
    if (state === 'signed' || state === 'success') return headlessResult(state);
    return headlessResult(state, { snapshotPath: await snapshot(page, state) });
  } catch (e) {
    return { ok: false, message: '无头浏览器签到失败：' + String((e && e.message) || e).slice(0, 200) };
  } finally {
    if (browser) await browser.disconnect().catch(() => {});
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      // 给 2 秒优雅退出，不退就强杀，绝不留残留进程占端口/内存
      await Promise.race([
        new Promise((r) => proc.once('exit', r)),
        sleep(2000).then(() => proc.kill('SIGKILL')),
      ]);
    }
  }
}
