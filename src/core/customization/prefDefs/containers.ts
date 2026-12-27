/**
 * The page «Gebinde» (J02 US-J02.10): how it looks for one person. The owner picked the view «Rücknahme» (25.12.2026) and its
 * slip «Rechenzeile» (26.12.2026); the other forms he was shown are choices of the same two settings. The engine reads none of
 * them: `container_balance` answers the same whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const CONTAINERS: PrefArea = { id: 'containers', label: { en: 'Containers', 'de-CH': 'Gebinde' } };

export const CONTAINERS_PREFS: readonly PrefDef[] = [
  {
    key: 'containers.view',
    schema: { type: 'enum', values: ['by_customer', 'return', 'board'] },
    default: 'return',
    scope: 'person',
    area: CONTAINERS,
    label: { en: 'Show containers as', 'de-CH': 'Gebinde zeigen als' },
    description: {
      en: 'Return (default): the slip of one customer, what is back and what is lost. By customer: the list, a customer opens in it. Overview board: customers down, containers across.',
      'de-CH': 'Rücknahme (Standard): der Schein eines Kunden, was zurück und was verloren ist. Nach Kunde: die Liste, ein Kunde öffnet sich darin. Übersichtstafel: Kunden untereinander, Gebinde nebeneinander.',
    },
    valueLabels: {
      return: { en: 'Return', 'de-CH': 'Rücknahme' },
      by_customer: { en: 'By customer', 'de-CH': 'Nach Kunde' },
      board: { en: 'Overview board', 'de-CH': 'Übersichtstafel' },
    },
  },
  {
    key: 'containers.slip',
    schema: { type: 'enum', values: ['slip', 'sum_line', 'by_invoice'] },
    default: 'sum_line',
    scope: 'person',
    area: CONTAINERS,
    label: { en: 'Slip of a return', 'de-CH': 'Schein der Rücknahme' },
    description: {
      en: 'Sum line (default): each container is a sum, with customer minus back minus lost is what stays. Slip: the customers on the left, the slip on the right. By invoice: the lines of each invoice, the customer opens in the list.',
      'de-CH': 'Rechenzeile (Standard): Jedes Gebinde ist eine Rechnung, bei Kunde minus zurück minus verloren ist, was bleibt. Schein: links die Kunden, rechts der Schein. Nach Rechnung: die Zeilen jeder Rechnung, der Kunde öffnet sich in der Liste.',
    },
    valueLabels: {
      sum_line: { en: 'Sum line', 'de-CH': 'Rechenzeile' },
      slip: { en: 'Slip', 'de-CH': 'Schein' },
      by_invoice: { en: 'By invoice', 'de-CH': 'Nach Rechnung' },
    },
  },
];
