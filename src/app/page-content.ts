import { Marked, marked, type Token, type Tokens } from 'marked';
import type { OutputFile } from './deps.ts';
import { escapeHtml, htmlToPlainText } from './html.ts';
import { HttpError } from './http.ts';
import { contentTypeFor } from './mime.ts';
import type { ZipFile } from './zip.ts';

export interface BuiltPage {
  files: OutputFile[];
  title: string;
  hasThumbnail: boolean;
}

const MARKDOWN_STYLE = `
:root { color-scheme: light; }
body { margin: 0; background: #fff; color: #141414; font: 16px/1.7 -apple-system, "Hiragino Sans", "Noto Sans JP", "Helvetica Neue", Arial, sans-serif; }
main { box-sizing: border-box; max-width: 760px; margin: 0 auto; padding: 48px 24px 80px; overflow-wrap: anywhere; }
h1, h2, h3, h4 { line-height: 1.3; margin: 2em 0 .6em; }
h1:first-child { margin-top: 0; }
img, video { max-width: 100%; height: auto; }
pre { background: #f3f3f3; border-radius: 16px; padding: 16px; overflow-x: auto; }
code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: .92em; }
blockquote { border-left: 3px solid #e0e0e0; color: #707070; margin-left: 0; padding-left: 16px; }
table { border-collapse: collapse; display: block; overflow-x: auto; }
th, td { border: 1px solid #e0e0e0; padding: 6px 12px; }
a { color: inherit; }
`;

// 要約した記事にだけ足す。目次と、目次から飛んだ先の見出しの位置
const ARTICLE_STYLE = `
html { scroll-behavior: smooth; }
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
h2, h3 { scroll-margin-top: 24px; }
.toc { background: #f3f3f3; border-radius: 16px; padding: 16px 24px; }
.toc-title { margin: 0 0 4px; color: #707070; font-size: 14px; font-weight: 650; }
.toc ol { margin: 0; padding-left: 1.4em; }
.toc li { margin: 2px 0; }
.toc a { text-decoration: none; }
.toc a:hover { text-decoration: underline; }
`;

