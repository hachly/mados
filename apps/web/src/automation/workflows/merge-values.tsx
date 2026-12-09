// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { onlyMergeField } from '@mados/shared';
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mados/ui';
import { useMemo, type ReactNode } from 'react';
import { useApp } from '../../app-context.tsx';
import type { MessageKey, Translate } from '../../i18n/translator.ts';
import { plainKey } from '../../records/field-label.ts';
import { MergeFieldsExtra, type MergeFieldGroup } from '../../shared/merge-fields.tsx';
import { earlierSteps, stepOutputs } from './forms/conditions.tsx';
import { Choice, Field } from './forms/fields.tsx';
import { nameOf } from './steps.ts';
import { useTriggerKinds } from './trigger-kinds.ts';
import type { Definition } from './types.ts';

export interface WorkflowValue {
  name: string;
  label: string;
  date: boolean;
}

const PLAIN_FACTS = new Set(['text', 'number', 'money', 'date', 'id', 'boolean']);

const DATE_ONLY: ReadonlySet<string> = new Set(['record.date date']);

export const factWords = (name: string, t: Translate): string => t(`automation.fact.${name}` as MessageKey) || plainKey(name);

export function useWorkflowValues(definition: Definition, stepId: string | null): { id: string; label: string; values: WorkflowValue[] }[] {
  const { t } = useApp();
  const kinds = useTriggerKinds(definition.triggers.map((tr) => tr.kind));
  return useMemo(() => {
    const groups = definition.triggers.map((trigger) => {
      const facts = (kinds.find((k) => k.kind === trigger.kind)?.facts ?? []).filter((fact) => PLAIN_FACTS.has(fact.type)).map((fact) => ({ name: `trigger.${fact.name}`, label: factWords(fact.name, t), date: fact.type === 'date' && !DATE_ONLY.has(`${trigger.kind} ${fact.name}`) }));
      const keep = trigger.kind === 'inbound-webhook' && Array.isArray(trigger.options['keep']) ? trigger.options['keep'].filter((p): p is string => typeof p === 'string' && p !== '') : [];
      return {
        id: trigger.id,
        label: t('automation.mergeFields.fromTrigger', { name: nameOf(definition, trigger.id, t) ?? '' }),
        values: [...facts, ...keep.map((path) => ({ name: `trigger.${path}`, label: path, date: false }))],
      };
    });
    const earlier = stepId === null ? [] : earlierSteps(definition, stepId);
    const steps = earlier.flatMap((step) =>
      stepOutputs(step).map((kept) => ({ name: `steps.${step.id}.${kept.name}`, label: `${nameOf(definition, step.id, t) ?? ''}: ${t(kept.label)}`, date: kept.date === true })),
    );
    return [...groups, { id: 'steps', label: t('automation.mergeFields.fromSteps'), values: steps }].filter((group) => group.values.length > 0);
  }, [definition, stepId, kinds, t]);
}

const LOCAL = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/;

type WhenMode = 'now' | 'pick' | 'workflow' | 'typed';

export function nextHour(): string {
  const at = new Date(Date.now() + 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:00`;
}

export function useFirstWhen(definition: Definition, stepId: string): () => string {
  const values = useWorkflowValues(definition, stepId);
  const start = values.some((g) => g.values.some((v) => v.name === 'trigger.start'));
  return () => (start ? '{{trigger.start}}' : nextHour());
}

export function WhenField({ label, value, onChange, readOnly, definition, stepId, now, hint }: { label: string; value: string; onChange: (value: string | undefined, soon: boolean) => void; readOnly: boolean; definition: Definition; stepId: string; now?: string; hint?: string }) {
  const { t } = useApp();
  const dates = useWorkflowValues(definition, stepId).flatMap((g) => g.values.filter((v) => v.date));
  const only = onlyMergeField(value);
  const one = only !== null && only.fallback === undefined ? only.field : undefined;
  const local = LOCAL.exec(value);
  const mode: WhenMode = value === '' && now !== undefined ? 'now' : one !== undefined ? 'workflow' : value === '' || local ? 'pick' : 'typed';
  const modes: WhenMode[] = [...(now !== undefined ? ['now' as const] : []), 'pick', ...(dates.length > 0 || mode === 'workflow' ? ['workflow' as const] : []), ...(mode === 'typed' ? ['typed' as const] : [])];
  const words = (m: WhenMode) => (m === 'now' ? (now ?? '') : t(`automation.when.${m}` as MessageKey));
  const choose = (m: WhenMode) => onChange(m === 'now' ? undefined : m === 'workflow' ? `{{${dates[0]?.name ?? 'trigger.start'}}}` : nextHour(), false);
  const items = one !== undefined && !dates.some((d) => d.name === one) ? [...dates, { name: one, label: factWords(one.split('.').at(-1) ?? one, t), date: true }] : dates;
  return (
    <>
      <Choice label={label} value={mode} options={modes} disabled={readOnly} words={words} onChange={choose} />
      {mode === 'pick' ? (
        <Field label={t('automation.when.at')} {...(hint ? { hint } : {})}>
          {(id) => <Input id={id} type="datetime-local" value={local ? `${local[1]}T${local[2]}` : ''} readOnly={readOnly} onChange={(e) => onChange(e.target.value.replace('T', ' '), false)} data-testid="when-picked" />}
        </Field>
      ) : null}
      {mode === 'workflow' ? (
        <Field label={t('automation.when.value')}>
          {(id) => (
            <Select value={one ?? ''} disabled={readOnly} onValueChange={(name) => onChange(`{{${name}}}`, false)}>
              <SelectTrigger id={id} aria-label={t('automation.when.value')} data-testid="when-value">
                <SelectValue placeholder={t('automation.panel.choose')} />
              </SelectTrigger>
              <SelectContent>
                {items.map((d) => (
                  <SelectItem key={d.name} value={d.name}>
                    {d.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      ) : null}
      {mode === 'typed' ? (
        <Field label={t('automation.when.typed')}>{(id) => <Input id={id} value={value} readOnly={readOnly} onChange={(e) => onChange(e.target.value, true)} />}</Field>
      ) : null}
    </>
  );
}

export function WorkflowMergeFields({ definition, stepId, children }: { definition: Definition; stepId: string | null; children: ReactNode }) {
  const groups = useWorkflowValues(definition, stepId);
  const extra = useMemo<MergeFieldGroup[]>(() => groups.map((g) => ({ id: g.id, label: g.label, fields: g.values.map((v) => ({ name: v.name, label: v.label })) })), [groups]);
  return <MergeFieldsExtra value={extra}>{children}</MergeFieldsExtra>;
}
