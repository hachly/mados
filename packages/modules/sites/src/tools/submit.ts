// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { EXAMPLE_ID, Id, actingUser, addOwnedFile, changed, dbOf, exportOwner, holdsJson, kept, listKey, notFound, one, placeOf, readCursor, readHolds, recordTool, rows, toCsv, unseenIds, usersByEmail, writeCursor, type FileOwner, type FilePut, type Place } from '@mados/record-core';
import { APPROVAL_DECIDED, APPROVAL_KIND } from '@mados/approvals';
import { isEmailShaped, withOtherForms } from '@mados/shared';
import { NO_FILL, renderPdf, resolveTokens, type BrandTheme } from '@mados/pages';
import { EventJobInput, ToolError, VISITOR_SENDS, countVisitorSends, readerAs, requireTurnstile, visitorPrompt, TurnstilePrompt, defineAttemptLimit, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { holds, patternMatches, patternMessage, shows, type FormField } from '@mados/shared/form-fields';
import { CONTACT_FIELDS, calculate, score, type Definition, type QuizResult } from '../forms/definition.ts';
import { SUBMISSION_REFERENCE, saleOf, taxAddress, type Sale } from '../forms/sale.ts';
import { SUBMISSION_KIND, SUBMISSION_SELECT, loadForm, loadSubmission, mappingOf, requireForm, submissionState, targetFields, type FormRow, type SubmissionRow } from '../forms/store.ts';
import { Instant } from '../schemas.ts';
import { refuse } from '../save.ts';
import { MODULE } from '../store.ts';
import type { ClientBase } from 'pg';
import { FORM_TOKEN } from './forms.ts';
import { OPTED_IN, SOLD, nextStepOf, optInOf, funnelStepOf, stepSaleOf, submissionVisit, touchOf, type FunnelStep, type StepSale } from '../visitors/opt-in.ts';
import { CLICK_KINDS, campaignOf, campaignPage, pageOnly, visitorPlace, type CampaignTouch, type Click } from '../visitors/place.ts';
import { joinDevice, submissionSource, visitorHosts } from '../visitors/site.ts';

export const SPAM_PER_MINUTE = 10;

const Money = z.object({ amountMicros: z.number().int(), currency: z.string() });
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const PHONE_CODE_MS = 10 * 60_000;
export const PHONE_CODE_DUE = 'sites.form.phone-code-due';
const PHONE_CODE_KIND = 'sites-phone-code';
export const PHONE_CODE_TRIES = defineAttemptLimit({
  name: 'sites.phone-code',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 3, pauseMs: 15 * 60_000, quietMs: 15 * 60_000 },
  past: 'refuse',
  onPass: 'reset',
  message: 'Too many wrong codes for this number: try again in a while.',
});
export const PHONE_CODE_SENDS = defineAttemptLimit({
  name: 'sites.phone-code-sends',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 60 * 60_000, quietMs: 60 * 60_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many codes were sent to this number: try again in an hour.',
});

export const PHONE_CODE_ADDRESS = defineAttemptLimit({
  name: 'sites.phone-code-address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 10, pauseMs: 60 * 60_000, quietMs: 10 * 60_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many codes were asked from here: try again in an hour.',
});

const SubmissionOut = z.object({
  id: Id,
  formId: Id,
  contactId: Id.nullable(),
  answers: z.record(z.string(), z.unknown()),
  pageUrl: z.string().nullable(),
  source: z.object({ referrer: z.string().nullable(), utm: z.record(z.string(), z.string()), click: z.object({ id: z.string(), kind: z.enum(CLICK_KINDS) }).nullable() }),
  status: z.enum(['finished', 'partial', 'spam']),
  orderId: Id.nullable(),
  at: Instant,
});

function liveDefinition(row: FormRow, now: number): Definition {
  const closed = (message: string | null): never => {
    throw new ToolError({ code: 'forbidden', message: message ?? 'This form is closed.' });
  };
  if (row.live === null) throw notFound();
  const live = row.live;
  if (!row.open) return closed(live.closedMessage ?? 'This form is closed.');
  if (live.opensAt !== null && Date.parse(live.opensAt) > now) closed(live.closedMessage);
  if (live.closesAt !== null && Date.parse(live.closesAt) <= now) closed(live.closedMessage);
  return live;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function checkAnswers(definition: Definition, raw: Readonly<Record<string, unknown>>, partial: boolean): { answers: Record<string, unknown>; calculated: Record<string, unknown> } {
  const fields = definition.fields;
  const given: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(raw, field.key) && field.type !== 'calculated' && field.type !== 'content') given[field.key] = raw[field.key];
  const answers: Record<string, unknown> = {};
  const problems: { path: string; message: string }[] = [];
  const reached = slidesReached(definition, given);
  for (const field of fields) {
    if (field.type === 'calculated' || field.type === 'content') continue;
    if (!shows(field, fields, given)) continue;
    if (reached !== null && !reached.has(Math.min(Math.max(field.slide ?? 0, 0), definition.slides.length - 1))) continue;
    const value = given[field.key];
    const unticked = field.type === 'checkbox' && field.options === undefined && value === false;
    const empty = value === undefined || value === null || value === '' || unticked || (Array.isArray(value) && value.length === 0);
    const required = field.required === true || (field.requiredWhen !== undefined && holds(field.requiredWhen, given));
    if (empty) {
      if (required && !partial && field.type !== 'consent') problems.push({ path: `answers.${field.key}`, message: `${field.label} is required.` });
      continue;
    }
    const problem = typeProblem(field, value) ?? (patternMatches(field, value) ? null : patternMessage(field, value));
    if (problem) problems.push({ path: `answers.${field.key}`, message: problem });
    else answers[field.key] = typeof value === 'string' ? value.trim() : value;
  }
  if (problems.length > 0) refuse(problems);
  const calculated: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.type !== 'calculated' || field.formula === undefined || !shows(field, fields, answers)) continue;
    const value = calculate(field.formula, answers);
    if (value !== null) {
      calculated[field.key] = value;
      answers[field.key] = value;
    }
  }
  return { answers, calculated };
}

function slidesReached(definition: Definition, answers: Readonly<Record<string, unknown>>): Set<number> | null {
  const slides = definition.slides;
  if (slides.length === 0) return null;
  const reached = new Set<number>();
  for (let at = 0; at < slides.length && !reached.has(at); ) {
    reached.add(at);
    const jump = (slides[at]?.jumpTo ?? []).find((j) => j.when === null || holds(j.when, answers));
    const to = jump ? slides.findIndex((s) => s.id === jump.slide) : -1;
    at = to > at ? to : at + 1;
  }
  return reached;
}

function typeProblem(field: FormField, value: unknown): string | null {
  switch (field.type) {
    case 'email':
      return typeof value === 'string' && isEmailShaped(value.trim()) ? null : `${field.label} must be an email address.`;
    case 'phone':
      return typeof value === 'string' && /^\+?[0-9 ()./-]{6,20}$/.test(value.trim()) ? null : `${field.label} must be a phone number.`;
    case 'date':
      return typeof value === 'string' && DATE.test(value.trim()) && !Number.isNaN(Date.parse(value)) ? null : `${field.label} must be a date such as 2026-05-01.`;
    case 'number':
      return (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) ? null : `${field.label} must be a number.`;
    case 'choice': {
      const options = field.options ?? [];
      const values = Array.isArray(value) ? value : [value];
      return options.length === 0 || values.every((v) => typeof v === 'string' && options.includes(v)) ? null : `${field.label} must be one of: ${options.join(', ')}.`;
    }
    case 'checkbox':
    case 'consent':
      if (field.type === 'checkbox' && field.options !== undefined) {
        const options = field.options;
        return Array.isArray(value) && value.every((v) => typeof v === 'string' && options.includes(v)) ? null : `${field.label} must be among: ${options.join(', ')}.`;
      }
      return typeof value === 'boolean' || (Array.isArray(value) && value.every((v) => typeof v === 'string')) ? null : `${field.label} must be ticked or not.`;
    case 'payment':
      return null;
    case 'address':
      return typeof value === 'string' || (typeof value === 'object' && value !== null && !Array.isArray(value)) ? null : `${field.label} must be an address.`;
    default:
      return typeof value === 'string' || typeof value === 'number' ? null : `${field.label} must be text.`;
  }
}

