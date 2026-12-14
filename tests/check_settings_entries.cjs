/** node tests/check_settings_entries.cjs [playwright-module] [base-url] */
const assert = require('node:assert/strict');
const { chromium } = require(process.argv[2] || 'playwright');
const base = process.argv[3] || 'http://127.0.0.1:13876';

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    const errors = [], changes = [];
    page.on('pageerror', e => errors.push(e.message));
    let mode = null, loginMode, limitMiB = 2048, offline = false;
    await page.addInitScript(() => {
      window.UtaLoopWindows = { version: '0.1.14', updatePath: '/desktop/check-for-updates' };
    });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(base).origin) return route.abort();
      if (url.pathname === '/api/health') return route.fulfill({ json: { version: 'test' } });
      if (!url.pathname.startsWith('/music/')) return route.continue();
      const input = route.request().postDataJSON();
      let data = null;
      switch (url.pathname.slice(7)) {
        case 'retention':
          if (input.mode && mode) mode = input.mode;
          data = mode;
          break;
        case 'qr':
          loginMode = input.mode;
          data = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
          break;
        case 'poll': mode = loginMode; data = 803; break;
        case 'account':
          if (offline) return route.fulfill({ status: 503, json: { error: '离线' } });
          if (mode) data = { uid: 17, name: '模拟账号' };
          break;
        case 'logout': mode = null; break;
        case 'cache-limit':
          limitMiB = input.limitMiB;
          changes.push(limitMiB);
          // fall through
        case 'cache-info':
          data = { available: true, usedBytes: 4096, limitMiB, directory: 'test/cache/audio' };
          break;
      }
      return route.fulfill({ json: { data } });
    });
    const shot = async id => {
      if (!process.env.UTALOOP_SETTINGS_SHOTS) return;
      await page.screenshot({ path: '.cache/entries-' + id + '.png' });
    };
    const button = name => page.getByRole('button', { name, exact: typeof name === 'string' });
    const close = () => page.locator('.sheet-head [aria-label="关闭"]').click();
    const search = page.getByLabel('搜索设置');
    const checkLayout = async () => {
      const bad = await page.evaluate(() => [...document.querySelectorAll(
        '.page:not([hidden]), .mast, .mast-inner, .sheet.is-open, .music-preferences, .sheet.is-open .segs')]
        .filter(node => node.getClientRects().length && node.scrollWidth > node.clientWidth + 1)
        .map(node => node.className));
      assert.deepEqual(bad, []);
    };
    await page.goto(base + '/index.html#set');
    await button(/^网易云设置/).waitFor();
    await checkLayout();
    await shot('home');
    assert.equal(await page.locator('#setBody a').getAttribute('href'), '/desktop/check-for-updates');
    for (const [query, label] of [['假名', '字幕字号'], ['无损','网易云设置'], ['API Key', 'AI 助学'],
      ['词典', '分析后端'], ['备份', '导入数据'], ['更新源', '检查更新']]) {
      await search.fill(query);
      await page.locator('#setBody .row:visible').filter({ hasText: label }).first().waitFor();
    }
    await search.fill('no match');
    await page.locator('#settings-empty').waitFor();
    await button('清空设置搜索').click();
    await button(/^网易云设置/).click();
    await button('无损').click();
    const limit = page.locator('#song-cache-limit');
    await limit.fill('-1');
    await button('应用').click();
    assert.equal(await limit.getAttribute('aria-invalid'), 'true');
    assert.deepEqual(changes, []);
    await limit.fill('512');
    await button('应用').click();
    await page.getByText('容量上限已更新。').waitFor();
    await button('长期记住').click();
    await page.getByText('下次扫码登录时生效。').waitFor();
    await button('扫码登录').click();
    await page.getByText('模拟账号', { exact: true }).waitFor();
    assert.equal(loginMode, 'long');
    await shot('music');
    await close();
    await button(/^网易云设置.*无损/).waitFor();
    await page.getByLabel('实验性功能').click();
    await button(/^转录接口配置/).click();
    await page.getByLabel('接口地址').fill(base + '/synthetic');
    await close();
    await button('工作台').click();
    await button('转录接口配置').click();
    assert.equal(await page.getByLabel('接口地址').inputValue(), base + '/synthetic');
    await close();
    await button('设置').click();
    await page.setViewportSize({ width: 360, height: 760 });
    await checkLayout();
    await shot('mobile');
    await page.evaluate(async () => {
      const { put } = await import('/js/store.js');
      for (const id of [11, 12]) {
        const track = 'netease-' + id;
        await put('study', track, { track, id, name: '練習 ' + id, duration: 12, state: 'learning', marked: id });
      }
    });
    await button(/^日语歌词标注/).click();
    await page.getByRole('link', { name: '在学', exact: true }).click();
    await page.locator('#lyric-batch[open]').waitFor();
    assert.equal(page.url(), base + '/music.html#learning');
    await page.locator('#batch-done').click();
    await page.locator('#account-profile').waitFor();
    await button('网易云设置').click();
    await limit.waitFor();
    assert.equal(await limit.inputValue(), '512');
    assert.equal(await button('无损').getAttribute('aria-pressed'), 'true');
    assert.equal(await button('长期记住').getAttribute('aria-pressed'), 'true');
    for (const [width, height] of [[320, 600], [390, 844], [840, 390]]) {
      await page.setViewportSize({ width, height });
      await checkLayout();
      if (width === 390) await shot('account');
    }
    await close();
    await page.setViewportSize({ width: 390, height: 844 });
    await button('AI 助学').click();
    await page.getByLabel('模型 ID').waitFor();
    await close();
    await button('批量标注').click();
    const selection = page.locator('#batch-songs input').first();
    await selection.uncheck();
    await page.locator('#batch-model-settings').click();
    await page.getByRole('dialog', { name: 'AI 助学' }).waitFor();
    await page.getByLabel('接口地址').fill(base + '/synthetic/v1');
    await page.getByLabel('模型 ID').fill('fixture');
    await page.getByLabel('API Key', { exact: true }).fill('synthetic');
    await button('保存并使用').click();
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('.ai-status').textContent(), '');
    await page.locator('.ai-provider-switch').waitFor();
    await button('返回').click();
    assert.deepEqual(errors, []);
    await page.locator('#lyric-batch[open]').waitFor();
    await page.locator('#batch-model').waitFor();
    assert.equal(await selection.isChecked(), false);
    assert.equal(page.url(), base + '/music.html#learning');
    await page.locator('#batch-done').click();
    offline = true;
    await page.locator('#account-profile').click();
    await button('退出本机登录').waitFor();
    offline = false;
    await button('重试').click();
    await button('退出登录').click();
    await page.locator('#account-profile').waitFor({ state: 'hidden' });
    await close();
    await page.locator('#account').waitFor();
    assert.equal(mode, null);
    assert.deepEqual(changes, [512]);
    assert.deepEqual(errors, []);
    console.log('PASS settings search, shared music, QR, cache, ASR, AI, selection and account state');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
