import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../../src/app/deps.ts';
import { HttpError } from '../../src/app/http.ts';
import {
  createUpload,
  deletePage,
  publishPage,
  publishRedirect,
  publishSummary,
  renamePage,
  retitlePage,
  writeStaticPages,
} from '../../src/app/publish.ts';
import { createFakeWorld, type FakeWorld, TEST_UPLOAD_ID } from '../support/fakes.ts';
import { buildZip, type ZipEntryInput } from '../support/zip-builder.ts';

const SITE: ZipEntryInput[] = [
  { name: 'index.html', data: '<title>僕のページ</title>' },
  { name: 'style.css', data: 'body{}' },
];

let world: FakeWorld;
let alice: User;
let bob: User;
let admin: User;

function uploadAs(user: User, name: string, entries: ZipEntryInput[] = SITE) {
  world.uploads.set(`uploads/${user.name}/${name}/${TEST_UPLOAD_ID}.zip`, buildZip(entries));
}

async function publishAs(user: User, name: string, entries?: ZipEntryInput[]) {
  uploadAs(user, name, entries);
  return publishPage(world.deps, user, name, TEST_UPLOAD_ID);
}

async function errorOf(promise: Promise<unknown>): Promise<HttpError> {
  const error = await promise.then(
    () => {
      throw new Error('失敗するはずの処理が成功しました');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HttpError);
  return error as HttpError;
}

function expectSiteFiles() {
  expect(world.siteFiles.get('404.html')?.contentType).toContain('text/html');
  // バイナリは全体を比べる（文字列として読むと壊れるが、先頭だけでは気付けない）
  for (const [key, contentType] of [
    ['favicon.svg', 'image/svg+xml'],
    ['favicon.ico', 'image/x-icon'],
    ['apple-touch-icon.png', 'image/png'],
  ] as const) {
    const file = world.siteFiles.get(key);
    const source = readFileSync(new URL(`../../src/app/admin-assets/${key}`, import.meta.url));
    expect(file?.contentType).toBe(contentType);
    expect(file?.body.equals(source)).toBe(true);
  }
}

beforeEach(() => {
  world = createFakeWorld();
  alice = world.addUser('alice');
  bob = world.addUser('bob');
  admin = world.addUser('root', 'admin');
});

describe('公開側の共通ファイル', () => {
  it('公開すると 404 とアイコンを置き直す', async () => {
    await publishAs(alice, 'my-page');
    expectSiteFiles();
  });

  it('削除しても 404 とアイコンを置き直す', async () => {
    await publishAs(alice, 'my-page');
    world.siteFiles.clear();
    await deletePage(world.deps, alice, 'my-page');
    expectSiteFiles();
  });
});

describe('1 人あたりの上限', () => {
  const ofSize = (bytes: number): ZipEntryInput[] => [
    { name: 'index.html', data: 'x'.repeat(bytes) },
  ];

  beforeEach(() => {
    world.deps.limits = { ...world.deps.limits, maxBytesPerUser: 100 };
  });

  it('既定の上限は 1 GB', () => {
    expect(createFakeWorld().deps.limits.maxBytesPerUser).toBe(1024 ** 3);
  });

  it('上限ちょうどまでは公開できる', async () => {
    await publishAs(alice, 'a', ofSize(60));
    await expect(publishAs(alice, 'b', ofSize(40))).resolves.toMatchObject({ isNew: true });
  });

  it('1 バイトでも超えると 413 で止め、何も変えず、送られた zip を消す', async () => {
    await publishAs(alice, 'a', ofSize(60));
    world.notices.length = 0;
    const error = await errorOf(publishAs(alice, 'b', ofSize(41)));
    expect(error.status).toBe(413);
    expect(error.code).toBe('quota_exceeded');
    expect(error.message).toContain('60 B');
    expect(error.message).toContain('41 B');
    expect(world.pages.has('b')).toBe(false);
    expect(world.siteFiles.has('b/index.html')).toBe(false);
    expect(world.uploads.has(`uploads/alice/b/${TEST_UPLOAD_ID}.zip`)).toBe(false);
    expect(world.notices).toEqual([]);
  });

  it('上書きでは古いサイズを数えない', async () => {
    await publishAs(alice, 'a', ofSize(60));
    await expect(publishAs(alice, 'a', ofSize(100))).resolves.toMatchObject({ isNew: false });
  });

  it('上書きで超えるときは、今のページを残す', async () => {
    await publishAs(alice, 'a', ofSize(30));
    await publishAs(alice, 'b', ofSize(60));
    const error = await errorOf(publishAs(alice, 'b', ofSize(71)));
    expect(error.code).toBe('quota_exceeded');
    expect(world.siteFiles.get('b/index.html')?.body.length).toBe(60);
    await expect(publishAs(alice, 'b', ofSize(70))).resolves.toMatchObject({ isNew: false });
  });

  it('他の人のページは数えない', async () => {
    await publishAs(alice, 'a', ofSize(90));
    await expect(publishAs(bob, 'b', ofSize(90))).resolves.toMatchObject({ isNew: true });
  });

  it('Admin も同じ上限で止まる', async () => {
    await publishAs(admin, 'a', ofSize(90));
    const error = await errorOf(publishAs(admin, 'b', ofSize(11)));
    expect(error.code).toBe('quota_exceeded');
  });

  it('Admin が他の人のページを上書きすると、持ち主の分として数える', async () => {
    await publishAs(admin, 'own', ofSize(90));
    await publishAs(alice, 'a', ofSize(60));
    await publishAs(alice, 'b', ofSize(30));
    // Admin 自身の使用量に関わらず、alice の分で判定する
    await expect(publishAs(admin, 'b', ofSize(40))).resolves.toMatchObject({ isNew: false });
    const error = await errorOf(publishAs(admin, 'b', ofSize(41)));
    expect(error.code).toBe('quota_exceeded');
    expect(error.message).toContain('60 B');
  });

  it('ページを削除すると空く', async () => {
    await publishAs(alice, 'a', ofSize(90));
    expect((await errorOf(publishAs(alice, 'b', ofSize(20)))).status).toBe(413);
    await deletePage(world.deps, alice, 'a');
    await expect(publishAs(alice, 'b', ofSize(20))).resolves.toMatchObject({ isNew: true });
  });

  it('Markdown は変換後のサイズで数える', async () => {
    const error = await errorOf(publishAs(alice, 'a', [{ name: 'index.md', data: '# a' }]));
    expect(error.code).toBe('quota_exceeded');
  });
});

describe('createUpload', () => {
  it('発行する人とページ名を含むキーで、サイズの上限つきの URL を返す', async () => {
    const result = await createUpload(world.deps, alice, 'my-page');
    expect(result.uploadId).toBe(TEST_UPLOAD_ID);
    expect(result.upload.fields).toMatchObject({
      key: `uploads/alice/my-page/${TEST_UPLOAD_ID}.zip`,
      maxBytes: String(world.deps.limits.maxZipBytes),
    });
  });

  it('不正なページ名を拒否する', async () => {
    expect((await errorOf(createUpload(world.deps, alice, '../x'))).status).toBe(400);
  });

  it('他の人のページ名では発行しない', async () => {
    await publishAs(alice, 'my-page');
    expect((await errorOf(createUpload(world.deps, bob, 'my-page'))).code).toBe('name_taken');
  });

  it.each([
    ['本人', () => alice],
    ['Admin', () => admin],
  ])('%s なら既存のページ名でも発行する', async (_label, user) => {
    await publishAs(alice, 'my-page');
    await expect(createUpload(world.deps, user(), 'my-page')).resolves.toBeDefined();
  });
});

describe('publishPage の新規公開', () => {
  it('ファイルを S3 に置き、ページ情報を記録する', async () => {
    const result = await publishAs(alice, 'my-page');
    expect(result.isNew).toBe(true);
    expect(result.url).toBe('https://public.example.invalid/my-page/');
    expect(world.siteFiles.get('my-page/index.html')?.contentType).toContain('text/html');
    expect(world.siteFiles.get('my-page/style.css')?.body.toString()).toBe('body{}');
    expect(world.pages.get('my-page')).toMatchObject({
      owner: 'alice',
      title: '僕のページ',
      hasThumbnail: false,
    });
  });

  it('トップの一覧を作り直す', async () => {
    await publishAs(alice, 'my-page');
    expect(world.siteFiles.get('index.html')?.body.toString()).toContain('僕のページ');
  });

  it('ページとトップのキャッシュを消す', async () => {
    await publishAs(alice, 'my-page');
    expect(world.invalidations).toEqual([['/my-page/*', '/index.html', '/']]);
  });

  it('送られた zip を消す', async () => {
    await publishAs(alice, 'my-page');
    expect(world.uploads.size).toBe(0);
  });

  it('Discord へ 1 回通知する', async () => {
    await publishAs(alice, 'my-page');
    expect(world.notices).toEqual([
      { title: '僕のページ', owner: 'alice', url: 'https://public.example.invalid/my-page/' },
    ]);
  });

  it('thumbnail.png を記録する', async () => {
    await publishAs(alice, 'my-page', [...SITE, { name: 'thumbnail.png', data: 'png' }]);
    expect(world.pages.get('my-page')?.hasThumbnail).toBe(true);
    expect(world.siteFiles.get('my-page/thumbnail.png')?.contentType).toBe('image/png');
  });

  it('index.html を最後に置く', async () => {
    await publishAs(alice, 'my-page', [
      { name: 'index.html', data: 'x' },
      { name: 'a.css', data: 'x' },
      { name: 'b.js', data: 'x' },
    ]);
    const pageKeys = world.putOrder.filter((key) => key.startsWith('my-page/'));
    expect(pageKeys.at(-1)).toBe('my-page/index.html');
  });
});

describe('publishRedirect', () => {
  const TARGET = 'https://example.com/';
  const redirectAs = (user: User, name: string, url = TARGET, title = 'ブログ') =>
    publishRedirect(world.deps, user, name, url, title);

  it('移動用の index.html を置き、移動先を記録して、Discord へ通知する', async () => {
    const result = await redirectAs(alice, 'jump');
    expect(result).toMatchObject({ isNew: true, url: 'https://public.example.invalid/jump/' });
    const index = world.siteFiles.get('jump/index.html');
    expect(index?.contentType).toContain('text/html');
    expect(index?.body.toString()).toContain('url=https://example.com/');
    expect(world.pages.get('jump')).toMatchObject({
      owner: 'alice',
      title: 'ブログ',
      redirectUrl: TARGET,
    });
    expect(world.siteFiles.get('index.html')?.body.toString()).toContain(
      'href="https://example.com/"',
    );
    expect(world.invalidations).toEqual([['/jump/*', '/index.html', '/']]);
    expect(world.notices).toEqual([
      { title: 'ブログ', owner: 'alice', url: 'https://public.example.invalid/jump/' },
    ]);
  });

  it('zip のページを置き換えると、ほかのファイルとサムネイルの記録を消す', async () => {
    await publishAs(alice, 'my-page', [...SITE, { name: 'thumbnail.png', data: 'png' }]);
    await redirectAs(alice, 'my-page');
    expect([...world.siteFiles.keys()].filter((key) => key.startsWith('my-page/'))).toEqual([
      'my-page/index.html',
    ]);
    expect(world.pages.get('my-page')).toMatchObject({ hasThumbnail: false, redirectUrl: TARGET });
  });

  it('zip で上書きすると、移動先の記録を消す', async () => {
    await redirectAs(alice, 'jump');
    await publishAs(alice, 'jump');
    expect(world.pages.get('jump')).not.toHaveProperty('redirectUrl');
    expect(world.siteFiles.get('jump/index.html')?.body.toString()).toBe(
      '<title>僕のページ</title>',
    );
  });

  it('他の人のページ名では公開できず、中身も変わらない', async () => {
    await publishAs(alice, 'my-page');
    expect((await errorOf(redirectAs(bob, 'my-page'))).status).toBe(409);
    expect(world.pages.get('my-page')).not.toHaveProperty('redirectUrl');
    expect(world.siteFiles.has('my-page/style.css')).toBe(true);
  });

  it('Admin は置き換えられ、公開した人は変わらない', async () => {
    await publishAs(alice, 'my-page');
    await redirectAs(admin, 'my-page');
    expect(world.pages.get('my-page')).toMatchObject({ owner: 'alice', redirectUrl: TARGET });
  });

  it('不正なページ名を拒否する', async () => {
    expect((await errorOf(redirectAs(alice, '../x'))).code).toBe('invalid_name');
  });
});

describe('publishSummary', () => {
  const SOURCE = 'https://example.com/post';
  const TOKEN = `sgu_${'a'.repeat(32)}`;
  const BODY = `<html><head><title>元の記事</title></head><body><article><p>${'本文です。'.repeat(40)}</p></article></body></html>`;
  const summarizeAs = (user: User, name: string) => publishSummary(world.deps, user, name, SOURCE);

  beforeEach(() => {
    world.sigwTokens.set('alice', TOKEN);
    world.sigwTokens.set('root', `sgu_${'r'.repeat(32)}`);
    world.sourcePages.set(SOURCE, {
      url: SOURCE,
      contentType: 'text/html; charset=utf-8',
      body: Buffer.from(BODY),
    });
  });

  it('頼んだ人の個人トークンで記事を書かせ、元のページへのリンクを付けて公開し、通知する', async () => {
    const result = await summarizeAs(alice, 'news');
    expect(result).toMatchObject({
      isNew: true,
      truncated: false,
      url: 'https://public.example.invalid/news/',
    });
    expect(world.articleRequests).toHaveLength(1);
    expect(world.articleRequests[0]?.personalToken).toBe(TOKEN);
    expect(world.articleRequests[0]?.source).toMatchObject({ url: SOURCE, title: '元の記事' });

    const html = world.siteFiles.get('news/index.html')?.body.toString() ?? '';
    expect(html).toContain('<title>要約した記事</title>');
    expect(html).toContain(`<a href="${SOURCE}">${SOURCE}</a>`);
    expect(html).toContain('2026年11月1日に取得したページを、AI（Claude）で要約しました。');
    expect(world.pages.get('news')).toMatchObject({ owner: 'alice', title: '要約した記事' });
    expect(world.notices).toEqual([
      { title: '要約した記事', owner: 'alice', url: 'https://public.example.invalid/news/' },
    ]);
  });

  it('タイトルを指定すると、記事の題とカードをそれにし、元の URL を記録する', async () => {
    await publishSummary(world.deps, alice, 'news', SOURCE, '自分で付けた題');
    const html = world.siteFiles.get('news/index.html')?.body.toString() ?? '';
    expect(html).toContain('<title>自分で付けた題</title>');
    expect(html).toContain('<h1>自分で付けた題</h1>');
    expect(html).not.toContain('要約した記事');
    expect(world.pages.get('news')).toMatchObject({ title: '自分で付けた題', sourceUrl: SOURCE });
    expect(world.notices[0]?.title).toBe('自分で付けた題');
  });

  it('zip で上書きすると、元の URL の記録を消す', async () => {
    await summarizeAs(alice, 'news');
    await publishAs(alice, 'news');
    expect(world.pages.get('news')).not.toHaveProperty('sourceUrl');
  });

  it('記事に見出しが無ければ、元のページのタイトルをカードに使う', async () => {
    world.article.markdown = '見出しの無い要約です。';
    await summarizeAs(alice, 'news');
    expect(world.pages.get('news')?.title).toBe('元の記事');
  });

  it('個人トークンを登録していなければ、ページを取得せずに 400 にする', async () => {
    const error = await errorOf(summarizeAs(bob, 'news'));
    expect(error).toMatchObject({ status: 400, code: 'sigw_token_missing' });
    expect(world.fetchedUrls).toEqual([]);
    expect(world.pages.has('news')).toBe(false);
  });

  it('他の人のページ名では、ページを取得せず、要約もしない', async () => {
    world.sigwTokens.set('bob', `sgu_${'b'.repeat(32)}`);
    await publishAs(alice, 'my-page');
    expect((await errorOf(summarizeAs(bob, 'my-page'))).status).toBe(409);
    expect(world.fetchedUrls).toEqual([]);
    expect(world.articleRequests).toEqual([]);
  });

  it('Admin が他の人のページを置き換えると、Admin の個人トークンを使い、公開した人は変わらない', async () => {
    await publishAs(alice, 'my-page');
    await summarizeAs(admin, 'my-page');
    expect(world.articleRequests[0]?.personalToken).toBe(`sgu_${'r'.repeat(32)}`);
    expect(world.pages.get('my-page')).toMatchObject({ owner: 'alice', title: '要約した記事' });
    expect(world.siteFiles.has('my-page/style.css')).toBe(false);
  });

  it('リダイレクトのページを置き換えると、移動先の記録を消す', async () => {
    await publishRedirect(world.deps, alice, 'news', 'https://example.org/', 'ブログ');
    await summarizeAs(alice, 'news');
    expect(world.pages.get('news')).not.toHaveProperty('redirectUrl');
  });

  it('記事を書けなければ、ページ情報を作らない', async () => {
    world.deps.articleWriter.write = async () => {
      throw new HttpError(502, 'sigw_error', 'sigw から HTTP 500 が返りました');
    };
    expect((await errorOf(summarizeAs(alice, 'news'))).code).toBe('sigw_error');
    expect(world.pages.has('news')).toBe(false);
    expect(world.notices).toEqual([]);
  });
});

describe('retitlePage', () => {
  const SOURCE = 'https://example.com/post';
  const retitleAs = (user: User, name: string, title: string) =>
    retitlePage(world.deps, user, name, title);

  async function summarize(name: string) {
    world.sigwTokens.set('alice', `sgu_${'a'.repeat(32)}`);
    world.sourcePages.set(SOURCE, {
      url: SOURCE,
      contentType: 'text/html; charset=utf-8',
      body: Buffer.from(`<title>元の記事</title><p>${'本文です。'.repeat(40)}</p>`),
    });
    world.article.markdown = '# AI の題\n\n## 要点\n\n- ひとつめ\n\n## 詳細\n\n本文\n';
    await publishSummary(world.deps, alice, name, SOURCE);
    world.notices.length = 0;
    world.invalidations.length = 0;
  }

  it('要約した記事は、カードとページの中の題を書き換え、目次と本文は残す', async () => {
    await summarize('news');
    const before = world.pages.get('news');
    const result = await retitleAs(alice, 'news', '新しい <題>');
    expect(result).toMatchObject({
      url: 'https://public.example.invalid/news/',
      page: { title: '新しい <題>' },
    });
    expect(world.pages.get('news')).toEqual({ ...before, title: '新しい <題>' });

    const html = world.siteFiles.get('news/index.html')?.body.toString() ?? '';
    expect(html).toContain('<title>新しい &lt;題&gt;</title>');
    expect(html).toContain('<h1>新しい &lt;題&gt;</h1>');
    expect(html).not.toContain('AI の題');
    expect(html).toContain('<nav class="toc"');
    expect(html).toContain(`<a href="${SOURCE}">${SOURCE}</a>`);
    expect(world.siteFiles.get('index.html')?.body.toString()).toContain('新しい &lt;題&gt;');
    expect(world.invalidations).toEqual([['/news/*', '/index.html', '/']]);
    expect(world.notices).toEqual([]);
  });

  it('リダイレクトのページは、移動用の index.html を新しい題で作り直す', async () => {
    await publishRedirect(world.deps, alice, 'jump', 'https://example.com/', 'ブログ');
    await retitleAs(alice, 'jump', '友人のブログ');
    const html = world.siteFiles.get('jump/index.html')?.body.toString() ?? '';
    expect(html).toContain('<title>友人のブログ</title>');
    expect(html).toContain('url=https://example.com/');
    expect(world.pages.get('jump')).toMatchObject({
      title: '友人のブログ',
      redirectUrl: 'https://example.com/',
    });
  });

  it('zip で公開したページは、カードの題だけを変え、ファイルは変えない', async () => {
    await publishAs(alice, 'my-page');
    world.putOrder.length = 0;
    await retitleAs(alice, 'my-page', '別の題');
    expect(world.pages.get('my-page')?.title).toBe('別の題');
    expect(world.siteFiles.get('my-page/index.html')?.body.toString()).toBe(
      '<title>僕のページ</title>',
    );
    expect(world.putOrder.filter((key) => key.startsWith('my-page/'))).toEqual([]);
  });

  it('他の人は変えられず、Admin は変えられて、公開した人は変わらない', async () => {
    await publishAs(alice, 'my-page');
    expect((await errorOf(retitleAs(bob, 'my-page', '乗っ取り'))).status).toBe(403);
    expect(world.pages.get('my-page')?.title).toBe('僕のページ');
    await retitleAs(admin, 'my-page', 'Admin が付けた題');
    expect(world.pages.get('my-page')).toMatchObject({
      owner: 'alice',
      title: 'Admin が付けた題',
    });
  });

  it('無いページは 404、不正な名前は 400 にする', async () => {
    expect((await errorOf(retitleAs(alice, 'nothing', '題'))).status).toBe(404);
    expect((await errorOf(retitleAs(alice, '../x', '題'))).code).toBe('invalid_name');
  });

  it('読んだ後に上書きされていたら 409 にし、題もファイルも変えない', async () => {
    await summarize('news');
    const html = world.siteFiles.get('news/index.html')?.body.toString();
    const get = world.deps.pages.get;
    world.deps.pages.get = async (name) => {
      const page = await get(name);
      if (page && name === 'news') world.pages.set('news', { ...page, updatedAt: '2026-12-01' });
      return page;
    };
    expect((await errorOf(retitleAs(alice, 'news', '新しい題'))).code).toBe('retitle_conflict');
    expect(world.pages.get('news')?.title).toBe('AI の題');
    expect(world.siteFiles.get('news/index.html')?.body.toString()).toBe(html);
  });
});

describe('renamePage', () => {
  const pageKeys = (name: string) =>
    [...world.siteFiles.keys()].filter((key) => key.startsWith(`${name}/`)).sort();

  it('ファイルを新しい名前へ写して古い名前のファイルを消し、ページ情報を移す', async () => {
    await publishAs(alice, 'old', [...SITE, { name: 'thumbnail.png', data: 'png' }]);
    const before = world.pages.get('old');
    world.notices.length = 0;
    world.invalidations.length = 0;

    const result = await renamePage(world.deps, alice, 'old', 'new');
    expect(result.url).toBe('https://public.example.invalid/new/');
    expect(pageKeys('old')).toEqual([]);
    expect(pageKeys('new')).toEqual(['new/index.html', 'new/style.css', 'new/thumbnail.png']);
    expect(world.siteFiles.get('new/style.css')).toEqual({
      body: Buffer.from('body{}'),
      contentType: 'text/css; charset=utf-8',
    });
    expect(world.pages.has('old')).toBe(false);
    expect(world.pages.get('new')).toEqual({ ...before, name: 'new' });
    expect(world.siteFiles.get('index.html')?.body.toString()).toContain('href="/new/"');
    expect(world.invalidations).toEqual([['/old/*', '/new/*', '/index.html', '/']]);
    expect(world.notices).toEqual([]);
  });

  it('index.html を最後に写す', async () => {
    await publishAs(alice, 'old');
    world.putOrder.length = 0;
    await renamePage(world.deps, alice, 'old', 'new');
    expect(world.putOrder.filter((key) => key.startsWith('new/')).at(-1)).toBe('new/index.html');
  });

  it('リダイレクトのページは移動先を保つ', async () => {
    await publishRedirect(world.deps, alice, 'old', 'https://example.com/', 'ブログ');
    await renamePage(world.deps, alice, 'old', 'new');
    expect(world.pages.get('new')?.redirectUrl).toBe('https://example.com/');
  });

  it('他の人は変えられず、Admin は変えられて、公開した人は変わらない', async () => {
    await publishAs(alice, 'old');
    expect((await errorOf(renamePage(world.deps, bob, 'old', 'new'))).status).toBe(403);
    expect(world.pages.has('old')).toBe(true);
    await renamePage(world.deps, admin, 'old', 'new');
    expect(world.pages.get('new')?.owner).toBe('alice');
  });

  it('新しい名前のページが既にあれば 409 にし、どちらも変えない', async () => {
    await publishAs(alice, 'old');
    await publishAs(bob, 'taken', [{ name: 'index.html', data: 'bob' }]);
    const error = await errorOf(renamePage(world.deps, alice, 'old', 'taken'));
    expect(error.status).toBe(409);
    expect(world.siteFiles.get('taken/index.html')?.body.toString()).toBe('bob');
    expect(pageKeys('old')).toEqual(['old/index.html', 'old/style.css']);
  });

  it('読んだ後に上書きされていたら 409 にし、名前を変えない', async () => {
    await publishAs(alice, 'old');
    const get = world.deps.pages.get;
    world.deps.pages.get = async (name) => {
      const page = await get(name);
      if (page && name === 'old') world.pages.set('old', { ...page, updatedAt: '2026-12-01' });
      return page;
    };
    expect((await errorOf(renamePage(world.deps, alice, 'old', 'new'))).code).toBe(
      'rename_conflict',
    );
    expect(world.pages.has('new')).toBe(false);
    expect(pageKeys('new')).toEqual([]);
  });

  it('写す途中で失敗したら、名前を戻し、写したファイルを消す', async () => {
    await publishAs(alice, 'old');
    world.failSiteFilePut.key = 'new/index.html';
    await expect(renamePage(world.deps, alice, 'old', 'new')).rejects.toThrow('S3 に書けません');
    expect(world.pages.has('new')).toBe(false);
    expect(world.pages.get('old')?.owner).toBe('alice');
    expect(pageKeys('new')).toEqual([]);
    expect(pageKeys('old')).toEqual(['old/index.html', 'old/style.css']);
  });

  it.each([
    ['同じ名前', 'old', 'old', 400],
    ['無いページ', 'none', 'new', 404],
    ['不正な新しい名前', 'old', 'New_Name', 400],
    ['不正な今の名前', '../old', 'new', 400],
  ])('%s は %s → %s で %i にする', async (_label, from, to, status) => {
    await publishAs(alice, 'old');
    expect((await errorOf(renamePage(world.deps, alice, from, to))).status).toBe(status);
    expect(world.pages.has('old')).toBe(true);
  });
});

describe('publishPage の上書き', () => {
  it('本人は上書きでき、通知はしない', async () => {
    await publishAs(alice, 'my-page');
    world.notices.length = 0;
    const result = await publishAs(alice, 'my-page', [
      { name: 'index.html', data: '<title>新</title>' },
    ]);
    expect(result.isNew).toBe(false);
    expect(world.notices).toEqual([]);
    expect(world.pages.get('my-page')?.title).toBe('新');
  });

  it('新しい zip に無いファイルを消す', async () => {
    await publishAs(alice, 'my-page');
    await publishAs(alice, 'my-page', [{ name: 'index.html', data: 'x' }]);
    expect([...world.siteFiles.keys()].filter((key) => key.startsWith('my-page/'))).toEqual([
      'my-page/index.html',
    ]);
  });

  it('前方一致する別のページのファイルは消さない', async () => {
    await publishAs(alice, 'my-page');
    await publishAs(alice, 'my-page-2');
    await publishAs(alice, 'my-page', [{ name: 'index.html', data: 'x' }]);
    expect(world.siteFiles.has('my-page-2/style.css')).toBe(true);
  });

  it('他の人は上書きできず、中身も変わらない', async () => {
    await publishAs(alice, 'my-page');
    const before = world.siteFiles.get('my-page/index.html')?.body.toString();
    const error = await errorOf(publishAs(bob, 'my-page', [{ name: 'index.html', data: 'evil' }]));
    expect(error.status).toBe(409);
    expect(error.code).toBe('name_taken');
    expect(world.siteFiles.get('my-page/index.html')?.body.toString()).toBe(before);
    expect(world.pages.get('my-page')?.owner).toBe('alice');
  });

  it('Admin は上書きでき、公開した人は変わらない', async () => {
    await publishAs(alice, 'my-page');
    const result = await publishAs(admin, 'my-page', [
      { name: 'index.html', data: '<title>管理</title>' },
    ]);
    expect(result.page.owner).toBe('alice');
    expect(world.pages.get('my-page')?.owner).toBe('alice');
    expect(world.pages.get('my-page')?.title).toBe('管理');
  });

  it('確認と書き込みの間に他の人が公開しても、条件付きの書き込みで止める', async () => {
    uploadAs(bob, 'race');
    const { claim } = world.deps.pages;
    world.deps.pages.claim = async (input) => {
      await claim({ ...input, actor: 'alice' });
      return claim(input);
    };
    const error = await errorOf(publishPage(world.deps, bob, 'race', TEST_UPLOAD_ID));
    expect(error.code).toBe('name_taken');
    expect(world.siteFiles.has('race/index.html')).toBe(false);
  });
});

describe('publishPage の入力の検査', () => {
  it('不正なページ名を拒否する', async () => {
    expect((await errorOf(publishPage(world.deps, alice, 'NG', TEST_UPLOAD_ID))).code).toBe(
      'invalid_name',
    );
  });

  it.each(['../x', 'not-a-uuid', '', `${TEST_UPLOAD_ID}/../../x`])(
    'uploadId「%s」を拒否する',
    async (id) => {
      expect((await errorOf(publishPage(world.deps, alice, 'p', id))).code).toBe(
        'invalid_upload_id',
      );
    },
  );

  it('zip が届いていなければ 404 にする', async () => {
    expect((await errorOf(publishPage(world.deps, alice, 'p', TEST_UPLOAD_ID))).status).toBe(404);
  });

  it('他の人が送った zip は使えない', async () => {
    uploadAs(alice, 'p');
    expect((await errorOf(publishPage(world.deps, bob, 'p', TEST_UPLOAD_ID))).status).toBe(404);
  });

  it('別のページ名で送った zip は使えない', async () => {
    uploadAs(alice, 'p');
    expect((await errorOf(publishPage(world.deps, alice, 'q', TEST_UPLOAD_ID))).status).toBe(404);
  });

  it('上限より大きい zip は読まずに消す', async () => {
    const small = createFakeWorld({
      limits: { ...world.deps.limits, maxZipBytes: 10 },
    });
    const user = small.addUser('alice');
    small.uploads.set(`uploads/alice/p/${TEST_UPLOAD_ID}.zip`, Buffer.alloc(11));
    const error = await errorOf(publishPage(small.deps, user, 'p', TEST_UPLOAD_ID));
    expect(error.status).toBe(413);
    expect(small.uploads.size).toBe(0);
  });

  it('壊れた zip ならページ情報を作らない', async () => {
    world.uploads.set(`uploads/alice/p/${TEST_UPLOAD_ID}.zip`, Buffer.from('not zip'));
    expect((await errorOf(publishPage(world.deps, alice, 'p', TEST_UPLOAD_ID))).code).toBe(
      'invalid_zip',
    );
    expect(world.pages.has('p')).toBe(false);
    expect(world.notices).toEqual([]);
  });

  it('index が無い zip ならページ情報を作らない', async () => {
    const error = await errorOf(publishAs(alice, 'p', [{ name: 'a.html', data: 'x' }]));
    expect(error.code).toBe('missing_index');
    expect(world.pages.has('p')).toBe(false);
  });
});

describe('publishPage の失敗時', () => {
  it('新規公開で S3 への書き込みに失敗したら、名前を解放して通知しない', async () => {
    world.failSiteFilePut.key = 'my-page/style.css';
    await expect(publishAs(alice, 'my-page')).rejects.toThrow('S3 に書けません');
    expect(world.pages.has('my-page')).toBe(false);
    expect(world.notices).toEqual([]);
  });

  it('上書きで失敗してもページ情報は消さない', async () => {
    await publishAs(alice, 'my-page');
    world.failSiteFilePut.key = 'my-page/style.css';
    await expect(publishAs(alice, 'my-page')).rejects.toThrow();
    expect(world.pages.get('my-page')?.owner).toBe('alice');
  });
});

describe('deletePage', () => {
  beforeEach(async () => {
    await publishAs(alice, 'my-page');
    await publishAs(alice, 'my-page-2');
    world.invalidations.length = 0;
  });

  it.each([
    ['本人', () => alice],
    ['Admin', () => admin],
  ])('%s は削除でき、一覧とキャッシュも更新する', async (_label, user) => {
    await deletePage(world.deps, user(), 'my-page');
    expect(world.pages.has('my-page')).toBe(false);
    expect(world.siteFiles.has('my-page/index.html')).toBe(false);
    expect(world.siteFiles.has('my-page-2/index.html')).toBe(true);
    expect(world.siteFiles.get('index.html')?.body.toString()).not.toContain('href="/my-page/"');
    expect(world.invalidations).toEqual([['/my-page/*', '/index.html', '/']]);
  });

  it('他の人は削除できない', async () => {
    const error = await errorOf(deletePage(world.deps, bob, 'my-page'));
    expect(error.status).toBe(403);
    expect(world.pages.has('my-page')).toBe(true);
    expect(world.siteFiles.has('my-page/index.html')).toBe(true);
  });

  it('無いページは 404 にする', async () => {
    expect((await errorOf(deletePage(world.deps, alice, 'none'))).status).toBe(404);
  });

  it('不正な名前は 400 にする', async () => {
    expect((await errorOf(deletePage(world.deps, admin, '..'))).status).toBe(400);
  });
});

describe('writeStaticPages', () => {
  it('トップと 404 を置く', async () => {
    await writeStaticPages(world.deps);
    expect(world.siteFiles.get('index.html')?.body.toString()).toContain('まだページがありません');
    expect(world.siteFiles.get('404.html')?.body.toString()).toContain('見つかりません');
  });
});