export function contactValues(definition: Definition, answers: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const fields: Record<string, unknown> = {};
  for (const field of definition.fields) {
    const value = answers[field.key];
    if (value === undefined || !field.mapTo?.startsWith('contact.')) continue;
    const target = field.mapTo.slice('contact.'.length);
    if (target === 'name' && typeof value === 'string') {
      const [first, ...rest] = value.trim().split(/\s+/);
      if (first) values['firstName'] = first;
      if (rest.length > 0) values['lastName'] = rest.join(' ');
    } else if (['firstName', 'lastName', 'email', 'phone', 'companyName', 'city', 'dateOfBirth'].includes(target)) values[target] = typeof value === 'string' ? value : JSON.stringify(value);
    else fields[target] = field.type === 'number' && typeof value === 'string' ? Number(value) : value;
  }
  if (Object.keys(fields).length > 0) values['fields'] = fields;
  return values;
}


const submissionOut = (row: SubmissionRow, hidden: ReadonlySet<string>): z.input<typeof SubmissionOut> => ({
  id: row.id,
  formId: row.form_id,
  contactId: row.contact_id,
  answers: Object.fromEntries(Object.entries(row.answers).filter(([key]) => !hidden.has(key))),
  pageUrl: pageOnly(row.page_url),
  source: { referrer: typeof row.source.referrer === 'string' ? row.source.referrer : null, utm: row.source.utm ?? {}, click: row.source.click ?? null },
  status: row.status,
  orderId: row.order_id,
  at: row.created_at.toISOString(),
});

function hiddenAnswers(context: ToolContext, form: Pick<FormRow, 'draft' | 'live'>, row: Pick<SubmissionRow, 'answers' | 'mapped'>): Set<string> {
  const hidden = withOtherForms(context.visibility.hiddenFields);
  const hides = (target: string) => targetFields(target).some((f) => hidden.has(f));
  const out = new Set<string>();
  if (row.mapped !== null) {
    for (const [key, target] of Object.entries(row.mapped)) if (hides(target)) out.add(key);
    return out;
  }
  const fields = [...form.draft.fields, ...(form.live?.fields ?? [])];
  for (const field of fields) if (field.mapTo?.startsWith('contact.') && hides(field.mapTo.slice('contact.'.length))) out.add(field.key);
  if (context.visibility.hiddenFields.length > 0) {
    const known = new Set(fields.map((f) => f.key));
    for (const key of Object.keys(row.answers)) if (!known.has(key)) out.add(key);
  }
  return out;
}

async function answersFor(context: ToolContext, place: Place, form: FormRow, row: SubmissionRow, userId: string): Promise<{ key: string; label: string; value: string }[] | null> {
  const reader = await readerAs(context, { kind: 'user', id: userId }, 'sites.submissions.get');
  if (reader === null || !((await reader.mayDo?.(MODULE, 'view')) ?? false)) return null;
  if (row.contact_id !== null && (await unseenIds(reader, place, [row.contact_id])).has(row.contact_id)) return null;
  return shownAnswers(form, row.answers, hiddenAnswers(reader, form, row));
}

export interface Finished {
  id: string;
  contactId: string | null;
  answers: Record<string, unknown>;
  pageUrl: string | null;
  source: { referrer: string | null; utm: Record<string, string>; click?: Click | null };
  result: QuizResult | null;
  idempotencyKey: string | null;
  deviceHash: string | null;
  country: string | null | undefined;
  contactMade: boolean;
  clientHash: string | null;
  orderId: string | null;
  sale?: StepSale | null;
  mapped: Record<string, string> | null;
  siteKey?: string;
  joinDevice?: boolean;
}

interface FromVisit {
  optIn: Record<string, string | null> | null;
  touch: CampaignTouch | null;
  contactMade: boolean;
}

export async function saveFinished(context: ToolContext, deps: Pick<Deps, 'sitesDomain'>, form: Pick<FormRow, 'id' | 'kind' | 'name'>, definition: Definition, sub: Finished, now: string): Promise<void> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  await db.query(
    `INSERT INTO sites_submissions (sub_account_id, account_id, id, form_id, contact_id, answers, page_url, source, status, slide, result, idempotency_key, device_hash, client_hash, order_id, mapped, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'finished', $9, $10, $11, $12, $13, $14, $15, $16, $16)`,
    [place.subAccountId, place.accountId, sub.id, form.id, sub.contactId, JSON.stringify(sub.answers), pageOnly(sub.pageUrl), JSON.stringify(sub.source), Object.keys(sub.answers).length, sub.result === null ? null : JSON.stringify(sub.result), sub.idempotencyKey, sub.deviceHash, sub.clientHash, sub.orderId, sub.mapped === null ? null : JSON.stringify(sub.mapped), now],
  );
  changed(context, SUBMISSION_KIND, sub.id, null, { value: { deletedAt: null }, version: 1 });
  if (sub.joinDevice === true && sub.deviceHash !== null && sub.contactId !== null) await joinDevice(db, place, sub.deviceHash, sub.contactId);
  const visit = await submissionVisit(db, place, deps.sitesDomain, now, sub.pageUrl, { hash: sub.deviceHash, country: sub.country }, sub.siteKey);
  submitted(context, form, definition, sub, { optIn: await optInOf(db, place, now, sub, visit), touch: touchOf(visit, sub.pageUrl, sub.source.referrer), contactMade: sub.contactMade });
  const sold = stepSaleOf(now, sub, sub.sale ?? null);
  if (sold !== null) context.activity.event({ type: SOLD, schemaVersion: 1, ...(sub.contactId !== null ? { recordKind: 'contact', recordId: sub.contactId } : {}), data: sold });
}

export const EMAIL_DUE = 'sites.form.email-due';

function submitted(
  context: ToolContext,
  form: Pick<FormRow, 'id' | 'kind' | 'name'>,
  definition: Definition,
  sub: Pick<Finished, 'id' | 'contactId' | 'answers' | 'pageUrl' | 'source' | 'result' | 'orderId'>,
  visit: FromVisit,
): void {
  if (definition.emailTo.length > 0) context.activity.event({ type: EMAIL_DUE, schemaVersion: 1, recordKind: SUBMISSION_KIND, recordId: sub.id, data: { formId: form.id } });
  const contactId = sub.contactId;
  const terms = definition.fields.find((f) => f.type === 'checkbox' && f.terms === true);
  context.activity.event({
    type: 'sites.form.submitted',
    schemaVersion: 1,
    ...(contactId !== null ? { recordKind: 'contact', recordId: contactId } : {}),
    data: {
      formId: form.id,
      kind: form.kind,
      contactId,
      submissionId: sub.id,
      answers: sub.answers as Record<string, never>,
      page: pageOnly(sub.pageUrl),
      click: sub.source.click ? { id: sub.source.click.id, kind: sub.source.click.kind } : null,
      touch: visit.touch as Record<string, never> | null,
      contactMade: visit.contactMade,
      ...(terms !== undefined ? { termsAccepted: sub.answers[terms.key] === true || sub.answers[terms.key] === 'true' } : {}),
      ...(sub.orderId !== null ? { orderId: sub.orderId } : {}),
      ...(sub.result !== null ? { score: sub.result.score, category: sub.result.category } : {}),
      ...(definition.notify.length > 0 ? { notify: { userIds: definition.notify, kind: 'form', title: `New ${form.kind} submission: ${form.name}`, body: 'Someone submitted it.', ...(contactId !== null ? { recordId: contactId } : {}) } } : {}),
    },
  });
  if (visit.optIn !== null && contactId !== null) context.activity.event({ type: OPTED_IN, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: visit.optIn });
}

