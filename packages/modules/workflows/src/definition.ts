// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mergeSpotAt, type MergeSpot } from '@mados/record-core';
import { ToolError, type FieldProblem } from '@mados/tools';
import { isEmail, mergeFieldUses, onlyMergeField, replaceMergeFields, type MergeGrammar } from '@mados/shared';
import { isLocalDate } from '@mados/shared/local-time';
import { parse } from 'acorn';
import type * as z from 'zod';
import { CHOICE_LIMITS, OPTION_VALUES, SENDING_KINDS, STEP_BRANCH_IDS, TRIGGER_BY_KIND, TRIGGER_REFS } from './catalogue.ts';
import { Definition, FORMAT, FORMATS_READ, STEP_KINDS, STEP_SCHEMA, Settings, Trigger, type Binding, type Problem, type Step } from './schemas.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function invalidFields(fields: FieldProblem[], message?: string): ToolError {
  const first = fields[0];
  return new ToolError({ code: 'invalid_input', message: message ?? (fields.length === 1 && first ? first.message : fields.map((f) => `${f.path}: ${f.message}`).join(' ')), fields });
}

function issuesAt(prefix: string, error: z.ZodError): FieldProblem[] {
  return error.issues.map((issue) => ({ path: [prefix, ...issue.path.map(String)].filter((p) => p !== '').join('.'), message: issue.message }));
}

