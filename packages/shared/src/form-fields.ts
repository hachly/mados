// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { isEmailShaped } from './email.ts';
import { isLocalDate } from './local-time.ts';
import { sameValue } from './same-value.ts';

export const FIELD_TYPES = ['text', 'email', 'phone', 'date', 'number', 'choice', 'checkbox', 'file', 'hidden', 'consent', 'payment', 'address', 'calculated', 'content'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const Condition = z.object({ field: z.string(), equals: z.unknown() });
export type Condition = z.infer<typeof Condition>;

const Money = z.object({ amountMicros: z.number().int(), currency: z.string() });

export const FormField = z.object({
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'A field key is letters, digits, hyphens and underscores, starting with a letter.'),
  label: z.string().trim().min(1).max(300),
  type: z.enum(FIELD_TYPES),
  mapTo: z.string().nullable().optional(),
  required: z.boolean().optional(),
  multiline: z.boolean().optional(),
  options: z.array(z.string()).max(200).optional(),
  prefillFrom: z.string().optional(),
  showWhen: Condition.optional(),
  requiredWhen: Condition.optional(),
  formula: z.string().max(500).optional(),
  consent: z.object({ channel: z.enum(['sms', 'email', 'whatsapp', 'call']), purpose: z.string(), wording: z.string(), checkedByDefault: z.boolean().optional() }).optional(),
  payment: z.object({ priceIds: z.array(z.string()).optional(), amount: Money.optional(), donation: z.object({ minimum: Money }).optional(), tax: z.boolean().optional() }).optional(),
  verify: z.boolean().optional(),
  terms: z.boolean().optional(),
  slide: z.number().int().optional(),
  scoring: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  text: z.string().max(5000).optional(),
  html: z.string().max(100_000).optional(),
  description: z.string().max(1000).optional(),
  pattern: z.string().optional(),
});
export type FormField = z.infer<typeof FormField>;

export function fieldsFor<const T extends readonly [FieldType, ...FieldType[]]>(types: T) {
  return FormField.extend({ type: z.enum(types) });
}

export function sameAnswer(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' ? a.trim().toLowerCase() === b.trim().toLowerCase() : sameValue(a, b);
}

export function holds(condition: Condition | undefined, answers: Readonly<Record<string, unknown>>): boolean {
  if (!condition) return true;
  return sameAnswer(answers[condition.field] ?? null, condition.equals);
}

export function shows(field: FormField, fields: readonly FormField[], answers: Readonly<Record<string, unknown>>, seen = new Set<string>()): boolean {
  if (!field.showWhen) return true;
  if (seen.has(field.key)) return false;
  seen.add(field.key);
  const parent = fields.find((f) => f.key === field.showWhen?.field);
  if (parent && !shows(parent, fields, answers, seen)) return false;
  return holds(field.showWhen, answers);
}

export const PATTERN_MAX = 200;
const PATTERNED: ReadonlySet<FieldType> = new Set(['text', 'email', 'phone']);

export const PATTERN_ANSWER_MAX = 1000;

function slowPattern(source: string): boolean {
  const open: boolean[] = [];
  const ambiguous = () => {
    if (open.length > 0) open[open.length - 1] = true;
  };
  let inClass = false;
  let afterAmbiguousGroup = false;
  let afterQuantifier = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      if (!inClass && /[1-9k]/.test(source[i + 1] ?? '')) return true;
      i++;
      afterAmbiguousGroup = false;
      afterQuantifier = false;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') inClass = true;
    if (c === '(') {
      open.push(false);
      if (source[i + 1] === '?') i++;
      afterAmbiguousGroup = false;
      afterQuantifier = false;
      continue;
    }
    if (c === ')') {
      const held = open.pop() ?? false;
      if (held) ambiguous();
      afterAmbiguousGroup = held;
      afterQuantifier = false;
      continue;
    }
    if (c === '|') ambiguous();
    const counted = c === '{' ? /^\{(\d+)(,\d*)?\}/.exec(source.slice(i)) : null;
    const ranged = c === '*' || c === '+' || (counted !== null && counted[2] !== undefined);
    const repeat = ranged || (counted !== null && Number(counted[1]) > 1);
    if (repeat && afterAmbiguousGroup) return true;
    if (ranged) ambiguous();
    if (c === '?' && !afterQuantifier) ambiguous();
    afterQuantifier = ranged || counted !== null || (c === '?' && !afterQuantifier);
    afterAmbiguousGroup = false;
  }
  return false;
}

