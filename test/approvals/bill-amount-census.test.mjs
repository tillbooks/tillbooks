// A44 step 1, critic H1 and M1 (20.12.2026): ONE computation of each compared amount. The bill's compared amount (the
// payable less a Garantierückbehalt, at the bill's rate or the table rate of the bill date, `Math.round`) lives in
// `billApprovalBaseMinor` and nowhere else; the posting chokepoint and the approval engine both call it. A foreign
// amount of every other kind converts with `approvalBaseMinor` (exact, half away from zero on the magnitude), which
// the order change site compares too. This census reads the SOURCE and fails when a second computation reappears:
// a float conversion or a bill column read inside the approval engine, or a second bill threshold conversion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const src = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

/** The function body that starts at `head` (brace-matched), so a check reads one function, not the file. */
function body(text, head) {
  const at = text.indexOf(head);
  assert.ok(at >= 0, `missing: ${head}`);
  // The body opens at the brace that ends the signature line (a return type may hold braces of its own).
  const open = text.indexOf(' {\n', at) + 1;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced: ${head}`);
}

test('the bill: one threshold conversion in vendorBill.ts, inside billApprovalBaseMinor, and the chokepoint calls it', () => {
  const bill = src('src/core/purchase/vendorBill.ts');
  assert.equal(count(bill, 'payableMinor * Number('), 1, 'exactly one float conversion of a payable in vendorBill.ts');
  assert.match(body(bill, 'export function billApprovalBaseMinor('), /payableMinor \* Number\(rate\)/, 'and it is the shared function');
  const post = body(bill, 'function postBillRow(');
  assert.match(post, /bills\.approval_threshold_minor/, 'the chokepoint reads the threshold');
  assert.match(post, /billApprovalBaseMinor\(figures\.payableMinor/, 'and compares the shared amount');
  assert.doesNotMatch(post, /Math\.round|\* Number\(/, 'the chokepoint converts nothing itself');
  assert.match(body(bill, 'export function billApprovalAmount('), /planBillPosting\(ctx, bill\)[\s\S]*billApprovalBaseMinor\(plan\.figures\.payableMinor/, 'the read twin runs the posting plan');
});

test('the approval engine computes no amount of its own: no float rounding, no bill column, no rate arithmetic', () => {
  const dir = join(ROOT, 'src/core/approvals');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.doesNotMatch(text, /Math\.round\(/, `${file}: Math.round (a compared amount belongs to its site's function)`);
    assert.doesNotMatch(text, /payable_minor|row\['fx_rate'\]/, `${file}: reads a bill amount column itself`);
    assert.doesNotMatch(text, /Number\(input\.fxRate\)|\* rate\b|\* Number\(/, `${file}: float rate arithmetic`);
  }
  const facts = body(src('src/core/approvals/fingerprint.ts'), 'function billFacts(');
  assert.match(facts, /billApprovalAmount\(ctx, bill\)/, 'billFacts takes the chokepoint amount');
  const preview = src('src/core/approvals/preview.ts');
  assert.match(preview, /billApprovalBaseMinor\(/, 'a typed bill amount converts as the bill does');
  assert.match(preview, /approvalBaseMinor\(input\.amountMinor, rateScaled\)/, 'every other typed amount converts exactly');
});

test('the order change: the site compares approvalBaseMinor, the one exact conversion the preview uses', () => {
  const site = body(src('src/core/purchase/poAmendment.ts'), 'export function poAmendmentApply(');
  assert.match(site, /reachesThresholdIn\(ctx, Math\.abs\(approvalBaseMinor\(impact\.committedValueDeltaRappen, rateScaled\)\), approvalAt\)/);
  assert.doesNotMatch(site, /convertMinor\(/, 'no second conversion beside it');
});