export function text(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return JSON.stringify(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface ParseOptions {
  closedTool?: (name: string) => string | null;
  dateFields?: (kind: string) => ReadonlySet<string> | null;
}

export function parseDefinition(raw: unknown, prefix: string, options: ParseOptions = {}): Definition {
  if (!isObject(raw)) throw invalidFields([{ path: prefix, message: 'A Workflow definition is an object with triggers, steps and settings.' }]);
  const problems: FieldProblem[] = [];
  const format = raw['format'];
  if (format !== undefined && (typeof format !== 'number' || !FORMATS_READ.includes(format as 1))) {
    problems.push({ path: `${prefix}.format`, message: `This definition uses format ${text(format)}; this server reads format ${FORMATS_READ.join(', ')}.` });
    throw invalidFields(problems);
  }
  const triggersIn = raw['triggers'] ?? [];
  const stepsIn = raw['steps'] ?? [];
  if (!Array.isArray(triggersIn)) problems.push({ path: `${prefix}.triggers`, message: 'Triggers are a list.' });
  if (!Array.isArray(stepsIn)) problems.push({ path: `${prefix}.steps`, message: 'Steps are a list.' });
  const triggers: unknown[] = [];
  const steps: unknown[] = [];
  const ids = new Set<string>();
  (Array.isArray(triggersIn) ? triggersIn : []).forEach((item, n) => {
    const at = `${prefix}.triggers.${n}`;
    const own = checkTrigger(item, at, options);
    if (own.length) {
      for (const entry of own) problems.push(entry);
      return;
    }
    const parsed = Trigger.safeParse(item);
    if (!parsed.success) for (const entry of issuesAt(at, parsed.error)) problems.push(entry);
    else {
      if (ids.has(parsed.data.id)) problems.push({ path: `${at}.id`, message: `The id ${parsed.data.id} is used twice; each step and trigger needs its own.` });
      ids.add(parsed.data.id);
      triggers.push(parsed.data);
    }
  });
  (Array.isArray(stepsIn) ? stepsIn : []).forEach((item, n) => {
    const at = `${prefix}.steps.${n}`;
    if (!isObject(item)) {
      problems.push({ path: at, message: 'A step is an object with an id and a kind.' });
      return;
    }
    const kind = item['kind'];
    if (typeof kind !== 'string' || !STEP_KINDS.includes(kind)) {
      problems.push({ path: `${at}.kind`, message: kind === undefined ? 'The step has no kind.' : `There is no step kind "${text(kind)}". The kinds are: ${STEP_KINDS.join(', ')}.` });
      return;
    }
    const own = checkStep(item, kind, at, options);
    if (own.length) {
      for (const entry of own) problems.push(entry);
      return;
    }
    const parsed = (STEP_SCHEMA.get(kind) as z.ZodType).safeParse(item);
    if (!parsed.success) {
      for (const entry of issuesAt(at, parsed.error)) problems.push(entry);
      return;
    }
    const step = parsed.data as Step;
    if (ids.has(step.id)) problems.push({ path: `${at}.id`, message: `The id ${step.id} is used twice; each step and trigger needs its own.` });
    ids.add(step.id);
    steps.push(step);
  });
  const settingsIn = raw['settings'] ?? {};
  const settings = Settings.safeParse(settingsIn);
  if (!settings.success) for (const entry of issuesAt(`${prefix}.settings`, settings.error)) problems.push(entry);
  if (problems.length) throw invalidFields(problems);
  return Definition.parse({ format: FORMAT, triggers, steps, settings: settings.success ? settings.data : {} });
}

function checkTrigger(item: unknown, at: string, options: ParseOptions): FieldProblem[] {
  if (!isObject(item)) return [{ path: at, message: 'A trigger is an object with an id and a kind.' }];
  const kind = item['kind'];
  const spec = typeof kind === 'string' ? TRIGGER_BY_KIND.get(kind) : undefined;
  if (!spec) return [{ path: `${at}.kind`, message: `There is no trigger "${String(kind)}". workflows.triggers.list lists the triggers.` }];
  const out: FieldProblem[] = [];
  const opts = isObject(item['options']) ? item['options'] : {};
  const opt = (name: string, message: string) => out.push({ path: `${at}.options.${name}`, message });
  for (const option of spec.options) {
    if (option.required && opts[option.name] === undefined && !(spec.kind === 'schedule' && option.name === 'days')) {
      if (['mapping', 'keep', 'mayAddContacts', 'requireSignature'].includes(option.name)) continue;
      opt(option.name, `Set ${option.name.replace(/Id$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()} for this trigger.`);
    }
  }
  for (const option of spec.options) {
    const allowed = OPTION_VALUES[option.type];
    const value = opts[option.name];
    if (allowed && value !== undefined && value !== null && !(typeof value === 'string' && allowed.includes(value))) {
      opt(option.name, `The ${spec.kind} trigger's ${option.name} filter is one of ${allowed.join(', ')}, not ${JSON.stringify(value)}.`);
    }
  }
  for (const [name, value] of Object.entries(opts)) {
    if (/(Minutes|Seconds|Days|days|minScore|afterMinutes)$/.test(name) && name !== 'offsetDays' && name !== 'offsetMinutes' && typeof value === 'number' && value < 0) {
      opt(name, `${name} cannot be negative.`);
    }
  }
  const match = opts['match'];
  if (isObject(match) && (typeof match['phrase'] !== 'string' || match['phrase'].trim() === '')) opt('match.phrase', 'The phrase to match is empty; give a word or phrase.');
  if (spec.kind === 'schedule') {
    const every = opts['every'];
    if (!['once', 'daily', 'weekly', 'monthly'].includes(String(every))) opt('every', 'A schedule runs once, daily, weekly or monthly.');
    if (every === 'weekly' && (!Array.isArray(opts['days']) || opts['days'].length === 0)) opt('days', 'A weekly schedule needs at least one day.');
    const date = opts['date'];
    if (date !== undefined && date !== null && !(typeof date === 'string' && isLocalDate(date))) opt('date', 'The day it runs is a date, written 2026-12-01.');
  }
  if (spec.kind === 'record.date' && typeof opts['field'] === 'string' && options.dateFields) {
    const dates = options.dateFields('contact');
    if (dates && !dates.has(opts['field'])) opt('field', `${opts['field']} is not a date field; a date trigger needs a date field.`);
  }
  if (spec.kind === 'engagement-score.changed') {
    const threshold = opts['threshold'];
    const given = threshold !== undefined && threshold !== null && threshold !== '';
    if (given && (typeof threshold !== 'number' || !Number.isFinite(threshold))) opt('threshold', 'The threshold is a number of points, such as 50.');
    if (opts['crosses'] !== undefined && opts['crosses'] !== null && !given) opt('threshold', 'Set the score it crosses (threshold), such as 50.');
  }
  if (spec.kind === 'website.event') {
    const event = opts['event'];
    if (event !== undefined && (typeof event !== 'string' || event.trim() === '' || event.length > 100)) opt('event', "The event is its name as the website's code tracks it, 1 to 100 characters, such as Pricing viewed.");
    const url = opts['url'];
    if (url !== undefined && url !== null && (typeof url !== 'string' || url.length > 2000)) opt('url', 'The page is a part of its address, such as /pricing or shop.example.com/pricing.');
    const unverified = opts['includeUnverified'];
    if (unverified !== undefined && unverified !== null && typeof unverified !== 'boolean') opt('includeUnverified', 'includeUnverified is true or false.');
  }
  if (spec.kind === 'task.due' && opts['offsetMinutes'] !== undefined && typeof opts['offsetMinutes'] !== 'number') opt('offsetMinutes', 'offsetMinutes is a number of minutes.');
  if (spec.kind === 'product-review.submitted') {
    for (const name of ['minRating', 'maxRating']) {
      const value = opts[name];
      if (value !== undefined && value !== null && !(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5)) opt(name, `${name} is a number of stars from 1 to 5.`);
    }
    const low = opts['minRating'];
    const high = opts['maxRating'];
    if (typeof low === 'number' && typeof high === 'number' && low > high) opt('maxRating', 'The highest rating is below the lowest; no review would start the workflow.');
  }
  const filter = item['filter'];
  if (filter !== undefined && filter !== null) {
    const facts = new Map(spec.facts.map((fact) => [fact.name, fact.type]));
    for (const condition of conditions(filter)) {
      const type = facts.get(condition.field.replace(/^trigger\./, ''));
      if ((type === 'number' || type === 'money') && ['more_than', 'less_than', 'is', 'is_not'].includes(condition.op) && condition.value !== undefined && !Number.isFinite(Number(condition.value))) {
        out.push({ path: `${at}.filter`, message: `${condition.field} is a number, so "${text(condition.value)}" cannot be compared with it.` });
      }
    }
  }
  return out;
}

export function branchIdProblem(kind: string, branches: unknown): string | null {
  const ids: readonly string[] | undefined = (STEP_BRANCH_IDS as Readonly<Record<string, readonly string[]>>)[kind];
  if (ids === undefined || !Array.isArray(branches)) return null;
  const unknown = branches.flatMap((b) => (isObject(b) && typeof b['id'] === 'string' && !ids.includes(b['id']) ? [b['id']] : []));
  if (unknown.length === 0) return null;
  return `A ${kind} step goes on by the branch whose id is one of ${ids.join(', ')}; ${unknown.map((id) => `"${id}"`).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} never taken.`;
}

const MOST_PREVIEW_TEXT = 500;
const MOST_OPPORTUNITY_TEXT = 300;

function notAnAddress(entry: string): string | null {
  if (entry.includes('{{')) return null;
  for (const part of entry.split(',')) {
    const address = part.trim();
    if (address !== '' && !isEmail(address)) return address;
  }
  return entry.trim() === '' ? entry : null;
}

function copyProblems(step: Extract<Step, { kind: 'send' }>, at: string): Problem[] {
  const out: Problem[] = [];
  if (step.channel !== 'email') {
    if ((step.cc?.length ?? 0) > 0 || (step.bcc?.length ?? 0) > 0 || (step.previewText ?? '').trim() !== '') {
      out.push(problem(step.id, null, at, `Only an email has Cc, Bcc and preview text; this step sends ${step.channel === 'sms' ? 'an SMS' : `by ${step.channel}`}.`));
    }
    return out;
  }
  for (const field of ['cc', 'bcc'] as const) {
    (step[field] ?? []).forEach((entry, i) => {
      const wrong = notAnAddress(entry);
      if (wrong !== null) out.push(problem(step.id, null, `${at}.${field}.${i}`, wrong.trim() === '' ? `${field === 'cc' ? 'Cc' : 'Bcc'} has an empty address; remove it.` : `"${wrong}" is not an email address; fix it or remove it from ${field === 'cc' ? 'Cc' : 'Bcc'}.`));
    });
  }
  if ((step.previewText ?? '').trim() !== '' && !step.emailTemplateId) out.push(problem(step.id, null, `${at}.previewText`, 'Preview text goes with an email template; choose a template or clear the preview text.'));
  if ((step.previewText ?? '').length > MOST_PREVIEW_TEXT) out.push(problem(step.id, null, `${at}.previewText`, `Preview text is at most ${MOST_PREVIEW_TEXT} characters; this has ${(step.previewText ?? '').length}.`));
  return out;
}

function checkStep(item: Record<string, unknown>, kind: string, at: string, options: ParseOptions): FieldProblem[] {
  const out: FieldProblem[] = [];
  const say = (path: string, message: string) => out.push({ path: path ? `${at}.${path}` : at, message });
  const branches = branchIdProblem(kind, item['branches']);
  if (branches !== null) say('branches', branches);
  if (kind === 'tags' && Array.isArray(item['tags'])) {
    item['tags'].forEach((tag, i) => {
      if (typeof tag === 'string' && tag.trim() === '') say(`tags.${i}`, 'A tag needs a name; this one is only spaces.');
    });
  }
  if (kind === 'note' && typeof item['body'] === 'string' && item['body'].trim() === '') say('body', 'The note is empty; a note step needs text.');
  if (kind === 'wait' && isObject(item['for']) && typeof item['for']['amount'] === 'number' && item['for']['amount'] < 0) say('for.amount', 'A wait cannot be negative.');
  if (kind === 'wait' && isObject(item['advanceWindow']) && typeof item['advanceWindow']['opens'] === 'string' && typeof item['advanceWindow']['closes'] === 'string' && item['advanceWindow']['closes'] <= item['advanceWindow']['opens']) {
    say('advanceWindow.closes', 'The window closes after it opens, on the same day.');
  }
  if (kind === 'wait' && isObject(item['until']) && isObject(item['until']['recurring'])) {
    const recurring = item['until']['recurring'];
    if (recurring['every'] === 'week' && !Array.isArray(recurring['days'])) say('until.recurring.days', 'A weekly window needs its days, such as ["tue"].');
    if (recurring['every'] === 'month' && typeof recurring['dayOfMonth'] !== 'number') say('until.recurring.dayOfMonth', 'A monthly window needs its day of the month, such as 15.');
  }
  if ((kind === 'split' || kind === 'ab-test') && Array.isArray(item['branches'])) {
    const total = item['branches'].reduce<number>((sum, b) => sum + (isObject(b) && typeof b['percent'] === 'number' ? b['percent'] : 0), 0);
    if (total !== 100) say('branches', `The paths' percentages add up to ${total}, not 100.`);
  }
  if (kind === 'router' && Array.isArray(item['branches'])) {
    const seen = new Map<string, string>();
    for (const branch of item['branches']) {
      if (!isObject(branch) || !Array.isArray(branch['values'])) continue;
      for (const value of branch['values']) {
        const keyOf = String(value).toLowerCase();
        if (seen.has(keyOf)) say('branches', `Two branches match the value "${String(value)}"; each value may lead to one branch.`);
        seen.set(keyOf, String(branch['id']));
      }
    }
  }
  if (kind === 'interactive' && Array.isArray(item['choices'])) {
    const limit = CHOICE_LIMITS[String(item['channel'])] ?? 10;
    if (item['choices'].length > limit) say('choices', `${String(item['channel'])} shows at most ${limit} buttons; this step has ${item['choices'].length}.`);
  }
  if (kind === 'tool' && typeof item['tool'] === 'string' && options.closedTool) {
    const why = options.closedTool(item['tool']);
    if (why) say('tool', why);
  }
  if (kind === 'code' && typeof item['source'] === 'string') {
    const why = importProblem(item['source']);
    if (why) say('source', why);
  }
  if (kind === 'ai' && isObject(item['agent']) && Array.isArray(item['agent']['tools']) && options.closedTool) {
    item['agent']['tools'].forEach((tool, i) => {
      const why = typeof tool === 'string' ? options.closedTool?.(tool) : null;
      if (why) say(`agent.tools.${i}`, why);
    });
  }
  return out;
}

export function importProblem(source: string): string | null {
  let program;
  try {
    program = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true });
  } catch {
    return null;
  }
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      return `The code imports ${String(node.source.value)}. A code step is one script: it cannot load files, packages or code from addresses; use fetch to a listed host, or tools.call.`;
    }
  }
  return null;
}

