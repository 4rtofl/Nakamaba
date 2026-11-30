import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { pipeline, type Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { FetchedPage, WebPages } from './deps.ts';
import { HttpError } from './http.ts';

// Lambda の中から、ループバック（ランタイム API）や VPC 内のアドレスへ送らせない
const BLOCKED = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(address, prefix, 'ipv6');
}

/** インターネット上のアドレスなら true。::ffff:127.0.0.1 のような IPv4 射影アドレスも IPv4 として判定する */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

const BLOCKED_CODE = 'ENAKAMABA_BLOCKED_ADDRESS';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ACCEPTED_TYPES =
  /^\s*(text\/html|application\/xhtml\+xml|text\/plain|text\/markdown)\s*(;|$)/i;

function blockedAddress(): HttpError {
  return new HttpError(
    400,
    'source_blocked',
    'この URL のサーバーには接続できません。インターネットに公開されているページを指定してください。',
  );
}

/** 名前解決の結果を確かめてから接続させる。確かめた後に別のアドレスへ接続し直されることを防ぐ */
function guardedLookup(allow: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true }, (error, addresses: LookupAddress[]) => {
      if (error) {
        callback(error, '');
        return;
      }
      if (addresses.length === 0 || !addresses.every((entry) => allow(entry.address))) {
        callback(Object.assign(new Error('blocked address'), { code: BLOCKED_CODE }), '');
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]?.address ?? '', addresses[0]?.family);
    });
  };
}

function send(
  url: URL,
  allow: (address: string) => boolean,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  // IP アドレスを直接書いた URL では、名前解決が呼ばれない
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 && !allow(host)) return Promise.reject(blockedAddress());
  const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
    method: 'GET',
    headers: {
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
      'accept-encoding': 'gzip, deflate, br',
      'accept-language': 'ja,en;q=0.8',
      'user-agent': 'Mozilla/5.0 (compatible; Nakamaba/1.0)',
    },
    lookup: guardedLookup(allow),
    signal,
  });
  return new Promise((resolve, reject) => {
    request.on('response', resolve);
    request.on('error', reject);
    request.end();
  });
}

async function readBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const encoding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoders: Record<string, () => NodeJS.ReadWriteStream> = {
    gzip: createGunzip,
    'x-gzip': createGunzip,
    deflate: createInflate,
    br: createBrotliDecompress,
  };
  let stream: Readable = response;
  if (encoding && encoding !== 'identity') {
    const decoder = decoders[encoding];
    if (!decoder) {
      response.destroy();
      throw new HttpError(422, 'source_unsupported', 'ページの圧縮形式に対応していません。');
    }
    // 途中で切れたときに読み込みが止まったままにならないよう、エラーを伝える形でつなぐ
    stream = pipeline(response, decoder(), () => {}) as unknown as Readable;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += (chunk as Buffer).length;
    // 展開した後の大きさで数える（小さな圧縮データが大きく膨らむことがある）
    if (total > maxBytes) {
      response.destroy();
      throw new HttpError(
        413,
        'source_too_large',
        `ページが大きすぎます（上限 ${Math.floor(maxBytes / 1024 / 1024)} MB）。`,
      );
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function translateError(error: unknown): unknown {
  if (error instanceof HttpError) return error;
  const { name, code } = error as { name?: string; code?: string };
  if (code === BLOCKED_CODE) return blockedAddress();
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR') {
    return new HttpError(504, 'source_timeout', 'ページの取得に時間がかかりすぎました。');
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new HttpError(422, 'source_not_found', 'URL のホスト名が見つかりません。');
  }
  return new HttpError(422, 'source_fetch_failed', 'ページを取得できませんでした。');
}

export interface WebPagesOptions {
  /** 接続してよいアドレスか。テストでループバックを許すときだけ変える */
  allowAddress?: (address: string) => boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export function createWebPages(options: WebPagesOptions = {}): WebPages {
  const allow = options.allowAddress ?? isPublicAddress;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 5;
  return {
    async fetch(url): Promise<FetchedPage> {
      // リダイレクトと本文の読み込みを合わせた時間で区切る
      const signal = AbortSignal.timeout(timeoutMs);
      let current = new URL(url);
      try {
        for (let redirects = 0; ; redirects += 1) {
          const response = await send(current, allow, signal);
          const status = response.statusCode ?? 0;
          const location = response.headers.location;
          if (REDIRECT_STATUSES.has(status) && location) {
            response.resume();
            if (redirects >= maxRedirects) {
              throw new HttpError(422, 'source_too_many_redirects', 'リダイレクトが多すぎます。');
            }
            const next = new URL(location, current);
            if (next.protocol !== 'https:' && next.protocol !== 'http:') {
              throw new HttpError(
                422,
                'source_fetch_failed',
                'リダイレクト先の URL を開けません。',
              );
            }
            current = next;
            continue;
          }
          if (status < 200 || status >= 300) {
            response.resume();
            throw new HttpError(
              422,
              'source_fetch_failed',
              `ページを取得できませんでした（HTTP ${status}）。`,
            );
          }
          const contentType = response.headers['content-type'] ?? '';
          if (!ACCEPTED_TYPES.test(contentType)) {
            response.destroy();
            throw new HttpError(
              422,
              'source_unsupported',
              '要約できるのは、HTML かテキストのページだけです。',
            );
          }
          return { url: current.href, contentType, body: await readBody(response, maxBytes) };
        }
      } catch (error) {
        throw translateError(error);
      }
    },
  };
}
