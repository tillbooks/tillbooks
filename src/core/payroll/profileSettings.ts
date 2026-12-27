/**
 * Q04 (D242), Lohnstammdaten und Übergabe: the settings rows, spread into the registry with ONE line
 * (`src/core/settings/registry.ts`), so builders appending to the registry in parallel collide over a line.
 *
 * Every default keeps today's behaviour (D172, U3): the hand-off grows (`payroll.export_*` on, the A34 record
 * plus the new fields), every new form group and checklist step is off. None changes what money does, so each
 * is owned by `hr.manage` and drafts under `customize`. The statutory defaults come from the dated data files.
 *
 * A LEAF for the registry: it imports only types from it and values from the statutory leaf module.
 */

import type { SettingDef } from '../settings/registry.js';
import { HOLIDAY_WEEKS_DEFAULT, HOLIDAY_WEEKS_YOUNG_DEFAULT } from './statutory/holidayWeeks.js';

const AREA = { id: 'Q04', label: { en: 'Payroll master data', 'de-CH': 'Lohnstammdaten' } } as const;
const ON_OFF = { type: 'enum', values: ['on', 'off'] } as const;

function onOff(key: string, dflt: 'on' | 'off', label: [string, string], description: [string, string]): SettingDef {
  return {
    key,
    schema: ON_OFF,
    default: dflt,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: label[0], 'de-CH': label[1] },
    description: { en: description[0], 'de-CH': description[1] },
  };
}

