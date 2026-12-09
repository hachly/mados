// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { BUSINESS_HOURS_FIELDS, CUSTOM_VALUE_FIELD, customValueField, customValuesFor, listParam, mergeSpotAt, recordTool, senderMergeField, type MergeValue } from '@mados/record-core';
import { mergeFieldUses, replaceMergeFields } from '@mados/shared';
import type { AnyTool, ToolContext } from '@mados/tools';
import * as z from 'zod';
import { MARKETING, checkPost, commentTakers, type Networks, type Options, type PostContent, type Problem } from './common.ts';
import type { Row } from '../objects.ts';

export const POST_VALUE_READS = ['custom-values.list', 'phone-numbers.list'];

export function postField(field: string): boolean {
  const sender = senderMergeField(field);
  return customValueField(field) && (sender === undefined || sender.startsWith('business.'));
}

const isCustomValue = (field: string) => field.trim().toLowerCase().startsWith(CUSTOM_VALUE_FIELD);
const isHours = (field: string) => BUSINESS_HOURS_FIELDS.includes(field.trim().toLowerCase());

interface Part {
  path: string;
  accountId: string | null;
  text: string;
}

function partsOf(content: PostContent, accountIds: readonly string[], commentTakers?: readonly string[]): Part[] {
  const parts: Part[] = [{ path: 'text', accountId: null, text: content.text }];
  if (content.firstComment !== null && (commentTakers === undefined || commentTakers.some((id) => accountIds.includes(id)))) parts.push({ path: 'firstComment', accountId: null, text: content.firstComment });
  for (const id of accountIds) {
    const v = content.versions[id];
    if (!v) continue;
    if (v.text !== undefined) parts.push({ path: `versions.${id}.text`, accountId: id, text: v.text });
    if (typeof v.firstComment === 'string') parts.push({ path: `versions.${id}.firstComment`, accountId: id, text: v.firstComment });
    for (const [key, value] of Object.entries(v.options ?? {})) if (typeof value === 'string') parts.push({ path: `versions.${id}.options.${key}`, accountId: id, text: value });
  }
  return parts;
}

export interface Use {
  field: string;
  fallback: string | null;
}

const usesIn = (text: string): Use[] =>
  mergeFieldUses(text).flatMap(({ field, fallback }) => (postField(field) ? [{ field, fallback: fallback === undefined ? null : fallback.trim() }] : []));

export interface PostValues {
  value: MergeValue;
  why: (use: Use) => string | null;
  names: ReadonlyMap<string, string>;
}

const EVERY_POST_FIELD = [CUSTOM_VALUE_FIELD, 'business.hours', 'business.name', 'business.phone'];

export async function postValues(context: ToolContext, texts?: readonly string[], kept: Readonly<Record<string, string>> = {}): Promise<PostValues> {
  const fields = texts === undefined ? EVERY_POST_FIELD : [...new Set(texts.flatMap((t) => usesIn(t).map((u) => u.field)))];
  const fillable = fields.filter(postField);
  let held: Map<string, { name: string; value: string }> | null = null;
  let unread: string | null = null;
  if (fillable.some(isCustomValue)) {
    const listed = await context.tools.call('custom-values.list', {});
    if (listed.ok) held = new Map((listed.data as { customValues: { id: string; name: string; value: string }[] }).customValues.map((v) => [v.id.toLowerCase(), { name: v.name, value: v.value }]));
    else unread = listed.error.message;
  }
  const filled = fillable.length === 0 ? () => undefined : await customValuesFor(context, fillable);
  const value: MergeValue = (field, spot) => {
    if (!postField(field)) return undefined;
    const found = filled(field, spot);
    return isHours(field) && typeof found === 'string' ? found.replace(/\.\s*$/, '') : found;
  };
  const why = (use: Use): string | null => {
    const shown = `{{${use.field}}}`;
    if (!postField(use.field)) return null;
    if (isCustomValue(use.field)) {
      if (unread !== null) return `The Sub-account's custom values could not be read to fill ${shown}: ${unread}`;
      const own = (held ?? new Map<string, { name: string; value: string }>()).get(use.field.trim().toLowerCase().slice(CUSTOM_VALUE_FIELD.length));
      if (!own) {
        const name = kept[use.field.trim().toLowerCase().slice(CUSTOM_VALUE_FIELD.length)];
        return name === undefined ? `${shown} is not one of this Sub-account's custom values; it may have been deleted.` : `The custom value "${name}" (${shown}) is no longer one of this Sub-account's custom values; it may have been deleted.`;
      }
      if (own.value.trim() === '' && use.fallback === null) return `The custom value "${own.name}" (${shown}) is empty here. Give it a value, or a fallback after a bar.`;
      return null;
    }
    if (use.fallback !== null || filled(use.field) !== undefined) return null;
    if (isHours(use.field)) return `${shown} fills nothing here: no business hours are set. Set them, or give a fallback after a bar, as in {{business.hours|Call us for our hours}}.`;
    return `${shown} fills nothing here: the Sub-account has none to fill it with. Set it, or give a fallback after a bar.`;
  };
  return { value, why, names: new Map([...(held ?? new Map<string, { name: string; value: string }>()).entries()].map(([id, v]) => [id, v.name])) };
}