interface WaitingRow {
  id: string;
  form_id: string;
  checkout_id: string;
  contact_id: string | null;
  answers: Record<string, unknown>;
  page_url: string | null;
  source: { referrer?: string | null; utm?: Record<string, string>; click?: Click | null; contactMade?: boolean; quantity?: number; step?: FunnelStep | null; page?: string | null };
  result: Finished['result'];
  mapped: Record<string, string> | null;
  idempotency_key: string | null;
  device_hash: string | null;
  client_hash: string | null;
  total: { amountMicros: number; currency: string };
  tax: { amountMicros: number; currency: string };
  paid_at: Date | null;
}

const WAITING_SELECT = 'SELECT id, form_id, checkout_id, contact_id, answers, page_url, source, result, mapped, idempotency_key, device_hash, client_hash, total, tax, paid_at FROM sites_form_checkouts';

type Money = z.infer<typeof Money>;

export const EXPORT_OWNER = 'sites-submissions-export';

export const exportOwners: Readonly<Record<string, FileOwner>> = {
  [EXPORT_OWNER]: exportOwner({
    right: { module: MODULE, action: 'export' },
    async find(context, place, ownerId) {
      const db = dbOf(context);
      const made = await one<{ form_id: string; holds: unknown; created_by_kind: string; created_by_id: string; created_for: string | null }>(
        db,
        'SELECT form_id, holds, created_by_kind, created_by_id, created_for FROM sites_submission_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, ownerId],
      );
      if (made === undefined) return null;
      const form = await one(db, 'SELECT 1 FROM sites_forms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, made.form_id]);
      if (form === undefined) return null;
      return { madeBy: { kind: made.created_by_kind, id: made.created_by_id, for: made.created_for }, holds: readHolds(made.holds) };
    },
  }),
};

async function accountUserEmails(db: ClientBase, place: Place, emails: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e !== ''))];
  if (wanted.length === 0) return new Set();
  return new Set((await rows<{ email: string }>(db, 'SELECT lower(email) AS email FROM users WHERE account_id = $1 AND lower(email) = ANY ($2::text[])', [place.accountId, wanted])).map((r) => r.email));
}

async function shownSubmission(context: ToolContext, db: ClientBase, place: Place, row: SubmissionRow): Promise<{ form: FormRow; hidden: Set<string> }> {
  if (row.contact_id !== null && (await unseenIds(context, place, [row.contact_id])).has(row.contact_id)) throw notFound();
  const form = await requireForm(db, place, row.form_id);
  return { form, hidden: hiddenAnswers(context, form, row) };
}

async function visibleSubmissions(context: ToolContext, db: ClientBase, place: Place, formId: string, filter: { trash: boolean; from: string | null; to: string | null }): Promise<SubmissionRow[]> {
  const all = await rows<SubmissionRow>(
    db,
    `${SUBMISSION_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND (deleted_at IS NOT NULL) = $4
       AND ($5::timestamptz IS NULL OR created_at >= $5) AND ($6::timestamptz IS NULL OR created_at <= $6) ORDER BY created_at DESC, id DESC`,
    [place.subAccountId, place.accountId, formId, filter.trash, filter.from, filter.to],
  );
  const contacts = [...new Set(all.map((r) => r.contact_id).filter((id): id is string => id !== null))];
  const hidden = await unseenIds(context, place, contacts);
  return all.filter((r) => r.contact_id === null || !hidden.has(r.contact_id));
}

function answerText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.join(', ');
  return JSON.stringify(value);
}

function shownAnswers(form: Pick<FormRow, 'draft' | 'live'>, answers: Readonly<Record<string, unknown>>, hidden: ReadonlySet<string>): { key: string; label: string; value: string }[] {
  const fields = [...(form.live?.fields ?? []), ...form.draft.fields];
  const labels = new Map<string, string>();
  for (const field of fields) if (!labels.has(field.key)) labels.set(field.key, field.label);
  const keys = [...labels.keys(), ...Object.keys(answers).filter((k) => !labels.has(k))];
  return keys.filter((key) => !hidden.has(key) && Object.hasOwn(answers, key)).map((key) => ({ key, label: labels.get(key) ?? key, value: answerText(answers[key]) }));
}

