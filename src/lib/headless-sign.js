// 无头浏览器签到的纯函数层：Cookie 解析、签到元素挑选、页面文案判定。
// 真正驱动 Lightpanda 的代码在 docker/headless.mjs（只在 Docker 版、且
// HEADLESS_BROWSER=1 时加载）；这里不碰任何浏览器 API，CF Worker 也能
// 安全引用，单测直接覆盖。

// 把 "a=1; b=2" 形式的 Cookie 串拆成 [{name, value}]，供注入浏览器。
// 值里带 = 的（如 base64）只按第一个 = 切；空段、没名字的段丢掉。
export function parseCookieString(cookie) {
  return String(cookie || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=');
      if (i <= 0) return null;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      return name ? { name, value } : null;
    })
    .filter(Boolean);
}

// 从页面锚点清单里挑「签到入口」。anchors: [{href, text, id, className, imgSrc}]
// 优先级（越靠前越可信）：
//   ① 已知插件入口：dsu_paulsign / k_misign 的 qiandao 链接、JD_sign 按钮
//   ② Discuz 每日任务 apply 链接（吾爱打卡就是这个，图片版文字为空也认）
//   ③ 文字含「打卡签到/立即签到/点击签到/签到领」的链接
//   ④ 文字就是「签到」或含签到且 href 含 sign/qiandao 的链接
// 已签状态（签到完毕等）不算入口，返回 null 并由 classifyPage 判定。
export function pickSignTarget(anchors) {
  const list = (Array.isArray(anchors) ? anchors : []).filter((a) => a && a.href);
  const text = (a) => String(a.text || '').replace(/\s+/g, '');
  const href = (a) => String(a.href || '');
  const signedText = /签到完毕|签到完成|今日已签到|已签到/;
  const usable = list.filter((a) => !signedText.test(text(a)));
  const rules = [
    (a) => /dsu_paulsign|k_misign/.test(href(a)) && /qiandao|operation=/.test(href(a)),
    (a) => String(a.id || '') === 'JD_sign',
    (a) => /mod=task/.test(href(a)) && /do=apply/.test(href(a)),
    (a) => /打卡签到|立即签到|点击签到|签到领|每日签到/.test(text(a)),
    (a) => /sign|qiandao/i.test(href(a)) && /签到/.test(text(a)),
    (a) => text(a) === '签到',
  ];
  for (const rule of rules) {
    const hit = usable.find(rule);
    if (hit) return hit;
  }
  return null;
}

const WAF_MARKS = ['waf_zw_verify', 'slidercaptcha', '请完成安全验证', '安全检查中', 'Please enable JavaScript'];
const SIGNED_MARKS = ['今日已签到', '今日已签', '签到完毕', '签到完成', '已完成签到', '您今天已经签到', '您的签到排名', '无需重复签到', 'wbs.png'];
const SUCCESS_MARKS = ['签到成功', '打卡成功', '任务已完成'];
const LOGIN_MARKS = ['请先登录', '需要先登录', '请登录后', '您需要先登录'];

// 按页面文案判定状态：'signed' | 'success' | 'login' | 'waf' | 'unknown'
// 顺序要紧：WAF/登录是「根本没进去」，先判；已签是强信号，排在成功前
// （「签到完毕」同时含两类词时按已签算，不重复点）。
export function classifyPage(text) {
  const all = String(text || '');
  if (WAF_MARKS.some((m) => all.includes(m))) return 'waf';
  if (LOGIN_MARKS.some((m) => all.includes(m))) return 'login';
  if (SIGNED_MARKS.some((m) => all.includes(m))) return 'signed';
  if (SUCCESS_MARKS.some((m) => all.includes(m))) return 'success';
  return 'unknown';
}

// 无头执行结果 → 面板统一的 {ok, message}。snapshotPath 失败时带上，
// 用户能去数据目录翻页面快照看卡在哪一步（Lightpanda 无渲染、截不了图，
// 快照是页面 HTML；screenshotPath 是旧 Chromium 方案的字段，兼容保留）。
export function headlessResult(state, extra = {}) {
  const shot = extra.snapshotPath ? `（页面快照：${extra.snapshotPath}）`
    : extra.screenshotPath ? `（截图：${extra.screenshotPath}）` : '';
  switch (state) {
    case 'signed':
      return { ok: true, message: '今日已签到，无需重复（无头浏览器确认）' };
    case 'success':
      return { ok: true, message: '签到成功（无头浏览器点击签到入口）' };
    case 'login':
      return { ok: false, message: '登录已失效：请重新登录后更新 Cookie' + shot };
    case 'waf':
      return { ok: false, message: '遇到安全验证（WAF/滑块）：无头浏览器过不了，请用浏览器手动过一次验证并更新 Cookie' + shot };
    case 'no-target':
      return { ok: false, message: '未找到签到入口（页面改版或该站不用常见签到插件）' + shot };
    default:
      return { ok: false, message: '无头浏览器签到未识别到成功标识' + shot };
  }
}
