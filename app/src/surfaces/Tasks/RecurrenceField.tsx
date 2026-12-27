/** The «Wiederholung» field of a task, the same one in Aufgaben and in the drawer of a contact. */
import { useState } from 'react';

import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { useT } from '../../i18n';
import { recurrenceOptions } from './taskFields';

/** The choice that opens the rule itself, weekdays, an end date, a number of times. */
const OWN_RULE = 'own';

/** How often a task repeats, in words; the last choice takes any rule the engine knows. */
export function RecurrenceField({ id, value, onChange }: { id: string; value: string; onChange: (rule: string) => void }) {
  const t = useT();
  const [own, setOwn] = useState(false);
  return (
    <>
      <Field label={t('tasks.field.recurrence')}>
        <Select
          id={id}
          value={own ? OWN_RULE : value}
          onChange={(next) => {
            setOwn(next === OWN_RULE);
            if (next !== OWN_RULE) onChange(next);
          }}
          options={[...recurrenceOptions(own ? '' : value, t), { value: OWN_RULE, label: t('tasks.recurrence.own') }]}
        />
      </Field>
      {own && (
        <Field label={t('tasks.recurrence.ownRule')} size="full">
          <input className="field" id={`${id}-own`} type="text" value={value} placeholder="FREQ=WEEKLY;INTERVAL=2;BYDAY=MO" onChange={(e) => onChange(e.target.value.trim())} />
        </Field>
      )}
    </>
  );
}