function isRelativeMarkdownLink(href: string): boolean {
  return /^(?![a-z][a-z0-9+.-]*:|\/\/|#)[^?#]*\.md(?:[?#].*)?$/i.test(href);
}

function renderMarkdown(source: string): string {
  return marked.parse(source, {
    async: false,
    gfm: true,
    walkTokens(token) {
      if (token.type === 'link') {
        const link = token as Tokens.Link;
        if (isRelativeMarkdownLink(link.href)) {
          link.href = link.href.replace(/\.md(?=$|[?#])/i, '.html');
        }
      }
    },
  });
}

/**
 * 目次から飛べるよう、見出しに付ける id。記事の題の見出しには、書き出す題の文字と、
 * 直後に置く目次の HTML を持たせる
 */
type ArticleHeading = Tokens.Heading & { anchorId?: string; titleText?: string; tocAfter?: string };

// 外のページを元に AI が書いた Markdown 用。生の HTML と画像を文字として出し、http(s) 以外のリンクを外す
const articleMarked = new Marked({
  gfm: true,
  renderer: {
    heading(token) {
      const { tokens, depth, anchorId, titleText, tocAfter } = token as ArticleHeading;
      const id = anchorId ? ` id="${escapeHtml(anchorId)}"` : '';
      const inner =
        titleText === undefined ? this.parser.parseInline(tokens) : escapeHtml(titleText);
      return `<h${depth}${id}>${inner}</h${depth}>\n${tocAfter ?? ''}`;
    },
    html({ text }) {
      return escapeHtml(text);
    },
    image({ text }) {
      return escapeHtml(text);
    },
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens);
      if (!/^https?:\/\//i.test(href)) return text;
      return `<a href="${escapeHtml(href)}">${text}</a>`;
    },
  },
});

interface TocEntry {
  depth: number;
  text: string;
  id: string;
}

/** 目次を出す、## の見出しの最少の数 */
const MIN_TOC_SECTIONS = 2;

function renderToc(entries: TocEntry[]): string {
  const items: Array<{ entry: TocEntry; children: TocEntry[] }> = [];
  for (const entry of entries) {
    const last = items.at(-1);
    if (entry.depth === 3 && last) last.children.push(entry);
    else items.push({ entry, children: [] });
  }
  const link = (entry: TocEntry) =>
    `<a href="#${encodeURIComponent(entry.id)}">${escapeHtml(entry.text)}</a>`;
  const list = items
    .map(({ entry, children }) => {
      const nested =
        children.length > 0
          ? `<ol>${children.map((child) => `<li>${link(child)}</li>`).join('')}</ol>`
          : '';
      return `<li>${link(entry)}${nested}</li>`;
    })
    .join('\n');
  return `<nav class="toc" aria-label="目次">\n<p class="toc-title">目次</p>\n<ol>\n${list}\n</ol>\n</nav>\n`;
}

function plainHeadingText(heading: Tokens.Heading): string {
  return htmlToPlainText(marked.parseInline(heading.text, { async: false }));
}

function firstTitleHeading(tokens: Token[]): ArticleHeading | undefined {
  return tokens.find(
    (token): token is ArticleHeading => token.type === 'heading' && token.depth === 1,
  );
}

/**
 * ## と ### の見出しに id を付け、記事の題の直後に目次を置く。
 * 題は title で書き、# の見出しが無ければ先頭に足す（後から題を書き換えられるように）
 */
function renderArticleMarkdown(tokens: Token[], title: string): string {
  const entries: TocEntry[] = [];
  const used = new Set<string>();
  for (const token of tokens) {
    if (token.type !== 'heading') continue;
    const heading = token as ArticleHeading;
    if (heading.depth === 1 || heading.depth > 3) continue;
    const text = plainHeadingText(heading) || '見出し';
    const base = text.replace(/\s+/g, '-');
    let id = base;
    for (let suffix = 2; used.has(id); suffix += 1) id = `${base}-${suffix}`;
    used.add(id);
    heading.anchorId = id;
    entries.push({ depth: heading.depth, text, id });
  }
  const sections = entries.filter((entry) => entry.depth === 2).length;
  const toc = sections >= MIN_TOC_SECTIONS ? renderToc(entries) : '';
  const titleHeading = firstTitleHeading(tokens);
  if (titleHeading) {
    titleHeading.titleText = title;
    titleHeading.tocAfter = toc;
    return articleMarked.parser(tokens);
  }
  return `<h1>${escapeHtml(title)}</h1>\n${toc}${articleMarked.parser(tokens)}`;
}

function markdownTitle(source: string): string | null {
  for (const token of marked.lexer(source)) {
    if (token.type === 'heading') {
      const inline = marked.parseInline((token as Tokens.Heading).text, { async: false });
      const title = htmlToPlainText(inline);
      if (title) return title;
    }
  }
  return null;
}

function htmlTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!match?.[1]) return null;
  return htmlToPlainText(match[1]) || null;
}

function wrapMarkdown(
  source: string,
  fallbackTitle: string,
  options: { render?: (source: string) => string; style?: string; title?: string } = {},
): string {
  const { render = renderMarkdown, style = '' } = options;
  const title = options.title ?? markdownTitle(source) ?? fallbackTitle;
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${MARKDOWN_STYLE}${style}</style>
</head>
<body>
<main>
${render(source)}
</main>
</body>
</html>
`;
}

/**
 * 要約した記事の Markdown から、公開する index.html とカードのタイトルを作る。
 * 題は title、無ければ Markdown の # の見出し、それも無ければ fallbackTitle にする
 */
export function buildArticlePage(
  source: string,
  fallbackTitle: string,
  title?: string | null,
): { html: string; title: string } {
  const tokens = articleMarked.lexer(source);
  const heading = firstTitleHeading(tokens);
  const articleTitle = title || (heading ? plainHeadingText(heading) : '') || fallbackTitle;
  return {
    html: wrapMarkdown(source, fallbackTitle, {
      render: () => renderArticleMarkdown(tokens, articleTitle),
      style: ARTICLE_STYLE,
      title: articleTitle,
    }),
    title: articleTitle,
  };
}

/** buildArticlePage で作った index.html の題（<title> と最初の <h1>）を書き換える */
export function retitleArticleHtml(html: string, title: string): string {
  const escaped = escapeHtml(title);
  // 置き換える文字列の $& などを特別扱いさせないよう、関数で返す
  return html
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escaped}</title>`)
    .replace(/<h1\b[^>]*>[\s\S]*?<\/h1>/, () => `<h1>${escaped}</h1>`);
}

function outputPathFor(path: string): string {
  return path.replace(/\.md$/i, '.html');
}

/** 展開した zip から、S3 に置くファイルとカードの情報を作る */
export function buildPage(files: ZipFile[], pageName: string): BuiltPage {
  const paths = new Set(files.map((file) => file.path));
  if (!paths.has('index.html') && !paths.has('index.md')) {
    throw new HttpError(
      400,
      'missing_index',
      'zip の直下に index.html か index.md が必要です。フォルダごと圧縮していないか確かめてください。',
    );
  }

  const output = new Map<string, OutputFile>();
  for (const file of files) {
    const path = outputPathFor(file.path);
    if (output.has(path)) {
      throw new HttpError(400, 'path_conflict', `Markdown を変換すると同じパスになります: ${path}`);
    }
    if (/\.md$/i.test(file.path)) {
      const fallback = file.path === 'index.md' ? pageName : file.path;
      const html = wrapMarkdown(file.body.toString('utf8'), fallback);
      output.set(path, {
        path,
        body: Buffer.from(html, 'utf8'),
        contentType: contentTypeFor(path),
      });
    } else {
      output.set(path, { path, body: file.body, contentType: contentTypeFor(path) });
    }
  }

  const index = files.find((file) => file.path === 'index.html');
  const markdownIndex = files.find((file) => file.path === 'index.md');
  const title =
    (index ? htmlTitle(index.body.toString('utf8')) : null) ??
    (markdownIndex ? markdownTitle(markdownIndex.body.toString('utf8')) : null) ??
    pageName;

  return { files: [...output.values()], title, hasThumbnail: paths.has('thumbnail.png') };
}
