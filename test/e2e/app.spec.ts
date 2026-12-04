import { readFileSync } from 'node:fs';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { addUser, devState, fillLogin, openAdmin, publishZip } from './helpers.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

test.describe.configure({ mode: 'serial' });

let adminContext: BrowserContext;
let adminPage: Page;
let alicePage: Page;
let bobPage: Page;
let alicePassword: string;
let bobPassword: string;

const savedAuthorization = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem('nakamaba.authorization'));

test.beforeAll(async ({ browser }) => {
  const state = devState();
  adminPage = await openAdmin(browser, state.adminName, state.password);
  adminContext = adminPage.context();
});

test.afterAll(async () => {
  await Promise.all([
    adminContext?.close(),
    alicePage?.context().close(),
    bobPage?.context().close(),
  ]);
});

test('ログインしていなければフォームだけが出て、API は 401 を返す', async ({ browser }) => {
  const { adminOrigin } = devState();
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(adminOrigin);
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
  await expect(page.locator('#logout')).toBeHidden();

  // 本番の関数 URL と同じく、ブラウザのダイアログを出すヘッダーは付かない
  const response = await context.request.get(`${adminOrigin}/api/me`);
  expect(response.status()).toBe(401);
  expect(response.headers()['www-authenticate']).toBeUndefined();
  expect(response.headers()['x-amzn-remapped-www-authenticate']).toContain('Basic');
  await context.close();
});

test('パスワードが違えば入れず、正しければ入れて、再読み込みしてもログインしたままになる', async ({
  browser,
}) => {
  const { adminOrigin, adminName, password } = devState();
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(adminOrigin);

  await fillLogin(page, adminName, 'wrong-password');
  await expect(page.locator('#status')).toHaveText('ユーザー名かパスワードが違います。');
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#login-password')).toHaveValue('');
  expect(await savedAuthorization(page)).toBeNull();

  await fillLogin(page, adminName, password);
  await expect(page.locator('#who')).toHaveText(`${adminName}（Admin）`);
  await expect(page.locator('#login-panel')).toBeHidden();
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#status')).toBeHidden();

  await page.reload();
  await expect(page.locator('#who')).toHaveText(`${adminName}（Admin）`);
  await expect(page.locator('#login-panel')).toBeHidden();
  await context.close();
});

test('ログアウトすると認証情報と表示が消え、再読み込みしても入れない', async ({ browser }) => {
  const { adminName, password } = devState();
  const page = await openAdmin(browser, adminName, password);
  await page.locator('[data-user]').first().waitFor();

  await page.locator('#logout').click();
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
  await expect(page.locator('#who')).toBeEmpty();
  await expect(page.locator('[data-user]')).toHaveCount(0);
  expect(await savedAuthorization(page)).toBeNull();

  await page.reload();
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();

  // 同じ画面から、別のユーザーとして入り直せる
  await fillLogin(page, adminName, password);
  await expect(page.locator('#who')).not.toBeEmpty();
  await expect(page.locator('#users-panel')).toBeVisible();
  await page.context().close();
});

test('Admin はユーザーを追加でき、後からパスワードを確認できる', async ({ browser }) => {
  alicePassword = await addUser(adminPage, 'alice');
  bobPassword = await addUser(adminPage, 'bob');
  await expect(adminPage.locator('#status')).toContainText('追加しました');

  await adminPage.reload();
  const row = adminPage.locator('[data-user="alice"]');
  await expect(row).toBeVisible();
  await expect(row.locator('.password')).toHaveCount(0);
  await row.getByRole('button', { name: 'パスワードを表示' }).click();
  await expect(row.locator('.password')).toHaveText(alicePassword);

  alicePage = await openAdmin(browser, 'alice', alicePassword);
  bobPage = await openAdmin(browser, 'bob', bobPassword);
});

test('メンバーにはユーザーの管理が出ない', async () => {
  await expect(alicePage.locator('#who')).toHaveText('alice');
  await expect(alicePage.locator('#public-link')).toHaveAttribute('href', devState().publicOrigin);
  await expect(alicePage.locator('#users-panel')).toBeHidden();
  await expect(adminPage.locator('#users-panel')).toBeVisible();
  await expect(alicePage.locator('#usage')).toHaveText('使用量: 0 B / 1 GB');
});

