"""Read-only credit-family preflight for synthetic predecessor databases.

Not a complete migration audit; findings include company and document IDs.
"""
import argparse
from collections import defaultdict
from contextlib import closing
from datetime import date as CalendarDate
import hashlib
import json
import re
from pathlib import Path
import sqlite3
import sys

if __package__:
    from .fingerprint_schema_reference import fingerprint
else:
    from fingerprint_schema_reference import fingerprint


def audit(connection, expected_schema_sha256=None, verify_evidence=False, include_scope=False, verify_review_binding=False):
    """Read one consistent SQLite snapshot without committing caller work."""
    original_factory = connection.row_factory
    connection.execute('SAVEPOINT credit_history_audit')
    try:
        if expected_schema_sha256 is not None:
            if not re.fullmatch(r'[0-9a-f]{64}', expected_schema_sha256):
                raise ValueError('invalid expected schema fingerprint')
            if fingerprint(connection) != expected_schema_sha256:
                raise sqlite3.DatabaseError('schema fingerprint mismatch')
        findings, scope = _audit_snapshot(connection, verify_evidence, verify_review_binding)
        return (findings, scope) if include_scope else findings
    finally:
        connection.row_factory = original_factory
        connection.execute('RELEASE SAVEPOINT credit_history_audit')


def _audit_snapshot(connection, verify_evidence, verify_review_binding):
    connection.row_factory = sqlite3.Row
    companies = {row['id']: (row['base_currency'], row['base_scale']) for row in
                 connection.execute('SELECT id,base_currency,base_scale FROM company')}
    if any(not isinstance(currency, str) or re.fullmatch(r'[A-Z]{3}', currency) is None
           or type(scale) is not int or not 0 <= scale <= 9
           for currency, scale in companies.values()):
        raise sqlite3.IntegrityError('invalid company base unit')
    # Check the same snapshot before interpreting any family. A broken FK can
    # hide a posting or journal from the joins used below.
    if connection.execute('PRAGMA foreign_key_check').fetchone() is not None:
        raise sqlite3.IntegrityError('foreign key violations detected')
    account_types = {(row['company_id'], row['id']): row['type'] for row in
                     connection.execute('SELECT company_id,id,type FROM account')}
    postings = connection.execute('SELECT company_id,document_id,entry_id,kind,vendor_key,original_document_id FROM expense_posting').fetchall()
    # UNION deduplicates roots and descendants and terminates even if corrupt
    # history contains a cycle. Keep unrelated journal lines out of memory.
    chains = '''WITH RECURSIVE chains(company_id, id) AS (
        SELECT company_id, entry_id FROM expense_posting
        UNION
        SELECT journal.company_id, journal.id FROM journal_entry AS journal
        JOIN chains ON journal.company_id=chains.company_id AND journal.reverses_id=chains.id
    ) '''
    entries = connection.execute(chains + '''SELECT journal.company_id,journal.id,journal.sequence,
        journal.reverses_id,journal.accounting_date,journal.currency,journal.scale,journal.base_currency,
        journal.base_scale,journal.valuation_note FROM journal_entry AS journal
        JOIN chains ON journal.company_id=chains.company_id AND journal.id=chains.id''').fetchall()
    lines = connection.execute(chains + '''SELECT line.company_id,line.entry_id,line.number,line.account_id,
        line.currency,line.scale,line.side,line.amount,line.base_amount FROM journal_line AS line
        JOIN chains ON line.company_id=chains.company_id AND line.entry_id=chains.id''').fetchall()
    journals = {(x['company_id'], x['id']): x for x in entries}
    amounts = defaultdict(dict)
    children = defaultdict(list)
    for line in lines:
        amounts[(line['company_id'], line['entry_id'])][line['number']] = line
    for entry in entries:
        if entry['reverses_id'] is not None:
            children[(entry['company_id'], entry['reverses_id'])].append(entry)
    docs = {(p['company_id'], p['document_id']): p for p in postings}
    families = defaultdict(list)
    findings = []
    scope = {
        'companies': len(companies),
        'posted_documents': len(postings),
        'stored_documents': 0,
        'dismissed_documents': 0,
        'pending_documents': 0,
        'posted_and_dismissed_documents': 0,
        'evidence_digests_checked': 0 if verify_evidence else None,
        'review_bindings_checked': len(postings) if verify_review_binding else None,
        'review_json_checked': 0 if verify_review_binding else None,
    }

    def finding(company, document, code, review_version=None):
        item = {'company_id': company, 'document_id': document, 'code': code}
        if review_version is not None:
            item['review_version'] = review_version
        findings.append(item)

    for row in connection.execute('''SELECT document.company_id,document.id,
        EXISTS(SELECT 1 FROM expense_posting AS p WHERE p.company_id=document.company_id
               AND p.document_id=document.id) AS posted,
        EXISTS(SELECT 1 FROM expense_dismissal AS d WHERE d.company_id=document.company_id
               AND d.document_id=document.id) AS dismissed
        FROM expense_document AS document'''):
        scope['stored_documents'] += 1
        scope['dismissed_documents'] += row['dismissed']
        if row['posted'] and row['dismissed']:
            scope['posted_and_dismissed_documents'] += 1
            finding(row['company_id'], row['id'], 'posted_and_dismissed')
        elif not row['posted'] and not row['dismissed']:
            scope['pending_documents'] += 1

    if verify_review_binding:
        # Reject ambiguous JSON before SQLite JSON1 or another consumer can
        # choose different values for duplicate keys. Do not log the payload.
        def unique_object(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    duplicate_key[0] = True
                result[key] = value
            return result

        def reject_constant(_value):
            raise sqlite3.DatabaseError('invalid review JSON')

        for row in connection.execute('SELECT company_id,document_id,version,payload,json_valid(payload) AS valid FROM expense_review'):
            scope['review_json_checked'] += 1
            # The binding query uses SQLite's parser, which can have different
            # syntax and nesting limits from Python's parser.
            if row['valid'] != 1:
                raise sqlite3.DatabaseError('invalid review JSON')
            duplicate_key = [False]
            try:
                # This pass only inspects object keys; avoid converting arbitrarily
                # long JSON integers and finish parsing even after a duplicate.
                json.loads(row['payload'], object_pairs_hook=unique_object,
                           parse_constant=reject_constant, parse_int=lambda _value: None)
            except json.JSONDecodeError as error:
                raise sqlite3.DatabaseError('invalid review JSON') from error
            except RecursionError as error:
                raise sqlite3.DatabaseError('review JSON exceeds parser nesting limit') from error
            if duplicate_key[0]:
                finding(row['company_id'], row['document_id'], 'review_duplicate_key', row['version'])

        # Same narrow two-line model as candidate 0009; this checks stored
        # agreement, not authority or truth of the reviewed payload.
        mismatches = connection.execute('''SELECT p.company_id,p.document_id FROM expense_posting AS p
          JOIN journal_entry AS j ON j.company_id=p.company_id AND j.id=p.entry_id
          JOIN expense_review AS r ON r.company_id=p.company_id AND r.document_id=p.document_id AND r.version=p.version
          WHERE NOT EXISTS (
            SELECT 1 FROM journal_line AS l1 JOIN journal_line AS l2
              ON l2.company_id=l1.company_id AND l2.entry_id=l1.entry_id AND l2.number=2
            JOIN account AS expense ON expense.company_id=l1.company_id
              AND expense.id=CASE p.kind WHEN 'invoice' THEN l1.account_id ELSE l2.account_id END
            JOIN account AS counter ON counter.company_id=l1.company_id
              AND counter.id=CASE p.kind WHEN 'invoice' THEN l2.account_id ELSE l1.account_id END
            WHERE l1.company_id=j.company_id AND l1.entry_id=j.id AND l1.number=1
              AND j.reverses_id IS NULL
              AND (SELECT count(*) FROM journal_line AS l WHERE l.company_id=j.company_id AND l.entry_id=j.id)=2
              AND json_type(r.payload, '$.extraction_version')='integer'
              AND json_extract(r.payload, '$.extraction_version') IS r.extraction_version
              AND json_extract(r.payload, '$.kind') IS p.kind
              AND json_extract(r.payload, '$.accounting_date') IS j.accounting_date
              AND json_extract(r.payload, '$.currency') IS j.currency
              AND json_type(r.payload, '$.scale')='integer'
              AND json_extract(r.payload, '$.scale') IS j.scale
              AND json_extract(r.payload, '$.valuation_note') IS j.valuation_note
              AND typeof(json_extract(r.payload, '$.total'))='integer'
              AND json_extract(r.payload, '$.total') > 0
              AND (json_type(r.payload, '$.base_total') IS NULL OR json_type(r.payload, '$.base_total')='null'
                   OR typeof(json_extract(r.payload, '$.base_total'))='integer')
              AND (j.currency=j.base_currency OR typeof(json_extract(r.payload, '$.base_total'))='integer')
              AND l1.amount IS json_extract(r.payload, '$.total') AND l2.amount IS l1.amount
              AND l1.base_amount IS coalesce(json_extract(r.payload, '$.base_total'), json_extract(r.payload, '$.total'))
              AND l2.base_amount IS l1.base_amount AND l1.side='debit' AND l2.side='credit'
              AND expense.id IS json_extract(r.payload, '$.expense_account') AND expense.type='expense'
              AND counter.id IS json_extract(r.payload, '$.counter_account') AND counter.type IN ('asset','liability')
              AND expense.id<>counter.id
          )''')
        for row in mismatches:
            finding(row['company_id'], row['document_id'], 'review_posting_mismatch')

    if verify_evidence:
        for row in connection.execute('''SELECT document.company_id,document.id,document.sha256,document.content
            FROM expense_document AS document'''):
            scope['evidence_digests_checked'] += 1
            if hashlib.sha256(row['content']).hexdigest() != row['sha256']:
                finding(row['company_id'], row['id'], 'evidence_digest_mismatch')

    for p in postings:
        company, doc = p['company_id'], p['document_id']
        if p['kind'] == 'invoice' and p['original_document_id'] is None:
            families[(company, doc)].append(p)
        elif p['kind'] == 'credit':
            original = docs.get((company, p['original_document_id']))
            if original is None or original['kind'] != 'invoice' or original['original_document_id'] is not None:
                finding(company, doc, 'invalid_original_invoice')
            else:
                families[(company, original['document_id'])].append(p)
        else:
            finding(company, doc, 'invalid_posting_kind')

    for (company, invoice_id), members in sorted(families.items()):
        invoice = docs[(company, invoice_id)]
        if len(members) - 1 > 1000:
            finding(company, invoice_id, 'candidate_credit_cap_exceeded')
        root = journals.get((company, invoice['entry_id']))
        inv_lines = amounts[(company, invoice['entry_id'])]
        if root is None or set(inv_lines) != {1, 2}:
            finding(company, invoice_id, 'missing_invoice_journal_or_lines')
            continue
        invoice_amount = inv_lines[1]['amount']
        events = []
        malformed = False
        for p in members:
            doc = p['document_id']
            journal = journals.get((company, p['entry_id']))
            root_lines = amounts[(company, p['entry_id'])]
            if journal is None or set(root_lines) != {1, 2}:
                finding(company, doc, 'missing_journal_or_lines')
                malformed = True
                continue
            if journal['reverses_id'] is not None:
                finding(company, doc, 'posting_root_is_reversal')
                malformed = True
                continue
            first, second = root_lines[1], root_lines[2]
            if ((journal['base_currency'], journal['base_scale']) != companies.get(company)
                or not isinstance(journal['currency'], str)
                or re.fullmatch(r'[A-Z]{3}', journal['currency']) is None
                or type(journal['scale']) is not int or not 0 <= journal['scale'] <= 9
                or first['side'] != 'debit' or second['side'] != 'credit'
                or first['amount'] <= 0 or first['amount'] != second['amount']
                or first['base_amount'] <= 0 or first['base_amount'] != second['base_amount']
                or (journal['currency'] == journal['base_currency'] and (
                    journal['scale'] != journal['base_scale'] or journal['valuation_note'] is not None
                    or first['amount'] != first['base_amount']))
                or (journal['currency'] != journal['base_currency'] and (not isinstance(journal['valuation_note'], str)
                    or not journal['valuation_note'].strip()))
                or any(line['currency'] != journal['currency'] or line['scale'] != journal['scale']
                       for line in (first, second))):
                finding(company, doc, 'invalid_posting_lines')
                malformed = True
                continue
            expense_line, counter_line = (first, second) if p['kind'] == 'invoice' else (second, first)
            if (expense_line['account_id'] == counter_line['account_id']
                or account_types.get((company, expense_line['account_id'])) != 'expense'
                or account_types.get((company, counter_line['account_id'])) not in ('asset', 'liability')):
                finding(company, doc, 'invalid_posting_accounts')
                malformed = True
                continue
            if p['kind'] == 'credit' and (
                p['vendor_key'] != invoice['vendor_key'] or journal['currency'] != root['currency']
                or journal['scale'] != root['scale'] or root_lines[1]['account_id'] != inv_lines[2]['account_id']
                or root_lines[2]['account_id'] != inv_lines[1]['account_id']
            ):
                finding(company, doc, 'credit_identity_mismatch')
            chain, seen, previous_entry = journal, set(), None
            while chain is not None:
                key = (company, chain['id'])
                try:
                    event_date = chain['accounting_date']
                    if not isinstance(event_date, str) or CalendarDate.fromisoformat(event_date).isoformat() != event_date:
                        raise ValueError('noncanonical date')
                except ValueError:
                    finding(company, doc, 'invalid_event_date')
                    malformed = True
                    break
                if (chain['id'] in seen or len(children[key]) > 1
                    or (previous_entry is not None and chain['sequence'] <= previous_entry['sequence'])):
                    finding(company, doc, 'invalid_reversal_chain')
                    malformed = True
                    break
                if previous_entry is not None:
                    parent_lines = amounts[(company, previous_entry['id'])]
                    reversal_lines = amounts[key]
                    header_fields = ('currency', 'scale', 'base_currency', 'base_scale', 'valuation_note')
                    line_fields = ('account_id', 'currency', 'scale', 'amount', 'base_amount')
                    if (any(chain[field] != previous_entry[field] for field in header_fields)
                        or set(parent_lines) != set(reversal_lines)
                        or any(any(reversal_lines[n][field] != parent_lines[n][field] for field in line_fields)
                               or reversal_lines[n]['side'] != {'debit': 'credit', 'credit': 'debit'}.get(parent_lines[n]['side'])
                               for n in parent_lines if n in reversal_lines)):
                        finding(company, doc, 'invalid_reversal_content')
                        malformed = True
                        break
                seen.add(chain['id'])
                events.append((chain['sequence'], chain['accounting_date'], doc, p['kind'], root_lines[1]['amount']))
                previous_entry = chain
                chain = children[key][0] if children[key] else None
        if malformed:
            continue
        active = {p['document_id']: None for p in members}
        latest_date = None
        credit_total = 0
        for _, date, doc, kind, amount in sorted(events):
            if latest_date is not None and date < latest_date:
                finding(company, doc, 'family_event_backdated')
            latest_date = max(latest_date or date, date)
            previous = active[doc]
            if kind == 'invoice':
                if previous is True and credit_total:
                    finding(company, doc, 'invoice_reversed_with_active_credits')
                active[doc] = previous is not True
            else:
                if previous is not True:
                    if active[invoice_id] is not True or credit_total + amount > invoice_amount:
                        finding(company, doc, 'credit_exceeds_active_invoice')
                    credit_total += amount
                    active[doc] = True
                else:
                    credit_total -= amount
                    active[doc] = False
    return sorted(findings, key=lambda item: (item['company_id'], item['document_id'], item['code'],
                                               item.get('review_version', 0))), scope


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('--expected-schema-sha256', help='required sqlite-schema-json-v1-sha256 fingerprint')
    parser.add_argument('--verify-evidence', action='store_true', help='check all stored expense document bytes against their SHA-256')
    parser.add_argument('--verify-review-binding', action='store_true', help='check two-line postings against stored reviews')
    args = parser.parse_args()
    try:
        uri = args.database.resolve().as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True)) as db:
            findings, scope = audit(db, args.expected_schema_sha256, args.verify_evidence, include_scope=True,
                                    verify_review_binding=args.verify_review_binding)
    except (sqlite3.Error, OSError, ValueError) as error:
        print(f'credit history audit failed: {error}', file=sys.stderr)
        return 2
    report = {
        'report_version': 1,
        'sqlite_version': sqlite3.sqlite_version,
        'schema_fingerprint': None if args.expected_schema_sha256 is None else {
            'algorithm': 'sqlite-schema-json-v1-sha256',
            'sha256': args.expected_schema_sha256,
        },
        'checks': {
            'foreign_keys': True,
            'schema_fingerprint': args.expected_schema_sha256 is not None,
            'evidence_digests': args.verify_evidence,
            'review_bindings': args.verify_review_binding,
        },
        'scope': scope,
        'findings': findings,
    }
    print(json.dumps(report, indent=2))
    return 1 if findings else 0


if __name__ == '__main__':
    raise SystemExit(main())
