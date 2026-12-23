const test = require('node:test');
const assert = require('node:assert/strict');
const Ajv2020 = require('ajv/dist/2020');
const schema = require('../../docs/contracts/pomar-extraction-result-v1.schema.json');
const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

const empty = () => ({ value: null, evidence: [] });
const field = (value) => ({ value, evidence: [{ page: 1, quote: 'SGD 10.00' }] });
const valid = () => ({
  schema_version: '1',
  documents: [{
    document_id: 'doc-1', input_sha256: 'a'.repeat(64), page_count: 1, currency_scale: 2,
    fields: {
      supplier: empty(), document_number: empty(), issue_date: empty(),
      currency: field('SGD'), net_minor: empty(), tax_minor: empty(), gross_minor: field('1000'),
    },
  }],
});

test('accepts a candidate with cited values and unresolved fields', () => {
  assert.equal(validate(valid()), true, JSON.stringify(validate.errors));
});

test('object validation cannot detect duplicate keys discarded by JSON.parse', () => {
  const wire = JSON.stringify(valid()).replace('"schema_version":"1"',
    '"schema_version":"wrong","schema_version":"1"');
  assert.equal(validate(JSON.parse(wire)), true);
  // A separate raw-JSON gate is required before parsing; this test does not implement one.
});

const invalid = [
  ['missing evidence', (d) => { d.documents[0].fields.gross_minor.evidence = []; }],
  ['empty quote', (d) => { d.documents[0].fields.gross_minor.evidence[0].quote = ' '; }],
  ['evidence for null value', (d) => { d.documents[0].fields.supplier.evidence = [{ page: 1, quote: 'x' }]; }],
  ['unknown field', (d) => { d.documents[0].fields.extra = empty(); }],
  ['scientific notation amount', (d) => { d.documents[0].fields.gross_minor.value = '1e3'; }],
  ['negative amount', (d) => { d.documents[0].fields.gross_minor.value = '-1'; }],
  ['newline in currency', (d) => { d.documents[0].fields.currency.value = 'SGD\n'; }],
  ['invalid hash', (d) => { d.documents[0].input_sha256 = 'invalid'; }],
  ['unknown schema version', (d) => { d.schema_version = '2'; }],
  ['page zero', (d) => { d.documents[0].fields.gross_minor.evidence[0].page = 0; }],
];
for (const [label, mutate] of invalid) {
  test(`rejects ${label}`, () => {
    const value = valid();
    mutate(value);
    assert.equal(validate(value), false);
  });
}

test('schema alone does not verify page bounds, calendar dates, or arithmetic', () => {
  const value = valid();
  value.documents[0].fields.gross_minor.evidence[0].page = 2;
  value.documents[0].fields.issue_date = field('2026-02-30');
  value.documents[0].fields.net_minor = field('100');
  value.documents[0].fields.tax_minor = field('1');
  assert.equal(validate(value), true, JSON.stringify(validate.errors));
});

const { validateCandidate } = require('./semantic.cjs');
const sources = () => new Map([['doc-1', { sha256: 'a'.repeat(64), pages: ['Example SGD 10.00'] }]]);
const policy = () => new Map([['SGD', 2]]);

test('semantic candidate accepts matching source, evidence, and currency policy', () => {
  assert.deepEqual(validateCandidate(valid(), sources(), policy()), { eligibleForReview: true, errors: [], needsVisual: [] });
});

const semanticFailures = [
  ['wrong hash', (d) => { d.documents[0].input_sha256 = 'b'.repeat(64); }, 'source_mismatch'],
  ['duplicate document', (d) => { d.documents.push(structuredClone(d.documents[0])); }, 'unexpected_or_duplicate_document'],
  ['extra document', (d) => { d.documents[0].document_id = 'unknown'; }, 'unexpected_or_duplicate_document'],
  ['wrong page count', (d) => { d.documents[0].page_count = 2; }, 'source_mismatch'],
  ['page out of range', (d) => { d.documents[0].fields.gross_minor.evidence[0].page = 2; }, 'page_out_of_range'],
  ['unsupported quote', (d) => { d.documents[0].fields.gross_minor.evidence[0].quote = 'not in page'; }, 'quote_not_found'],
  ['invalid calendar date', (d) => { d.documents[0].fields.issue_date = field('2026-02-30'); }, 'invalid_date'],
  ['wrong scale', (d) => { d.documents[0].currency_scale = 3; }, 'currency_policy_mismatch'],
  ['missing currency', (d) => { d.documents[0].fields.currency = empty(); }, 'unresolved_money_unit'],
  ['amount overflow', (d) => { d.documents[0].fields.gross_minor = field('9223372036854775808'); }, 'amount_overflow'],
  ['incorrect arithmetic', (d) => { d.documents[0].fields.net_minor = field('200'); d.documents[0].fields.tax_minor = field('100'); }, 'amount_mismatch'],
];
for (const [label, mutate, code] of semanticFailures) {
  test(`semantic candidate rejects ${label}`, () => {
    const value = valid();
    mutate(value);
    const result = validateCandidate(value, sources(), policy());
    assert.equal(result.eligibleForReview, false);
    assert.ok(result.errors.includes(code), JSON.stringify(result));
  });
}

test('image-only page remains marked for visual review', () => {
  const expected = sources();
  expected.get('doc-1').pages = [null];
  assert.deepEqual(validateCandidate(valid(), expected, policy()), { eligibleForReview: true, errors: [], needsVisual: ['doc-1'] });
});

test('a quote appearing on a page does not prove that it supports the extracted value', () => {
  const value = valid();
  value.documents[0].fields.supplier = field('Unsupported supplier');
  const result = validateCandidate(value, sources(), policy());
  // Deterministic matching only establishes that the quote exists; human review
  // must still check whether it supports each proposed value.
  assert.equal(result.eligibleForReview, true);
});