test('管理画面から zip を公開でき、公開側で CSS と画像つきで開ける', async () => {
  await publishZip(alicePage, 'cats', [
    {
      name: 'index.html',
      data: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>猫の写真</title><link rel="stylesheet" href="style.css"></head><body><h1 id="h">猫</h1><a id="next" href="docs/">次へ</a></body></html>',
    },
    { name: 'style.css', data: 'h1 { color: rgb(255, 0, 0); }' },
    { name: 'thumbnail.png', data: PNG },
    { name: 'docs/index.md', data: '# 説明\n\n[戻る](../index.html)' },
  ]);
  await expect(alicePage.locator('#status')).toContainText('公開しました');
  await expect(alicePage.locator('[data-page="cats"]')).toContainText('猫の写真');
  await expect(alicePage.locator('#usage')).toHaveText(/^使用量: [1-9][\d.]* KB \/ 1 GB$/);

  const { publicOrigin } = devState();
  const visitor = await alicePage.context().browser()?.newContext();
  if (!visitor) throw new Error('context を作れません');
  const page = await visitor.newPage();

  // 認証なしで誰でも見られ、末尾の / が無くても相対パスの CSS が効く
  await page.goto(`${publicOrigin}/cats`);
  expect(new URL(page.url()).pathname).toBe('/cats/');
  await expect(page.locator('#h')).toHaveCSS('color', 'rgb(255, 0, 0)');

  // Markdown は公開時に HTML へ変換されている
  await page.locator('#next').click();
  await expect(page.locator('h1')).toHaveText('説明');
  await expect(page).toHaveTitle('説明');
  await visitor.close();
});

test('公開側のトップにカードの一覧が出る', async ({ browser }) => {
  const { publicOrigin } = devState();
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(publicOrigin);
  const card = page.locator('a.card[href="/cats/"]');
  await expect(card).toContainText('猫の写真');
  await expect(card).toContainText('alice');
  const image = card.locator('img.thumb');
  await expect(image).toHaveAttribute('src', '/cats/thumbnail.png');
  await expect
    .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
    .toBeGreaterThan(0);
  await card.click();
  await expect(page.locator('#h')).toHaveText('猫');
  await context.close();
});

test('管理画面からリダイレクトのページを公開でき、開くと移動先へ移り、戻るとその前のページに戻る', async ({
  browser,
}) => {
  const { publicOrigin } = devState();
  const target = `${publicOrigin}/cats/`;
  await alicePage.locator('#redirect-name').fill('to-cats');
  await alicePage.locator('#redirect-url').fill(target);
  await alicePage.locator('#redirect-title').fill('猫へ');
  await alicePage.locator('#redirect-button').click();
  await expect(alicePage.locator('#status')).toContainText('公開しました');
  await expect(alicePage.locator('[data-page="to-cats"]')).toContainText(`→ ${target}`);

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(publicOrigin);
  const card = page.locator(`a.card[href="${target}"]`);
  await expect(card).toContainText('猫へ');
  await expect(card).toHaveAttribute('target', '_blank');

  await page.goto(`${publicOrigin}/to-cats`);
  await expect(page.locator('#h')).toHaveText('猫');
  // 移動用のページは履歴に残らない
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe('/');
  await context.close();
});