export interface FlatCondition {
  field: string;
  op: string;
  value?: unknown;
}

export function conditions(filter: unknown): FlatCondition[] {
  if (!isObject(filter)) return [];
  if (Array.isArray(filter['all'])) return filter['all'].flatMap(conditions);
  if (Array.isArray(filter['any'])) return filter['any'].flatMap(conditions);
  if (typeof filter['field'] === 'string' && typeof filter['op'] === 'string') return [{ field: filter['field'], op: filter['op'], value: filter['value'] }];
  return [];
}

export function stepIds(definition: Definition): Set<string> {
  return new Set(definition.steps.map((step) => step.id));
}

export function exits(step: Step): (string | null)[] {
  const out: (string | null)[] = [];
  const s = step as Step & { next?: string | null; branches?: { next?: string | null }[] };
  if (s.next !== undefined) out.push(s.next);
  for (const branch of s.branches ?? []) if (branch.next !== undefined) out.push(branch.next);
  if (step.kind === 'goto') out.push(step.target);
  if (step.kind === 'loop') out.push(step.body);
  return out;
}

const TEXT_FIELDS: ReadonlySet<string> = new Set(['firstName', 'lastName', 'email', 'phone', 'city', 'companyName', 'source', 'timeZone', 'type']);

function reaches(definition: Definition, from: string, until: (step: Step) => boolean, stop?: string, blocked?: (step: Step) => boolean): boolean {
  const byId = new Map(definition.steps.map((step) => [step.id, step]));
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length) {
    const id = queue.shift() as string;
    if (seen.has(id) || id === stop) continue;
    seen.add(id);
    const step = byId.get(id);
    if (!step) continue;
    if (until(step)) return true;
    if (blocked?.(step)) continue;
    for (const next of exits(step)) if (next) queue.push(next);
  }
  return false;
}

