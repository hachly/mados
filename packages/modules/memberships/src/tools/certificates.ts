// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomInt } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { FORMAT_VERSION, renderPdf, resolveTokens, type BrandTheme, type Component, type Document } from '@mados/pages';
import { EXAMPLE_ID, PRINCIPALS, contactMergeText, contactPhoneCountry, dbOf, fillMergeFields, holdRecords, invalid, kept, notFound, one, placeOf, recordTool, rows, standardValues, toCsv, unseenIds, type Place } from '@mados/record-core';
import { mergeFieldUses } from '@mados/shared';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { TemplateCardsPage, TemplateListInput, cardMatches, textPreview, type TemplateCard } from '@mados/shared/templates';
import { memberHere } from '../access.ts';
import { liveMember, memberName } from '../members.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, findObject, getObject, insertObject, listObjects, logObject, patchHolds, updateObject, type ObjectRow } from '../store.ts';
import { portalOfPlace, PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { Id, Instant, actor, nameOf, requireContacts, heldContacts } from './common.ts';
import { businessName } from './portal.ts';

export const CERTIFICATE_LINE = 'membership-certificate';
export const VERIFY_TOKEN = 'memberships.certificate';

export const CERTIFICATE_ISSUED = 'memberships.certificate.issued';
const CERTIFICATE_EXPIRING = 'memberships.certificate.expiring';
const REMIND_TOOL = 'memberships.certificates.remind';
const REMIND_PURPOSE = 'informational:portal-certificates';
const DAY_MS = 86_400_000;

export interface TemplateData {
  title: string;
  body: string;
  fallbacks: Record<string, string>;
  expiresDays: number | null;
  reminderDays: number | null;
  projectId: string | null;
}

const TemplateOut = z.object({ id: Id, name: z.string(), title: z.string(), body: z.string(), fallbacks: z.record(z.string(), z.string()), expiresDays: z.number().int().nullable(), reminderDays: z.number().int().nullable(), projectId: Id.nullable() });

function certificateCard(t: z.output<typeof TemplateOut>): TemplateCard {
  return { id: t.id, type: 'certificate', name: t.name, description: t.title === '' ? null : t.title, category: null, tags: [], source: 'saved', updatedAt: null, preview: textPreview(t.body) };
}

const CertificateOut = z.object({
  id: Id,
  templateId: Id,
  contactId: Id,
  number: z.string(),
  holderName: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(['valid', 'expired', 'revoked']),
  issuedAt: Instant,
  expiresAt: Instant.nullable(),
  revokedAt: Instant.nullable(),
  verification: z.string().nullable(),
});

interface CertificateRow {
  id: string;
  template_id: string;
  contact_id: string;
  number: string;
  holder_name: string;
  title: string;
  fields: { body?: string; verifyToken?: string };
  issued_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  version: string;
}

const COLUMNS = 'id, template_id, contact_id, number, holder_name, title, fields, issued_at, expires_at, revoked_at, version';

const part = (type: string, props: Record<string, unknown>, children?: Component[]): Component => (children === undefined ? { type, props } : { type, props, children });

const DEFAULT_LAYOUT: Document = {
  format: FORMAT_VERSION,
  kind: 'print',
  body: [
    part('page-footer', {}, [part('text', { text: '{{sub_account.name|}}', align: 'center' })]),
    part('spacer', { height: 80 }),
    part('heading', { text: '{{data.title|Certificate}}', level: 1, align: 'center' }),
    part('spacer', { height: 24 }),
    part('heading', { text: '{{data.name|}}', level: 2, align: 'center' }),
    part('text', { text: '{{data.body|}}', align: 'center' }),
    part('spacer', { height: 24 }),
    part('divider', {}),
    part('text', { text: 'Issued {{data.issuedOn|}}{{data.expiry|}}', align: 'center' }),
    part('text', { text: 'Certificate number {{data.number|}}', align: 'center' }),
  ],
};

async function defaultPdf(context: ToolContext, place: Place, c: CertificateRow): Promise<Buffer> {
  const theme = await context.tools.call('brands.theme.get', {});
  const business = await one<{ name: string }>(dbOf(context), 'SELECT name FROM sub_accounts WHERE id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  const texts: Readonly<Record<string, string>> = {
    'data.title': c.title,
    'data.name': c.holder_name,
    'data.body': c.fields.body ?? '',
    'data.issuedOn': c.issued_at.toISOString().slice(0, 10),
    'data.expiry': c.expires_at === null ? '' : `, valid until ${c.expires_at.toISOString().slice(0, 10)}`,
    'data.number': c.number,
    'sub_account.name': business?.name ?? '',
  };
  const rendered = await renderPdf(DEFAULT_LAYOUT, {
    title: `${c.title} ${c.number}`,
    owner: place.subAccountId,
    savedAt: c.issued_at.toISOString(),
    tokens: resolveTokens(theme.ok ? (theme.data as BrandTheme) : null),
    fill: { value: (field) => (Object.hasOwn(texts, field) ? texts[field] : undefined), known: () => true },
  });
  return rendered.bytes;
}

async function shownCertificates(context: ToolContext, place: Place, found: readonly CertificateRow[]): Promise<CertificateRow[]> {
  if (context.tenant.principal.kind === 'member') return [...found];
  const hidden = await unseenIds(context, place, found.map((c) => c.contact_id));
  return found.filter((c) => !hidden.has(c.contact_id));
}

async function certificateRow(db: ClientBase, place: Place, id: string): Promise<CertificateRow | null> {
  return (await one<CertificateRow>(db, `SELECT ${COLUMNS} FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id])) ?? null;
}

const templateOut = (t: ObjectRow<Partial<TemplateData>>) => ({
  id: t.id,
  name: t.name,
  title: t.data.title ?? t.name,
  body: t.data.body ?? '',
  fallbacks: t.data.fallbacks ?? {},
  expiresDays: t.data.expiresDays ?? null,
  reminderDays: t.data.reminderDays ?? null,
  projectId: t.data.projectId ?? null,
});

function status(c: CertificateRow, at: number): 'valid' | 'expired' | 'revoked' {
  if (c.revoked_at !== null) return 'revoked';
  if (c.expires_at !== null && c.expires_at.getTime() <= at) return 'expired';
  return 'valid';
}

const certificateOut = (c: CertificateRow, at: number) => ({
  id: c.id,
  templateId: c.template_id,
  contactId: c.contact_id,
  number: c.number,
  holderName: c.holder_name,
  title: c.title,
  body: c.fields.body ?? '',
  status: status(c, at),
  issuedAt: c.issued_at.toISOString(),
  expiresAt: c.expires_at?.toISOString() ?? null,
  revokedAt: c.revoked_at?.toISOString() ?? null,
  verification: c.fields.verifyToken ?? null,
});

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const number = () => Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');

async function contactOf(context: ToolContext, contactId: string): Promise<object> {
  const read = await context.tools.call('contacts.get', { id: contactId });
  if (!read.ok || read.data === null || typeof read.data !== 'object') throw notFound();
  return read.data;
}

async function fill(context: ToolContext, template: ObjectRow<Partial<TemplateData>>, contactId: string): Promise<string> {
  const body = template.data.body ?? '';
  const contact = await contactOf(context, contactId);
  const named = (field: string) => (field.includes('.') ? field : `contact.${field}`);
  const country = await contactPhoneCountry(dbOf(context), placeOf(context.tenant), mergeFieldUses(body).map((use) => named(use.field)));
  const valueOf = (field: string): string | null => contactMergeText(contact, named(field), { spot: {}, country }) ?? null;
  for (const use of mergeFieldUses(body)) {
    const field = use.field;
    const fallback = (use.fallback ?? '').trim() || template.data.fallbacks?.[field] || template.data.fallbacks?.[field.replace(/^contact\./, '')] || '';
    if ((valueOf(field) ?? '').trim() === '' && fallback === '') {
      throw invalid('contactIds', `The template prints ${field}, which is empty for this Contact and has no fallback: fill the field, or give it a fallback.`);
    }
  }
  return fillMergeFields(body, (field) => valueOf(field) ?? template.data.fallbacks?.[field] ?? template.data.fallbacks?.[field.replace(/^contact\./, '')]);
}

async function planReminder(context: ToolContext, db: ClientBase, cert: CertificateRow, days: number | null): Promise<void> {
  if (cert.expires_at === null || days === null || days <= 0) return;
  const now = context.now();
  const at = Math.max(cert.expires_at.getTime() - days * DAY_MS, now);
  if (at >= cert.expires_at.getTime()) return;
  await scheduleEvent(db, {
    key: `${CERTIFICATE_EXPIRING}:${cert.id}`,
    type: CERTIFICATE_EXPIRING,
    recordKind: 'contact',
    recordId: cert.contact_id,
    data: { certificateId: cert.id, expiresAt: cert.expires_at.toISOString() },
    at: new Date(at),
    now,
    tool: REMIND_TOOL,
  });
}

export async function issueCertificate(context: ToolContext, db: ClientBase, place: Place, template: ObjectRow<Partial<TemplateData>>, contactId: string, source: 'course' | 'quiz' | 'hand' | 'workflow', courseId: string | null): Promise<CertificateRow | null> {
  const at = context.now();
  const valid = await one<{ id: string }>(
    db,
    'SELECT id FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND template_id = $3 AND contact_id = $4 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $5)',
    [place.subAccountId, place.accountId, template.id, contactId, new Date(at)],
  );
  if (valid) return null;
  const body = await fill(context, template, contactId);
  const days = template.data.expiresDays ?? null;
  const verifyToken = await addPublicToken(db, { kind: VERIFY_TOKEN });
  const row = await one<CertificateRow>(
    db,
    `INSERT INTO membership_certificates (sub_account_id, account_id, id, template_id, contact_id, number, holder_name, title, course_id, source, issued_by, issued_at, expires_at, fields)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14::jsonb) RETURNING ${COLUMNS}`,
    [
      place.subAccountId,
      place.accountId,
      uuidv7(),
      template.id,
      contactId,
      number(),
      (await memberName(db, place, contactId)) ?? 'Member',
      template.data.title ?? template.name,
      courseId,
      source,
      JSON.stringify(actor(context)),
      new Date(at),
      days === null ? null : new Date(at + days * 86_400_000),
      JSON.stringify({ body, verifyToken }),
    ],
  );
  if (!row) throw new Error('a new certificate came back empty');
  logCertificate(context, null, row);
  await planReminder(context, db, row, template.data.reminderDays ?? null);
  context.activity.event({ type: CERTIFICATE_ISSUED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, certificateId: row.id, templateId: template.id } });
  return row;
}

function logCertificate(context: ToolContext, before: CertificateRow | null, after: CertificateRow): void {
  const state = (c: CertificateRow) => ({
    templateId: c.template_id,
    contactId: c.contact_id,
    number: c.number,
    holderName: c.holder_name,
    title: c.title,
    fields: c.fields as never,
    issuedAt: c.issued_at.toISOString(),
    expiresAt: c.expires_at?.toISOString() ?? null,
    revokedAt: c.revoked_at?.toISOString() ?? null,
  });
  context.activity.change({ recordKind: CERTIFICATE_LINE, recordId: after.id, before: before === null ? null : state(before), after: state(after), versionBefore: before === null ? null : Number(before.version), versionAfter: Number(after.version) });
}

export const certificateUndoTarget = {
  async lockVersion(db: ClientBase, place: Place, id: string) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db: ClientBase, place: Place, id: string, state: unknown) {
    const s = state as { templateId: string; contactId: string; number: string; holderName: string; title: string; fields: unknown; issuedAt: string; expiresAt: string | null; revokedAt: string | null } | null;
    if (s === null) {
      const gone = await one<{ version: string }>(db, 'DELETE FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version', [place.subAccountId, place.accountId, id]);
      if (!gone) throw notFound();
      return { version: Number(gone.version) + 1 };
    }
    const row = await one<{ version: string }>(
      db,
      `INSERT INTO membership_certificates (sub_account_id, account_id, id, template_id, contact_id, number, holder_name, title, source, issued_at, expires_at, revoked_at, fields)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'hand', $9, $10, $11, $12::jsonb)
       ON CONFLICT (sub_account_id, account_id, id) DO UPDATE SET revoked_at = EXCLUDED.revoked_at, version = membership_certificates.version + 1 RETURNING version`,
      [place.subAccountId, place.accountId, id, s.templateId, s.contactId, s.number, s.holderName, s.title, s.issuedAt, s.expiresAt, s.revokedAt, JSON.stringify(s.fields ?? {})],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export function certificateTools(): AnyTool[] {
  const templates = recordTool({
    name: 'memberships.certificates.templates.update',
    title: 'Create or change a certificate template',
    description:
      "Creates a certificate template (no id) or changes one: its title, its text with Contact fields and their fallbacks, the builder's print project that lays it out, how many days it lasts and how many days before expiry a reminder goes out.",
    input: z.object({
      id: Id.optional(),
      name: z.string().max(200).optional(),
      title: z.string().max(200).optional(),
      body: z.string().max(20_000).optional(),
      fallbacks: z.record(z.string().max(100), z.string().max(500)).optional(),
      expiresDays: z.number().int().min(1).max(36500).nullable().optional(),
      reminderDays: z.number().int().min(1).max(365).nullable().optional(),
      projectId: Id.nullable().optional(),
    }),
    output: TemplateOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ name: 'Yoga graduate', title: 'Yoga graduate', body: 'This certifies that {{ contact.first_name }} completed Yoga basics.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.projectId) {
        const project = await context.tools.call('builder.projects.get', { id: input.projectId });
        if (!project.ok) throw notFound();
      }
      if (input.id === undefined) {
        const name = nameOf(input.name ?? input.title ?? '');
        const data: TemplateData = { title: input.title ?? name, body: input.body ?? '', fallbacks: input.fallbacks ?? {}, expiresDays: input.expiresDays ?? null, reminderDays: input.reminderDays ?? null, projectId: input.projectId ?? null };
        const made = await insertObject(db, place, context.now(), { kind: 'certificate-template', name, status: 'live', data });
        logObject(context, null, made);
        return templateOut(made);
      }
      const before = await getObject<Partial<TemplateData>>(db, place, 'certificate-template', input.id, { lock: true });
      const d = templateOut(before);
      const data: TemplateData = {
        title: input.title ?? d.title,
        body: input.body ?? d.body,
        fallbacks: input.fallbacks ?? d.fallbacks,
        expiresDays: input.expiresDays === undefined ? d.expiresDays : input.expiresDays,
        reminderDays: input.reminderDays === undefined ? d.reminderDays : input.reminderDays,
        projectId: input.projectId === undefined ? d.projectId : input.projectId,
      };
      const patch = { data, ...(input.name === undefined ? {} : { name: nameOf(input.name) }) };
      if (patchHolds(before, patch)) return kept(context, templateOut(before));
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      return templateOut(after);
    },
  });

  const templatesList = recordTool({
    name: 'memberships.certificates.templates.list',
    title: 'List certificate templates',
    description: "The Sub-account's certificate templates, oldest first, each with its title, its text with Contact fields and their fallbacks, its print project, how many days it lasts and when its reminder goes out. Also as template cards (cards).",
    input: TemplateListInput,
    output: z.object({ templates: z.array(TemplateOut) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{}],
    handler: async (input, context) => {
      const found = await listObjects<Partial<TemplateData>>(dbOf(context), placeOf(context.tenant), 'certificate-template');
      const templates = found.map(templateOut).filter((t) => cardMatches(certificateCard(t), input));
      return { templates, cards: templates.map(certificateCard), nextCursor: null };
    },
  });

  const issue = recordTool({
    name: 'memberships.certificates.issue',
    title: 'Issue a certificate',
    description:
      "Issues a template's certificate to Members, by hand or from a workflow: each gets a unique number and a public verification page. A template field that is empty for the Contact and has no fallback refuses, naming the field. A Member who holds a valid one of the template keeps it.",
    input: z.object({ templateId: Id, contactIds: z.array(Id).min(1).max(1000), courseId: Id.optional() }),
    output: z.object({ certificates: z.array(CertificateOut) }),
    tables: ['membership_certificates', 'engine.scheduled_event'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    includes: ['contacts.get'],
    copy: MEMBER_DATA,
    examples: [{ templateId: EXAMPLE_ID, contactIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const template = await getObject<Partial<TemplateData>>(db, place, 'certificate-template', input.templateId);
      const contacts = await heldContacts(context, db, place, input.contactIds);
      const source = context.tenant.principal.kind === 'workflow' || context.tenant.principal.kind === 'workflow-ai-step' ? 'workflow' : 'hand';
      const made: CertificateRow[] = [];
      for (const contactId of contacts) {
        await liveMember(db, place, contactId);
        const row = await issueCertificate(context, db, place, template, contactId, source, input.courseId ?? null);
        if (row) made.push(row);
      }
      if (made.length === 0) return kept(context, { certificates: [] });
      return { certificates: made.map((c) => certificateOut(c, context.now())) };
    },
  });

  const revoke = recordTool({
    name: 'memberships.certificates.revoke',
    title: 'Revoke a certificate',
    description: 'Revokes an issued certificate: its verification page says it is no longer valid. Undo makes it valid again.',
    input: z.object({ id: Id }),
    output: CertificateOut,
    tables: ['membership_certificates'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await one<CertificateRow>(db, `SELECT ${COLUMNS} FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, input.id]);
      const [before] = found ? await shownCertificates(context, place, [found]) : [];
      if (!before) throw notFound();
      if (before.revoked_at !== null) return kept(context, certificateOut(before, context.now()));
      const after = await one<CertificateRow>(
        db,
        `UPDATE membership_certificates SET revoked_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [place.subAccountId, place.accountId, before.id, new Date(context.now())],
      );
      if (!after) throw notFound();
      logCertificate(context, before, after);
      return certificateOut(after, context.now());
    },
  });

  const list = recordTool({
    name: 'memberships.certificates.list',
    title: 'List certificates',
    description: "Issued certificates: a Member's own, or for staff every one (or a template's, or a Contact's).",
    input: z.object({ templateId: Id.optional(), contactId: Id.optional() }),
    output: z.object({ certificates: z.array(CertificateOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: unknown[] = [place.subAccountId, place.accountId];
      const where: string[] = [];
      let contact = input.contactId;
      if (context.tenant.principal.kind === 'member') {
        const me = await memberHere(context, db, place);
        if (contact !== undefined && contact !== me) throw notFound();
        contact = me;
      } else if (contact !== undefined) await requireContacts(context, db, place, [contact]);
      if (contact !== undefined) {
        values.push(contact);
        where.push(`contact_id = $${values.length}`);
      }
      if (input.templateId !== undefined) {
        values.push(input.templateId);
        where.push(`template_id = $${values.length}`);
      }
      const found = await rows<CertificateRow>(db, `SELECT ${COLUMNS} FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 ${where.map((w) => `AND ${w}`).join(' ')} ORDER BY issued_at DESC, id DESC LIMIT 1000`, values);
      return { certificates: (await shownCertificates(context, place, found)).map((c) => certificateOut(c, context.now())) };
    },
  });

  const pdf = recordTool({
    name: 'memberships.certificates.pdf',
    title: 'Download a certificate',
    description: "A certificate as a PDF, laid out by its template's print project (a plain certificate layout in the Brand's styles until it has one): a Member's own, or any for staff.",
    input: z.object({ id: Id }),
    output: z.object({ fileName: z.string(), pdfBase64: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    includes: ['builder.pdfs.render', 'brands.theme.get'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await one<CertificateRow>(db, `SELECT ${COLUMNS} FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, input.id]);
      const [c] = found ? await shownCertificates(context, place, [found]) : [];
      if (!c) throw notFound();
      if (context.tenant.principal.kind === 'member' && c.contact_id !== (await memberHere(context, db, place))) throw notFound();
      const template = await findObject<Partial<TemplateData>>(db, place, 'certificate-template', c.template_id, { trash: true });
      if (!template?.data.projectId) return { fileName: `${c.title} ${c.number}.pdf`, pdfBase64: (await defaultPdf(context, place, c)).toString('base64') };
      const rendered = await context.tools.call('builder.pdfs.render', {
        projectId: template.data.projectId,
        data: { certificate: { number: c.number, name: c.holder_name, title: c.title, body: c.fields.body ?? '', issuedAt: c.issued_at.toISOString(), expiresAt: c.expires_at?.toISOString() ?? null } },
      });
      if (!rendered.ok) throw invalid('id', 'The certificate could not be rendered now; try again.');
      return { fileName: `${c.title} ${c.number}.pdf`, pdfBase64: (rendered.data as { pdfBase64: string }).pdfBase64 };
    },
  });

  const verify = recordTool({
    name: 'memberships.certificates.verify',
    title: 'Verify a certificate',
    description: "The public verification page of a certificate, by its page's token, with no sign-in: only the holder's name, the certificate's title, its number, its dates and whether it is valid, expired or revoked.",
    input: z.object({ token: z.string().min(1).max(200) }),
    output: z.object({ number: z.string(), holderName: z.string(), title: z.string(), issuedAt: Instant, expiresAt: Instant.nullable(), status: z.enum(['valid', 'expired', 'revoked']) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { token: (input) => ({ kind: VERIFY_TOKEN, value: input.token }) },
    copy: MEMBER_DATA,
    examples: [{ token: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const c = await one<CertificateRow>(db, `SELECT ${COLUMNS} FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 AND fields->>'verifyToken' = $3`, [place.subAccountId, place.accountId, input.token]);
      if (!c) throw notFound();
      return { number: c.number, holderName: c.holder_name, title: c.title, issuedAt: c.issued_at.toISOString(), expiresAt: c.expires_at?.toISOString() ?? null, status: status(c, context.now()) };
    },
  });

  const exportCsv = recordTool({
    name: 'memberships.certificates.export',
    title: 'Export issued certificates',
    description: "Exports issued certificates (every one, or a template's) as CSV: number, holder, title and dates. It is a bulk export, so an internal agent needs a person's approval, and the approved file lists exactly the certificates it named.",
    input: z.object({ templateId: Id.optional() }),
    output: z.object({ fileName: z.string(), csv: z.string(), count: z.number().int() }),
    tables: ['membership_certificates'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure; it cannot be taken back.' },
    sensitive: { kind: 'bulk-export' },
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: unknown[] = [place.subAccountId, place.accountId];
      if (input.templateId !== undefined) values.push(input.templateId);
      const found = await shownCertificates(context, place, await rows<CertificateRow>(db, `SELECT ${COLUMNS} FROM membership_certificates WHERE sub_account_id = $1 AND account_id = $2 ${input.templateId ? 'AND template_id = $3' : ''} ORDER BY issued_at, number`, values));
      const csv = toCsv([['Number', 'Holder', 'Title', 'Issued', 'Expires', 'Status'], ...found.map((c) => [c.number, c.holder_name, c.title, c.issued_at.toISOString(), c.expires_at?.toISOString() ?? '', status(c, context.now())])]);
      context.activity.change({ recordKind: 'membership-export', recordId: uuidv7(), before: null, after: { what: 'certificates', count: found.length, numbers: found.map((c) => c.number) }, versionBefore: null, versionAfter: 1 });
      return { fileName: 'certificates.csv', csv, count: found.length };
    },
  });

  const remind = recordTool({
    name: REMIND_TOOL,
    title: 'Remind a holder their certificate expires',
    description:
      "The platform's own job, the template's reminder days before a certificate expires: emails its holder once that it expires and when, in its own informational category (portal certificates) they can turn off. A certificate revoked, already expired or with another expiry since gets none.",
    input: DueEvent,
    output: z.object({ sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: CERTIFICATE_EXPIRING, recordKind: 'contact', recordId: EXAMPLE_ID, data: { certificateId: EXAMPLE_ID, expiresAt: '2026-12-09T09:00:00.000Z' }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, skipped });
      const id = typeof input.data['certificateId'] === 'string' ? input.data['certificateId'] : null;
      const planned = typeof input.data['expiresAt'] === 'string' ? input.data['expiresAt'] : null;
      const holder = input.recordKind === 'contact' ? input.recordId : null;
      if (holder !== null && id !== null && planned !== null) await holdRecords(db, place, [holder]);
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      if (id === null || planned === null || holder === null) return nothing('The event names no certificate and holder.');
      const cert = await certificateRow(db, place, id);
      if (!cert || cert.contact_id !== holder) return nothing('The holder has no such certificate.');
      if (status(cert, context.now()) !== 'valid') return nothing(`The certificate is ${status(cert, context.now())}.`);
      if (cert.expires_at === null || cert.expires_at.toISOString() !== planned) return nothing('Its expiry changed since the reminder was planned.');
      const reach = (await standardValues(db, place, 'contact', [cert.contact_id], ['email'])).get(cert.contact_id) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('The holder has no email.');
      const portal = await portalOfPlace(db, place);
      const name = await businessName(context, portal);
      const first = (await memberName(db, place, cert.contact_id))?.split(' ')[0] ?? '';
      const base = portal.published ? ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '') : '';
      const when = cert.expires_at.toISOString().slice(0, 10);
      const subject = `Your certificate "${cert.title}" expires on ${when}`;
      const body = `${first ? `Hi ${first},\n\n` : ''}Your certificate "${cert.title}" from ${name} (number ${cert.number}) expires on ${when}.${base ? `\n\nYou can see it in your portal:\n\n${base}` : ''}`;
      const sent = await context.tools.call('conversations.send', { contactId: cert.contact_id, channel: 'email', subject, body, purpose: REMIND_PURPOSE, system: {} }, { key: `certificate-expiring-${cert.id}` });
      if (!sent.ok) return { sent: false, skipped: sent.error.message };
      return { sent: true, skipped: null };
    },
  });

  return [templates, templatesList, issue, revoke, list, pdf, verify, exportCsv, remind];
}

