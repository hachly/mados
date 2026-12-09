// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withOtherForms, isEmailShaped } from '@mados/shared';
import { SANE_YEARS, inSaneYears, isLocalDate } from '@mados/shared/local-time';
import { sameValue, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { derivedId, invalid, rows, type Place } from './util.ts';

export const FIELD_TYPES = [
  'text',
  'long-text',
  'number',
  'money',
  'date',
  'checkbox',
  'single-choice',
  'multiple-choice',
  'phone',
  'email',
  'link',
  'file',
  'calculated',
  'datetime',
  'users',
  'rich-text',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface Formula {
  op: 'sum' | 'difference' | 'days-between';
  fieldIds: string[];
}

export interface FieldCondition {
  fieldId: string;
  op: 'is' | 'not_empty' | 'more_than';
  value?: unknown;
}

export interface FieldDef {
  id: string;
  key: string;
  kind: string;
  name: string;
  type: FieldType;
  folderId: string;
  required: boolean;
  options: string[];
  optionImages: OptionImages;
  formula: Formula | null;
  condition: FieldCondition | null;
  deletedAt: string | null;
  version: number;
}

export type OptionImages = Record<string, { fileId: string; url: string }>;

export type IndexType = 'text' | 'number' | 'date' | 'boolean';

export function indexTypeOf(type: FieldType): IndexType {
  switch (type) {
    case 'number':
    case 'money':
    case 'calculated':
      return 'number';
    case 'date':
    case 'datetime':
      return 'date';
    case 'checkbox':
      return 'boolean';
    default:
      return 'text';
  }
}

export function fieldOut(def: FieldDef) {
  return {
    id: def.id,
    key: def.key,
    kind: def.kind,
    name: def.name,
    type: def.type,
    folderId: def.folderId,
    required: def.required,
    options: def.options,
    optionImages: def.optionImages,
    formula: def.formula,
    condition: def.condition,
  };
}

export function fieldSnapshot(def: FieldDef) {
  return { ...fieldOut(def), deletedAt: def.deletedAt };
}

interface FieldRow {
  id: string;
  key: string;
  kind: string;
  name: string;
  type: FieldType;
  folder_id: string;
  required: boolean;
  options: string[];
  option_images: OptionImages | null;
  formula: Formula | null;
  condition: FieldCondition | null;
  deleted_at: Date | null;
  version: string;
}

const FIELD_COLUMNS = 'id, key, kind, name, type, folder_id, required, options, option_images, formula, condition, deleted_at, version';

function toDef(row: FieldRow): FieldDef {
  return {
    id: row.id,
    key: row.key,
    kind: row.kind,
    name: row.name,
    type: row.type,
    folderId: row.folder_id,
    required: row.required,
    options: row.options,
    optionImages: row.option_images ?? {},
    formula: row.formula,
    condition: row.condition,
    deletedAt: row.deleted_at?.toISOString() ?? null,
    version: Number(row.version),
  };
}

export async function loadFields(db: ClientBase, place: Place, kind: string | null, options: { deleted?: boolean; lock?: boolean } = {}): Promise<FieldDef[]> {
  const found = await rows<FieldRow>(
    db,
    `SELECT ${FIELD_COLUMNS} FROM field_definitions
     WHERE sub_account_id = $1 AND account_id = $2 AND ($3::text IS NULL OR kind = $3) ${options.deleted ? '' : 'AND deleted_at IS NULL'}
     ORDER BY created_at, id ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, kind],
  );
  return found.map(toDef);
}

export async function loadField(db: ClientBase, place: Place, id: string, lock = false): Promise<FieldDef | null> {
  const found = await rows<FieldRow>(
    db,
    `SELECT ${FIELD_COLUMNS} FROM field_definitions WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return found[0] ? toDef(found[0]) : null;
}

export function defaultFolderId(place: Place, kind: string): string {
  return derivedId('field-folder', place.accountId, place.subAccountId, kind);
}

export const DEFAULT_FOLDER_NAME = 'General';

export async function ensureDefaultFolder(db: ClientBase, place: Place, kind: string): Promise<string> {
  const id = defaultFolderId(place, kind);
  await db.query(
    `INSERT INTO field_folders (sub_account_id, account_id, id, kind, name, position, is_default)
     VALUES ($1, $2, $3, $4, $5, 0, true) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, id, kind, DEFAULT_FOLDER_NAME],
  );
  return id;
}

export function hiddenKeys(defs: readonly FieldDef[], visibility: RecordVisibility): Set<string> {
  const hidden = withOtherForms(visibility.hiddenFields);
  const byId = new Map(defs.map((d) => [d.id, d]));
  const isHidden = (id: string) => {
    const def = byId.get(id);
    return def !== undefined && hidden.has(def.key);
  };
  for (let grew = true; grew; ) {
    grew = false;
    for (const def of defs) {
      if (hidden.has(def.key)) continue;
      const from = [...(def.formula?.fieldIds ?? []), ...(def.condition ? [def.condition.fieldId] : [])];
      if (from.some(isHidden)) {
        hidden.add(def.key);
        grew = true;
      }
    }
  }
  return hidden;
}

export async function hiddenFileFields(context: ToolContext, place: Place, kind: string): Promise<Set<string>> {
  if (context.visibility.hiddenFields.length === 0) return new Set();
  const defs = await loadFields(context.db as ClientBase, place, kind, { deleted: true });
  const hidden = hiddenKeys(defs, context.visibility);
  return new Set(defs.filter((d) => hidden.has(d.key)).map((d) => d.id));
}

const TYPE_WORDS: Record<FieldType, string> = {
  text: 'text',
  'long-text': 'long text',
  number: 'number',
  money: 'money',
  date: 'date',
  checkbox: 'checkbox',
  'single-choice': 'single choice',
  'multiple-choice': 'multiple choice',
  phone: 'phone',
  email: 'email',
  link: 'link',
  file: 'file',
  calculated: 'calculated',
  datetime: 'date and time',
  users: 'team members',
  'rich-text': 'formatted text',
};

function article(word: string): string {
  return /^[aeiou]/.test(word) ? 'an' : 'a';
}

export function checkValue(def: FieldDef, value: unknown, path: string): unknown {
  const word = TYPE_WORDS[def.type];
  const refuse = (detail: string) => invalid(path, `${def.name} is ${article(word)} ${word} field: ${detail}`);
  if (def.type === 'calculated') throw invalid(path, `${def.name} is calculated from other fields, so it is read-only.`);
  if (value === null) return null;
  switch (def.type) {
    case 'text':
    case 'long-text':
    case 'rich-text': {
      if (typeof value !== 'string') throw refuse('give text.');
      if (value.length > (def.type === 'text' ? 2048 : 50_000)) throw refuse('the text is too long.');
      return value;
    }
    case 'number':
    case 'money': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
      if (!Number.isFinite(n)) throw refuse(`${JSON.stringify(value)} is not a number${def.type === 'money' ? ', so it is not an amount of money' : ''}.`);
      return n;
    }
    case 'date': {
      if (typeof value !== 'string' || !isLocalDate(value.slice(0, 10)) || Number.isNaN(Date.parse(value))) throw refuse('give a date such as 2026-11-04.');
      if (!inSaneYears(value)) throw refuse(`give a date between the years ${SANE_YEARS.from} and ${SANE_YEARS.to}, such as 2026-11-04.`);
      return value.slice(0, 10);
    }
    case 'checkbox': {
      if (typeof value !== 'boolean') throw refuse('give true or false.');
      return value;
    }
    case 'single-choice': {
      const found = typeof value === 'string' ? def.options.find((o) => o.toLowerCase() === value.trim().toLowerCase()) : undefined;
      if (found === undefined) throw refuse(`${JSON.stringify(value)} is not one of its options: ${def.options.join(', ')}.`);
      return found;
    }
    case 'multiple-choice': {
      const list = Array.isArray(value) ? value : [value];
      const out: string[] = [];
      for (const item of list) {
        const found = typeof item === 'string' ? def.options.find((o) => o.toLowerCase() === item.trim().toLowerCase()) : undefined;
        if (found === undefined) throw refuse(`${JSON.stringify(item)} is not one of its options: ${def.options.join(', ')}.`);
        if (!out.includes(found)) out.push(found);
      }
      return out;
    }
    case 'email': {
      if (typeof value !== 'string' || !isEmailShaped(value.trim())) throw refuse('give an email address.');
      return value.trim().toLowerCase();
    }
    case 'phone': {
      if (typeof value !== 'string' || value.replace(/\D/g, '').length < 6) throw refuse('give a phone number.');
      return value.trim();
    }
    case 'link': {
      if (typeof value !== 'string' || !URL.canParse(value)) throw refuse('give a web address.');
      return value;
    }
    case 'file': {
      if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw refuse('give a file id from records.files.upload.');
      return value;
    }
    case 'datetime': {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) || !isLocalDate(value.slice(0, 10)) || Number.isNaN(Date.parse(value))) {
        throw refuse('give a date and time such as 2026-11-04T15:30:00Z.');
      }
      if (!inSaneYears(value)) throw refuse(`give a date and time between the years ${SANE_YEARS.from} and ${SANE_YEARS.to}, such as 2026-11-04T15:30:00Z.`);
      return new Date(value).toISOString();
    }
    case 'users': {
      const list = Array.isArray(value) ? value : [value];
      const out: string[] = [];
      for (const item of list) {
        if (typeof item !== 'string' || !/^[0-9a-f-]{36}$/i.test(item)) throw refuse('give User ids from users.list.');
        if (!out.includes(item)) out.push(item);
      }
      if (out.length > 50) throw refuse('give at most 50 team members.');
      return out;
    }
  }
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function withCalculated(defs: readonly FieldDef[], stored: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...stored };
  const calculated = defs.filter((d) => d.type === 'calculated' && d.formula !== null);
  for (const def of calculated) delete out[def.id];
  for (let pass = 0; pass <= calculated.length; pass++) {
    for (const def of calculated) {
      const formula = def.formula;
      if (!formula) continue;
      const inputs = formula.fieldIds.map((id) => out[id]);
      let value: number | null = null;
      if (formula.op === 'days-between') {
        const [a, b] = inputs.map((v) => (typeof v === 'string' ? Date.parse(v) : Number.NaN));
        if (a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b)) value = Math.round((b - a) / 86_400_000);
      } else {
        const numbers = inputs.map(numberOf);
        if (numbers.every((n) => n !== null)) {
          const [first = 0, ...rest] = numbers;
          value = formula.op === 'sum' ? numbers.reduce((s, n) => s + (n ?? 0), 0) : rest.reduce((s, n) => s - n, first);
        }
      }
      out[def.id] = value;
    }
  }
  return out;
}

export function valuesByKey(defs: readonly FieldDef[], stored: Readonly<Record<string, unknown>>, hidden: ReadonlySet<string>): Record<string, unknown> {
  const all = withCalculated(defs, stored);
  const out: Record<string, unknown> = {};
  for (const def of defs) {
    if (def.deletedAt !== null || hidden.has(def.key)) continue;
    out[def.key] = all[def.id] ?? null;
  }
  return out;
}

export function applyValues(
  defs: readonly FieldDef[],
  stored: Readonly<Record<string, unknown>>,
  given: Readonly<Record<string, unknown>>,
  hidden: ReadonlySet<string>,
  path = 'fields',
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...stored };
  for (const [key, value] of Object.entries(given)) {
    const def = defs.find((d) => d.key === key && d.deletedAt === null);
    if (!def || hidden.has(key)) throw invalid(`${path}.${key}`, `There is no field "${key}".`);
    const checked = checkValue(def, value, `${path}.${key}`);
    if (checked === null) delete next[def.id];
    else next[def.id] = checked;
  }
  return next;
}

export function conditionHolds(defs: readonly FieldDef[], def: FieldDef, values: Readonly<Record<string, unknown>>): boolean {
  const condition = def.condition;
  if (!condition) return true;
  const value = withCalculated(defs, values)[condition.fieldId];
  switch (condition.op) {
    case 'is':
      return sameValue(value ?? null, condition.value ?? null);
    case 'not_empty':
      return value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0);
    case 'more_than':
      return typeof value === 'number' && typeof condition.value === 'number' && value > condition.value;
  }
}

export function checkRequired(defs: readonly FieldDef[], values: Readonly<Record<string, unknown>>, path = 'fields', before?: Readonly<Record<string, unknown>>): void {
  const empty = (value: unknown) => value === undefined || value === null || value === '';
  for (const def of defs) {
    if (!def.required || def.deletedAt !== null || def.type === 'calculated') continue;
    if (!conditionHolds(defs, def, values)) continue;
    if (before !== undefined && empty(before[def.id])) continue;
    if (empty(values[def.id])) throw invalid(`${path}.${def.key}`, `${def.name} is required.`);
  }
}

function indexValue(def: FieldDef, value: unknown): { text?: string; number?: number; date?: string; boolean?: boolean }[] {
  if (value === null || value === undefined) return [];
  switch (indexTypeOf(def.type)) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? [{ number: value }] : [];
    case 'date':
      return typeof value === 'string' ? [{ date: value.slice(0, 10) }] : [];
    case 'boolean':
      return typeof value === 'boolean' ? [{ boolean: value }] : [];
    case 'text': {
      const list = Array.isArray(value) ? value : [value];
      return list.filter((v): v is string => typeof v === 'string').map((v) => ({ text: v.slice(0, 2000) }));
    }
  }
}

export async function reindex(db: ClientBase, place: Place, kind: string, records: readonly { id: string; fields: Readonly<Record<string, unknown>> }[], defs: readonly FieldDef[]): Promise<void> {
  if (records.length === 0) return;
  const live = defs.filter((d) => d.deletedAt === null && d.kind === kind);
  await db.query(`DELETE FROM custom_field_index WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND record_id = ANY ($4::uuid[])`, [
    place.subAccountId,
    place.accountId,
    kind,
    records.map((r) => r.id),
  ]);
  const values: Record<string, unknown>[] = [];
  for (const record of records) {
    const all = withCalculated(live, record.fields);
    for (const def of live) {
      indexValue(def, all[def.id]).forEach((v, position) => {
        values.push({
          field_id: def.id,
          record_id: record.id,
          position,
          index_type: indexTypeOf(def.type),
          value_text: v.text ?? null,
          value_number: v.number ?? null,
          value_date: v.date ?? null,
          value_boolean: v.boolean ?? null,
        });
      });
    }
  }
  if (values.length === 0) return;
  await db.query(
    `INSERT INTO custom_field_index (sub_account_id, account_id, field_id, record_id, position, kind, index_type,
       value_text, value_number, value_date, value_boolean)
     SELECT $1, $2, x.field_id, x.record_id, x.position, $3, x.index_type, x.value_text, x.value_number, x.value_date, x.value_boolean
     FROM jsonb_to_recordset($4::jsonb) AS x(field_id uuid, record_id uuid, position smallint, index_type text,
       value_text text, value_number numeric, value_date date, value_boolean boolean)`,
    [place.subAccountId, place.accountId, kind, JSON.stringify(values)],
  );
}

export async function reindexField(db: ClientBase, place: Place, kind: string, defs: readonly FieldDef[]): Promise<void> {
  const stored = await rows<{ record_id: string; fields: Record<string, unknown> }>(
    db,
    `SELECT s.record_id, s.fields FROM record_state s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.kind = $3 AND s.fields <> '{}'`,
    [place.subAccountId, place.accountId, kind],
  );
  for (let i = 0; i < stored.length; i += 1000) {
    await reindex(db, place, kind, stored.slice(i, i + 1000).map((r) => ({ id: r.record_id, fields: r.fields })), defs);
  }
}
