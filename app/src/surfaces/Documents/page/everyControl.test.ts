/**
 * What a person types or chooses on the invoice page reaches the document in one way: a bound control (`bound.tsx`).
 * This reads the files of the page from disk and allows raw controls and writing calls of the store in that file only,
 * and in the exceptions below, each with its reason. So a new field cannot forget its entry: it does not get past here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const BOUND = 'bound.tsx';

/** `file control`: why it stands outside `bound.tsx`. A control not named here fails; so does a name nothing answers to. */
const ALLOWED: Record<string, string> = {
  'CustomerPicker.tsx <input>': 'a search; what is picked goes back to PickCustomer',
  'CustomerPicker.tsx role="combobox"': 'the same search',
  'DocumentPage.tsx <Segmented>': 'which part of the page is on screen (phone)',
  'IssuedBody.tsx <Segmented>': 'which part of the page is on screen (phone)',
  'SideColumn.tsx <Segmented>': 'which tab of the side column is on screen',
  'KindPicker.tsx <Select>': 'the kind before there is a document: the store carries it into the making',
  'KindPicker.tsx setKind()': 'the same',
  'parts.tsx <textarea>': 'GrowText, a textarea that grows; used by LongText only',
  'LastLine.tsx <textarea>': 'the last line makes a line from its words: an entry of its own kind, bound here',
  'LastLine.tsx type()': 'the same',
  'LastLine.tsx role="combobox"': 'the same',
  'LastLine.tsx during()': 'a new item is saved in its own form; leaving waits for its line',
  'DuePicker.tsx leave()': 'its card goes, and a browser does not always say that the field in it was left',
  'OpenEntries.tsx forget()': 'the way out of every entry',
  'OpenEntries.tsx discard()': 'the person lets go of everything when leaving',
  'OpenEntries.tsx dismiss()': 'the word of a refused act was read',
  'IssuePopup.tsx forget()': 'what the press of the popup stored itself',
  'DocumentPage.tsx edit()': 'act, the one door for acts that hold no text (move, remove, a new part)',
  'DocumentPage.tsx undo()': 'the undo of the page',
  'DocumentPage.tsx discard()': 'after the issue nothing of the draft is open',
  'DocumentPage.tsx forget()': 'the reason of a press whose answer was lost went with the issue that is there now',
  'OfferActs.tsx <input>': 'an offer after its draft: the options taken and the reason go with their own press, nothing of a draft is open',
  'LineTable.tsx <input>': 'ticks: a position to convert on an accepted offer, a row to keep as a Vorlage; an answer to the act, no part of the document',
  'AfterIssue.tsx <input>': 'a word put right after the issue: it goes with its own press, there is no draft',
  'AfterIssue.tsx <Select>': 'which word that is',
  'AfterIssue.tsx <GrowText>': 'the same word when it is a note',
  'KeepRows.tsx <input>': 'the name of a Vorlage: it goes with its own press, nothing of the draft is open',
  'QrCompletion.tsx <input>': 'the classic editor; the page draws these itself (`field`)',
  'CurrencyPicker.tsx <Select>': 'the classic editor; the page draws the control itself (`own`)',
  'CurrencyPicker.tsx <input>': 'the same',
};

/** Raw controls, and the shared ones that are one. */
const RAW = new Set(['input', 'textarea', 'select', 'DateField', 'Select', 'Segmented', 'TaxCodePicker', 'GrowText', 'Checkbox', 'Switch', 'SegmentedControl']);
const ROLES = /^(switch|checkbox|radio|textbox|combobox|spinbutton|slider)$/;
/** The methods of the store that write, and what each file calls its store. */
const WRITES = new Set(['type', 'enter', 'leave', 'forget', 'choose', 'edit', 'undo', 'setKind', 'dismiss', 'discard', 'during']);