test('sigw の個人トークンを登録・削除でき、登録しないと要約できず、内部のアドレスは要約しない', async () => {
  const { publicOrigin } = devState();
  const token = `sgu_${'e2e'.repeat(10)}ab`;
  await expect(alicePage.locator('#sigw-status')).toContainText('まだ登録していません');
  await expect(alicePage.locator('#sigw-delete')).toBeHidden();

  await alicePage.locator('#summary-name').fill('summary');
  await alicePage.locator('#summary-url').fill(`${publicOrigin}/cats/`);
  await alicePage.locator('#summary-button').click();
  await expect(alicePage.locator('#status')).toContainText('個人トークンを登録してください');

  await alicePage.locator('#sigw-token').fill(token);
  await alicePage.locator('#sigw-button').click();
  await expect(alicePage.locator('#sigw-status')).toContainText('登録済み（sgu_…2eab）');
  await expect(alicePage.locator('#sigw-token')).toHaveValue('');
  await expect(alicePage.locator('body')).not.toContainText(token);

  // 手元の公開側は 127.0.0.1 にあるので、Lambda の中から内部へ送らせない検査で断られる
  await alicePage.locator('#summary-name').fill('summary');
  await alicePage.locator('#summary-url').fill(`${publicOrigin}/cats/`);
  await alicePage.locator('#summary-button').click();
  await expect(alicePage.locator('#status')).toContainText('この URL のサーバーには接続できません');
  await expect(alicePage.locator('[data-page="summary"]')).toHaveCount(0);

  alicePage.once('dialog', (dialog) => dialog.accept());
  await alicePage.locator('#sigw-delete').click();
  await expect(alicePage.locator('#sigw-status')).toContainText('まだ登録していません');
});

test('公開中のページ名を変えると、新しい URL で開け、古い URL は 404 になる', async () => {
  await publishZip(alicePage, 'rename-me', [
    { name: 'index.html', data: '<title>名前を変える</title><h1 id="h">中身</h1>' },
  ]);
  await expect(alicePage.locator('[data-page="rename-me"]')).toBeVisible();
  alicePage.once('dialog', (dialog) => dialog.accept('renamed'));
  await alicePage.getByRole('button', { name: 'rename-me の名前を変更' }).click();
  await expect(alicePage.locator('#status')).toContainText(
    '「rename-me」を「renamed」に変更しました',
  );
  await expect(alicePage.locator('[data-page="renamed"]')).toContainText('名前を変える');
  await expect(alicePage.locator('[data-page="rename-me"]')).toHaveCount(0);

  const { publicOrigin } = devState();
  expect((await alicePage.request.get(`${publicOrigin}/rename-me/`)).status()).toBe(404);
  const renamed = await alicePage.request.get(`${publicOrigin}/renamed/`);
  expect(await renamed.text()).toContain('中身');
  const top = await alicePage.request.get(`${publicOrigin}/`);
  expect(await top.text()).toContain('href="/renamed/"');
});

test('公開中のページのタイトルを変えると、一覧と公開側のトップとページの中の題が変わる', async () => {
  const { publicOrigin } = devState();
  await alicePage.locator('#redirect-name').fill('retitle-me');
  await alicePage.locator('#redirect-url').fill('https://example.com/');
  await alicePage.locator('#redirect-title').fill('前の題');
  await alicePage.locator('#redirect-button').click();
  await expect(alicePage.locator('[data-page="retitle-me"]')).toContainText('前の題');

  alicePage.once('dialog', (dialog) => {
    expect(dialog.defaultValue()).toBe('前の題');
    return dialog.accept('新しい題');
  });
  await alicePage.getByRole('button', { name: 'retitle-me のタイトルを変更' }).click();
  await expect(alicePage.locator('#status')).toContainText(
    '「retitle-me」のタイトルを「新しい題」に変更しました。',
  );
  await expect(alicePage.locator('[data-page="retitle-me"]')).toContainText('新しい題');

  const page = await alicePage.request.get(`${publicOrigin}/retitle-me/`);
  expect(await page.text()).toContain('<title>新しい題</title>');
  const top = await alicePage.request.get(`${publicOrigin}/`);
  expect(await top.text()).toContain('新しい題');
  expect(await top.text()).not.toContain('前の題');
});

