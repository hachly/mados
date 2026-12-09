// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const WEB_SCHEMES: readonly string[] = ['http', 'https'];

export const LINK_SCHEMES: readonly string[] = ['http', 'https', 'mailto', 'tel'];

const STRIPPED_INSIDE = /[\t\n\r]/g;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

const strippedEnd = (text: string, at: number) => text.charCodeAt(at) <= 0x20;

function withoutControlEnds(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && strippedEnd(text, start)) start += 1;
  while (end > start && strippedEnd(text, end - 1)) end -= 1;
  return text.slice(start, end);
}

export function safeUrl(raw: string, schemes: readonly string[] = WEB_SCHEMES): string | null {
  const value = withoutControlEnds(raw.replace(STRIPPED_INSIDE, ''));
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  if (scheme === undefined || !schemes.includes(scheme)) return null;
  if ((scheme === 'http' || scheme === 'https') && !/^https?:\/\/[^/?#\s]/i.test(value)) return null;
  return value;
}