function raws(name: string, text: string): string[] {
  const src = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
      const tag = n.tagName.getText(src);
      if (RAW.has(tag)) found.add(`<${tag}>`);
      for (const a of n.attributes.properties) {
        if (!ts.isJsxAttribute(a)) continue;
        const at = a.name.getText(src);
        if (at === 'contentEditable') found.add('contentEditable');
        if (at === 'role' && a.initializer !== undefined && (!ts.isStringLiteral(a.initializer) || ROLES.test(a.initializer.text))) found.add(`role=${a.initializer.getText(src)}`);
      }
    }
    // `store.type(...)`, `draft.store.type(...)`, and the method taken out of the store to be called later.
    if (ts.isPropertyAccessExpression(n) && WRITES.has(n.name.text) && /(^|\.)store$/.test(n.expression.getText(src))) found.add(`${n.name.text}()`);
    if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer !== undefined && /(^|\.)store$/.test(n.initializer.getText(src))) found.add(`{ ... } = store`);
    ts.forEachChild(n, visit);
  };
  visit(src);
  return [...found].map((what) => `${name} ${what}`);
}

/** The controls, the store and what binds them; the harness and the walk of the tests. */
const OWN = new Set([BOUND, 'draftStore.ts', 'useDraft.ts', 'draftHarness.ts', 'walk.tsx']);
const files = [...readdirSync(HERE).filter((f) => /\.tsx?$/.test(f) && !f.includes('.test.') && !OWN.has(f)), '../CurrencyPicker.tsx', '../QrCompletion.tsx'];
const read = (f: string) => readFileSync(join(HERE, f), 'utf8');
const found = files.flatMap((f) => raws(f.replace('../', ''), read(f)));

describe('one way from the page to the document', () => {
  it('raw controls and writing calls stand in bound.tsx, or below with a reason', () => {
    expect(found.filter((c) => ALLOWED[c] === undefined)).toEqual([]);
    // It finds them at all.
    expect(raws(BOUND, read(BOUND)).length).toBeGreaterThanOrEqual(6);
  });

  it('names nothing that is gone', () => {
    expect(Object.keys(ALLOWED).filter((c) => !found.includes(c))).toEqual([]);
  });

  it('the two controls shared with the classic editor are drawn by the page itself', () => {
    const uses = (tag: string, prop: string) => files.flatMap((f) => [...read(f).matchAll(new RegExp(`<${tag}\\b[\\s\\S]*?/>`, 'g'))].map((m) => new RegExp(`\\b${prop}=\\{`).test(m[0])));
    expect(uses('CurrencyPicker', 'own')).toEqual([true]);
    expect(uses('QrCompletion', 'field')).toEqual([true]);
  });

  it('an act holds no value: a value is an entry of a bound control', () => {
    const wrong = files.flatMap((f) => {
      const src = ts.createSourceFile(f, read(f), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const out: string[] = [];
      const visit = (n: ts.Node): void => {
        const args = ts.isCallExpression(n) && n.expression.getText(src) === 'act' ? n.arguments.map((a) => a.getText(src)).join() : ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n) ? (n.tagName.getText(src) === 'ActIcon' ? n.attributes.getText(src) : '') : '';
        if (/op: '(set|line_set|part_set)'|\bset\(/.test(args)) out.push(`${f}:${src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1}`);
        ts.forEachChild(n, visit);
      };
      visit(src);
      return out;
    });
    expect(wrong).toEqual([]);
  });

  it('bites', () => {
    const of = (text: string) => raws('x.tsx', text).map((c) => c.slice(6));
    expect(of('const x = <input {...price.input} />;')).toEqual(['<input>']);
    expect(of('const x = <div contentEditable onInput={later} />;')).toEqual(['contentEditable']);
    expect(of('const x = <button role="switch" onClick={() => go()} />;')).toEqual(['role="switch"']);
    expect(of('const x = <button role={which} />;')).toEqual(['role={which}']);
    expect(of('const x = <ul role="list" />;')).toEqual([]);
    expect(of("const f = () => draft.store.choose('k', ops);")).toEqual(['choose()']);
    expect(of('const f = store.edit;')).toEqual(['edit()']);
    expect(of('const { edit } = draft.store;')).toEqual(['{ ... } = store']);
  });
});
