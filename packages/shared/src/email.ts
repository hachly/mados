// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const ADDRESS = /^[^@\s\p{Cc}<>"(),;:[\]\\]+@[^@\s\p{Cc}<>"(),;:[\]\\.]+(\.[^@\s\p{Cc}<>"(),;:[\]\\.]+)+$/u;

const INVISIBLE = /\p{Cf}/gu;

const MAX_LENGTH = 320;

export function normaliseEmail(raw: string): string | null {
  const value = raw.replace(INVISIBLE, '').normalize('NFC').trim().toLowerCase();
  return value.length <= MAX_LENGTH && ADDRESS.test(value) ? value : null;
}

export function isEmail(raw: string): boolean {
  return normaliseEmail(raw) !== null;
}

export function isEmailShaped(text: string): boolean {
  if (/\s/.test(text)) return false;
  const at = text.indexOf('@');
  if (at < 1 || text.includes('@', at + 1)) return false;
  const dot = text.indexOf('.', at + 2);
  return dot >= 0 && dot < text.length - 1;
}

export interface EmailsInText {
  readonly stops?: RegExp;
  readonly dotted?: boolean;
}

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

export function emailsIn(text: string, { stops = /[\s@<>]/, dotted = true }: EmailsInText = {}): TextSpan[] {
  const inAddress = (at: number) => at >= 0 && at < text.length && text.charAt(at) !== '@' && !stops.test(text.charAt(at));
  const found: TextSpan[] = [];
  let taken = 0;
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > taken && inAddress(start - 1)) start -= 1;
    let end = at + 1;
    while (inAddress(end)) end += 1;
    const dot = text.slice(at + 1, end).indexOf('.', 1);
    if (start === at || end === at + 1 || (dotted && !(dot > 0 && at + 1 + dot < end - 1))) continue;
    found.push({ start, end });
    taken = end;
  }
  return found;
}

export function holdsEmail(text: string, options: EmailsInText = {}): boolean {
  return emailsIn(text, options).length > 0;
}

export function replaceEmails(text: string, by: string, options: EmailsInText = {}): string {
  let out = '';
  let at = 0;
  for (const { start, end } of emailsIn(text, options)) {
    out += text.slice(at, start) + by;
    at = end;
  }
  return at === 0 ? text : out + text.slice(at);
}

export const EMAIL_VERDICTS = ['pass', 'fail', 'gray', 'processing-failed'] as const;
export type EmailVerdict = (typeof EMAIL_VERDICTS)[number];

export interface SenderAuthentication {
  spf: EmailVerdict | null;
  dkim: EmailVerdict | null;
  dmarc: EmailVerdict | null;
}

export function senderProven(found: SenderAuthentication | null | undefined): boolean {
  if (!found) return false;
  return found.dmarc === 'pass' || (found.dmarc !== 'fail' && found.spf === 'pass' && found.dkim === 'pass');
}

export function sentByMachine(headers: readonly { name: string; value: string }[]): boolean {
  return headers.some(({ name, value }) => {
    const key = name.trim().toLowerCase();
    const said = value.trim().toLowerCase();
    if (key === 'auto-submitted') return said !== '' && said.split(';')[0]?.trim() !== 'no';
    if (key === 'x-autoreply' || key === 'x-autorespond') return said !== '' && said !== 'no';
    return key === 'precedence' && ['auto_reply', 'bulk', 'junk'].includes(said);
  });
}

export const AUTO_GENERATED: Readonly<Record<string, string>> = { 'Auto-Submitted': 'auto-generated' };