test('公開側と管理画面でアイコンを取得できる', async ({ browser }) => {
  const { adminOrigin, publicOrigin } = devState();
  const context = await browser.newContext();

  const ico = await context.request.get(`${publicOrigin}/favicon.ico`);
  expect(ico.status()).toBe(200);
  expect(ico.headers()['content-type']).toBe('image/x-icon');
  expect((await ico.body()).equals(readFileSync('src/app/admin-assets/favicon.ico'))).toBe(true);
  const touch = await context.request.get(`${publicOrigin}/apple-touch-icon.png`);
  expect(touch.headers()['content-type']).toBe('image/png');
  expect(
    (await touch.body()).equals(readFileSync('src/app/admin-assets/apple-touch-icon.png')),
  ).toBe(true);

  const loadedWidth = (page: Page) =>
    page.evaluate(
      (href) =>
        new Promise<number>((resolve) => {
          const image = new Image();
          image.onload = () => resolve(image.naturalWidth);
          image.onerror = () => resolve(0);
          image.src = href;
        }),
      '/favicon.svg',
    );

  const publicPage = await context.newPage();
  await publicPage.goto(publicOrigin);
  expect(await loadedWidth(publicPage)).toBeGreaterThan(0);

  // 管理画面の CSP に止められない
  const adminScreen = await context.newPage();
  await adminScreen.goto(adminOrigin);
  await expect(adminScreen.locator('link[rel="icon"]')).toHaveAttribute('href', '/favicon.svg');
  expect(await loadedWidth(adminScreen)).toBeGreaterThan(0);
  await context.close();
});

test('無いページは 404 を返し、一覧へ戻れる', async ({ browser }) => {
  const { publicOrigin } = devState();
  const context = await browser.newContext();
  const page = await context.newPage();
  const response = await page.goto(`${publicOrigin}/does-not-exist/`);
  expect(response?.status()).toBe(404);
  await expect(page.locator('h1')).toContainText('見つかりません');
  await page.getByRole('link', { name: '一覧へ戻る' }).click();
  await expect(page.locator('a.card[href="/cats/"]')).toBeVisible();
  await context.close();
});

test('公開側と管理画面でライトとダークを切り替えられ、再読み込みしても戻らない', async ({
  browser,
}) => {
  const { adminOrigin, publicOrigin } = devState();
  const context = await browser.newContext({ colorScheme: 'light' });
  const background = (page: Page) =>
    page.locator('body').evaluate((node) => getComputedStyle(node).backgroundColor);

  // 管理画面は CSP でインラインのスクリプトを禁じているので、そこでも動くことを確かめる
  for (const origin of [publicOrigin, adminOrigin]) {
    const page = await context.newPage();
    await page.goto(origin);
    expect(await background(page)).toBe('rgb(255, 255, 255)');
    await page.getByRole('button', { name: 'ライトとダークを切り替える' }).click();
    await expect.poll(() => background(page)).toBe('rgb(18, 18, 18)');
    await page.reload();
    expect(await background(page)).toBe('rgb(18, 18, 18)');
  }
  await context.close();
});

test('公開側のトップを作成日と更新日で並べ替えられ、選んだ並びは再読み込みしても残る', async ({
  browser,
}) => {
  // sort-a を後から更新し、作成日と更新日で順番が入れ替わるようにする
  for (const name of ['sort-a', 'sort-b', 'sort-a']) {
    await publishZip(alicePage, name, [{ name: 'index.html', data: `<title>${name}</title>` }]);
    await expect(alicePage.locator('#status')).toContainText(`/${name}/`);
  }

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(devState().publicOrigin);
  const button = page.getByRole('button', { name: '並び順' });
  const menu = page.getByRole('menu', { name: '並び順' });
  const current = page.locator('#sort-label');
  const choose = async (label: string) => {
    await button.click();
    await menu.getByRole('menuitemradio', { name: label }).click();
    await expect(menu).toBeHidden();
    await expect(current).toHaveText(label);
  };
  const order = () =>
    page
      .locator('a.card')
      .evaluateAll((cards) =>
        cards.map((card) => card.getAttribute('href')).filter((href) => href?.startsWith('/sort-')),
      );

  await expect(current).toHaveText('更新日が新しい順');
  await expect.poll(order).toEqual(['/sort-a/', '/sort-b/']);
  await choose('作成日が新しい順');
  await expect.poll(order).toEqual(['/sort-b/', '/sort-a/']);
  await expect(page.locator('a.card[href="/sort-a/"] .created')).toBeVisible();
  await expect(page.locator('a.card[href="/sort-a/"] .updated')).toBeHidden();
  await choose('作成日が古い順');
  await expect.poll(order).toEqual(['/sort-a/', '/sort-b/']);

  await page.reload();
  await expect(current).toHaveText('作成日が古い順');
  await expect.poll(order).toEqual(['/sort-a/', '/sort-b/']);

  // キーボードでも選べ、Escape で閉じる
  await button.focus();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitemradio', { name: '作成日が古い順' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(current).toHaveText('更新日が新しい順');
  await expect.poll(order).toEqual(['/sort-a/', '/sort-b/']);
  await context.close();
});

