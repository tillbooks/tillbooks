/**
 * D344 (lane erp-open): the settings of a payment. Money path: only a person sets them (`humanOnly`), under `pay`
 * like their neighbours in `registry.ts`. Every default is the behaviour from before D344.
 */
import type { SettingDef } from './registry.js';

const AREA = { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } } as const;

export const PAYMENT_CHECK_SETTINGS: readonly SettingDef[] = [
  // US-A14.28 (row op-app-unapply).
  {
    key: 'payments.release_reason',
    schema: { type: 'enum', values: ['optional', 'required'] },
    default: 'optional',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: AREA,
    label: { en: 'Reason when a payment is taken off an invoice', 'de-CH': 'Grund, wenn eine Zahlung von einer Rechnung gelöst wird' },
    description: {
      en: 'optional (default): a payment can be taken off an invoice with or without a reason. required: TILL asks for the reason first. Who did it, and when, is kept either way.',
      'de-CH': 'optional (Standard): Eine Zahlung lässt sich mit oder ohne Grund von einer Rechnung lösen. required: TILL verlangt zuerst einen Grund. Wer es wann getan hat, bleibt in jedem Fall festgehalten.',
    },
  },
  // US-A14.29 (row op-pay-dup, error 11).
  {
    key: 'payments.duplicate_check',
    schema: { type: 'enum', values: ['off', 'warn', 'ask_reason'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: AREA,
    label: { en: 'Customer payment entered twice', 'de-CH': 'Kundenzahlung doppelt erfasst' },
    description: {
      en: 'off (default): nothing is said. warn: when the same amount from the same customer was already booked within the days set beside this, TILL names those payments and books anyway. ask_reason: TILL books only once a reason says why both are right. Bank lines and payment runs have their own checks and are never asked.',
      'de-CH': 'off (Standard): TILL sagt nichts. warn: Ist derselbe Betrag desselben Kunden innert der Tage daneben schon gebucht, nennt TILL diese Zahlungen und bucht trotzdem. ask_reason: TILL bucht erst, wenn ein Grund sagt, warum beide stimmen. Bankzeilen und Zahlungsläufe haben eigene Prüfungen und werden nie gefragt.',
    },
  },
  {
    key: 'payments.duplicate_days',
    schema: { type: 'integer', min: 0, max: 90, unit: 'days' },
    default: 7,
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: AREA,
    label: { en: 'Days between two equal payments', 'de-CH': 'Tage zwischen zwei gleichen Zahlungen' },
    description: {
      en: 'How far apart the dates of two equal customer payments may be for TILL to name the earlier one. 7 is the default; 0 looks at the same day only. Used with payments.duplicate_check.',
      'de-CH': 'Wie weit die Daten zweier gleicher Kundenzahlungen auseinanderliegen dürfen, damit TILL die frühere nennt. 7 ist der Standard; 0 schaut nur auf denselben Tag. Gilt mit payments.duplicate_check.',
    },
  },
  // US-A14.27 (error 8) and D342 (error 7): one key for a customer invoice and for a supplier bill without a Skonto term.
  {
    key: 'payments.skonto_check_percent',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 0,
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: AREA,
    label: { en: 'Name a Skonto above this share', 'de-CH': 'Skonto ab diesem Anteil nennen' },
    description: {
      en: '0 (default): no check. Any other number: TILL names a Skonto above this percentage of the invoice before and after the booking. On a customer invoice it counts with its VAT and together with earlier ones; on a supplier bill it is asked only when the bill has no Skonto term, because a term keeps its own limit. It warns only and books what you say.',
      'de-CH': '0 (Standard): keine Prüfung. Jede andere Zahl: TILL nennt ein Skonto über diesem Prozentsatz der Rechnung vor und nach dem Buchen. Auf einer Kundenrechnung zählt es samt MWST und zusammen mit früheren; auf einer Lieferantenrechnung nur, wenn sie keine Skontokondition hat, denn eine Kondition behält ihre eigene Grenze. Es ist nur ein Hinweis, gebucht wird, was du angibst.',
    },
  },
];