function fillWith(text: string, value: MergeValue, why: (use: Use) => string | null): string {
  if (!text.includes('{{')) return text;
  return replaceMergeFields(text, ({ whole, field, fallback, index }) => {
    if (!postField(field)) return whole;
    const use = { field, fallback: fallback === undefined ? null : fallback.trim() };
    if (why(use) !== null) return whole;
    const found = value(use.field, mergeSpotAt(text, index));
    return found !== null && found !== undefined && found.trim() !== '' ? found : (use.fallback ?? '');
  });
}

export async function filledPost(
  context: ToolContext,
  content: PostContent,
  accountIds: readonly string[],
  values?: PostValues,
  commentTakers?: readonly string[],
): Promise<{ content: PostContent; problems: Problem[]; valueNames: Record<string, string> }> {
  const parts = partsOf(content, accountIds, commentTakers);
  if (!parts.some((p) => p.text.includes('{{'))) return { content, problems: [], valueNames: {} };
  const { value, why, names } = values ?? (await postValues(context, parts.map((p) => p.text), content.valueNames));
  const valueNames: Record<string, string> = {};
  for (const part of parts) {
    for (const use of usesIn(part.text)) {
      if (!isCustomValue(use.field)) continue;
      const id = use.field.trim().toLowerCase().slice(CUSTOM_VALUE_FIELD.length);
      const name = names.get(id) ?? content.valueNames?.[id];
      if (name !== undefined) valueNames[id] = name;
    }
  }
  const problems: Problem[] = [];
  for (const part of parts) {
    for (const use of usesIn(part.text)) {
      const message = why(use);
      if (message !== null && !problems.some((p) => p.path === part.path && p.message === message)) problems.push({ accountId: part.accountId, path: part.path, message });
    }
  }
  const fill = (text: string) => fillWith(text, value, why);
  const versions: PostContent['versions'] = {};
  for (const [id, v] of Object.entries(content.versions)) {
    const options: Options | undefined = v.options === undefined ? undefined : Object.fromEntries(Object.entries(v.options).map(([key, o]) => [key, typeof o === 'string' ? fill(o) : o]));
    versions[id] = {
      ...v,
      ...(v.text === undefined ? {} : { text: fill(v.text) }),
      ...(typeof v.firstComment === 'string' ? { firstComment: fill(v.firstComment) } : {}),
      ...(options === undefined ? {} : { options }),
    };
  }
  return { content: { ...content, text: fill(content.text), firstComment: content.firstComment === null ? null : fill(content.firstComment), versions }, problems, valueNames };
}

export async function filledProblems(context: ToolContext, content: PostContent, accounts: readonly Row[], networks: Networks): Promise<Problem[]> {
  return (await checkedAsSent(context, content, accounts, networks)).problems;
}

export async function checkedAsSent(context: ToolContext, content: PostContent, accounts: readonly Row[], networks: Networks): Promise<{ problems: Problem[]; valueNames: Record<string, string> }> {
  const filled = await filledPost(context, content, accounts.map((a) => a.id), undefined, commentTakers(networks, accounts));
  return { problems: [...filled.problems, ...checkPost(filled.content, accounts, networks)], valueNames: filled.valueNames };
}

export const withValueNames = (content: PostContent, valueNames: Record<string, string>): PostContent => (Object.keys(valueNames).length === 0 ? content : { ...content, valueNames });

export function postValueTools(): AnyTool[] {
  const preview = recordTool({
    name: 'social.posts.preview',
    title: 'Preview custom values in a post',
    description:
      "Fills the Sub-account's custom values into a post's texts as they would go out now, saving nothing: each text filled, and each of a post's merge fields it names that has nothing to fill it (a custom value this Sub-account does not hold, business hours or a phone it has none of without a fallback), with why. Such a post cannot be scheduled until fixed. Any other words between double braces (a Contact's field, {{SALE}}) are no field of a post's and go out as written. Also answers the merge fields a post takes here, for a composer to offer: each custom value ({{custom_values.<id>}}) with its name, {{business.hours}}, {{business.name}} and {{business.phone}}.",
    input: z.object({
      texts: listParam(z.string().max(10_000))
        .refine((all) => all.length <= 20, 'At most 20 texts.')
        .optional()
        .describe("The post's texts to fill (its words, first comment, each account's own words); none to read only the fields a post takes."),
    }),
    output: z.object({
      texts: z.array(z.object({ filled: z.string(), problems: z.array(z.object({ field: z.string(), message: z.string() })) })),
      fields: z.array(z.object({ name: z.string(), label: z.string() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: POST_VALUE_READS,
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A preview saves nothing.' },
    examples: [{ texts: ['Open {{business.hours}} at {{business.name}}.'] }, {}],
    handler: async (input, context) => {
      const asked = input.texts ?? [];
      const { value, why } = await postValues(context, asked);
      const texts = asked.map((text) => {
        const problems: { field: string; message: string }[] = [];
        for (const use of usesIn(text)) {
          const message = why(use);
          if (message !== null && !problems.some((p) => p.field === use.field)) problems.push({ field: use.field, message });
        }
        return { filled: fillWith(text, value, why), problems };
      });
      const listed = await context.tools.call('custom-values.list', {});
      const own = listed.ok ? (listed.data as { customValues: { id: string; name: string }[] }).customValues.map((v) => ({ name: `${CUSTOM_VALUE_FIELD}${v.id}`, label: v.name })) : [];
      return { texts, fields: [...own, { name: 'business.hours', label: 'Business hours' }, { name: 'business.name', label: 'Business name' }, { name: 'business.phone', label: 'Business phone' }] };
    },
  });
  return [preview];
}
