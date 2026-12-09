// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const BRACED = /\{\{([^{}]*)\}\}/g;

export interface Braced {
  readonly index: number;
  readonly whole: string;
  readonly inner: string;
}

export interface MergeFieldUse {
  readonly index: number;
  readonly whole: string;
  readonly field: string;
  readonly fallback: string | undefined;
}

export interface MergeGrammar {
  readonly openBraces?: boolean;
}

export function bracedIn(text: string): Braced[] {
  if (!text.includes('{{')) return [];
  return [...text.matchAll(BRACED)].map((m) => ({ index: m.index, whole: m[0], inner: m[1] ?? '' }));
}

function useOf(index: number, whole: string, inner: string): MergeFieldUse {
  const bar = inner.indexOf('|');
  return { index, whole, field: (bar < 0 ? inner : inner.slice(0, bar)).trim(), fallback: bar < 0 ? undefined : inner.slice(bar + 1) };
}

const named = (inner: string) => inner !== '' && !inner.startsWith('|');

function openBracedUses(text: string): MergeFieldUse[] {
  const found: MergeFieldUse[] = [];
  let from = 0;
  for (;;) {
    let open = text.indexOf('{{', from);
    if (open < 0) break;
    const close = text.indexOf('}', open + 2);
    if (close < 0) break;
    from = close + 1;
    if (text.charAt(close + 1) !== '}') continue;
    from = close + 2;
    while (open >= 0 && open + 2 <= close) {
      const inner = text.slice(open + 2, close);
      if (named(inner)) {
        found.push(useOf(open, text.slice(open, close + 2), inner));
        break;
      }
      open = text.indexOf('{{', open + 1);
    }
  }
  return found;
}

export function mergeFieldUses(text: string, grammar: MergeGrammar = {}): MergeFieldUse[] {
  if (!text.includes('{{')) return [];
  if (grammar.openBraces === true) return openBracedUses(text);
  return bracedIn(text).flatMap(({ index, whole, inner }) => (named(inner) ? [useOf(index, whole, inner)] : []));
}

export function onlyMergeField(text: string, grammar: MergeGrammar = {}): MergeFieldUse | null {
  const [use, ...more] = mergeFieldUses(text, grammar);
  return use !== undefined && more.length === 0 && use.index === 0 && use.whole.length === text.length ? use : null;
}

export function replaceMergeFields(text: string, fill: (use: MergeFieldUse) => string, grammar: MergeGrammar = {}): string {
  let out = '';
  let at = 0;
  for (const use of mergeFieldUses(text, grammar)) {
    out += text.slice(at, use.index) + fill(use);
    at = use.index + use.whole.length;
  }
  return at === 0 ? text : out + text.slice(at);
}
