import type { ArticleSource, Deps, FetchedPage, User } from './deps.ts';
import { decodeEntities, htmlToPlainText } from './html.ts';
import { HttpError } from './http.ts';

const MAX_URL_LENGTH = 2000;
/** モデルに渡す本文の上限。これより長いページは後ろを切り、切ったことをモデルと画面に伝える */
export const MAX_SOURCE_CHARS = 80_000;
const MIN_SOURCE_CHARS = 100;
const SIGW_TOKEN = /^sgu_[0-9A-Za-z]{32}$/;

/** 要約するページの URL を検査し、正規化した形で返す */
export function parseSourceUrl(value: unknown): string {
  const invalid = new HttpError(
    400,
    'invalid_source_url',
    '要約するページには http:// か https:// で始まる URL を入れてください。',
  );
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) throw invalid;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid;
  // 公開する記事の末尾に書くので、誰でも読める
  if (url.username || url.password) {
    throw new HttpError(
      400,
      'invalid_source_url',
      'ユーザー名やパスワードを含む URL は使えません。',
    );
  }
  return url.href;
}

export function parseSigwToken(value: unknown): string {
  const token = typeof value === 'string' ? value.trim() : '';
  if (!SIGW_TOKEN.test(token)) {
    throw new HttpError(
      400,
      'invalid_sigw_token',
      'sigw の個人トークン（sgu_ で始まる 36 文字）を入れてください。',
    );
  }
  return token;
}

export interface SigwTokenStatus {
  registered: boolean;
  /** 登録したトークンを見分けるための末尾 4 文字 */
  hint: string | null;
}

function statusOf(token: string | null): SigwTokenStatus {
  return token
    ? { registered: true, hint: `sgu_…${token.slice(-4)}` }
    : { registered: false, hint: null };
}

export async function getSigwTokenStatus(
  deps: Pick<Deps, 'secrets'>,
  user: User,
): Promise<SigwTokenStatus> {
  return statusOf(await deps.secrets.getSigwToken(user.name));
}

export async function registerSigwToken(
  deps: Pick<Deps, 'secrets'>,
  user: User,
  value: unknown,
): Promise<SigwTokenStatus> {
  const token = parseSigwToken(value);
  await deps.secrets.putSigwToken(user.name, token);
  return statusOf(token);
}

function charsetOf(contentType: string, body: Buffer): string {
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  // <meta charset="…"> と <meta http-equiv="Content-Type" content="…; charset=…"> の両方を見る
  const head = body.subarray(0, 4096).toString('latin1');
  return /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ?? 'utf-8';
}

function decode(page: FetchedPage): string {
  try {
    return new TextDecoder(charsetOf(page.contentType, page.body)).decode(page.body);
  } catch {
    return new TextDecoder('utf-8').decode(page.body);
  }
}

function metaContent(html: string, property: string): string | null {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const name = /\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (name?.toLowerCase() !== property) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const value = htmlToPlainText(content?.[1] ?? content?.[2] ?? '');
    if (value) return value;
  }
  return null;
}

/** 最初の開始タグから最後の終了タグまで。入れ子でも外側をまとめて取る */
function outerContent(html: string, tag: string): string | null {
  return new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)</${tag}\\s*>`, 'i').exec(html)?.[1] ?? null;
}

const NOISE_TAGS = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'nav',
  'aside',
  'footer',
  'form',
  'head',
];
const BLOCK_END =
  /<\/(?:p|div|section|article|main|header|table|ul|ol|dl|dd|dt|blockquote|pre|figure|figcaption|h[1-6])\s*>/gi;

/** HTML を、見出しと箇条書きの形を残したテキストにする */
function htmlToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of NOISE_TAGS) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}\\s*>`, 'gi'), '');
  }
  text = text
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_whole, level: string, inner: string) => {
      return `\n\n${'#'.repeat(Number(level))} ${inner.replace(/<[^>]*>/g, ' ')}\n\n`;
    })
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<tr\b[^>]*>/gi, '\n')
    .replace(BLOCK_END, '\n\n')
    .replace(/<(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t 　]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function bodyText(html: string): string {
  const body = outerContent(html, 'body') ?? html;
  // 記事の部分があれば、そこだけを渡す。短すぎるときは一覧のカードなどなので、全体を使う
  for (const tag of ['article', 'main']) {
    const inner = outerContent(body, tag);
    if (inner) {
      const text = htmlToText(inner);
      if (text.length >= 500) return text;
    }
  }
  return htmlToText(body);
}

/** 取得したページから、モデルに渡すタイトルと本文を取り出す */
export function extractSource(page: FetchedPage): ArticleSource {
  const decoded = decode(page).replace(/^﻿/, '');
  const isHtml = /html/i.test(page.contentType);
  const hostname = new URL(page.url).hostname;
  let title: string;
  let text: string;
  if (isHtml) {
    title =
      metaContent(decoded, 'og:title') ??
      (htmlToPlainText(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(decoded)?.[1] ?? '') ||
        hostname);
    text = bodyText(decoded);
    const description =
      metaContent(decoded, 'description') ?? metaContent(decoded, 'og:description');
    if (description && !text.includes(description)) text = `${description}\n\n${text}`;
  } else {
    text = decoded.replace(/\r\n?/g, '\n').trim();
    title = htmlToPlainText(text.split('\n', 1)[0]?.replace(/^#+\s*/, '') ?? '') || hostname;
  }

  if (text.length < MIN_SOURCE_CHARS) {
    throw new HttpError(
      422,
      'source_empty',
      'ページから本文を読み取れませんでした。JavaScript で中身を表示するページは要約できません。',
    );
  }
  const characters = Array.from(text);
  const truncated = characters.length > MAX_SOURCE_CHARS;
  return {
    url: page.url,
    title,
    text: truncated ? characters.slice(0, MAX_SOURCE_CHARS).join('') : text,
    truncated,
  };
}

/** 記事の末尾に、元のページへのリンクと、AI が要約したことを書く */
export function withSourceFooter(markdown: string, sourceUrl: string, fetchedAt: Date): string {
  const date = fetchedAt.toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'long' });
  // 正規化した URL は < と > と空白をエスケープしているので、<…> の形のリンクに書ける
  return `${markdown.trim()}

---

元のページ: <${sourceUrl}>

${date}に取得したページを、AI（Claude）で要約しました。正確な内容は元のページで確かめてください。
`;
}