test('他の人のページ名では公開できず、削除ボタンも出ない', async () => {
  await bobPage.reload();
  await publishZip(bobPage, 'cats', [{ name: 'index.html', data: '乗っ取り' }]);
  await expect(bobPage.locator('#status')).toContainText('他の人が公開しています');
  await expect(bobPage.locator('#status')).toHaveClass(/error/);
  await expect(bobPage.locator('[data-page="cats"]').getByRole('button')).toHaveCount(0);
  const { publicOrigin } = devState();
  const response = await bobPage.request.get(`${publicOrigin}/cats/`);
  expect(await response.text()).not.toContain('乗っ取り');
});

test('zip の直下に index が無ければ、理由を表示する', async () => {
  await publishZip(alicePage, 'no-index', [{ name: 'site/index.html', data: 'x' }]);
  await expect(alicePage.locator('#status')).toContainText('zip の直下に index.html か index.md');
});

test('タイトルに HTML を入れても、管理画面と一覧で実行されない', async ({ browser }) => {
  const attack = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>';
  await publishZip(alicePage, 'xss', [
    { name: 'index.md', data: `# ${attack.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}` },
  ]);
  await expect(alicePage.locator('#status')).toContainText('公開しました');

  await adminPage.reload();
  const row = adminPage.locator('[data-page="xss"]');
  await expect(row).toContainText('<img src=x');
  expect(await row.locator('img').count()).toBe(0);
  expect(
    await adminPage.evaluate(() => (window as unknown as { __xss?: number }).__xss),
  ).toBeUndefined();

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(devState().publicOrigin);
  const card = page.locator('a.card[href="/xss/"]');
  await expect(card).toContainText('<img src=x');
  expect(await card.locator('.title img').count()).toBe(0);
  expect(
    await page.evaluate(() => (window as unknown as { __xss?: number }).__xss),
  ).toBeUndefined();
  await context.close();
});