const MOST_MEDIA_FILES = 10;

export function pauses(step: Step): boolean {
  if (step.disabled) return false;
  if (step.kind === 'drip') return true;
  if (step.kind === 'wait') return (step.for !== undefined && step.for.amount > 0) || step.until !== undefined || step.event !== undefined || step.conditions !== undefined;
  return step.kind === 'interactive' || step.kind === 'approval';
}

function starts(definition: Definition): string[] {
  const out = definition.triggers.map((t) => t.start).filter((s): s is string => s !== null);
  if (definition.steps[0]) out.push(definition.steps[0].id);
  return [...new Set(out)];
}

export function addsWithoutPause(definition: Definition): { stepId: string; workflowId: string }[] {
  const out: { stepId: string; workflowId: string }[] = [];
  for (const step of definition.steps) {
    if (step.disabled || step.kind !== 'workflow' || step.action !== 'add') continue;
    if (!starts(definition).some((start) => reaches(definition, start, (s) => s.id === step.id, undefined, pauses))) continue;
    for (const workflowId of step.workflowIds ?? []) out.push({ stepId: step.id, workflowId });
  }
  return out;
}

export interface ProblemContext {
  workflowId: string;
  bindings: readonly Binding[];
  rollback?: boolean;
}

function problem(stepId: string | null, triggerId: string | null, path: string, message: string): Problem {
  return { stepId, triggerId, path, message };
}