function wholeAnswer(source: string): RegExp | null {
  if (source.length > PATTERN_MAX || slowPattern(source)) return null;
  for (const flags of ['u', '']) {
    try {
      new RegExp(source, flags);
      return new RegExp(`^(?:${source})$`, flags);
    } catch {
    }
  }
  return null;
}

export function wholeAnswerMatches(source: string, value: string): boolean {
  const words = value.trim();
  if (words.length > PATTERN_ANSWER_MAX) return false;
  const pattern = wholeAnswer(source);
  return pattern === null || pattern.test(words);
}

export function patternProblem(source: string): string | null {
  if (source.length > PATTERN_MAX) return `A pattern is at most ${PATTERN_MAX} characters.`;
  try {
    new RegExp(source, 'u');
  } catch {
    return `The pattern ${source} is not a regular expression that can be read.`;
  }
  if (slowPattern(source)) return 'The pattern repeats a part that can match in more than one way, such as (a+)+, (a|aa)+ or (aa?)+, or refers back to a group: write it without them, so checking an answer stays quick.';
  return null;
}

export function patternMatches(field: FormField, value: unknown): boolean {
  if (field.pattern === undefined || field.pattern === '' || typeof value !== 'string' || !PATTERNED.has(field.type)) return true;
  return wholeAnswerMatches(field.pattern, value);
}

export function patternMessage(field: FormField, value?: unknown): string {
  if (typeof value === 'string' && value.trim().length > PATTERN_ANSWER_MAX) return `${field.label} is at most ${PATTERN_ANSWER_MAX.toLocaleString('en')} characters.`;
  const help = field.description?.trim() ?? '';
  return help === '' ? `${field.label} doesn't match the format.` : `${field.label}: ${help}`;
}

const unanswered = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);

function answerTypeProblem(field: FormField, value: unknown): string | null {
  const choices = field.options ?? [];
  switch (field.type) {
    case 'email':
      return typeof value === 'string' && isEmailShaped(value.trim()) ? null : `Give an email address for ${field.label}.`;
    case 'number':
      return (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) ? null : `Give a number for ${field.label}.`;
    case 'date':
      return typeof value === 'string' && isLocalDate(value.slice(0, 10)) ? null : `Give a date for ${field.label}, such as 2026-11-04.`;
    case 'choice':
    case 'checkbox': {
      if (field.type === 'checkbox' && choices.length === 0) return typeof value === 'boolean' ? null : `Tick ${field.label} or leave it.`;
      const picked = Array.isArray(value) ? value : [value];
      return choices.length === 0 || picked.every((v) => choices.some((c) => sameAnswer(c, v))) ? null : `Pick one of ${choices.join(', ')} for ${field.label}.`;
    }
    case 'consent':
      return typeof value === 'boolean' ? null : `Tick ${field.label} or leave it.`;
    default:
      return null;
  }
}

export function answerProblems(fields: readonly FormField[], answers: Readonly<Record<string, unknown>>, options: { required: boolean }): { key: string; message: string }[] {
  const out: { key: string; message: string }[] = [];
  for (const field of fields) {
    if (field.type === 'content' || field.type === 'calculated') continue;
    if (!shows(field, fields, answers)) continue;
    const value = answers[field.key];
    if (unanswered(value)) {
      const required = field.type !== 'hidden' && (field.required === true || (field.requiredWhen !== undefined && holds(field.requiredWhen, answers)));
      if (options.required && required) out.push({ key: field.key, message: `Fill in ${field.label}.` });
      continue;
    }
    const problem = answerTypeProblem(field, value) ?? (patternMatches(field, value) ? null : patternMessage(field, value));
    if (problem !== null) out.push({ key: field.key, message: problem });
  }
  return out;
}
