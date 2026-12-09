// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inlineMarks, mergeFieldUses, replaceMergeFields } from '@mados/shared';

export interface ChipWords {
  label: (field: string) => string;
  title: (field: string, fallback: string | null) => string;
}

export const CHIP_CLASS = 'light ec-chip inline-flex items-center rounded-sm border border-accent bg-accent-soft px-1 align-baseline text-caption-medium text-text-accent';

function chipElement(raw: string, field: string, fallback: string | null, words: ChipWords): HTMLElement {
  const el = document.createElement('span');
  el.contentEditable = 'false';
  el.dataset['raw'] = raw;
  el.className = CHIP_CLASS;
  el.textContent = words.label(field);
  el.title = words.title(field, fallback);
  return el;
}

function addWords(parent: Node, text: string, words: ChipWords): void {
  let at = 0;
  for (const use of mergeFieldUses(text)) {
    if (use.index > at) parent.appendChild(document.createTextNode(text.slice(at, use.index)));
    parent.appendChild(chipElement(use.whole, use.field, use.fallback === undefined ? null : use.fallback.trim(), words));
    at = use.index + use.whole.length;
  }
  if (at < text.length) parent.appendChild(document.createTextNode(text.slice(at)));
}

function sign(text: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'ec-mark';
  el.textContent = text;
  return el;
}

export function drawWords(el: HTMLElement, text: string, marks: boolean, words: ChipWords): void {
  el.replaceChildren();
  const fields: string[] = [];
  const kept = replaceMergeFields(text.replace(/[\uE000\uE001]/g, ''), ({ whole }) => {
    fields.push(whole);
    return `\uE000${fields.length - 1}\uE001`;
  });
  const back = (part: string) => part.replace(/\uE000(\d+)\uE001/g, (_whole, i: string) => fields[Number(i)] ?? '');
  const lines = kept.split('\n');
  for (const [i, line] of lines.entries()) {
    if (i > 0) el.appendChild(document.createTextNode('\n'));
    if (!marks) {
      addWords(el, back(line), words);
      continue;
    }
    let at = 0;
    for (const m of line.matchAll(inlineMarks())) {
      const [whole, bold, starred, underscored, linked, href] = m;
      if (m.index > at) addWords(el, back(line.slice(at, m.index)), words);
      const wrap = (tag: string, open: string, inner: string, close: string, className?: string) => {
        el.appendChild(sign(open));
        const part = document.createElement(tag);
        if (className) part.className = className;
        addWords(part, back(inner), words);
        el.appendChild(part);
        el.appendChild(sign(close));
      };
      if (bold !== undefined) wrap('strong', '**', bold, '**');
      else if (starred !== undefined) wrap('em', '*', starred, '*');
      else if (underscored !== undefined) wrap('em', '_', underscored, '_');
      else if (linked !== undefined && href !== undefined) wrap('span', '[', linked, `](${back(href)})`, 'underline');
      at = m.index + whole.length;
    }
    if (at < line.length) addWords(el, back(line.slice(at)), words);
  }
  if (text.endsWith('\n')) el.appendChild(document.createElement('br'));
}

export function wordsOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue ?? '').replace(/\r/g, '');
  if (node instanceof HTMLElement && node.dataset['raw'] !== undefined) return node.dataset['raw'];
  let out = '';
  for (const child of Array.from(node.childNodes)) out += wordsOf(child);
  return out;
}

export function offsetOf(el: HTMLElement, container: Node, offset: number): number {
  const before = document.createRange();
  before.selectNodeContents(el);
  before.setEnd(container, offset);
  return wordsOf(before.cloneContents()).length;
}

export function selectionIn(el: HTMLElement, range: Range | null): [number, number] | null {
  if (!range || !el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
  return [offsetOf(el, range.startContainer, range.startOffset), offsetOf(el, range.endContainer, range.endOffset)];
}

export function placeIn(el: HTMLElement, start: number, end = start): void {
  const point = (want: number): [Node, number] => {
    let seen = 0;
    const walk = (node: Node): [Node, number] | null => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          const length = (child.nodeValue ?? '').length;
          if (want <= seen + length) return [child, want - seen];
          seen += length;
        } else if (child instanceof HTMLElement && child.dataset['raw'] !== undefined) {
          seen += child.dataset['raw'].length;
          if (want <= seen) return [node, Array.from(node.childNodes).indexOf(child) + 1];
        } else {
          const found = walk(child);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(el) ?? [el, el.childNodes.length];
  };
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  const [a, ao] = point(start);
  range.setStart(a, ao);
  const [b, bo] = point(end);
  range.setEnd(b, bo);
  selection.removeAllRanges();
  selection.addRange(range);
}
