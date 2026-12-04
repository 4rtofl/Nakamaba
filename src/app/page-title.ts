import { HttpError } from './http.ts';

const MAX_TITLE_LENGTH = 200;

/** 空白をまとめて前後を除く。空か無ければ fallback にする */
export function parsePageTitle(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_title', 'タイトルは文字列で入れてください。');
  }
  const title = value.replace(/\s+/g, ' ').trim();
  if (Array.from(title).length > MAX_TITLE_LENGTH) {
    throw new HttpError(400, 'invalid_title', `タイトルは ${MAX_TITLE_LENGTH} 文字までです。`);
  }
  return title || fallback;
}