export function draftProblems(definition: Definition, context: ProblemContext): Problem[] {
  const out: Problem[] = [];
  const ids = stepIds(definition);
  for (const binding of context.bindings) {
    if (binding.value === null) out.push(problem(binding.stepId, binding.triggerId, `bindings.${binding.key}`, `Choose ${binding.label} for this Sub-account before publishing.`));
  }
  for (const trigger of definition.triggers) {
    if (trigger.start !== null && !ids.has(trigger.start)) out.push(problem(null, trigger.id, `definition.triggers.${trigger.id}.start`, `The trigger starts at step ${trigger.start}, which is not in the workflow.`));
    const day = trigger.options['date'];
    if (trigger.kind === 'schedule' && trigger.options['every'] === 'once' && !(typeof day === 'string' && isLocalDate(day)) && context.rollback !== true) {
      out.push(problem(null, trigger.id, `definition.triggers.${trigger.id}.options.date`, 'Choose the day this schedule runs once.'));
    }
  }
  const noRecordOnly = definition.triggers.length > 0 && definition.triggers.every((t) => TRIGGER_BY_KIND.get(t.kind)?.noRecord === true);
  const hasComment = definition.triggers.some((t) => t.kind === 'social-comment.received');
  const hasPost = definition.triggers.length > 0 && definition.triggers.every((t) => t.kind.startsWith('social-post.'));
  for (const step of definition.steps) {
    const at = `definition.steps.${step.id}`;
    for (const next of exits(step)) {
      if (next !== null && !ids.has(next)) out.push(problem(step.id, null, `${at}.next`, `The step leads to step ${next}, which is not in the workflow.`));
    }
    if (step.disabled) continue;
    if (step.kind === 'send') {
      if ((step.mediaFileIds?.length ?? 0) > MOST_MEDIA_FILES) out.push(problem(step.id, null, `${at}.mediaFileIds`, `A message carries at most ${MOST_MEDIA_FILES} files from the Media library; remove some.`));
      if (step.channel === 'email') {
        if (!step.emailTemplateId && !(step.body ?? '').trim()) out.push(problem(step.id, null, `${at}.body`, 'An email step needs a template or a message; choose a template or write the email.'));
      } else if (step.channel === 'whatsapp') {
        if (!step.templateId && !(step.body ?? '').trim() && !step.mediaFileIds?.length) out.push(problem(step.id, null, `${at}.body`, 'A WhatsApp step needs a message or an approved template.'));
      } else if (!(step.body ?? '').trim() && !step.templateId && !step.mediaFileIds?.length) {
        out.push(problem(step.id, null, `${at}.body`, `The ${step.channel === 'sms' ? 'SMS' : step.channel} step has no message; write the text to send.`));
      }
      for (const found of copyProblems(step, at)) out.push(found);
    }
    if (step.kind === 'opportunity' && step.action !== 'remove') {
      for (const [field, words] of [['opportunityName', 'An Opportunity\'s name'], ['source', 'An Opportunity\'s source']] as const) {
        const typed = (step[field] ?? '').trim();
        if (mergeFields(typed).length === 0 && typed.length > MOST_OPPORTUNITY_TEXT) out.push(problem(step.id, null, `${at}.${field}`, `${words} is at most ${MOST_OPPORTUNITY_TEXT} characters; this has ${typed.length}.`));
      }
    }
    if (SENDING_KINDS.has(step.kind) && noRecordOnly && !('address' in step && step.address)) {
      out.push(problem(step.id, null, at, 'This step sends to the enrolled Contact, but the trigger starts the workflow without a Record, so there is no one to send to.'));
    }
    if (step.kind === 'tool' && actsOnEnrolledOpportunity(step) && !opportunityInReach(definition, step.id)) {
      out.push(problem(step.id, null, `${at}.input`, 'This step acts on the enrolled Record as an Opportunity, but no trigger of this workflow enrols an Opportunity and no Find opportunity step comes before it; start it from an Opportunity trigger, or add a Find opportunity step before it and use its id ({{steps.<its id>.id}}).'));
    }
    if (step.kind === 'comment-reply' && !hasComment) out.push(problem(step.id, null, at, 'A comment reply needs a comment trigger (social-comment.received) to reply to.'));
    if (step.kind === 'approval' && step.about === 'post' && !hasPost) out.push(problem(step.id, null, `${at}.about`, 'An approval of a post needs a social post trigger (such as social-post.drafted) to hand it the post.'));
    if (step.kind === 'loop' && step.over !== undefined) {
      const over = /^\{\{\s*record\.([A-Za-z]+)\s*\}\}$/.exec(step.over.trim());
      if (over?.[1] && !['tags', 'followerIds'].includes(over[1])) out.push(problem(step.id, null, `${at}.over`, `${over[1] === 'city' ? 'City' : over[1]} holds one value, not a list, so the loop has nothing to go through; loop over a list field, a step's list output or tags.`));
    }
    if (step.kind === 'goto') {
      const loopsBack = reaches(definition, step.target, (s) => s.id === step.id, undefined, pauses);
      if (loopsBack) out.push(problem(step.id, null, at, `This jump makes a loop with no wait in it, so it would run without pause; put a wait between step ${step.target} and this jump.`));
    } else if (step.kind !== 'loop' && !pauses(step)) {
      const loopsBack = exits(step).some((n) => n !== null && reaches(definition, n, (s) => s.id === step.id, undefined, (s) => pauses(s) || s.kind === 'loop' || s.kind === 'goto'));
      if (loopsBack) out.push(problem(step.id, null, at, 'This step leads back to itself with no wait in between, so it would run without pause; put a wait in that loop.'));
    }
    const untaken = branchIdProblem(step.kind, 'branches' in step ? step.branches : undefined);
    if (untaken !== null) out.push(problem(step.id, null, `${at}.branches`, untaken));
    if (step.kind === 'if-else') {
      for (const branch of step.branches) {
        for (const c of conditions(branch.condition)) {
          if (TEXT_FIELDS.has(c.field) && c.value !== undefined && typeof c.value !== 'string') {
            out.push(problem(step.id, null, `${at}.branches`, `${c.field} is a text field, so it cannot be compared with the ${typeof c.value} ${text(c.value)}.`));
          }
        }
      }
    }
  }
  for (const add of addsWithoutPause(definition)) {
    if (add.workflowId === context.workflowId) out.push(problem(add.stepId, null, `definition.steps.${add.stepId}`, 'This step adds Records to this same workflow; put a wait before it so it cannot loop without pause.'));
  }
  return out;
}