export const Q04_SETTINGS: readonly SettingDef[] = [
  {
    key: 'hr.personnel_number',
    schema: { type: 'enum', values: ['auto', 'manual'] },
    default: 'auto',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Personnel number', 'de-CH': 'Personalnummer' },
    description: {
      en: 'auto (default): the first payroll profile of a person gets the next free number. manual: you type it.',
      'de-CH': 'auto (Standard): Das erste Lohnprofil einer Person bekommt die nächste freie Nummer. manual: Du tippst sie selbst.',
    },
  },
  {
    key: 'hr.full_time_hours',
    schema: { type: 'integer', min: 1, max: 60 },
    default: 42,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Full-time hours a week', 'de-CH': 'Wochenstunden bei Vollzeit' },
    description: {
      en: 'The hours of a full-time week. Without own weekly hours, a person gets this times the Pensum.',
      'de-CH': 'Die Stunden einer Vollzeitwoche. Ohne eigene Wochenstunden gilt diese Zahl mal das Pensum.',
    },
  },
  {
    key: 'hr.job_share_change',
    schema: { type: 'enum', values: ['today', 'ask', 'whole'] },
    default: 'today',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'New job share without a day', 'de-CH': 'Neues Pensum ohne Tag' },
    description: {
      en: 'today (default): a new job share counts from today, the months before stay. If the share of today was itself entered today, it corrects that entry. ask: the day must be given. whole: it counts for the whole past too. A change that lies ahead stays in every case.',
      'de-CH': 'today (Standard): Ein neues Pensum gilt ab heute, die Monate davor bleiben. Wurde das heutige Pensum selbst erst heute eingetragen, korrigiert es diesen Eintrag. ask: Der Tag muss angegeben werden. whole: Es gilt auch für die ganze Zeit davor. Eine Änderung, die erst noch kommt, bleibt in jedem Fall.',
    },
  },
  onOff('hr.dated_changes', 'off', ['Changes from a date', 'Änderungen ab Datum'], [
    'off (default): a change to the payroll profile applies from today. on: a change may apply from another day; the earlier state stays visible.',
    'off (Standard): Eine Änderung am Lohnprofil gilt ab heute. on: Sie kann ab einem anderen Tag gelten; der frühere Stand bleibt sichtbar.',
  ]),
  onOff('hr.children', 'off', ['Children', 'Kinder'], [
    'on: the payroll profile carries the children with birth dates for the family allowances.',
    'on: Das Lohnprofil führt die Kinder mit Geburtsdatum für die Familienzulagen.',
  ]),
  onOff('hr.exit_reason', 'off', ['Exit reason', 'Austrittsgrund'], [
    'on: the payroll profile carries the exit reason and the last working day.',
    'on: Das Lohnprofil führt Austrittsgrund und letzten Arbeitstag.',
  ]),
  onOff('hr.cost_center_split', 'off', ['Cost-centre split', 'Kostenstellen-Aufteilung'], [
    'on: a person has a default split of the wage over cost centres in percent.',
    'on: Eine Person hat eine Standard-Aufteilung des Lohns auf Kostenstellen in Prozent.',
  ]),
  onOff('payroll.source_tax', 'off', ['Source tax data', 'Quellensteuer-Angaben'], [
    'on: the payroll profile carries the source tax canton and tariff code (A0N) and whether the spouse is Swiss or holds a C permit.',
    'on: Das Lohnprofil führt Quellensteuer-Kanton und Tarifcode (A0N) und ob der Ehepartner Schweizer ist oder die C-Bewilligung hat.',
  ]),
  // D282 point 3 (li-qst-letters, 17.12.2026): `law` (default) admits exactly the ESTV tariff codes
  // (`profileFields.ts`, the 2027 record format); `shape` keeps the form check before 17.12.2026.
  {
    key: 'payroll.qst_code_check',
    schema: { type: 'enum', values: ['law', 'shape'] },
    default: 'law',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Source tax code check', 'de-CH': 'Prüfung des Quellensteuer-Codes' },
    description: {
      en: 'law (default): only the tariff codes the ESTV defines, with their child and canton rules (A0N, H1Y, G9N, HEN). shape: any letter, digit and Y or N, for a code your canton issues before TILL knows it.',
      'de-CH': 'law (Standard): nur die Tarifcodes der ESTV, mit ihren Regeln zu Kindern und Kanton (A0N, H1Y, G9N, HEN). shape: jeder Buchstabe mit Ziffer und Y oder N, für einen Code deines Kantons, den TILL noch nicht kennt.',
    },
  },
  onOff('payroll.cross_border', 'off', ['Cross-border workers', 'Grenzgänger'], [
    'on: the payroll profile carries the country of residence abroad and the certificate of residence.',
    'on: Das Lohnprofil führt den Wohnsitzstaat im Ausland und die Ansässigkeitsbescheinigung.',
  ]),
  onOff('payroll.absence_pay', 'off', ['Continued pay on absences', 'Lohnfortzahlung bei Abwesenheiten'], [
    'on: an absence carries the continued pay and the incapacity in percent.',
    'on: Eine Abwesenheit nennt Lohnfortzahlung und Arbeitsunfähigkeit in Prozent.',
  ]),
  {
    key: 'payroll.export_fields',
    schema: { type: 'enum', values: ['all', 'none'] },
    default: 'all',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Payroll fields in the hand-off', 'de-CH': 'Lohnstammdaten in der Übergabe' },
    description: {
      en: 'all (default): the hand-off carries every payroll field and each changed value. none: name, Pensum, dates and AHV only.',
      'de-CH': 'all (Standard): Die Übergabe enthält alle Lohnstammdaten und jede geänderte Angabe. none: nur Name, Pensum, Daten und AHV.',
    },
  },
  onOff('payroll.export_absences', 'on', ['Absences in the hand-off', 'Abwesenheiten in der Übergabe'], [
    'on (default): the hand-off lists the month\'s absences.',
    'on (Standard): Die Übergabe nennt die Abwesenheiten des Monats.',
  ]),
  onOff('payroll.export_spesen', 'on', ['Expenses in the hand-off', 'Spesen in der Übergabe'], [
    'on (default): the hand-off lists each person\'s open expenses by Lohnausweis Ziffer 13.',
    'on (Standard): Die Übergabe nennt die offenen Spesen jeder Person nach Ziffer 13 des Lohnausweises.',
  ]),
  // D253 (coordinator, 27.11.2026): a hand-off that carries AHV numbers refuses while a person has none, a masked copy
  // (copies.ahv_numbers=blank) and a real book alike. New behaviour on a real book, so it is a setting (D172).
  {
    key: 'payroll.export_missing_ahv',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Hand-off without an AHV number', 'de-CH': 'Übergabe ohne AHV-Nummer' },
    description: {
      en: 'refuse (default): a hand-off that carries AHV numbers is refused while a person in it has none, and the answer names each person; a provider cannot register a wage without the number. allow: the hand-off goes out with an empty AHV number for that person.',
      'de-CH': 'refuse (Standard): Eine Übergabe mit AHV-Nummern wird abgelehnt, solange eine Person darin keine hat, und die Antwort nennt jede Person; ohne Nummer kann der Lohnanbieter keinen Lohn melden. allow: Die Übergabe geht mit leerer AHV-Nummer für diese Person hinaus.',
    },
  },
  onOff('payroll.checklist_register', 'off', ['Step: register a new person', 'Schritt: neue Person anmelden'], [
    'on: the monthly payroll checklist asks you to register a person who joined with the AHV fund, UVG, BVG and KTG.',
    'on: Die Monatscheckliste Lohn erinnert dich, eine neue Person bei Ausgleichskasse, UVG, BVG und KTG anzumelden.',
  ]),
  onOff('payroll.checklist_exit_docs', 'off', ['Step: documents on exit', 'Schritt: Unterlagen beim Austritt'], [
    'on: the monthly payroll checklist lists the pension fund notice, the ALV employer certificate and the Lohnausweis for a person who left.',
    'on: Die Monatscheckliste Lohn nennt Meldung an die Pensionskasse, Arbeitgeberbescheinigung und Lohnausweis für eine Person, die ausgetreten ist.',
  ]),
  onOff('payroll.checklist_qst_nov', 'off', ['Step: subsequent ordinary assessment', 'Schritt: nachträgliche ordentliche Veranlagung'], [
    'on: the yearly payroll checklist asks you to check the subsequent ordinary assessment of people taxed at source.',
    'on: Die Jahrescheckliste Lohn erinnert dich an die nachträgliche ordentliche Veranlagung der Quellensteuerpflichtigen.',
  ]),
  onOff('payroll.checklist_elm_manual', 'off', ['Step: declare in the portals', 'Schritt: in den Portalen deklarieren'], [
    'on: without a certified payroll program, the yearly payroll checklist names each recipient\'s own portal.',
    'on: Ohne zertifiziertes Lohnprogramm nennt dir die Jahrescheckliste Lohn die Portale der Empfänger.',
  ]),
  onOff('payroll.check_2270', 'off', ['Step: 2270 balanced per insurer', 'Schritt: 2270 pro Versicherer ausgeglichen'], [
    'on: the yearly payroll checklist asks you to confirm account 2270 is balanced per insurer after the final statements.',
    'on: Die Jahrescheckliste Lohn fragt nach, ob das Konto 2270 nach den Schlussabrechnungen pro Versicherer ausgeglichen ist.',
  ]),
  {
    // Q05 lo-ye-2270: how far from zero the year's attributed 2270 balance may be and still read balanced.
    key: 'payroll.check_2270_tolerance',
    schema: { type: 'integer', min: 0, max: 100000 },
    default: 0,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: '2270 check tolerance (Rappen)', 'de-CH': 'Toleranz 2270-Prüfung (Rappen)' },
    description: {
      en: '0 (default): the year\'s 2270 balance must be exactly zero. A higher figure accepts a rounding difference up to that many Rappen.',
      'de-CH': '0 (Standard): Der Saldo 2270 des Jahres muss genau null sein. Eine höhere Zahl lässt eine Rundungsdifferenz bis zu so vielen Rappen zu.',
    },
  },
  {
    key: 'hr.holiday_day_count',
    schema: { type: 'enum', values: ['person_days', 'full_days'] },
    default: 'person_days',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Holidays counted in', 'de-CH': 'Ferien gezählt in' },
    description: {
      en: 'person_days (default): the right and the days taken are days the person works; without named working days every weekday counts the job share. full_days: both are days of a full job, a week is 5 for everybody. A week away costs one week of the right in both.',
      'de-CH': 'person_days (Standard): Anspruch und bezogene Tage sind Tage, an denen die Person arbeitet; ohne genannte Arbeitstage zählt jeder Wochentag so viel wie das Pensum. full_days: beides sind Tage einer Vollzeitstelle, eine Woche sind für alle 5. Eine Woche weg kostet in beiden Fällen eine Woche Anspruch.',
    },
  },
  {
    key: 'hr.public_holidays_base',
    schema: { type: 'enum', values: ['common', 'none'] },
    default: 'common',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Public holidays of every canton', 'de-CH': 'Feiertage aller Kantone' },
    description: {
      en: 'common (default): 1 January, Ascension, 1 August and 25 December are no holidays taken. none: only your own days are.',
      'de-CH': 'common (Standard): 1. Januar, Auffahrt, 1. August und 25. Dezember zählen nicht als Ferientag. none: nur deine eigenen Tage.',
    },
  },
  {
    key: 'hr.public_holidays',
    schema: { type: 'string', maxLength: 2000 },
    default: '',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'More public holidays', 'de-CH': 'Weitere Feiertage' },
    description: {
      en: 'Empty (default): no more days. A comma-separated list of MM-DD (every year), YYYY-MM-DD, good_friday, easter_monday, ascension, whit_monday or corpus_christi: a holiday on such a day is not a day taken.',
      'de-CH': 'Leer (Standard): keine weiteren Tage. Eine Liste, durch Komma getrennt: MM-TT (jedes Jahr), JJJJ-MM-TT, good_friday (Karfreitag), easter_monday (Ostermontag), ascension (Auffahrt), whit_monday (Pfingstmontag) oder corpus_christi (Fronleichnam). Ferien an einem solchen Tag zählen nicht als bezogen.',
    },
  },
  {
    key: 'statutory.reference_age',
    schema: { type: 'string', maxLength: 2000 },
    default: '',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Reference age table', 'de-CH': 'Tabelle Referenzalter' },
    description: {
      en: 'Empty (default): the AHV 21 table shipped with TILL. A JSON list of rows {sex, fromYear, toYear, years, months} overrides it.',
      'de-CH': 'Leer (Standard): die AHV-21-Tabelle von TILL. Eine JSON-Liste von Zeilen {sex, fromYear, toYear, years, months} ersetzt sie.',
    },
  },
  {
    key: 'statutory.holiday_weeks',
    schema: { type: 'integer', min: 4, max: 10 },
    default: HOLIDAY_WEEKS_DEFAULT,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Holiday weeks', 'de-CH': 'Ferienwochen' },
    description: {
      en: 'The holiday weeks a year from the 20th birthday (OR 329a: at least 4).',
      'de-CH': 'Die Ferienwochen pro Jahr ab dem 20. Geburtstag (OR 329a: mindestens 4).',
    },
  },
  {
    key: 'statutory.holiday_weeks_young',
    schema: { type: 'integer', min: 5, max: 10 },
    default: HOLIDAY_WEEKS_YOUNG_DEFAULT,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Holiday weeks before 20', 'de-CH': 'Ferienwochen bis 20' },
    description: {
      en: 'The holiday weeks a year up to the 20th birthday (OR 329a: at least 5).',
      'de-CH': 'Die Ferienwochen pro Jahr bis zum 20. Geburtstag (OR 329a: mindestens 5).',
    },
  },
];
