import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from '../../src/app/http.ts';
import { createWebPages, isPublicAddress } from '../../src/app/web-fetch.ts';

describe('isPublicAddress', () => {
  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    '%s はインターネットのアドレスとして通す',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it.each([
    ['ループバック', '127.0.0.1'],
    ['ループバック（127/8 の別のアドレス）', '127.1.2.3'],
    ['0.0.0.0', '0.0.0.0'],
    ['プライベート 10/8', '10.0.0.1'],
    ['プライベート 172.16/12', '172.31.255.255'],
    ['プライベート 192.168/16', '192.168.1.1'],
    ['リンクローカル（メタデータ）', '169.254.169.254'],
    ['CGNAT', '100.64.0.1'],
    ['マルチキャスト', '224.0.0.1'],
    ['IPv6 のループバック', '::1'],
    ['IPv6 の未指定', '::'],
    ['IPv4 射影のループバック', '::ffff:127.0.0.1'],
    ['IPv4 射影のメタデータ', '::ffff:a9fe:a9fe'],
    ['ユニークローカル', 'fd00::1'],
    ['IPv6 のリンクローカル', 'fe80::1'],
    ['NAT64', '64:ff9b::a00:1'],
    ['6to4', '2002:7f00:1::'],
    ['アドレスでない', 'localhost'],
  ])('%s（%s）は通さない', (_label, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

let server: Server;
let origin: string;
const routes = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>();

beforeAll(async () => {
  server = createServer((request, response) => {
    const handler = routes.get(request.url ?? '');
    if (handler) handler(request, response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const html = (body: string, headers: Record<string, string> = {}) => {
  return (_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    response.end(body);
  };
};

// テストのサーバーはループバックにあるので、127.0.0.1 だけを許す
const localOnly = createWebPages({ allowAddress: (address) => address === '127.0.0.1' });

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

describe('createWebPages', () => {
  it('ページを取得し、本文と Content-Type を返す。送るヘッダーに個人の情報を含めない', async () => {
    let seen: IncomingMessage | undefined;
    routes.set('/page', (request, response) => {
      seen = request;
      html('<p>こんにちは</p>')(request, response);
    });
    const page = await localOnly.fetch(`${origin}/page`);
    expect(page).toMatchObject({ url: `${origin}/page`, contentType: 'text/html; charset=utf-8' });
    expect(page.body.toString()).toBe('<p>こんにちは</p>');
    expect(seen?.headers['user-agent']).toBe('Mozilla/5.0 (compatible; Nakamaba/1.0)');
    expect(seen?.headers.authorization).toBeUndefined();
    expect(seen?.headers.cookie).toBeUndefined();
  });

  it('既定では、ループバックの IP アドレスへ接続しない', async () => {
    routes.set('/page', html('<p>秘密</p>'));
    const error = await errorOf(createWebPages().fetch(`${origin}/page`));
    expect(error).toMatchObject({ status: 400, code: 'source_blocked' });
  });

  it('既定では、名前解決でループバックになるホストへ接続しない', async () => {
    routes.set('/page', html('<p>秘密</p>'));
    const port = (server.address() as AddressInfo).port;
    const error = await errorOf(createWebPages().fetch(`http://localhost:${port}/page`));
    expect(error.code).toBe('source_blocked');
  });

  it('リダイレクトをたどり、最後の URL を返す', async () => {
    routes.set('/from', (_request, response) => {
      response.writeHead(302, { location: '/to' }).end();
    });
    routes.set('/to', html('<p>着いた</p>'));
    const page = await localOnly.fetch(`${origin}/from`);
    expect(page.url).toBe(`${origin}/to`);
    expect(page.body.toString()).toBe('<p>着いた</p>');
  });

  it('リダイレクト先が内部のアドレスなら、接続しない', async () => {
    routes.set('/jump', (_request, response) => {
      response.writeHead(301, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    });
    expect((await errorOf(localOnly.fetch(`${origin}/jump`))).code).toBe('source_blocked');
  });

  it('http(s) 以外へのリダイレクトはたどらない', async () => {
    routes.set('/jump', (_request, response) => {
      response.writeHead(302, { location: 'file:///etc/passwd' }).end();
    });
    expect((await errorOf(localOnly.fetch(`${origin}/jump`))).code).toBe('source_fetch_failed');
  });

  it('リダイレクトが続きすぎたら止める', async () => {
    routes.set('/loop', (_request, response) => {
      response.writeHead(302, { location: '/loop' }).end();
    });
    expect((await errorOf(localOnly.fetch(`${origin}/loop`))).code).toBe(
      'source_too_many_redirects',
    );
  });

  it('2xx 以外は 422 にする', async () => {
    const error = await errorOf(localOnly.fetch(`${origin}/missing`));
    expect(error).toMatchObject({ status: 422, code: 'source_fetch_failed' });
    expect(error.message).toContain('404');
  });

  it('HTML とテキスト以外は読まない', async () => {
    routes.set('/file.pdf', html('%PDF', { 'content-type': 'application/pdf' }));
    expect((await errorOf(localOnly.fetch(`${origin}/file.pdf`))).code).toBe('source_unsupported');
  });

  it('gzip で圧縮された本文を展開する', async () => {
    routes.set('/gzip', (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      response.end(gzipSync('<p>展開した</p>'));
    });
    expect((await localOnly.fetch(`${origin}/gzip`)).body.toString()).toBe('<p>展開した</p>');
  });

  it('展開した大きさが上限を超えたら止める（小さな圧縮データが膨らむ場合）', async () => {
    routes.set('/bomb', (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      response.end(gzipSync(Buffer.alloc(2 * 1024 * 1024)));
    });
    const small = createWebPages({ allowAddress: () => true, maxBytes: 1024 * 1024 });
    expect((await errorOf(small.fetch(`${origin}/bomb`))).status).toBe(413);
  });

  it('応答が遅ければ時間切れにする', async () => {
    routes.set('/slow', () => {
      // 応答を返さない
    });
    const quick = createWebPages({ allowAddress: () => true, timeoutMs: 200 });
    expect((await errorOf(quick.fetch(`${origin}/slow`))).code).toBe('source_timeout');
  });
});