const OPPORTUNITY_FIELDS: ReadonlySet<string> = new Set(['id', 'ids', 'recordId', 'recordIds', 'opportunityId', 'opportunityIds']);

function actsOnEnrolledOpportunity(step: Extract<Step, { kind: 'tool' }>): boolean {
  if (!step.tool.startsWith('opportunities.')) return false;
  return Object.entries(step.input).some(([field, value]) => OPPORTUNITY_FIELDS.has(field) && mergeFields(value).includes('record.id'));
}

function opportunityInReach(definition: Definition, stepId: string): boolean {
  if (definition.triggers.length === 0) return true;
  if (definition.triggers.some((t) => t.kind.startsWith('opportunity.') || ['kind', 'fromKind', 'toKind'].some((option) => t.options[option] === 'opportunity'))) return true;
  return definition.steps.some((s) => s.kind === 'find-opportunity' && !s.disabled && reaches(definition, s.id, (other) => other.id === stepId));
}

export function refusalPath(p: Problem): string {
  return p.path.startsWith('definition.') ? p.path.slice('definition.'.length) : p.path;
}

export interface Reference {
  key: string;
  kind: Binding['kind'];
  stepId: string | null;
  triggerId: string | null;
  label: string;
  path: (string | number)[];
  value: string;
}

export interface StoredBinding extends Binding {
  path: (string | number)[];
}

const STEP_REFS: Readonly<Record<string, readonly { field: string; kind: Binding['kind']; label: string; many?: boolean }[]>> = {
  send: [
    { field: 'channelAccountId', kind: 'channel-account', label: 'a sender' },
    { field: 'emailTemplateId', kind: 'template', label: 'an email template' },
    { field: 'templateId', kind: 'template', label: 'a template' },
    { field: 'mediaFileIds', kind: 'other', label: 'a media file', many: true },
  ],
  'channel-window': [{ field: 'channelAccountId', kind: 'channel-account', label: 'a Channel account' }],
  interactive: [{ field: 'channelAccountId', kind: 'channel-account', label: 'a Channel account' }],
  call: [{ field: 'channelAccountId', kind: 'channel-account', label: 'a phone number' }],
  'ai-call': [
    { field: 'agentId', kind: 'other', label: 'an AI agent' },
    { field: 'channelAccountId', kind: 'channel-account', label: 'a phone number' },
  ],
  'voicemail-drop': [
    { field: 'channelAccountId', kind: 'channel-account', label: 'a phone number' },
    { field: 'recordingId', kind: 'other', label: 'a voicemail recording' },
  ],
  'review-request': [
    { field: 'channelAccountId', kind: 'channel-account', label: 'a sender' },
    { field: 'sourceId', kind: 'other', label: 'a review site' },
    { field: 'collectorId', kind: 'other', label: 'a video collector' },
  ],
  opportunity: [
    { field: 'pipelineId', kind: 'pipeline', label: 'a pipeline' },
    { field: 'stageId', kind: 'other', label: 'a pipeline stage' },
  ],
  'find-opportunity': [
    { field: 'pipelineId', kind: 'pipeline', label: 'a pipeline' },
    { field: 'stageId', kind: 'other', label: 'a pipeline stage' },
  ],
  'book-appointment': [{ field: 'calendarId', kind: 'calendar', label: 'a Calendar' }],
  'appointment-status': [{ field: 'calendarId', kind: 'calendar', label: 'a Calendar' }],
  'offer-access': [{ field: 'offerId', kind: 'other', label: 'an Offer' }],
  badge: [{ field: 'badgeId', kind: 'other', label: 'a badge' }],
  'channel-access': [{ field: 'channelId', kind: 'other', label: 'a private channel' }],
  affiliate: [
    { field: 'campaignId', kind: 'other', label: 'an affiliate campaign' },
    { field: 'affiliateId', kind: 'other', label: 'an affiliate' },
  ],
  webhook: [{ field: 'credentialId', kind: 'credential', label: 'a credential' }],
  workflow: [{ field: 'workflowIds', kind: 'workflow', label: 'a workflow', many: true }],
  approval: [{ field: 'approverIds', kind: 'user', label: 'an approver', many: true }],
  assign: [{ field: 'userIds', kind: 'user', label: 'a User', many: true }],
};

