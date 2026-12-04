import {
  type AgentToken,
  type ArticleSource,
  DEFAULT_LIMITS,
  type Deps,
  type FetchedPage,
  type NewPageNotice,
  type Page,
  type PageClaim,
  type PageClaimResult,
  type User,
} from '../../src/app/deps.ts';
import { HttpError } from '../../src/app/http.ts';
import { hashPassword } from '../../src/app/passwords.ts';
import { issueToken } from '../../src/app/tokens.ts';

export const TEST_UPLOAD_ID = '11111111-2222-4333-8444-555555555555';

export interface FakeWorld {
  deps: Deps;
  users: Map<string, User>;
  pages: Map<string, Page>;
  /** キーはトークンのハッシュ */
  tokens: Map<string, AgentToken>;
  siteFiles: Map<string, { body: Buffer; contentType: string }>;
  putOrder: string[];
  uploads: Map<string, Buffer>;
  passwords: Map<string, string>;
  /** キーはユーザー名 */
  sigwTokens: Map<string, string>;
  /** 取得できる Web ページ。キーは URL */
  sourcePages: Map<string, FetchedPage>;
  fetchedUrls: string[];
  /** 記事を書かせた内容と、使った個人トークン */
  articleRequests: Array<{ source: ArticleSource; personalToken: string }>;
  /** 記事として返す Markdown */
  article: { markdown: string };
  invalidations: string[][];
  notices: NewPageNotice[];
  logs: Array<{ message: string; detail?: unknown }>;
  addUser(name: string, role?: User['role'], password?: string): User;
  /** owner のトークンを発行し、本物の値を返す */
  addToken(owner: string, label?: string): Promise<string>;
  failSiteFilePut: { key: string | null };
}

