// 无头浏览器签到纯函数单测：node test/headless-sign.test.mjs
// 集成测试（真 Lightpanda 打开页面点击）需要带 Lightpanda 的镜像环境，
// 本地/CI 无此环境时跳过——纯函数层覆盖定位与判定逻辑。
import assert from 'node:assert/strict';
import { parseCookieString, pickSignTarget, classifyPage, headlessResult } from '../src/lib/headless-sign.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('parseCookieString：拆分与容错', () => {
  assert.deepEqual(parseCookieString('a=1; b=2'), [{ name: 'a', value: '1' }, { name: 'b', value: '2' }]);
  assert.deepEqual(parseCookieString('token=abc==; ; bad; =x'), [{ name: 'token', value: 'abc==' }]);
  assert.deepEqual(parseCookieString(''), []);
});

t('pickSignTarget：吾爱图片版任务链接', () => {
  const anchors = [
    { href: 'https://www.52pojie.cn/forum.php', text: '论坛' },
    { href: 'https://www.52pojie.cn/home.php?mod=task&do=apply&id=2', text: '', imgSrc: 'qds.png' },
  ];
  assert.match(pickSignTarget(anchors).href, /do=apply/);
});

t('pickSignTarget：插件入口优先于泛签到链接', () => {
  const anchors = [
    { href: 'https://bbs.example.com/sign', text: '签到' },
    { href: 'https://bbs.example.com/plugin.php?id=dsu_paulsign:sign&operation=qiandao', text: '签到' },
  ];
  assert.match(pickSignTarget(anchors).href, /dsu_paulsign/);
});

t('pickSignTarget：已签状态不算入口', () => {
  assert.equal(pickSignTarget([{ href: 'https://x.example/sign', text: '签到完毕' }]), null);
  assert.equal(pickSignTarget([]), null);
});

t('classifyPage：判定顺序', () => {
  assert.equal(classifyPage('请完成安全验证 slidercaptcha'), 'waf');
  assert.equal(classifyPage('请先登录后操作'), 'login');
  assert.equal(classifyPage('签到完毕 wbs.png'), 'signed');
  assert.equal(classifyPage('恭喜，签到成功'), 'success');
  assert.equal(classifyPage('普通页面'), 'unknown');
});

t('headlessResult：文案与快照路径', () => {
  assert.equal(headlessResult('signed').ok, true);
  const r = headlessResult('waf', { snapshotPath: '/data/snapshots/waf.html' });
  assert.equal(r.ok, false);
  assert.match(r.message, /页面快照：\/data\/snapshots\/waf\.html/);
});

console.log(`headless-sign: ${n} 组通过`);
