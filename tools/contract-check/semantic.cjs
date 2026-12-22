// Reference validator for synthetic contract fixtures, not a production runner.
const Ajv2020 = require('ajv/dist/2020');
const schema = require('../../docs/contracts/pomar-extraction-result-v1.schema.json');
const structural = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
const MAX = 9223372036854775807n;

function validDate(value) {
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= days[month - 1];
}

// expected: Map of requested id -> {sha256, pages: [independently extracted text | null]}
// scales: Map of policy-approved currency -> integer minor-unit scale.
// Null page text needs visual review; it is not evidence verification.
function validateCandidate(result, expected, scales) {
  if (!structural(result)) return { eligibleForReview: false, errors: ['structure'], needsVisual: [] };
  const errors = [];
  const visual = new Set();
  const seen = new Set();
  for (const doc of result.documents) {
    const source = expected.get(doc.document_id);
    if (!source || seen.has(doc.document_id)) { errors.push('unexpected_or_duplicate_document'); continue; }
    seen.add(doc.document_id);
    if (doc.input_sha256 !== source.sha256 || doc.page_count !== source.pages.length) errors.push('source_mismatch');
    for (const field of Object.values(doc.fields)) {
      if (field.value !== null && !field.value.trim()) errors.push('blank_value');
      for (const evidence of field.evidence) {
        if (evidence.page > source.pages.length) { errors.push('page_out_of_range'); continue; }
        const page = source.pages[evidence.page - 1];
        if (page === null) visual.add(doc.document_id);
        else if (typeof page !== 'string' || !page.includes(evidence.quote)) errors.push('quote_not_found');
      }
    }
    const f = doc.fields;
    if (f.issue_date.value !== null && !validDate(f.issue_date.value)) errors.push('invalid_date');
    const currency = f.currency.value;
    const amounts = [f.net_minor.value, f.tax_minor.value, f.gross_minor.value];
    const hasAmount = amounts.some(value => value !== null);
    if (currency !== null && (!scales.has(currency) || scales.get(currency) !== doc.currency_scale)) errors.push('currency_policy_mismatch');
    if (hasAmount && (currency === null || doc.currency_scale === null)) errors.push('unresolved_money_unit');
    if (amounts.some(value => value !== null && BigInt(value) > MAX)) errors.push('amount_overflow');
    if (amounts.every(value => value !== null) && BigInt(amounts[0]) + BigInt(amounts[1]) !== BigInt(amounts[2])) errors.push('amount_mismatch');
  }
  if (seen.size !== expected.size) errors.push('missing_document');
  return { eligibleForReview: errors.length === 0, errors, needsVisual: [...visual] };
}

module.exports = { validateCandidate };