async function submissionPdf(context: ToolContext, form: Pick<FormRow, 'name' | 'draft' | 'live'>, row: SubmissionRow, hidden: ReadonlySet<string>): Promise<string> {
  const plain = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\{\{/g, '{ {');
  const line = (text: string) => ({ type: 'text', props: { text: plain(text) } });
  const theme = await context.tools.call('brands.theme.get', {});
  const { bytes } = await renderPdf(
    {
      format: 1,
      kind: 'print',
      body: [
        {
          type: 'section',
          children: [
            { type: 'heading', props: { text: plain(form.name), level: 1 } },
            line(`Submitted ${row.created_at.toISOString().replace('T', ' ').slice(0, 16)} UTC`),
            ...(pageOnly(row.page_url) !== null ? [line(`Page: ${pageOnly(row.page_url) ?? ''}`)] : []),
            ...Object.entries(row.source.utm ?? {}).map(([k, v]) => line(`${k}: ${v}`)),
            ...shownAnswers(form, row.answers, hidden).map((a) => line(`${a.label}: ${a.value}`)),
          ],
        },
      ],
    },
    { title: form.name, owner: placeOf(context.tenant).subAccountId, savedAt: row.created_at.toISOString(), tokens: resolveTokens(theme.ok ? (theme.data as BrandTheme) : null), fill: NO_FILL },
  );
  return bytes.toString('base64');
}

async function finishWaiting(context: ToolContext, deps: Pick<Deps, 'sitesDomain'>, waiting: WaitingRow, orderId: string | null, now: string): Promise<void> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const form = await requireForm(db, place, waiting.form_id);
  await db.query('UPDATE sites_form_checkouts SET paid_at = $4, order_id = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, waiting.id, now, orderId]);
  await saveFinished(
    context,
    deps,
    form,
    form.live ?? form.draft,
    {
      id: waiting.id,
      contactId: waiting.contact_id,
      answers: waiting.answers,
      pageUrl: waiting.source.page ?? waiting.page_url,
      source: { referrer: typeof waiting.source.referrer === 'string' ? waiting.source.referrer : null, utm: waiting.source.utm ?? {}, click: waiting.source.click ?? null },
      result: waiting.result,
      idempotencyKey: waiting.idempotency_key,
      deviceHash: waiting.device_hash,
      country: undefined,
      contactMade: waiting.source.contactMade === true,
      clientHash: waiting.client_hash,
      orderId,
      sale: waiting.source.step ? { step: waiting.source.step, orderId, total: waiting.total, quantity: waiting.source.quantity ?? 1 } : null,
      mapped: waiting.mapped,
    },
    now,
  );
}

async function sendingGrant(db: ClientBase, place: Place, deps: Deps, form: Definition, pageUrl: string | null): Promise<string | null> {
  let host: string | null;
  try {
    host = pageUrl === null ? null : new URL(pageUrl).hostname.toLowerCase();
  } catch {
    host = null;
  }
  if (host !== null) {
    const suffix = `.${deps.sitesDomain.toLowerCase()}`;
    const key = host.endsWith(suffix) ? host.slice(0, -suffix.length) : null;
    const framing =
      key !== null && !key.includes('.')
        ? await one<{ grant: string | null }>(db, `SELECT live->>'grantId' AS grant FROM sites_projects WHERE sub_account_id = $1 AND account_id = $2 AND site_key = $3 AND live IS NOT NULL AND deleted_at IS NULL`, [place.subAccountId, place.accountId, key])
        : await one<{ grant: string | null }>(
            db,
            `SELECT p.live->>'grantId' AS grant FROM sites_domains d JOIN sites_projects p ON p.sub_account_id = d.sub_account_id AND p.account_id = d.account_id AND p.id = d.project_id
              WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.status = 'verified' AND (d.host = $3 OR 'www.' || d.host = $3) AND p.live IS NOT NULL AND p.deleted_at IS NULL LIMIT 1`,
            [place.subAccountId, place.accountId, host],
          );
    if (framing?.grant) return framing.grant;
  }
  return form.publishedUnder ?? null;
}

export function submitTools(deps: Deps & { files: FilePut | null }): AnyTool[] {
  const visitorOnly = ['visitor'] as const;

  const open = recordTool({
    name: 'sites.forms.open',
    title: 'Open a form as a visitor',
    description: "What a visitor's device gets when a published form loads: whether it is open (and its closed message), its fields, what to prefill (only on a device that submitted before, from its own answers) and a partial survey to resume. If the answer includes turnstile, render that siteKey with its action and cData, keep Visitor-Session, and send a fresh proof as the Turnstile-Response header on each sites.forms.submit call.",
    input: z.object({ id: Id, deviceToken: z.string().max(200).optional(), pageUrl: z.string().max(2000).optional() }),
    output: z.object({
      open: z.boolean(),
      turnstile: TurnstilePrompt.optional(),
      closedMessage: z.string().nullable(),
      fields: z.array(z.record(z.string(), z.unknown())),
      prefill: z.record(z.string(), z.unknown()),
      resume: z.object({ responseId: Id, slide: z.number().int(), answers: z.record(z.string(), z.unknown()) }).nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: [...visitorOnly],
    visitor: { token: (input) => ({ kind: FORM_TOKEN, value: input.id }), allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { forms: true }) },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireForm(db, place, input.id);
      let definition: Definition;
      try {
        definition = liveDefinition(row, deps.now());
      } catch (error) {
        if (error instanceof ToolError && error.body.code === 'forbidden') return { open: false, closedMessage: row.live?.closedMessage ?? 'This form is closed.', fields: [], prefill: {}, resume: null };
        throw error;
      }
      const fields: Record<string, unknown>[] = definition.fields.map((f) => ({ ...f }));
      const prefill: Record<string, unknown> = {};
      let resume: { responseId: string; slide: number; answers: Record<string, unknown> } | null = null;
      if (input.deviceToken !== undefined) {
        const device = sha(input.deviceToken);
        const last = await one<SubmissionRow>(db, `${SUBMISSION_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND device_hash = $4 AND deleted_at IS NULL AND status <> 'spam' ORDER BY created_at DESC LIMIT 1`, [place.subAccountId, place.accountId, row.id, device]);
        if (last) {
          for (const field of definition.fields) if (field.mapTo?.startsWith('contact.') && last.answers[field.key] !== undefined && field.type !== 'consent' && field.type !== 'payment') prefill[field.key] = last.answers[field.key];
          if (last.status === 'partial') resume = { responseId: last.id, slide: last.slide, answers: last.answers };
        }
      }
      if (input.pageUrl !== undefined) {
        try {
          const params = new URL(input.pageUrl).searchParams;
          for (const field of definition.fields) if (field.prefillFrom !== undefined && params.has(field.prefillFrom) && prefill[field.key] === undefined) prefill[field.key] = params.get(field.prefillFrom);
        } catch {
        }
      }
      return { ...(deps.turnstile ? { turnstile: visitorPrompt(deps.turnstile, context, 'form_submit') } : {}), open: true, closedMessage: null, fields, prefill, resume };
    },
  });

  const submit = recordTool({
    name: 'sites.forms.submit',
    title: 'Submit a form',
    description:
      "A visitor's answers to a published form, survey or quiz, checked again on our server: conditions decide which fields count, calculations and scores are worked out here, required fields and types are checked. The Contact is matched by email or phone, or made, unless the form is contactless; ticked consent boxes reach the consent ledger. partial saves a survey or quiz as it goes (responseId continues it; a quiz is scored when finished); idempotencyKey saves a double press once. A form that sells answers awaiting-payment with the checkout to pay (payments.checkouts.complete), its total and tax: catalogue prices the field offers (a payment answer names them: true, a price id, or { priceId, quantity }), its fixed amount, or a donation ({ amountMicros, currency }) at or above its minimum; a taxed one needs address (country and postcode); couponCode applies a coupon. The submission is saved once the payment succeeds; a total of zero is saved at once, with no card.",
    input: z.object({
      formId: Id,
      answers: z.record(z.string(), z.unknown()),
      pageUrl: z.string().max(2000).optional(),
      referrer: z.string().max(2000).optional(),
      deviceToken: z.string().max(200).optional(),
      idempotencyKey: z.string().max(200).optional(),
      partial: z.boolean().optional(),
      responseId: Id.optional(),
      phoneCode: z.string().max(20).optional(),
      couponCode: z.string().max(100).optional(),
      address: z.record(z.string(), z.unknown()).optional(),
      score: z.number().optional(),
    }),
    output: z.object({
      status: z.enum(['saved', 'partial', 'spam', 'awaiting-payment', 'awaiting-code', 'awaiting-confirmation']),
      submissionId: Id.nullable(),
      responseId: Id.nullable(),
      contactId: Id.nullable(),
      deviceToken: z.string(),
      checkoutId: Id.nullable(),
      payUrl: z.string().nullable(),
      total: Money.nullable(),
      tax: Money.nullable(),
      result: z
        .object({
          score: z.number().nullable(),
          category: z.string().nullable(),
          message: z.string(),
          url: z.string().nullable(),
          max: z.number().nullable().optional(),
          title: z.string().nullable().optional(),
          colour: z.string().nullable().optional(),
          button: z.object({ text: z.string(), url: z.string() }).nullable().optional(),
        })
        .nullable(),
      calculated: z.record(z.string(), z.unknown()),
    }),
    notShownOnce: ['deviceToken'],
    tables: ['sites_submissions', 'sites_phone_codes'],
    actionClass: 'irreversible',
    undo: { none: 'A submission is taken out with sites.submissions.delete.' },
    permission: { module: MODULE, action: 'create' },
    principals: [...visitorOnly],
    visitor: {
      ...(deps.turnstile ? { turnstile: true } : {}),
      token: (input) => ({ kind: FORM_TOKEN, value: input.formId }),
      allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps, { forms: true }),
      mayCall: ['contacts.upsert', 'consent.record', 'payments.checkouts.create', 'payments.checkouts.complete'],
    },
    attemptLimits: [PHONE_CODE_TRIES, PHONE_CODE_SENDS, PHONE_CODE_ADDRESS, ...VISITOR_SENDS],
    examples: [{ formId: EXAMPLE_ID, answers: { email: 'ada@example.com' } }],
    handler: async (input, context) => {
      await requireTurnstile(deps.turnstile, context, 'form_submit');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireForm(db, place, input.formId);
      const definition = liveDefinition(row, deps.now());
      const deviceToken = input.deviceToken ?? randomBytes(24).toString('base64url');
      const empty = { submissionId: null, responseId: null, contactId: null, deviceToken, checkoutId: null, payUrl: null, total: null, tax: null, result: null, calculated: {} };
      if (input.idempotencyKey !== undefined) {
        const again = await one<SubmissionRow>(db, `${SUBMISSION_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND idempotency_key = $4`, [place.subAccountId, place.accountId, row.id, input.idempotencyKey]);
        if (again) return kept(context, { ...empty, status: again.status === 'spam' ? ('spam' as const) : again.status === 'partial' ? ('partial' as const) : ('saved' as const), submissionId: again.id, responseId: again.status === 'partial' ? again.id : null, result: again.result ? { ...again.result, url: null } : null });
        const waiting = await one<WaitingRow>(db, `${WAITING_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND idempotency_key = $4 AND paid_at IS NULL`, [place.subAccountId, place.accountId, row.id, input.idempotencyKey]);
        if (waiting) return kept(context, { ...empty, status: 'awaiting-payment' as const, checkoutId: waiting.checkout_id, total: waiting.total, tax: waiting.tax });
      }
      const partial = input.partial === true && (row.kind === 'survey' || row.kind === 'quiz');
      const { answers, calculated } = checkAnswers(definition, input.answers, partial);
      const id = uuidv7();
      let sale: Sale | null = null;
      let address: ReturnType<typeof taxAddress>['address'] = null;
      if (!partial && definition.fields.some((f) => f.type === 'payment')) {
        const worked = saleOf(definition, answers, id);
        const problems = [...worked.problems];
        if (worked.sale.items.length > 0 && worked.sale.taxed) {
          const given = input.address ?? definition.fields.filter((f) => f.type === 'address').map((f) => answers[f.key]).find((v) => v !== undefined);
          const checked = taxAddress(given);
          for (const item of checked.problems) problems.push(item);
          address = checked.address;
        }
        if (problems.length > 0) refuse(problems);
        Object.assign(answers, worked.sale.answers);
        if (worked.sale.items.length > 0) sale = worked.sale;
      }
      const checked = partial ? undefined : definition.fields.find((f) => f.type === 'phone' && f.verify === true && typeof answers[f.key] === 'string' && String(answers[f.key]).trim() !== '');
      if (checked !== undefined && !definition.contactless) {
        const phone = String(answers[checked.key]).replace(/[^0-9+]/g, '');
        const key = `${row.id}:${phone}`;
        const typed = input.phoneCode?.trim() ?? '';
        if (typed === '') {
          if (context.clientAddress) await context.attempts.count(PHONE_CODE_ADDRESS, context.clientAddress);
          await context.attempts.count(PHONE_CODE_SENDS, key);
          const refused = await countVisitorSends(context, [phone]);
          if (refused !== null) throw refused;
          const upserted = await context.tools.call('contacts.upsert', { phone, source: `Form: ${row.name}`, updatesMatched: true });
          if (!upserted.ok) throw new ToolError(upserted.error);
          const codeId = uuidv7();
          await db.query(
            `INSERT INTO sites_phone_codes (sub_account_id, account_id, id, form_id, contact_id, phone, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [place.subAccountId, place.accountId, codeId, row.id, (upserted.data as { contact: { id: string } }).contact.id, phone, new Date(deps.now() + PHONE_CODE_MS), now],
          );
          context.activity.event({ type: PHONE_CODE_DUE, schemaVersion: 1, recordKind: PHONE_CODE_KIND, recordId: codeId, data: { formId: row.id } });
          return { ...empty, status: 'awaiting-code' as const, calculated };
        }
        await context.attempts.count(PHONE_CODE_TRIES, key);
        const code = await one<{ id: string; code_hash: string; expires_at: Date; used_at: Date | null }>(
          db,
          `SELECT id, code_hash, expires_at, used_at FROM sites_phone_codes WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND phone = $4 AND code_hash IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
          [place.subAccountId, place.accountId, row.id, phone],
        );
        if (!code || code.code_hash !== sha(typed)) refuse([{ path: 'phoneCode', message: 'That code is wrong.' }]);
        if (code.used_at !== null || code.expires_at.getTime() <= deps.now()) refuse([{ path: 'phoneCode', message: 'That code no longer works: ask for a new one.' }]);
        await context.attempts.passed(PHONE_CODE_TRIES, key);
        await db.query('UPDATE sites_phone_codes SET used_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, code.id, now]);
      }
      const result = row.kind === 'quiz' && !partial ? score(definition, answers) : null;
      const client = context.clientAddress ? sha(`${context.clientAddress}`) : null;
      let spam = false;
      if (client !== null) {
        const recent = await one<{ n: string }>(db, `SELECT count(*)::text AS n FROM sites_submissions WHERE sub_account_id = $1 AND account_id = $2 AND form_id = $3 AND client_hash = $4 AND created_at > $5::timestamptz - interval '1 minute'`, [place.subAccountId, place.accountId, row.id, client, now]);
        spam = Number(recent?.n ?? 0) >= SPAM_PER_MINUTE;
      }
      let contactId: string | null = null;
      let contactMade = false;
      const unproven = partial && definition.fields.some((f) => f.type === 'phone' && f.verify === true);
      if (!spam && !definition.contactless && !unproven) {
        const values = contactValues(definition, answers);
        const saveTo = definition.scoring?.saveTo;
        if (result !== null && saveTo?.startsWith('contact.') === true) {
          const target = saveTo.slice('contact.'.length);
          const value = result.category ?? (result.message !== '' ? result.message : result.score);
          if (value !== null) {
            if (Object.hasOwn(CONTACT_FIELDS, target)) values[target] = String(value);
            else values['fields'] = { ...(values['fields'] ?? {}), [target]: value };
          }
        }
        if (values['email'] !== undefined || values['phone'] !== undefined || (!partial && (values['firstName'] !== undefined || values['lastName'] !== undefined))) {
          const visit = await submissionVisit(db, place, deps.sitesDomain, now, input.pageUrl ?? null, { hash: sha(deviceToken), country: visitorPlace(context).country });
          const campaign = touchOf(visit, input.pageUrl ?? null, input.referrer ?? null);
          const named = campaignOf(input.pageUrl ?? null, input.referrer ?? null);
          const upserted = await context.tools.call('contacts.upsert', { ...values, source: campaign?.source ?? `Form: ${row.name}`, ...(named ? { attribution: named.utm } : {}), updatesMatched: true });
          if (!upserted.ok) throw new ToolError(upserted.error);
          contactId = (upserted.data as { contact: { id: string } }).contact.id;
          contactMade = (upserted.data as { result?: string }).result === 'created';
        }
        if (!partial) {
          const typed = (type: 'email' | 'phone') => {
            const field = definition.fields.find((f) => f.mapTo === `contact.${type}`) ?? definition.fields.find((f) => f.type === type);
            const value = field === undefined ? undefined : answers[field.key];
            return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
          };
          for (const field of definition.fields) {
            if (field.type !== 'consent' || field.consent === undefined || answers[field.key] !== true) continue;
            const email = field.consent.channel === 'email' ? typed('email') : null;
            const phone = field.consent.channel === 'email' ? null : typed('phone');
            const destination = email !== null ? { email } : phone !== null ? { phone: phone.replace(/[^0-9+]/g, '') } : null;
            if (destination === null) continue;
            const recorded = await context.tools.call('consent.record', {
              kind: 'consent',
              channel: field.consent.channel,
              purpose: field.consent.purpose,
              source: 'web-form',
              wording: field.consent.wording,
              destination,
              evidence: { pageUrl: pageOnly(input.pageUrl) ?? `${deps.formBase}${row.id}` },
            });
            if (!recorded.ok) throw new ToolError(recorded.error);
          }
        }
      }
      const status = spam ? 'spam' : partial ? 'partial' : 'finished';
      const source = await submissionSource(db, place, input.pageUrl, input.referrer, input.deviceToken === undefined ? null : sha(input.deviceToken), now);
      if (status === 'finished' && sale !== null) {
        const values = contactValues(definition, answers);
        const text = (key: string) => {
          const value = values[key];
          return typeof value === 'string' ? { [key]: value } : {};
        };
        const started = await context.tools.call('payments.checkouts.create', {
          items: sale.items,
          reference: { kind: SUBMISSION_REFERENCE, id },
          shipping: false,
          customer: { ...text('email'), ...text('phone'), ...text('firstName'), ...text('lastName'), ...(address !== null ? { address } : {}) },
          ...(input.couponCode !== undefined && input.couponCode.trim() !== '' ? { couponCode: input.couponCode.trim() } : {}),
          ...(definition.paymentAccountId !== null ? { paymentAccountId: definition.paymentAccountId } : {}),
          ...(contactId !== null ? { contactId } : {}),
          ...(deps.formBase.startsWith('https://') ? { returnUrl: `${deps.formBase}${row.id}?paid=1` } : {}),
        });
        if (!started.ok) throw new ToolError(started.error);
        const checkout = started.data as { id: string; total: Money; tax: Money; payUrl?: string | null };
        const step = await funnelStepOf(db, place, await submissionVisit(db, place, deps.sitesDomain, now, input.pageUrl ?? null, { hash: sha(deviceToken), country: visitorPlace(context).country }));
        await db.query(
          `INSERT INTO sites_form_checkouts (sub_account_id, account_id, id, form_id, checkout_id, contact_id, answers, page_url, source, result, idempotency_key, device_hash, client_hash, total, tax, mapped, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
          [
            place.subAccountId,
            place.accountId,
            id,
            row.id,
            checkout.id,
            contactId,
            JSON.stringify(answers),
            pageOnly(input.pageUrl),
            JSON.stringify({ ...source, contactMade, quantity: sale.items.reduce((n, item) => n + item.quantity, 0), step, page: campaignPage(input.pageUrl) }),
            result === null ? null : JSON.stringify(result),
            input.idempotencyKey ?? null,
            sha(deviceToken),
            client,
            JSON.stringify(checkout.total),
            JSON.stringify(checkout.tax),
            JSON.stringify(mappingOf(definition, answers)),
            now,
          ],
        );
        if (checkout.total.amountMicros === 0) {
          const paid = await context.tools.call('payments.checkouts.complete', { id: checkout.id });
          if (!paid.ok) throw new ToolError(paid.error);
          const waiting = await one<WaitingRow>(db, `${WAITING_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
          if (waiting && waiting.paid_at === null) await finishWaiting(context, deps, waiting, (paid.data as { order: { id: string } | null }).order?.id ?? null, now);
          return { ...empty, status: 'saved' as const, submissionId: id, total: checkout.total, tax: checkout.tax, result: result === null ? null : { ...result, url: null }, calculated };
        }
        return { ...empty, status: 'awaiting-payment' as const, checkoutId: checkout.id, payUrl: checkout.payUrl ?? null, total: checkout.total, tax: checkout.tax, result: result === null ? null : { ...result, url: null }, calculated };
      }
      const existing = input.responseId === undefined ? null : await loadSubmission(db, place, input.responseId, { lock: true });
      let saved = id;
      if (existing && existing.form_id === row.id && existing.status === 'partial') {
        saved = existing.id;
        const merged = { ...existing.answers, ...answers };
        const mapped = existing.mapped === null ? null : { ...Object.fromEntries(Object.entries(existing.mapped).filter(([key]) => !Object.hasOwn(answers, key))), ...mappingOf(definition, answers) };
        await db.query(`UPDATE sites_submissions SET answers = $4, contact_id = coalesce($5, contact_id), status = $6, slide = $7, result = $8, updated_at = $9, mapped = $10, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
          place.subAccountId,
          place.accountId,
          saved,
          JSON.stringify(merged),
          contactId,
          status,
          Object.keys(merged).length,
          result === null ? null : JSON.stringify(result),
          now,
          mapped === null ? null : JSON.stringify(mapped),
        ]);
        changed(context, SUBMISSION_KIND, saved, { value: submissionState(existing), version: Number(existing.row_version) }, { value: { deletedAt: null }, version: Number(existing.row_version) + 1 });
        if (status === 'finished') {
          const sub = { id: saved, contactId: contactId ?? existing.contact_id, answers, pageUrl: input.pageUrl ?? null, source: { ...source, click: existing.source.click ?? source.click }, result, orderId: null, mapped };
          const visit = await submissionVisit(db, place, deps.sitesDomain, now, sub.pageUrl, { hash: sha(deviceToken), country: visitorPlace(context).country });
          submitted(context, row, definition, sub, { optIn: await optInOf(db, place, now, sub, visit), touch: touchOf(visit, sub.pageUrl, sub.source.referrer), contactMade: existing.source.contactMade === true || (existing.contact_id === null && contactMade) });
        }
      } else if (status === 'finished') {
        await saveFinished(context, deps, row, definition, { id, contactId, answers, pageUrl: input.pageUrl ?? null, source, result, idempotencyKey: input.idempotencyKey ?? null, deviceHash: sha(deviceToken), country: visitorPlace(context).country, contactMade, clientHash: client, orderId: null, joinDevice: true, mapped: mappingOf(definition, answers) }, now);
      } else {
        await db.query(
          `INSERT INTO sites_submissions (sub_account_id, account_id, id, form_id, contact_id, answers, page_url, source, status, slide, result, idempotency_key, device_hash, client_hash, mapped, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)`,
          [place.subAccountId, place.accountId, id, row.id, contactId, JSON.stringify(answers), pageOnly(input.pageUrl), JSON.stringify(status === 'partial' ? { ...source, contactMade } : source), status, Object.keys(answers).length, result === null ? null : JSON.stringify(result), input.idempotencyKey ?? null, sha(deviceToken), client, JSON.stringify(mappingOf(definition, answers)), now],
        );
        changed(context, SUBMISSION_KIND, id, null, { value: { deletedAt: null }, version: 1 });
      }
      const nextUrl = partial ? null : nextStepOf(await submissionVisit(db, place, deps.sitesDomain, now, input.pageUrl ?? null, { hash: null, country: undefined }));
      return {
        ...empty,
        status: spam ? ('spam' as const) : partial ? ('partial' as const) : ('saved' as const),
        submissionId: partial ? null : saved,
        responseId: partial ? saved : null,
        contactId: null,
        result: result === null ? (nextUrl === null ? null : { score: null, category: null, message: '', url: nextUrl }) : { ...result, url: nextUrl },
        calculated,
      };
    },
  });

  const get = recordTool({
    name: 'sites.submissions.get',
    title: 'Read a submission',
    description: "One submission with every answer, its Contact, page, source and time; pdf: true adds it as a PDF (base64). Answers mapped to a field the caller's Role hides stay hidden, in the PDF too; one whose Contact the Role does not show is not found.",
    input: z.object({ id: Id, pdf: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).optional() }),
    output: SubmissionOut.extend({ pdfBase64: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    includes: ['brands.theme.get'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadSubmission(db, place, input.id);
      if (!row) throw notFound();
      const { form, hidden } = await shownSubmission(context, db, place, row);
      return { ...submissionOut(row, hidden), pdfBase64: input.pdf === true ? await submissionPdf(context, form, row, hidden) : null };
    },
  });

  const list = recordTool({
    name: 'sites.submissions.list',
    title: "List a form's submissions",
    description: "A form's submissions, newest first, by time and status (finished, partial, spam), or its trash, with counts of each. They follow the caller's Record visibility: one whose Contact the Role does not show is left out, and hidden fields stay hidden.",
    input: z.object({ formId: Id, cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional(), from: Instant.optional(), to: Instant.optional(), status: z.enum(['finished', 'partial', 'spam']).optional(), trash: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).optional() }),
    output: z.object({ submissions: z.array(SubmissionOut), cursor: z.string().nullable(), counts: z.object({ finished: z.number().int(), partial: z.number().int(), spam: z.number().int() }) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ formId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const form = await requireForm(db, place, input.formId);
      if (input.from !== undefined && input.to !== undefined && Date.parse(input.to) < Date.parse(input.from)) refuse([{ path: 'to', message: 'The range ends before it starts.' }]);
      const key = listKey({ list: 'sites.submissions.list', formId: form.id, from: input.from ?? null, to: input.to ?? null, status: input.status ?? null, trash: input.trash ?? false });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const visible = await visibleSubmissions(context, db, place, form.id, { trash: input.trash ?? false, from: input.from ?? null, to: input.to ?? null });
      const counts = { finished: 0, partial: 0, spam: 0 };
      for (const r of visible) counts[r.status]++;
      const wanted = visible.filter((r) => input.status === undefined || r.status === input.status);
      return { submissions: wanted.slice(offset, offset + limit).map((r) => submissionOut(r, hiddenAnswers(context, form, r))), cursor: wanted.length > offset + limit ? writeCursor(offset + limit, key) : null, counts };
    },
  });

  const remove = recordTool({
    name: 'sites.submissions.delete',
    title: 'Delete a submission',
    description: 'Moves a submission to the trash; its Contact stays as it is. Undo brings it back.',
    input: z.object({ id: Id }),
    output: SubmissionOut,
    tables: ['sites_submissions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadSubmission(db, place, input.id, { trash: true, lock: true });
      if (!row) throw notFound();
      const { hidden } = await shownSubmission(context, db, place, row);
      if (row.deleted_at !== null) return kept(context, submissionOut(row, hidden));
      const now = nowIso(deps);
      await db.query('UPDATE sites_submissions SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, now]);
      changed(context, SUBMISSION_KIND, row.id, { value: submissionState(row), version: Number(row.row_version) }, { value: { deletedAt: now }, version: Number(row.row_version) + 1 });
      return submissionOut({ ...row, deleted_at: new Date(Date.parse(now)) }, hidden);
    },
  });

  const exportList = recordTool({
    name: 'sites.submissions.export',
    title: "Export a form's submissions",
    description:
      "A form's submissions as a CSV (every answer, its Contact, page, source and time) behind a short-lived link (records.files.link, at most 15 minutes); a fresh link needs a new call and its permission check. It follows the caller's Record visibility, and fields their Role hides are left out. An internal agent waits for a person: every bulk export does.",
    input: z.object({ formId: Id }),
    output: z.object({ url: z.string(), expiresAt: Instant, rows: z.number().int() }),
    tables: ['owned_files', 'sites_submission_exports'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a file made once; a new export makes another.' },
    permission: { module: MODULE, action: 'export' },
    sensitive: { kind: 'bulk-export' },
    includes: ['records.files.link'],
    examples: [{ formId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const form = await requireForm(db, place, input.formId);
      if (deps.files === null) refuse([{ path: 'formId', message: 'Exports are not set up on this server: it keeps no files.' }]);
      const found = await visibleSubmissions(context, db, place, form.id, { trash: false, from: null, to: null });
      const hiddenOf = new Map(found.map((r) => [r.id, hiddenAnswers(context, form, r)]));
      const hides = (r: SubmissionRow, key: string) => hiddenOf.get(r.id)?.has(key) !== false;
      const fields = shownAnswers(form, Object.fromEntries(found.flatMap((r) => Object.keys(r.answers).filter((k) => !hides(r, k)).map((k) => [k, true]))), new Set());
      const csv = toCsv([
        ['Submission', 'Submitted at', 'Status', 'Contact', 'Page', 'Referrer', 'Campaign', 'Order', ...fields.map((f) => f.label)],
        ...found.map((r) => {
          const out = submissionOut(r, hiddenOf.get(r.id) ?? new Set(Object.keys(r.answers)));
          return [out.id, out.at, out.status, out.contactId ?? '', out.pageUrl ?? '', out.source.referrer ?? '', Object.entries(out.source.utm).map(([k, v]) => `${k}=${v}`).join('&'), out.orderId ?? '', ...fields.map((f) => (Object.hasOwn(out.answers, f.key) ? answerText(out.answers[f.key]) : ''))];
        }),
      ]);
      const store: FilePut = deps.files;
      const exportId = uuidv7();
      const file = await addOwnedFile(db, place, store, {
        ownerKind: EXPORT_OWNER,
        ownerId: exportId,
        name: `${form.name.replace(/[^\w .-]+/g, '').trim() || 'form'}-submissions-${new Date(deps.now()).toISOString().slice(0, 10)}.csv`,
        contentType: 'text/csv',
        content: Buffer.from(csv),
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      const byForm = new Map([...form.draft.fields, ...(form.live?.fields ?? [])].flatMap((f) => (f.mapTo?.startsWith('contact.') ? [[f.key, f.mapTo.slice('contact.'.length)] as const] : [])));
      const known = new Set([...form.draft.fields, ...(form.live?.fields ?? [])].map((f) => f.key));
      const columns = new Set(fields.map((f) => f.key));
      const targets = new Set<string>();
      let anyField = false;
      for (const r of found) {
        for (const key of Object.keys(r.answers)) {
          if (!columns.has(key) || hides(r, key)) continue;
          const target = r.mapped !== null ? r.mapped[key] : byForm.get(key);
          if (target !== undefined) for (const f of targetFields(target)) targets.add(f);
          else if (r.mapped === null && !known.has(key)) anyField = true;
        }
      }
      const held = holdsJson({ fields: { contact: anyField ? 'every' : [...targets] } });
      await db.query(
        `INSERT INTO sites_submission_exports (sub_account_id, account_id, id, form_id, file_id, rows, holds, created_by_kind, created_by_id, created_for)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [place.subAccountId, place.accountId, exportId, form.id, file.id, found.length, JSON.stringify(held), context.tenant.principal.kind, context.tenant.principal.id, actingUser(context.tenant)],
      );
      changed(context, EXPORT_OWNER, file.id, null, { value: { formId: form.id, rows: found.length }, version: file.version });
      const link = await context.tools.call('records.files.link', { fileId: file.id });
      if (!link.ok) throw new ToolError(link.error);
      const { url, expiresAt } = link.data as { url: string; expiresAt: string };
      return { url, expiresAt, rows: found.length };
    },
  });

  const email = recordTool({
    name: 'sites.forms.email',
    title: "Email a form's answers",
    description:
      "The platform's own job: emails a finished submission's answers to each address its form names (emailTo), as the Sub-account, under the Grant of the agent that published the page framing the form or the form itself: a User of the Sub-account gets them as they would read them now (sites.submissions.get: answers their Role hides left out, none when their Role does not let them view Sites or does not show its Contact); any other address gets every answer, as whoever set it chose (only a Role that sees every Contact field the form collects may set one). That Grant's Send limit holds a send to an address outside it for a person's approval; a form people published sends at once. It reads the submission and the form itself, never addresses or words from the event.",
    input: EventJobInput,
    output: z.object({ sent: z.number().int(), waiting: z.number().int(), reason: z.string().nullable() }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be called back.' },
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    onEvents: [EMAIL_DUE],
    platformCalls: ['email.send'],
    examples: [{ eventId: EXAMPLE_ID, type: EMAIL_DUE, recordKind: SUBMISSION_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = (reason: string) => kept(context, { sent: 0, waiting: 0, reason });
      if (input.recordKind !== SUBMISSION_KIND || input.recordId === null) return none('The event names no submission.');
      const row = await loadSubmission(db, place, input.recordId);
      if (!row || row.status !== 'finished') return none('The submission is gone or not finished.');
      const form = await loadForm(db, place, row.form_id);
      const definition = form?.live ?? null;
      if (!form || !definition || definition.emailTo.length === 0) return none('The form emails no one.');
      const grant = await sendingGrant(db, place, deps, definition, row.page_url);
      const page = pageOnly(row.page_url);
      const head = [`${form.name} was submitted ${row.created_at.toISOString().replace('T', ' ').slice(0, 16)} UTC.`, ...(page !== null ? [`Page: ${page}`] : []), ''];
      const users = await usersByEmail(db, place, definition.emailTo);
      const staff = await accountUserEmails(db, place, definition.emailTo);
      let sent = 0;
      let waiting = 0;
      const skipped: string[] = [];
      const submitter = contactValues(definition, row.answers)['email'];
      const replyTo = typeof submitter === 'string' && submitter.trim() !== '' ? submitter.trim() : null;
      for (const to of [...new Set(definition.emailTo.map((a) => a.toLowerCase()))].sort()) {
        const userId = users.get(to);
        if (userId === undefined && staff.has(to)) {
          skipped.push(`${to} is a User who cannot work in this Sub-account now.`);
          continue;
        }
        const shown = userId === undefined ? shownAnswers(form, row.answers, new Set()) : await answersFor(context, place, form, row, userId);
        if (shown === null) {
          skipped.push(`${to} may not see this submission.`);
          continue;
        }
        const lines = [...head, ...shown.map((a) => `${a.label}: ${a.value}`)];
        const notice = replyTo !== null && shown.some((a) => a.value.trim().toLowerCase() === replyTo.toLowerCase()) ? { replyTo } : {};
        const message = { to, subject: `New ${form.kind} submission: ${form.name}`, text: lines.join('\n'), purpose: 'informational:form-submissions', system: {}, notice };
        const out = await context.tools.call('email.send', message, { key: to, ...(grant !== null ? { underGrant: grant } : {}) });
        if (out.ok) sent++;
        else if (out.error.code === 'approval_required') {
          waiting++;
          const approval = out.error.approval?.id;
          if (approval !== undefined && grant !== null) {
            await db.query(
              `INSERT INTO sites_form_emails (sub_account_id, account_id, approval_id, submission_id, address, grant_id, email, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
               ON CONFLICT (sub_account_id, account_id, approval_id) DO NOTHING`,
              [place.subAccountId, place.accountId, approval, row.id, to, grant, JSON.stringify(message), nowIso(deps)],
            );
          }
        } else throw new ToolError(out.error);
      }
      if (sent === 0) return kept(context, { sent, waiting, reason: waiting > 0 ? 'Each email waits for a person to approve it.' : skipped.length > 0 ? skipped.join(' ') : null });
      return { sent, waiting, reason: skipped.length > 0 ? skipped.join(' ') : null };
    },
  });

  const emailApproved = recordTool({
    name: 'sites.forms.email-approved',
    title: "Send a form's approved email",
    description:
      "The platform's own job: once a person decides a request that a form's email filed (an agent's Grant held it for approval), sends that very email again with the approval, under the same Grant. The approval decides: an approved one goes once, a rejected one is refused and goes nowhere. It reads the email it kept with the submission, never anything from the event, and sends nothing for a submission deleted since.",
    input: EventJobInput,
    output: z.object({ sent: z.number().int(), closed: z.number().int(), reason: z.string().nullable() }),
    tables: ['sites_form_emails', 'email_messages'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be called back.' },
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    onEvents: [APPROVAL_DECIDED],
    platformCalls: ['email.send'],
    examples: [{ eventId: EXAMPLE_ID, type: APPROVAL_DECIDED, recordKind: APPROVAL_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = (reason: string) => kept(context, { sent: 0, closed: 0, reason });
      if (input.recordKind !== APPROVAL_KIND || input.recordId === null) return none('The event names no request.');
      const wait = await one<{ submission_id: string; address: string; grant_id: string; email: Record<string, unknown> }>(
        db,
        `SELECT submission_id, address, grant_id::text AS grant_id, email FROM sites_form_emails WHERE sub_account_id = $1 AND account_id = $2 AND approval_id = $3 AND status = 'waiting' FOR UPDATE`,
        [place.subAccountId, place.accountId, input.recordId],
      );
      if (!wait) return none('No form email waits for this request.');
      const close = async () => {
        await db.query(`UPDATE sites_form_emails SET status = 'closed', decided_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND approval_id = $3`, [place.subAccountId, place.accountId, input.recordId, nowIso(deps)]);
        return kept(context, { sent: 0, closed: 1, reason: 'The request was not approved for this email, or its submission is gone.' });
      };
      const submission = await loadSubmission(db, place, wait.submission_id);
      if (!submission || submission.status !== 'finished') return close();
      const userId = (await usersByEmail(db, place, [wait.address])).get(wait.address.toLowerCase());
      if (userId === undefined && (await accountUserEmails(db, place, [wait.address])).size > 0) return close();
      if (userId !== undefined) {
        const form = await loadForm(db, place, submission.form_id);
        const shown = form === null ? null : await answersFor(context, place, form, submission, userId);
        const text = typeof wait.email['text'] === 'string' ? wait.email['text'] : '';
        const keptLines = text.split('\n\n').slice(1).join('\n\n').split('\n').filter((l) => l !== '');
        const seen = new Set((shown ?? []).map((a) => `${a.label}: ${a.value}`));
        if (shown === null || keptLines.some((l) => !seen.has(l))) return close();
      }
      const out = await context.tools.call('email.send', wait.email, { key: wait.address, underGrant: wait.grant_id, approvalId: input.recordId });
      if (out.ok) {
        await db.query(`UPDATE sites_form_emails SET status = 'sent', decided_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND approval_id = $3`, [place.subAccountId, place.accountId, input.recordId, nowIso(deps)]);
        return { sent: 1, closed: 0, reason: null };
      }
      if (out.error.code === 'approval_required') return none('The request still waits for a person.');
      if (out.error.code === 'forbidden') return close();
      throw new ToolError(out.error);
    },
  });

  const paymentReport = recordTool({
    name: 'sites.submissions.payment.report',
    title: "Apply a form's payment",
    description:
      "Payments reports the checkout a form's submission waits for, nested as the payer on the hosted page or the provider's signed event: once it is paid, the submission is saved with its order and the form's workflows and notifications follow; a failed payment leaves it waiting, so the visitor can try again.",
    input: z.object({ submissionId: Id, checkoutId: Id, paymentId: Id.optional(), orderId: Id.optional(), status: z.enum(['paid', 'failed', 'refunded']), amount: Money }),
    output: z.object({ submissionId: Id.nullable(), refund: z.object({ reason: z.string() }).nullable() }),
    tables: ['sites_submissions', 'sites_form_checkouts'],
    actionClass: 'irreversible',
    undo: { none: 'A submission is taken out with sites.submissions.delete.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor', 'provider'],
    examples: [{ submissionId: EXAMPLE_ID, checkoutId: EXAMPLE_ID, status: 'paid' as const, amount: { amountMicros: 20_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      if ((context.via?.length ?? 0) === 0) throw new ToolError({ code: 'forbidden', message: "Only Payments reports a form's payment, inside its own call." });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const waiting = await one<WaitingRow>(db, `${WAITING_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND checkout_id = $4 FOR UPDATE`, [place.subAccountId, place.accountId, input.submissionId, input.checkoutId]);
      if (!waiting) throw notFound();
      if (input.status !== 'paid' || waiting.paid_at !== null) return kept(context, { submissionId: waiting.paid_at !== null ? waiting.id : null, refund: null });
      await finishWaiting(context, deps, waiting, input.orderId ?? null, nowIso(deps));
      return { submissionId: waiting.id, refund: null };
    },
  });

  const phoneCode = recordTool({
    name: 'sites.forms.phone-code',
    title: 'Text a phone code',
    description:
      "The platform's own job: texts the six-digit code a visitor's number asked for on a form whose phone field checks it, to the Contact holding that number, as the Sub-account. Only its SHA-256 is kept; it works once, for 10 minutes. It reads the request itself, never words or numbers from the event.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), reason: z.string().nullable() }),
    tables: ['sites_phone_codes'],
    actionClass: 'irreversible',
    undo: { none: 'A text that went cannot be called back.' },
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    onEvents: [PHONE_CODE_DUE],
    platformCalls: ['conversations.send'],
    examples: [{ eventId: EXAMPLE_ID, type: PHONE_CODE_DUE, recordKind: PHONE_CODE_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = (reason: string) => kept(context, { sent: false, reason });
      if (input.recordKind !== PHONE_CODE_KIND || input.recordId === null) return none('The event names no phone code.');
      const asked = await one<{ id: string; form_id: string; contact_id: string | null; phone: string; expires_at: Date; sent_at: Date | null; used_at: Date | null }>(
        db,
        'SELECT id, form_id, contact_id, phone, expires_at, sent_at, used_at FROM sites_phone_codes WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE',
        [place.subAccountId, place.accountId, input.recordId],
      );
      if (!asked || asked.contact_id === null) return none('The request is gone.');
      if (asked.sent_at !== null || asked.used_at !== null) return none('Its code was texted already.');
      if (asked.expires_at.getTime() <= deps.now()) return none('The request expired before its code went.');
      const form = await loadForm(db, place, asked.form_id);
      if (!form) return none('The form is gone.');
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const sent = await context.tools.call('conversations.send', {
        contactId: asked.contact_id,
        channel: 'sms',
        to: asked.phone,
        body: `${code} is your code for ${form.name}. It works for 10 minutes. If you did not ask for it, ignore this message.`,
        purpose: 'informational:verification',
      });
      if (!sent.ok) throw new ToolError(sent.error);
      await db.query('UPDATE sites_phone_codes SET code_hash = $4, sent_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, asked.id, sha(code), nowIso(deps)]);
      return { sent: true, reason: null };
    },
  });

  const paymentFound: typeof paymentReport = {
    ...paymentReport,
    name: 'sites.submissions.payment.found',
    title: "Apply a form's payment the platform found",
    description:
      "For the platform's look at pending payments only (payments.charges.look): the checkout payment a form's submission waits for, whose provider never sent word of it, read from the provider since, applied as the provider's event would apply it: paid, the submission is saved with its order and the form's workflows and notifications follow; failed, it keeps waiting.",
    principals: ['system'],
    settles: true,
  };

  return [open, submit, get, list, remove, exportList, email, emailApproved, paymentReport, paymentFound, phoneCode];
}