export function references(definition: Definition): Reference[] {
  const out: Reference[] = [];
  for (const trigger of definition.triggers) {
    for (const ref of TRIGGER_REFS[trigger.kind] ?? []) {
      const value = trigger.options[ref.option];
      if (typeof value === 'string' && value) {
        out.push({ key: `${trigger.id}.${ref.option}`, kind: ref.binding as Binding['kind'], stepId: null, triggerId: trigger.id, label: `a ${ref.label}`.replace(/^a ([AEIOU])/, 'an $1'), path: ['options', ref.option], value });
      }
    }
  }
  for (const step of definition.steps) {
    const s = step as unknown as Record<string, unknown>;
    for (const ref of STEP_REFS[step.kind] ?? []) {
      const value = s[ref.field];
      if (ref.many && Array.isArray(value)) {
        value.forEach((id, i) => {
          if (typeof id === 'string') out.push({ key: `${step.id}.${ref.field}.${i}`, kind: ref.kind, stepId: step.id, triggerId: null, label: ref.label, path: [ref.field, i], value: id });
        });
      } else if (typeof value === 'string' && value) {
        out.push({ key: `${step.id}.${ref.field}`, kind: ref.kind, stepId: step.id, triggerId: null, label: ref.label, path: [ref.field], value });
      }
    }
    if (step.kind === 'notify') {
      step.to.forEach((to, i) => {
        if (typeof to === 'object') out.push({ key: `${step.id}.to.${i}`, kind: 'user', stepId: step.id, triggerId: null, label: 'a User to notify', path: ['to', i, 'userId'], value: to.userId });
      });
    }
    if ((step.kind === 'task' || step.kind === 'manual-action') && typeof step.assignee === 'object' && 'userId' in step.assignee) {
      out.push({ key: `${step.id}.assignee`, kind: 'user', stepId: step.id, triggerId: null, label: 'an assignee', path: ['assignee', 'userId'], value: step.assignee.userId });
    }
    if (step.kind === 'code') {
      for (const [name, id] of Object.entries(step.secrets)) {
        out.push({ key: `${step.id}.secrets.${name}`, kind: 'credential', stepId: step.id, triggerId: null, label: 'a credential', path: ['secrets', name], value: id });
      }
    }
    for (const field of ['target', 'to'] as const) {
      const at = s[field];
      const labelId = at !== null && typeof at === 'object' && 'linked' in at ? (at as { linked?: { labelId?: unknown } }).linked?.labelId : undefined;
      if (typeof labelId === 'string' && labelId !== '') {
        out.push({ key: `${step.id}.${field}.linked.labelId`, kind: 'other', stepId: step.id, triggerId: null, label: 'a link label', path: [field, 'linked', 'labelId'], value: labelId });
      }
    }
    if (step.kind === 'find-create' && step.link !== undefined && step.link.labelId !== '') {
      out.push({ key: `${step.id}.link.labelId`, kind: 'other', stepId: step.id, triggerId: null, label: 'a link label', path: ['link', 'labelId'], value: step.link.labelId });
    }
    const calendarId = step.kind === 'tool' && step.tool === 'calendars.links.create' ? step.input['calendarId'] : undefined;
    if (typeof calendarId === 'string' && calendarId !== '') {
      out.push({ key: `${step.id}.input.calendarId`, kind: 'calendar', stepId: step.id, triggerId: null, label: 'a Calendar', path: ['input', 'calendarId'], value: calendarId });
    }
    if (step.kind === 'tool' && step.tool === 'contacts.merge.apply') {
      for (const field of ['keepId', 'mergeId'] as const) {
        const id = step.input[field];
        if (typeof id === 'string' && id !== '') out.push({ key: `${step.id}.input.${field}`, kind: 'other', stepId: step.id, triggerId: null, label: 'a Contact to merge', path: ['input', field], value: id });
      }
    }
    if (step.kind === 'call' && typeof step.ringFirst === 'object') {
      out.push({ key: `${step.id}.ringFirst`, kind: 'user', stepId: step.id, triggerId: null, label: 'a User to ring first', path: ['ringFirst', 'userId'], value: step.ringFirst.userId });
    }
  }
  return out;
}

export function bindingsFor(definition: Definition): StoredBinding[] {
  return references(definition).map((ref) => ({ key: ref.key, kind: ref.kind, stepId: ref.stepId, triggerId: ref.triggerId, label: ref.label, value: null, path: ref.path }));
}

export function applyBinding(definition: Definition, binding: StoredBinding, id: string): Definition {
  const copy = structuredClone(definition);
  const holder = (binding.stepId !== null ? copy.steps.find((s) => s.id === binding.stepId) : copy.triggers.find((t) => t.id === binding.triggerId)) as Record<string | number, unknown> | undefined;
  if (!holder) return copy;
  let at: Record<string | number, unknown> = holder;
  for (const part of binding.path.slice(0, -1)) {
    const next = at[part];
    if (next === null || typeof next !== 'object') return copy;
    at = next as Record<string | number, unknown>;
  }
  const last = binding.path.at(-1);
  if (last !== undefined) at[last] = id;
  return copy;
}

export function liveBindings(definition: Definition, bindings: readonly StoredBinding[]): StoredBinding[] {
  const steps = stepIds(definition);
  const triggers = new Set(definition.triggers.map((t) => t.id));
  return bindings.filter((b) => (b.stepId !== null ? steps.has(b.stepId) : b.triggerId !== null && triggers.has(b.triggerId)));
}