test('公開ページの JS から、管理 API を操作できない', async () => {
  const { adminOrigin, publicOrigin } = devState();

  // 友人の公開ページを、ログイン済みの Admin が同じブラウザの別のタブで開いた状況を作る
  await publishZip(alicePage, 'attacker', [
    { name: 'index.html', data: '<!doctype html><title>罠</title><h1>罠</h1>' },
  ]);
  await expect(alicePage.locator('#status')).toContainText('公開しました');

  const victim = await adminContext.newPage();

  // ログイン中でも、ブラウザは認証情報を自動で付けない
  const direct = await victim.goto(`${adminOrigin}/api/me`);
  expect(direct?.status()).toBe(401);

  await victim.goto(`${publicOrigin}/attacker/`);
  expect(await savedAuthorization(victim)).toBeNull();

  const results = await victim.evaluate(async (admin) => {
    const attempt = async (path: string, init: RequestInit) => {
      try {
        const response = await fetch(`${admin}${path}`, { credentials: 'include', ...init });
        return { status: response.status, type: response.type };
      } catch (error) {
        return { blocked: (error as Error).name };
      }
    };
    return {
      createUser: await attempt('/api/users/mallory', { method: 'PUT' }),
      deleteUser: await attempt('/api/users/bob', { method: 'DELETE' }),
      deletePage: await attempt('/api/pages/cats', { method: 'DELETE' }),
      readPassword: await attempt('/api/users/alice/password', { method: 'GET' }),
      noCorsPost: await attempt('/api/users/mallory', { method: 'POST', mode: 'no-cors' }),
      noCorsPut: await attempt('/api/users/mallory', { method: 'PUT', mode: 'no-cors' }),
    };
  }, adminOrigin);

  // PUT と DELETE はブラウザが事前確認で止め、読み取りは CORS で止まる
  expect(results.createUser).toEqual({ blocked: 'TypeError' });
  expect(results.deleteUser).toEqual({ blocked: 'TypeError' });
  expect(results.deletePage).toEqual({ blocked: 'TypeError' });
  expect(results.readPassword).toEqual({ blocked: 'TypeError' });
  // no-cors の PUT はブラウザが送らない。POST は届くがサーバーが 405 で拒否し、
  // 応答も Cross-Origin-Resource-Policy で読めない
  expect(results.noCorsPut).toEqual({ blocked: 'TypeError' });
  expect(results.noCorsPost).toEqual({ blocked: 'TypeError' });

  // フォームの POST でも操作できない
  await victim.goto(`${publicOrigin}/attacker/`);
  const [formResponse] = await Promise.all([
    victim.waitForResponse((response) => response.url().startsWith(adminOrigin)),
    victim.evaluate((admin) => {
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = `${admin}/api/users/mallory`;
      document.body.append(form);
      form.submit();
    }, adminOrigin),
  ]);
  expect(formResponse.status()).toBe(405);
  // 遷移の途中で閉じると page.close() が返らないことがあるので、遷移の完了を待つ
  await victim.waitForURL(`${adminOrigin}/api/users/mallory`);
  await victim.close();

  // 実際に何も変わっていないことを、Admin の画面で確かめる
  await adminPage.reload();
  await expect(adminPage.locator('[data-user="alice"]')).toBeVisible();
  await expect(adminPage.locator('[data-user="bob"]')).toBeVisible();
  await expect(adminPage.locator('[data-user="mallory"]')).toHaveCount(0);
  await expect(adminPage.locator('[data-page="cats"]')).toBeVisible();
});

test('管理画面は iframe に埋め込めない', async () => {
  const { adminOrigin, publicOrigin } = devState();
  const page = await adminContext.newPage();
  await page.goto(`${publicOrigin}/attacker/`);
  await page.evaluate((admin) => {
    const frame = document.createElement('iframe');
    frame.src = admin;
    frame.id = 'target';
    document.body.append(frame);
  }, adminOrigin);
  await page.waitForTimeout(500);
  const frame = page.frames().find((item) => item.url().startsWith(adminOrigin));
  const content = await frame
    ?.locator('#publish-form')
    .count()
    .catch(() => 0);
  expect(content ?? 0).toBe(0);
  await page.close();
});

test('メンバーはエージェント用のトークンを発行でき、トークンでは削除できず、取り消すと使えない', async () => {
  const { adminOrigin } = devState();
  await alicePage
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: adminOrigin });
  await alicePage.reload();
  await alicePage.locator('#token-label').fill('Bobert');
  await alicePage.getByRole('button', { name: '発行する' }).click();

  const issued = alicePage.locator('#token-issued');
  await expect(issued).toBeVisible();
  const values = issued.locator('.issued-value');
  await expect(values.nth(0)).toHaveText('NAKAMABA_TOKEN');
  const token = (await values.nth(1).textContent()) ?? '';
  expect(token).toMatch(/^nkmb_[A-Za-z0-9_-]{43}$/);
  await expect(values.nth(2)).toHaveText(adminOrigin);
  await issued.getByRole('button', { name: '値をコピー' }).click();
  await expect(issued.getByRole('button', { name: '値をコピー' })).toHaveText('コピーしました');
  expect(await alicePage.evaluate(() => navigator.clipboard.readText())).toBe(token);

  const row = alicePage.locator('#tokens .row').filter({ hasText: 'Bobert' });
  await expect(row).toContainText('まだ使っていません');

  const bearer = { Authorization: `Bearer ${token}` };
  const me = await alicePage.request.get(`${adminOrigin}/api/me`, { headers: bearer });
  expect(me.status()).toBe(200);
  const deleted = await alicePage.request.delete(`${adminOrigin}/api/pages/cats`, {
    headers: bearer,
  });
  expect(deleted.status()).toBe(403);

  // 再読み込みすると、本物の値は二度と出ず、使った日が出る
  await alicePage.reload();
  await expect(alicePage.locator('#token-issued')).toBeHidden();
  await expect(row).toContainText('最後に使った日');
  await adminPage.reload();
  await expect(adminPage.locator('#tokens .row').filter({ hasText: 'Bobert' })).toContainText(
    'alice',
  );

  alicePage.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'Bobert を取り消す' }).click();
  await expect(alicePage.locator('#status')).toHaveText('トークン「Bobert」を取り消しました。');
  await expect(row).toHaveCount(0);
  const revoked = await alicePage.request.get(`${adminOrigin}/api/me`, { headers: bearer });
  expect(revoked.status()).toBe(401);
});