export function createFakeWorld(overrides: Partial<Deps> = {}): FakeWorld {
  const users = new Map<string, User>();
  const pages = new Map<string, Page>();
  const tokens = new Map<string, AgentToken>();
  const siteFiles = new Map<string, { body: Buffer; contentType: string }>();
  const uploads = new Map<string, Buffer>();
  const passwords = new Map<string, string>();
  const sigwTokens = new Map<string, string>();
  const sourcePages = new Map<string, FetchedPage>();
  const fetchedUrls: string[] = [];
  const articleRequests: Array<{ source: ArticleSource; personalToken: string }> = [];
  const article = { markdown: '# 要約した記事\n\n## 要点\n\n- ひとつめ\n' };
  const invalidations: string[][] = [];
  const notices: NewPageNotice[] = [];
  const logs: Array<{ message: string; detail?: unknown }> = [];
  const putOrder: string[] = [];
  const failSiteFilePut = { key: null as string | null };

  const deps: Deps = {
    users: {
      get: async (name) => users.get(name) ?? null,
      list: async () => [...users.values()],
      create: async (user) => {
        if (users.has(user.name)) return false;
        users.set(user.name, user);
        return true;
      },
      setPasswordHash: async (name, passwordHash) => {
        const user = users.get(name);
        if (!user) return false;
        users.set(name, { ...user, passwordHash });
        return true;
      },
      delete: async (name) => {
        users.delete(name);
      },
    },
    pages: {
      get: async (name) => pages.get(name) ?? null,
      list: async () => [...pages.values()],
      claim: async (claim: PageClaim): Promise<PageClaimResult> => {
        const previous = pages.get(claim.name);
        if (previous && !claim.overrideOwner && previous.owner !== claim.actor) {
          return { claimed: false };
        }
        const page: Page = {
          name: claim.name,
          owner: previous?.owner ?? claim.actor,
          title: claim.title,
          hasThumbnail: claim.hasThumbnail,
          createdAt: previous?.createdAt ?? claim.now,
          updatedAt: claim.now,
          ...(claim.tokenLabel === null ? {} : { updatedWithToken: claim.tokenLabel }),
          ...(claim.redirectUrl === null ? {} : { redirectUrl: claim.redirectUrl }),
          ...(claim.sourceUrl === null ? {} : { sourceUrl: claim.sourceUrl }),
        };
        pages.set(claim.name, page);
        return { claimed: true, page, isNew: previous === undefined };
      },
      rename: async (page, newName) => {
        const current = pages.get(page.name);
        if (pages.has(newName) || current?.owner !== page.owner) return false;
        if (current.updatedAt !== page.updatedAt) return false;
        pages.delete(page.name);
        pages.set(newName, { ...current, name: newName });
        return true;
      },
      setTitle: async (page, title) => {
        const current = pages.get(page.name);
        if (current?.owner !== page.owner || current.updatedAt !== page.updatedAt) return false;
        pages.set(page.name, { ...current, title });
        return true;
      },
      delete: async (name) => {
        pages.delete(name);
      },
    },
    tokens: {
      get: async (hash) => tokens.get(hash) ?? null,
      list: async () => [...tokens.values()],
      create: async (token) => {
        if (tokens.has(token.hash)) throw new Error('同じハッシュのトークンがあります');
        tokens.set(token.hash, token);
      },
      touch: async (hash, lastUsedAt) => {
        const token = tokens.get(hash);
        if (token) tokens.set(hash, { ...token, lastUsedAt });
      },
      delete: async (hash) => {
        tokens.delete(hash);
      },
    },
    siteFiles: {
      put: async (key, body, contentType) => {
        if (failSiteFilePut.key === key) throw new Error('S3 に書けません');
        putOrder.push(key);
        siteFiles.set(key, { body: Buffer.from(body), contentType });
      },
      read: async (key) => {
        const file = siteFiles.get(key);
        if (!file) throw new Error(`no site file ${key}`);
        return file.body;
      },
      list: async (prefix) => [...siteFiles.keys()].filter((key) => key.startsWith(prefix)),
      totalBytes: async (prefix) =>
        [...siteFiles.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .reduce((sum, [, file]) => sum + file.body.length, 0),
      copy: async (fromKey, toKey) => {
        if (failSiteFilePut.key === toKey) throw new Error('S3 に書けません');
        const file = siteFiles.get(fromKey);
        if (!file) throw new Error(`no site file ${fromKey}`);
        putOrder.push(toKey);
        siteFiles.set(toKey, file);
      },
      delete: async (keys) => {
        for (const key of keys) siteFiles.delete(key);
      },
    },
    uploads: {
      createPresignedUpload: async (key, maxBytes, expiresSeconds) => ({
        url: 'https://uploads.example.invalid/',
        fields: { key, maxBytes: String(maxBytes), expiresSeconds: String(expiresSeconds) },
      }),
      size: async (key) => uploads.get(key)?.length ?? null,
      read: async (key) => {
        const value = uploads.get(key);
        if (!value) throw new Error(`no upload ${key}`);
        return value;
      },
      delete: async (key) => {
        uploads.delete(key);
      },
    },
    cdn: {
      invalidate: async (paths) => {
        invalidations.push(paths);
      },
    },
    secrets: {
      getPassword: async (user) => passwords.get(user) ?? null,
      putPassword: async (user, password) => {
        passwords.set(user, password);
      },
      deletePassword: async (user) => {
        passwords.delete(user);
      },
      getDiscordWebhookUrl: async () => null,
      getSigwToken: async (user) => sigwTokens.get(user) ?? null,
      putSigwToken: async (user, token) => {
        sigwTokens.set(user, token);
      },
      deleteSigwToken: async (user) => {
        sigwTokens.delete(user);
      },
    },
    webPages: {
      fetch: async (url) => {
        fetchedUrls.push(url);
        const page = sourcePages.get(url);
        if (!page)
          throw new HttpError(422, 'source_fetch_failed', 'ページを取得できませんでした。');
        return page;
      },
    },
    articleWriter: {
      write: async (source, personalToken) => {
        articleRequests.push({ source, personalToken });
        return article.markdown;
      },
    },
    notifier: {
      notifyNewPage: async (notice) => {
        notices.push(notice);
      },
    },
    limits: DEFAULT_LIMITS,
    publicBaseUrl: 'https://public.example.invalid',
    uploadOrigin: 'https://uploads.example.invalid',
    now: () => new Date('2026-11-01T03:00:00.000Z'),
    newId: () => TEST_UPLOAD_ID,
    log: (message, detail) => {
      logs.push({ message, detail });
    },
    ...overrides,
  };

  return {
    deps,
    users,
    pages,
    tokens,
    siteFiles,
    putOrder,
    uploads,
    passwords,
    sigwTokens,
    sourcePages,
    fetchedUrls,
    articleRequests,
    article,
    invalidations,
    notices,
    logs,
    failSiteFilePut,
    addUser(name, role = 'member', password = `${name}-password`) {
      const user: User = {
        name,
        role,
        passwordHash: hashPassword(password),
        createdAt: '2026-10-01T00:00:00.000Z',
      };
      users.set(name, user);
      passwords.set(name, password);
      return user;
    },
    async addToken(owner, label = 'Bobert') {
      const user = users.get(owner);
      if (!user) throw new Error(`no user ${owner}`);
      return (await issueToken(deps, user, label)).token;
    },
  };
}

export function basicHeader(username: string, password = `${username}-password`): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export function bearerHeader(token: string): string {
  return `Bearer ${token}`;
}
