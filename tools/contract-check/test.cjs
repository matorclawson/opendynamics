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