test('ログアウトすると、発行したトークンの表示も消える', async () => {
  await alicePage.locator('#token-label').fill('消える');
  await alicePage.getByRole('button', { name: '発行する' }).click();
  await expect(alicePage.locator('#token-issued')).toBeVisible();
  await alicePage.getByRole('button', { name: 'ログアウト' }).click();
  await expect(alicePage.locator('#token-issued')).toBeHidden();
  await expect(alicePage.locator('#token-issued .issued-value')).toHaveCount(0);
  await fillLogin(alicePage, 'alice', alicePassword);
  await expect(alicePage.locator('#who')).toHaveText('alice');
});

test('再発行すると古いパスワードでは入れない', async ({ browser }) => {
  const row = adminPage.locator('[data-user="bob"]');
  adminPage.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: '再発行' }).click();
  await expect(adminPage.locator('#status')).toContainText('再発行しました');
  const next = (await row.locator('.password').textContent()) ?? '';
  expect(next).not.toBe(bobPassword);

  const { adminOrigin } = devState();
  const old = await browser.newContext();
  const auth = (password: string) => `Basic ${Buffer.from(`bob:${password}`).toString('base64')}`;
  const denied = await old.request.get(`${adminOrigin}/api/me`, {
    headers: { Authorization: auth(bobPassword) },
  });
  expect(denied.status()).toBe(401);
  const allowed = await old.request.get(`${adminOrigin}/api/me`, {
    headers: { Authorization: auth(next) },
  });
  expect(allowed.status()).toBe(200);
  await old.close();

  // 古いパスワードで開いたままの画面は、再読み込みでログインに戻る
  await bobPage.reload();
  await expect(bobPage.locator('#login-panel')).toBeVisible();
  await expect(bobPage.locator('#status')).toHaveText('もう一度ログインしてください。');
  await expect(bobPage.locator('#app')).toBeHidden();
  expect(await savedAuthorization(bobPage)).toBeNull();
});

test('本人が削除すると、公開側からも消える', async () => {
  const row = alicePage.locator('[data-page="xss"]');
  await alicePage.reload();
  alicePage.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'xss を削除' }).click();
  await expect(row).toHaveCount(0);
  const { publicOrigin } = devState();
  const response = await alicePage.request.get(`${publicOrigin}/xss/`);
  expect(response.status()).toBe(404);
});

test('Admin は他の人のページを削除でき、ダイアログを断れば消えない', async () => {
  await adminPage.reload();
  const row = adminPage.locator('[data-page="attacker"]');
  adminPage.once('dialog', (dialog) => dialog.dismiss());
  await row.getByRole('button', { name: 'attacker を削除' }).click();
  await expect(row).toBeVisible();
  adminPage.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'attacker を削除' }).click();
  await expect(row).toHaveCount(0);
});

test('Admin はユーザーを削除でき、自分は削除できない', async () => {
  await expect(
    adminPage.locator('[data-user="admin"]').getByRole('button', { name: 'admin を削除' }),
  ).toHaveCount(0);
  adminPage.once('dialog', (dialog) => dialog.accept());
  await adminPage.locator('[data-user="bob"]').getByRole('button', { name: 'bob を削除' }).click();
  await expect(adminPage.locator('[data-user="bob"]')).toHaveCount(0);
});
