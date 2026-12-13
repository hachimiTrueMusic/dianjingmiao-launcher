// npm ci --prefix art && node test/account-ui.mjs
// 只使用模拟的 Tauri 接口，不读取当前系统账号或访问实际服务器。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('../art/package.json', import.meta.url))('playwright-core');
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge' });

try {
  for (const [skin, result, title] of [
    [undefined, 'ok', '我的账号'],
    ['aero', 0, '账号离线'],
    ['y2k', 401, '验证未通过'],
    ['classic', null, '口令读取失败'],
    ['aero', 'empty', '登录电警喵账号'],
    ['y2k', 'fresh', '我的账号'],
    ['classic', 'retry', '我的账号'],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(({ skin, result }) => {
      const me = { playerId: '12345678', nickname: '测试' };
      window.calls = [];
      window.__TAURI__ = { event: { listen: async () => {} }, core: { invoke: async command => {
        window.calls.push(command);
        switch (command) {
          case 'get_state': return { settings: { skin, liveScene: false }, running: [], games: {}, catalog: [],
            firstRun: result === 'fresh', signedIn: !['empty', 'fresh', null].includes(result) };
          case 'account_me':
            if (['empty', 'fresh'].includes(result)) return null;
            if (result === 'ok' || window.calls.filter(c => c === command).length > 1) return me;
            throw { status: result === 'retry' ? 503 : result };
          case 'account_secret': return 'test-only';
          case 'account_create': return me;
          case 'lobby': return [];
          default: return null;
        }
      } } };
    }, { skin, result });
    await page.goto(new URL('../ui/index.html', import.meta.url).href);
    const action = id => page.locator('[data-action="' + id + '"]:visible').first().click();
    if (result === 'retry') await page.locator('[aria-label="测试"]').waitFor();
    await action('account');
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    assert.equal(await page.locator('body').getAttribute('data-skin'), skin ?? 'classic');
    const count = name => page.evaluate(n => window.calls.filter(c => c === n).length, name);
    assert.equal(await count('account_create'), Number(result === 'fresh'));
    assert.equal(await count('account_secret'), 0);
    if ([0, 401, null].includes(result)) {
      assert.equal(await page.locator('[data-action="create-account"]').count(), 0);
      if (result !== null) {
        await action('reveal-secret');
        assert.equal(await page.locator('#secret-field').inputValue(), 'test-only');
      }
      await action('retry-account');
      await page.getByRole('heading', { name: '我的账号' }).waitFor();
      assert.equal(await page.locator('#secret-field').getAttribute('type'), 'password');
      await action('logout');
      await page.getByRole('button', { name: '返回备份' }).click();
    }
    assert.equal(await count('account_logout'), 0);
    assert.equal(await count('update_settings'), 0);
    assert.deepEqual(errors, []);
    console.log(skin ?? 'legacy', result, 'OK');
    await page.close();
  }
} finally {
  await browser.close();
}
