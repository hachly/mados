// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mergeFieldUses } from '@mados/shared';
import type { DocumentBlock } from '../common.tsx';

export const FILL_KINDS = ['signature', 'initials', 'date', 'text', 'checkbox', 'dropdown'] as const;
export type FillKind = (typeof FILL_KINDS)[number];

export interface ProseNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: ProseNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

export interface Fillable {
  id: string;
  kind: FillKind;
  role: string;
  required: boolean;
  label: string;
  options: string[];
}

export const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

export const newFieldId = (): string => `f${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

const ROLE_COLOURS = [
  'bg-avatar-1-bg text-avatar-1-text',
  'bg-avatar-3-bg text-avatar-3-text',
  'bg-avatar-2-bg text-avatar-2-text',
  'bg-avatar-5-bg text-avatar-5-text',
  'bg-avatar-4-bg text-avatar-4-text',
  'bg-avatar-6-bg text-avatar-6-text',
] as const;

export const roleColour = (roles: readonly string[], role: string): string => ROLE_COLOURS[Math.max(0, roles.indexOf(role)) % ROLE_COLOURS.length] ?? ROLE_COLOURS[0];

export function fillablesOf(doc: unknown): Fillable[] {
  const out: Fillable[] = [];
  const walk = (node: unknown) => {
    if (node === null || typeof node !== 'object') return;
    const n = node as ProseNode;
    if (n.type === 'fillable' && n.attrs) out.push(fillableOf(n.attrs));
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(doc);
  return out;
}

export function fillableOf(a: Record<string, unknown>): Fillable {
  const kind = (FILL_KINDS as readonly unknown[]).includes(a['kind']) ? (a['kind'] as FillKind) : 'text';
  return {
    id: textOf(a['id']),
    kind,
    role: textOf(a['role']).trim(),
    required: a['required'] !== false,
    label: typeof a['label'] === 'string' ? a['label'] : '',
    options: Array.isArray(a['options']) ? a['options'].filter((o): o is string => typeof o === 'string') : [],
  };
}

export const rolesOf = (doc: unknown): string[] => [...new Set(fillablesOf(doc).map((f) => f.role).filter((r) => r !== ''))];

export const safeHref = (href: unknown): string | null => (typeof href === 'string' && /^(https?:\/\/|mailto:|tel:)[^\s<>"]+$/i.test(href) ? href : null);

export function proseOf(body: unknown): ProseNode | null {
  const parts = typeof body === 'object' && body !== null && Array.isArray((body as { body?: unknown }).body) ? (body as { body: unknown[] }).body : [];
  const prose = parts.find((c) => typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'prose') as { props?: { doc?: unknown } } | undefined;
  const doc = prose?.props?.doc;
  return typeof doc === 'object' && doc !== null && (doc as ProseNode).type === 'doc' ? (doc as ProseNode) : null;
}

export function keptParts(body: unknown): DocumentBlock[] {
  const parts = typeof body === 'object' && body !== null && Array.isArray((body as { body?: unknown }).body) ? (body as { body: DocumentBlock[] }).body : [];
  return parts.filter((c) => c.type === 'page-header' || c.type === 'page-footer');
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const words = (t: string): ProseNode[] => (t === '' ? [] : [{ type: 'text', text: t }]);

export function proseFromBlocks(blocks: readonly DocumentBlock[]): ProseNode {
  const out: ProseNode[] = [];
  const walk = (list: readonly DocumentBlock[]) => {
    for (const b of list) {
      const p = b.props ?? {};
      switch (b.type) {
        case 'heading':
          out.push({ type: 'heading', attrs: { level: Math.min(3, Math.max(1, Number(p['level'] ?? 1) || 1)) }, content: words(text(p['text'])) });
          break;
        case 'text':
          for (const para of text(p['text']).split(/\n{2,}/)) out.push({ type: 'paragraph', content: words(para) });
          break;
        case 'field': {
          const path = text(p['path']).trim();
          if (path === '') break;
          const label = text(p['label']).trim();
          out.push({ type: 'paragraph', content: [...(label ? [{ type: 'text', text: `${label}: `, marks: [{ type: 'bold' }] }] : []), { type: 'text', text: `{{${path}}}` }] });
          break;
        }
        case 'line-items':
          out.push({ type: 'lineItems' });
          break;
        case 'totals':
          out.push({ type: 'totals' });
          break;
        case 'divider':
          out.push({ type: 'horizontalRule' });
          break;
        case 'page-break':
          out.push({ type: 'pageBreak' });
          break;
        case 'spacer':
          out.push({ type: 'paragraph' });
          break;
        case 'image':
          if (text(p['src'])) out.push({ type: 'image', attrs: { src: text(p['src']), alt: text(p['alt']) } });
          break;
        case 'signature':
        case 'initials':
        case 'signed-date': {
          const role = text(p['signer']).trim() || 'Client';
          out.push({ type: 'paragraph', content: [{ type: 'fillable', attrs: { id: newFieldId(), kind: b.type === 'signed-date' ? 'date' : b.type, role, required: true, label: '', options: [] } }] });
          break;
        }
        case 'page-header':
        case 'page-footer':
          break;
        default:
          walk(b.children ?? []);
      }
    }
  };
  walk(blocks);
  return { type: 'doc', content: out.length > 0 ? out : [{ type: 'paragraph' }] };
}

export function starterProse(title: string, client: string): ProseNode {
  return {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: words(title) },
      { type: 'paragraph' },
      {
        type: 'paragraph',
        content: [
          { type: 'fillable', attrs: { id: newFieldId(), kind: 'signature', role: client, required: true, label: '', options: [] } },
          { type: 'text', text: '  ' },
          { type: 'fillable', attrs: { id: newFieldId(), kind: 'date', role: client, required: true, label: '', options: [] } },
        ],
      },
    ],
  };
}

export function withRoles(doc: ProseNode, roles: Readonly<Record<string, string>>): ProseNode {
  const walk = (node: ProseNode): ProseNode => {
    const attrs = node.type === 'fillable' && node.attrs ? { ...node.attrs, id: newFieldId(), role: roles[String(node.attrs['role'])] ?? node.attrs['role'] } : node.attrs;
    return { ...node, ...(attrs ? { attrs } : {}), ...(node.content ? { content: node.content.map(walk) } : {}) };
  };
  return walk(doc);
}

export function mergeFieldsToChips(doc: ProseNode): ProseNode {
  const walk = (node: ProseNode): ProseNode[] => {
    if (node.type === 'text' && typeof node.text === 'string' && node.text.includes('{{')) {
      const out: ProseNode[] = [];
      let last = 0;
      for (const use of mergeFieldUses(node.text)) {
        if (use.index > last) out.push({ ...node, text: node.text.slice(last, use.index) });
        out.push({ type: 'mergeField', attrs: { path: use.field, fallback: use.fallback ?? null }, ...(node.marks ? { marks: node.marks } : {}) });
        last = use.index + use.whole.length;
      }
      if (last < node.text.length) out.push({ ...node, text: node.text.slice(last) });
      return out;
    }
    return [Array.isArray(node.content) ? { ...node, content: node.content.flatMap(walk) } : node];
  };
  return walk(doc)[0] ?? doc;
}

export function chipsToMergeFields(doc: ProseNode): ProseNode {
  const walk = (node: ProseNode): ProseNode => {
    if (node.type === 'mergeField') {
      const path = textOf(node.attrs?.['path']);
      const fallback = node.attrs?.['fallback'];
      return { type: 'text', text: typeof fallback === 'string' ? `{{${path}|${fallback}}}` : `{{${path}}}`, ...(node.marks ? { marks: node.marks } : {}) };
    }
    return Array.isArray(node.content) ? { ...node, content: node.content.map(walk) } : node;
  };
  return walk(doc);
}

export function mergeLabel(path: string): string {
  const last = path.split('.').pop() ?? path;
  const words = last.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function downloadPdf(base64: string, name: string): void {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name}.pdf`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
