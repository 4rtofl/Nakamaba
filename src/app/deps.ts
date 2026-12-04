export type Role = 'admin' | 'member';

export interface User {
  name: string;
  role: Role;
  passwordHash: string;
  createdAt: string;
}

export interface Page {
  name: string;
  owner: string;
  title: string;
  hasThumbnail: boolean;
  createdAt: string;
  updatedAt: string;
  /** 最後の公開・更新に使ったエージェント用のトークンの名前。パスワードで公開・更新したときは無い */
  updatedWithToken?: string;
  /** 別のサイトへ移動させるページの、移動先の URL。zip で公開したページには無い */
  redirectUrl?: string;
  /** Web ページを要約した記事のページの、元のページの URL */
  sourceUrl?: string;
}

/** エージェント用のトークン。本物の値は保存せず、ハッシュだけを持つ */
export interface AgentToken {
  /** トークンの SHA-256（16 進）。表のキー */
  hash: string;
  /** 一覧と取り消しで指す ID（ハッシュの先頭） */
  id: string;
  owner: string;
  /** 何に使うかを本人が書いた名前 */
  label: string;
  createdAt: string;
  /** 最後に認証に使った日時。書き込みを減らすため、1 日に 1 回まで更新する */
  lastUsedAt?: string;
}

export interface UserStore {
  get(name: string): Promise<User | null>;
  list(): Promise<User[]>;
  /** 同じ名前が既にあれば false を返す */
  create(user: User): Promise<boolean>;
  /** ユーザーが居なければ false を返す */
  setPasswordHash(name: string, passwordHash: string): Promise<boolean>;
  delete(name: string): Promise<void>;
}

export interface PageClaim {
  name: string;
  actor: string;
  /** false なら、ページが無いか actor が公開した人のときだけ書き込める */
  overrideOwner: boolean;
  title: string;
  hasThumbnail: boolean;
  now: string;
  /** トークンで公開・更新するときのトークンの名前。パスワードなら null */
  tokenLabel: string | null;
  /** 別のサイトへ移動させるページなら移動先の URL。zip で公開するなら null */
  redirectUrl: string | null;
  /** 要約した記事のページなら元のページの URL。それ以外は null */
  sourceUrl: string | null;
}

export type PageClaimResult = { claimed: false } | { claimed: true; page: Page; isNew: boolean };

export interface PageStore {
  get(name: string): Promise<Page | null>;
  list(): Promise<Page[]>;
  /** 同じ名前の同時公開でも 1 人だけが通るよう、条件付きで書き込む */
  claim(claim: PageClaim): Promise<PageClaimResult>;
  /**
   * page を newName へ移す。newName が既にあるか、page が消されたか持ち主が変わっていれば
   * 何もせず false を返す
   */
  rename(page: Page, newName: string): Promise<boolean>;
  /** page が消されたか、持ち主か更新日時が変わっていれば、何もせず false を返す */
  setTitle(page: Page, title: string): Promise<boolean>;
  delete(name: string): Promise<void>;
}

export interface TokenStore {
  /** 取り消されていなければ、トークンを返す。無ければ null */
  get(hash: string): Promise<AgentToken | null>;
  list(): Promise<AgentToken[]>;
  create(token: AgentToken): Promise<void>;
  /** 最後に使った日時を書く。取り消されていれば何もしない */
  touch(hash: string, lastUsedAt: string): Promise<void>;
  delete(hash: string): Promise<void>;
}

export interface OutputFile {
  path: string;
  body: Buffer;
  contentType: string;
}

export interface SiteFiles {
  put(key: string, body: Buffer | string, contentType: string): Promise<void>;
  read(key: string): Promise<Buffer>;
  list(prefix: string): Promise<string[]>;
  totalBytes(prefix: string): Promise<number>;
  /** Content-Type を保ったまま写す */
  copy(fromKey: string, toKey: string): Promise<void>;
  delete(keys: string[]): Promise<void>;
}

export interface PresignedUpload {
  url: string;
  fields: Record<string, string>;
}

export interface Uploads {
  createPresignedUpload(
    key: string,
    maxBytes: number,
    expiresSeconds: number,
  ): Promise<PresignedUpload>;
  /** オブジェクトが無ければ null を返す */
  size(key: string): Promise<number | null>;
  read(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export interface Cdn {
  invalidate(paths: string[]): Promise<void>;
}

export interface Secrets {
  getPassword(user: string): Promise<string | null>;
  putPassword(user: string, password: string): Promise<void>;
  deletePassword(user: string): Promise<void>;
  getDiscordWebhookUrl(): Promise<string | null>;
  /** 本人が登録した sigw の個人トークン（sgu_…）。要約の使用量を本人の分にするために使う */
  getSigwToken(user: string): Promise<string | null>;
  putSigwToken(user: string, token: string): Promise<void>;
  deleteSigwToken(user: string): Promise<void>;
}

/** 要約の元にする Web ページを取得した結果 */
export interface FetchedPage {
  /** リダイレクトをたどった後の URL */
  url: string;
  contentType: string;
  body: Buffer;
}

export interface WebPages {
  /** 取得できないときは HttpError を投げる */
  fetch(url: string): Promise<FetchedPage>;
}

export interface ArticleSource {
  url: string;
  title: string;
  text: string;
  /** 長すぎて、本文の後ろを切ったか */
  truncated: boolean;
}

export interface ArticleWriter {
  /** 要約した記事の Markdown を返す。personalToken の持ち主の使用量になる */
  write(source: ArticleSource, personalToken: string): Promise<string>;
}

export interface NewPageNotice {
  title: string;
  owner: string;
  url: string;
}

export interface Notifier {
  notifyNewPage(notice: NewPageNotice): Promise<void>;
}

export interface Limits {
  maxZipBytes: number;
  maxUnzippedBytes: number;
  maxFiles: number;
  maxBytesPerUser: number;
  uploadExpiresSeconds: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxZipBytes: 50 * 1024 * 1024,
  maxUnzippedBytes: 200 * 1024 * 1024,
  maxFiles: 1000,
  maxBytesPerUser: 1024 * 1024 * 1024,
  uploadExpiresSeconds: 15 * 60,
};

export interface Deps {
  users: UserStore;
  pages: PageStore;
  tokens: TokenStore;
  siteFiles: SiteFiles;
  uploads: Uploads;
  cdn: Cdn;
  secrets: Secrets;
  notifier: Notifier;
  webPages: WebPages;
  articleWriter: ArticleWriter;
  limits: Limits;
  publicBaseUrl: string;
  /** 管理画面の CSP に載せる、zip の送り先のオリジン */
  uploadOrigin: string;
  now: () => Date;
  newId: () => string;
  log: (message: string, detail?: unknown) => void;
}
