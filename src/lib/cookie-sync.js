// Cookie 自动续：域名清单提取与回传合并（纯函数，面板路由与单测共用）
// 扩展定时把浏览器里最新 Cookie 回传，面板只更新清单内域名对应账号的 cookie 字段。

export function normDomain(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  try { s = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s).hostname; } catch { return ''; }
  s = s.replace(/^\.+/, '').replace(/^www\./, '');
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
}

export function domainMatches(host, domain) {
  const h = normDomain(host), d = normDomain(domain);
  return !!h && !!d && (h === d || h.endsWith('.' + d) || d.endsWith('.' + h));
}

// 账号对应域名：凭据里的 base_url/site_url/domain/url 优先，其次站点登记 domain。
// 没有 cookie 凭据字段的账号（密码/token 类）不参与同步。
export function accountDomain(site, creds) {
  if (!creds || typeof creds.cookie !== 'string' || !creds.cookie.trim()) return '';
  for (const k of ['base_url', 'site_url', 'domain', 'url']) {
    const d = normDomain(creds[k]);
    if (d) return d;
  }
  return normDomain(site && site.domain);
}

// accounts: [{id, site, enabled, credsObj}], sitesById: Map/object
export function collectSyncDomains(accounts, sitesById) {
  const out = new Set();
  for (const a of accounts || []) {
    if (!a || !a.enabled) continue;
    const site = sitesById instanceof Map ? sitesById.get(a.site) : (sitesById || {})[a.site];
    const d = accountDomain(site, a.credsObj);
    if (d) out.add(d);
  }
  return [...out].sort();
}

export function parseCookie(str) {
  const m = new Map();
  for (const part of String(str || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return m;
}

// 合并：新值覆盖同名，旧的其余保留。返回 {merged, changed}
export function mergeCookie(oldStr, newStr) {
  const merged = parseCookie(oldStr);
  for (const [k, v] of parseCookie(newStr)) merged.set(k, v);
  const s = [...merged].map(([k, v]) => k + '=' + v).join('; ');
  return { merged: s, changed: s !== String(oldStr || '').trim() };
}

import { credentialExpiry } from './cookie-info.js';
export const SYNC_WITHIN_MS = 48 * 3600 * 1000; // 剩 48 小时内提前续（现有预警 24 小时，留一倍余量）
export const UNKNOWN_SYNC_GAP_MS = 24 * 3600 * 1000; // 拿不到有效期：签到时最多每天同步一次

// 是否该续：force（登录失效兜底）> 已过期/剩<=48h > 未知有效期且距上次同步>=24h。
// 有效期依据 credentialExpiry：WordPress 会话段 / JWT exp；其余 Cookie 不写到期时间，不猜。
export function syncDue(creds, meta, now = Date.now(), force = false) {
  if (force) return { due: true, reason: 'force', expires_at: 0 };
  const { sessions, tokens } = credentialExpiry(creds, now);
  const exps = [...sessions, ...tokens].map((x) => x.exp).filter((x) => x > 0);
  if (exps.length) {
    const nearest = Math.min(...exps.filter((x) => x > now).concat([0])) || Math.max(...exps);
    return { due: nearest - now <= SYNC_WITHIN_MS, reason: nearest <= now ? 'expired' : 'expiring', expires_at: nearest };
  }
  const last = Number((meta && meta.cookie_synced_at) || 0);
  return { due: now - last >= UNKNOWN_SYNC_GAP_MS, reason: 'unknown-expiry', expires_at: 0 };
}
