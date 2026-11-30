import { describe, expect, it } from 'vitest';
import type { ArticleSource } from '../../src/app/deps.ts';
import { HttpError } from '../../src/app/http.ts';
import { createArticleWriter, type SigwGateway } from '../../src/app/sigw.ts';

const GATEWAY: SigwGateway = {
  baseUrl: 'https://sigw.example.invalid/anthropic',
  key: `sgk_${'k'.repeat(32)}`,
};
const PERSONAL = `sgu_${'p'.repeat(32)}`;
const SOURCE: ArticleSource = {
  url: 'https://example.com/post',
  title: '元の記事',
  text: '本文です。',
  truncated: false,
};

interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function userContentOf(sent: Sent | undefined): string {
  const messages = (sent?.body.messages ?? []) as Array<{ content: string }>;
  return messages[0]?.content ?? '';
}

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: '# 記事\n\n本文' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 20 },
    ...overrides,
  };
}

function writerReturning(status: number, body: unknown, sent: Sent[] = []) {
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return createArticleWriter({
    getGateway: async () => GATEWAY,
    fetch: fakeFetch as typeof fetch,
  });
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

describe('createArticleWriter', () => {
  it('要約用の sigw キーと、頼んだ人の個人トークンをつないだ値で sigw を呼ぶ', async () => {
    const sent: Sent[] = [];
    const markdown = await writerReturning(200, message(), sent).write(SOURCE, PERSONAL);
    expect(markdown).toBe('# 記事\n\n本文');
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url.startsWith(`${GATEWAY.baseUrl}/v1/messages`)).toBe(true);
    // sigw は Authorization: Bearer と x-api-key のどちらでも受け付ける。SDK 1.x は前者で送る
    expect(request?.headers.get('authorization')).toBe(`Bearer ${GATEWAY.key}.${PERSONAL}`);
    expect(request?.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(request?.body).toMatchObject({
      model: 'claude-opus-5-5',
      fallbacks: 'default',
      output_config: { effort: 'medium' },
    });
    const content = userContentOf(request);
    expect(content).toContain('<url>https://example.com/post</url>');
    expect(content).toContain('本文です。');
    expect(content).not.toContain('先頭の');
  });

  it('本文を切ったときは、そのことをモデルに伝える', async () => {
    const sent: Sent[] = [];
    await writerReturning(200, message(), sent).write({ ...SOURCE, truncated: true }, PERSONAL);
    const content = userContentOf(sent[0]);
    expect(content).toContain('先頭の 80,000 文字だけを渡しています');
  });

  it('送り先か要約用の sigw キーが無ければ、呼ばずに 503 にする', async () => {
    const writer = createArticleWriter({ getGateway: async () => null });
    expect((await errorOf(writer.write(SOURCE, PERSONAL))).status).toBe(503);
  });

  it('sigw の 401 は、ログアウトさせないよう 400 にし、sigw の説明を付ける', async () => {
    const body = {
      error: { type: 'authentication_error', message: '[sigw] 個人トークンが違います' },
    };
    const error = await errorOf(writerReturning(401, body).write(SOURCE, PERSONAL));
    expect(error).toMatchObject({ status: 400, code: 'sigw_rejected' });
    expect(error.message).toContain('[sigw] 個人トークンが違います');
    expect(error.message).not.toContain(PERSONAL);
  });

  it('sigw の 429 は 429 にする', async () => {
    const body = {
      error: { type: 'rate_limit_error', message: '[sigw] 今月の上限額に達しました' },
    };
    const error = await errorOf(writerReturning(429, body).write(SOURCE, PERSONAL));
    expect(error).toMatchObject({ status: 429, code: 'sigw_rate_limited' });
  });

  it('そのほかのエラーは 502 にする', async () => {
    const body = { error: { type: 'api_error', message: 'upstream' } };
    expect((await errorOf(writerReturning(500, body).write(SOURCE, PERSONAL))).status).toBe(502);
  });

  it.each([
    ['refusal', 422, 'summary_refused'],
    ['max_tokens', 502, 'summary_too_long'],
  ])('stop_reason が %s なら記事にしない', async (stopReason, status, code) => {
    const error = await errorOf(
      writerReturning(200, message({ stop_reason: stopReason })).write(SOURCE, PERSONAL),
    );
    expect(error).toMatchObject({ status, code });
  });

  it('文字の部分が無ければ 502 にする', async () => {
    const empty = message({ content: [{ type: 'thinking', thinking: '', signature: 'x' }] });
    expect((await errorOf(writerReturning(200, empty).write(SOURCE, PERSONAL))).code).toBe(
      'summary_empty',
    );
  });
});
