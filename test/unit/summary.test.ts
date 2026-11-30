import { describe, expect, it } from 'vitest';
import type { FetchedPage } from '../../src/app/deps.ts';
import { HttpError } from '../../src/app/http.ts';
import { buildArticlePage } from '../../src/app/page-content.ts';
import {
  extractSource,
  MAX_SOURCE_CHARS,
  parseSigwToken,
  parseSourceUrl,
  withSourceFooter,
} from '../../src/app/summary.ts';

function codeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return (error as HttpError).code;
  }
  throw new Error('失敗するはずの処理が成功しました');
}

const LONG = '本文の文章です。'.repeat(80);

function htmlPage(html: string, contentType = 'text/html; charset=utf-8'): FetchedPage {
  return { url: 'https://example.com/post', contentType, body: Buffer.from(html) };
}

describe('parseSourceUrl', () => {
  it('正規化して通す', () => {
    expect(parseSourceUrl('  https://example.com/a?b=1  ')).toBe('https://example.com/a?b=1');
  });

  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/',
    'not a url',
    `https://example.com/${'a'.repeat(2000)}`,
    42,
  ])('%s を拒否する', (value) => {
    expect(codeOf(() => parseSourceUrl(value))).toBe('invalid_source_url');
  });

  it('ユーザー名とパスワードを含む URL を拒否する（公開する記事に書くため）', () => {
    expect(codeOf(() => parseSourceUrl('https://user:pass@example.com/'))).toBe(
      'invalid_source_url',
    );
  });
});

describe('parseSigwToken', () => {
  const token = `sgu_${'Ab3'.repeat(10)}xy`;

  it('前後の空白を除いて通す', () => {
    expect(parseSigwToken(` ${token}\n`)).toBe(token);
  });

  it.each([
    ['sigw キー', `sgk_${'a'.repeat(32)}`],
    ['短い', `sgu_${'a'.repeat(31)}`],
    ['長い', `sgu_${'a'.repeat(33)}`],
    ['記号を含む', `sgu_${'a'.repeat(31)}-`],
    ['sigw キーとつないだもの', `sgk_${'a'.repeat(32)}.sgu_${'a'.repeat(32)}`],
    ['文字列でない', null],
  ])('%s を拒否する', (_label, value) => {
    expect(codeOf(() => parseSigwToken(value))).toBe('invalid_sigw_token');
  });
});

describe('extractSource', () => {
  it('script や style、ナビゲーションを除き、見出しと箇条書きの形を残す', () => {
    const source = extractSource(
      htmlPage(`<html><head><title>題 &amp; 名</title><style>p{}</style></head><body>
<nav>メニュー</nav><script>alert("x")</script>
<h1>大見出し</h1><p>${LONG}</p><ul><li>一つ目</li><li>二つ目</li></ul>
<!-- コメント --><footer>フッター</footer></body></html>`),
    );
    expect(source.title).toBe('題 & 名');
    expect(source.text).toContain('# 大見出し');
    expect(source.text).toContain('- 一つ目\n- 二つ目');
    for (const noise of ['メニュー', 'alert', 'p{}', 'コメント', 'フッター']) {
      expect(source.text).not.toContain(noise);
    }
    expect(source.truncated).toBe(false);
  });

  it('og:title を優先し、article があればその中だけを使う', () => {
    const source = extractSource(
      htmlPage(`<html><head><title>サイト名</title>
<meta property="og:title" content="記事の題"></head>
<body><div>サイドバーの文章</div><article><p>${LONG}</p></article></body></html>`),
    );
    expect(source.title).toBe('記事の題');
    expect(source.text).not.toContain('サイドバー');
  });

  it('article が短ければ、本文全体を使う', () => {
    const source = extractSource(
      htmlPage(`<body><article>短い</article><div>${LONG}</div></body>`),
    );
    expect(source.text).toContain('短い');
    expect(source.text).toContain(LONG);
  });

  it('meta で Shift_JIS と書かれたページを読める', () => {
    const body = Buffer.concat([
      Buffer.from('<html><head><meta charset="Shift_JIS"><title>'),
      Buffer.from([0x82, 0xa0]), // あ
      Buffer.from(`</title></head><body><p>${'x'.repeat(200)}</p></body></html>`),
    ]);
    const source = extractSource({ url: 'https://example.com/', contentType: 'text/html', body });
    expect(source.title).toBe('あ');
  });

  it('知らない文字コードなら UTF-8 として読む', () => {
    const source = extractSource(
      htmlPage(`<title>題</title><p>${LONG}</p>`, 'text/html; charset=unknown-x'),
    );
    expect(source.title).toBe('題');
  });

  it('タイトルが無ければホスト名にする', () => {
    expect(extractSource(htmlPage(`<p>${LONG}</p>`)).title).toBe('example.com');
  });

  it('テキストのページはそのまま使い、1 行目をタイトルにする', () => {
    const source = extractSource(htmlPage(`# メモ\n\n${LONG}`, 'text/markdown'));
    expect(source.title).toBe('メモ');
    expect(source.text.startsWith('# メモ')).toBe(true);
  });

  it('本文がほとんど無ければ 422 にする（JavaScript で表示するページなど）', () => {
    expect(codeOf(() => extractSource(htmlPage('<body><div id="root"></div></body>')))).toBe(
      'source_empty',
    );
  });

  it('長すぎる本文は上限で切り、切ったことを返す', () => {
    const source = extractSource(htmlPage(`<p>${'あ'.repeat(MAX_SOURCE_CHARS + 10)}</p>`));
    expect(source.truncated).toBe(true);
    expect(Array.from(source.text)).toHaveLength(MAX_SOURCE_CHARS);
  });
});

describe('withSourceFooter と buildArticlePage', () => {
  const fetchedAt = new Date('2026-11-29T16:00:00.000Z');

  it('元のページへのリンクと、取得した日（日本時間）を末尾に書く', () => {
    const markdown = withSourceFooter('# 題\n\n本文', 'https://example.com/a', fetchedAt);
    const { html, title } = buildArticlePage(markdown, 'fallback');
    expect(title).toBe('題');
    expect(html).toContain('<a href="https://example.com/a">https://example.com/a</a>');
    expect(html).toContain('2026年11月30日に取得したページを、AI（Claude）で要約しました。');
  });

  it('URL の括弧やエスケープされた文字があっても、リンクが壊れない', () => {
    const url = parseSourceUrl('https://example.com/wiki/A_(B)?q=<x> y');
    const { html } = buildArticlePage(withSourceFooter('# 題', url, fetchedAt), 'fallback');
    expect(html).toContain(`<a href="${url}">${url}</a>`);
  });
});

describe('buildArticlePage（AI が書いた Markdown）', () => {
  const render = (markdown: string) => buildArticlePage(markdown, 'fallback').html;

  it('生の HTML を文字として出す', () => {
    const html = render(
      '# 題\n\n<script>alert(1)</script>\n\n文中の <img src=x onerror=alert(1)> も',
    );
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('http(s) 以外のリンクは文字だけにする', () => {
    const html = render(
      '[押す](javascript:alert(1)) と [相対](/admin) と [安全](https://example.com/)',
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('href="/admin"');
    expect(html).toContain('押す');
    expect(html).toContain('<a href="https://example.com/">安全</a>');
  });

  it('画像は代わりの文字だけにする', () => {
    const html = render('![図の説明](https://example.com/a.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('図の説明');
  });

  it('見出しが無ければ fallback をタイトルにする', () => {
    expect(buildArticlePage('本文だけ', '元の記事').title).toBe('元の記事');
  });
});
