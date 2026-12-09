// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';

const ENDINGS = 'com|net|org|info|biz|shop|store|online|site|website|xyz|top|club|app|dev|io|co|tv|live|life|link|click|today|space|fun|pro|vip|win|bid|loan|best|world|news|blog|tech|cloud|digital|agency|services|deals|sale|uk|de|ru|cn|fr|es|nl|ca|au|br|jp|eu|pl|se|ch|ie|nz|za|mx|ar|cl|pt|gr|tr|ua|kr|vn|pk|ng|ke|ae|sa|ir|ro|hu|cz|sk|dk|fi|ly|ws|cc|su';
const LINK = new RegExp(
  `(https?:\\/\\/|www\\.)\\S+|(?<![\\p{L}\\p{N}.@-])[a-z0-9][a-z0-9-]*[a-z0-9]\\.(?:[a-z0-9-]+\\.)*(?:(?:${ENDINGS})(?![\\p{L}\\p{N}-])(?:\\/\\S*)?|[a-z]{2,24}\\/\\S*)`,
  'u',
);

const WORD = /\w/;

function letteredEnding(domain: string): boolean {
  for (let dot = domain.indexOf('.', 1); dot >= 0; dot = domain.indexOf('.', dot + 1)) {
    let end = dot + 1;
    while (end < domain.length && /[a-z]/i.test(domain.charAt(end))) end += 1;
    if (end - dot - 1 >= 2 && !WORD.test(domain.charAt(end))) return true;
  }
  return false;
}

export function holdsWordyEmail(text: string): boolean {
  let from = 0;
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > from && !/[\s@]/.test(text.charAt(start - 1))) start -= 1;
    let end = at + 1;
    while (end < text.length && !/[\s@]/.test(text.charAt(end))) end += 1;
    if (WORD.test(text.slice(start, at)) && letteredEnding(text.slice(at + 1, end))) return true;
    from = at + 1;
  }
  return false;
}

export function normalWords(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function gibberish(text: string): boolean {
  const letters = text.normalize('NFKD').replace(/[^\p{Script=Latin}]/gu, '').toLowerCase();
  if (letters.length < 12) return false;
  const words = text.normalize('NFKD').toLowerCase().match(/\p{Script=Latin}+/gu) ?? [];
  if (words.some((w) => /(.)\1{9,}/.test(w) || /[bcdfghjklmnpqrstvwxz]{9,}/.test(w))) return true;
  const vowels = (letters.match(/[aeiouy]/g) ?? []).length;
  if (letters.length >= 20 && vowels / letters.length < 0.15) return true;
  const long = words.filter((w) => w.length >= 4);
  if (long.length >= 3 && long.every((w) => !/[aeiouy]/.test(w))) return true;
  return false;
}

export async function spamReason(db: ClientBase, place: Place, review: { id: string; body: string }): Promise<string | null> {
  const body = review.body.trim();
  if (body === '') return null;
  if (LINK.test(body)) return 'It holds a link.';
  if (holdsWordyEmail(body)) return 'It holds an email address.';
  if (gibberish(body)) return 'It reads as gibberish.';
  if (normalWords(body).length >= 20) {
    const same = await one<{ id: string }>(
      db,
      `SELECT id FROM reviews WHERE sub_account_id = $1 AND account_id = $2 AND id <> $3 AND deleted_at IS NULL AND left_at > now() - interval '30 days'
          AND btrim(lower(regexp_replace(body, '\\s+', ' ', 'g'))) = btrim(lower(regexp_replace($4::text, '\\s+', ' ', 'g'))) LIMIT 1`,
      [place.subAccountId, place.accountId, review.id, body],
    );
    if (same) return 'The same words as another review.';
  }
  return null;
}