export function publicBinding(binding: StoredBinding): Binding {
  return { key: binding.key, kind: binding.kind, stepId: binding.stepId, triggerId: binding.triggerId, label: binding.label, value: binding.value };
}

export function replaceText(definition: Definition, find: string, replacement: string): { definition: Definition; changed: number } {
  let changed = 0;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value.includes(find)) return value;
      changed++;
      return value.split(find).join(replacement);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'id' || k === 'kind' ? v : walk(v)]));
    return value;
  };
  const steps = definition.steps.map((step) => walk(step));
  const triggers = definition.triggers.map((trigger) => walk(trigger));
  return { definition: { ...definition, steps: steps as Step[], triggers: triggers as Definition['triggers'] }, changed };
}

export function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

export function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (isObject(v)) return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

export function compare(from: Definition, to: Definition) {
  const before = new Map(from.steps.map((s) => [s.id, s]));
  const after = new Map(to.steps.map((s) => [s.id, s]));
  const added = to.steps.filter((s) => !before.has(s.id)).map((s) => ({ stepId: s.id, kind: s.kind }));
  const removed = from.steps.filter((s) => !after.has(s.id)).map((s) => ({ stepId: s.id, kind: s.kind }));
  const changed = to.steps.flatMap((s) => {
    const old = before.get(s.id);
    if (!old) return [];
    const a = old as unknown as Record<string, unknown>;
    const b = s as unknown as Record<string, unknown>;
    const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== 'next' && !same(a[k], b[k])).sort();
    return fields.length ? [{ stepId: s.id, kind: s.kind, fields }] : [];
  });
  return { added, removed, changed };
}

export function renameSteps(steps: readonly Step[], newId: (old: string) => string): Step[] {
  const map = new Map(steps.map((s) => [s.id, newId(s.id)]));
  const rename = (id: string | null | undefined) => (id === null || id === undefined ? id : (map.get(id) ?? id));
  return steps.map((step) => {
    const copy = structuredClone(step) as Step & { next?: string | null; branches?: { next?: string | null }[]; target?: string; body?: string };
    copy.id = map.get(step.id) ?? step.id;
    if (copy.next !== undefined) copy.next = rename(copy.next) ?? null;
    if (Array.isArray(copy.branches)) for (const b of copy.branches) if (b.next !== undefined) b.next = rename(b.next) ?? null;
    if (copy.kind === 'goto') copy.target = rename(copy.target) ?? copy.target;
    if (copy.kind === 'loop') copy.body = rename(copy.body) ?? copy.body;
    return copy;
  });
}

const WORKFLOW_FIELDS: MergeGrammar = { openBraces: true };

const blank = (value: unknown) => value === undefined || value === null || value === '';

export type StepValues = (name: string, spot?: MergeSpot) => unknown;

export function render(source: string, values: StepValues, asData = false): string {
  return replaceMergeFields(source, ({ field, fallback, index }) => {
    const value = values(field, { ...mergeSpotAt(source, index), ...(asData ? { asData: true } : {}) });
    if (blank(value)) return fallback?.trim() ?? '';
    return text(value);
  }, WORKFLOW_FIELDS);
}

export function renderQuoting(source: string, values: StepValues, quote: (name: string) => boolean, quoted: string[]): string {
  return replaceMergeFields(source, ({ field: name, fallback, index }) => {
    const value = values(name, mergeSpotAt(source, index));
    if (blank(value)) return fallback?.trim() ?? '';
    if (!quote(name)) return text(value);
    const ref = `[website data ${quoted.length + 1}]`;
    quoted.push(`${ref} ${name}: ${JSON.stringify(text(value))}`);
    return ref;
  }, WORKFLOW_FIELDS);
}

export function renderDeep(value: unknown, values: StepValues): unknown {
  if (typeof value === 'string') {
    const whole = onlyMergeField(value, WORKFLOW_FIELDS);
    if (whole !== null && whole.fallback === undefined && whole.field !== '') {
      const v = values(whole.field, { asData: true });
      if (v !== undefined) return v;
    }
    return render(value, values);
  }
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, values));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderDeep(v, values)]));
  return value;
}

export function mergeFields(value: unknown): string[] {
  if (typeof value === 'string') return mergeFieldUses(value, WORKFLOW_FIELDS).map((use) => use.field);
  if (Array.isArray(value)) return value.flatMap(mergeFields);
  if (isObject(value)) return Object.values(value).flatMap(mergeFields);
  return [];
}

export function engineSteps(definition: Definition): { kind: 'tool'; tool: string; input: Record<string, unknown> }[] | null {
  const out: { kind: 'tool'; tool: string; input: Record<string, unknown> }[] = [];
  for (const step of definition.steps) {
    if (step.disabled) continue;
    if (step.kind === 'tool') out.push({ kind: 'tool', tool: step.tool, input: step.input });
    else if (step.kind === 'tags') out.push({ kind: 'tool', tool: step.action === 'add' ? 'records.tags.add' : 'records.tags.remove', input: { recordId: '{{record.id}}', tags: step.tags } });
    else if (step.kind === 'note') out.push({ kind: 'tool', tool: 'records.notes.create', input: { recordIds: ['{{record.id}}'], body: step.body } });
    else return null;
  }
  return out;
}
