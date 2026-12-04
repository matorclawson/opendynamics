"""Version 1 CSV exports with explicit minor-unit columns."""

import csv
from typing import TextIO

from .models import AccountLedger, Side, TrialBalance


def _text(value: str) -> str:
    stripped = value.lstrip()
    if value.startswith(("\t", "\r", "\n")) or stripped.startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")):
        return "'" + value
    return value


def write_trial_balance(report: TrialBalance, output: TextIO) -> None:
    writer = csv.writer(output)
    writer.writerow((
        "schema_v1", "company_id", "through", "account_id", "account_code", "account_name", "account_type",
        "archived_at", "base_currency", "base_scale", "debit_base_minor", "credit_base_minor", "balance_base_minor",
    ))
    for total in report.accounts:
        account = total.account
        writer.writerow((
            "zeoerp_trial_balance_v1", _text(report.company.id), report.through.isoformat(), _text(account.id),
            _text(account.code), _text(account.name), account.type,
            account.archived_at.isoformat() if account.archived_at else "",
            report.company.base_currency, report.company.base_scale,
            total.debit_base, total.credit_base, total.balance_base,
        ))


def write_account_ledger(report: AccountLedger, output: TextIO) -> None:
    writer = csv.writer(output)
    writer.writerow((
        "schema_v1", "company_id", "account_id", "through", "entry_id", "accounting_date", "sequence",
        "line_number", "description", "reverses_id", "currency", "scale", "debit_minor", "credit_minor",
        "base_currency", "base_scale", "debit_base_minor", "credit_base_minor", "running_base_minor",
    ))
    for movement in report.movements:
        line = movement.line
        debit = line.side == Side.DEBIT
        writer.writerow((
            "zeoerp_account_ledger_v1", _text(report.company.id), _text(report.account.id),
            report.through.isoformat(), _text(movement.entry_id), movement.accounting_date.isoformat(),
            movement.sequence, line.number, _text(movement.description), _text(movement.reverses_id or ""),
            line.currency, line.scale, line.amount if debit else 0, 0 if debit else line.amount,
            report.company.base_currency, report.company.base_scale,
            line.base_amount if debit else 0, 0 if debit else line.base_amount, movement.running_base,
        ))
