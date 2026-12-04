"""Local command line for explicitly selected SQLite books."""

import argparse
import io
import sys
from datetime import date
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError

from .exports import write_account_ledger, write_trial_balance
from .models import AccountDraft, AccountType, Company, EntryRequest, LedgerModel, ReversalRequest
from .service import Ledger


def _date(value: str) -> date:
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise argparse.ArgumentTypeError("Use an ISO date in YYYY-MM-DD form")
    return parsed


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--books", required=True, type=Path, help="Path to the ledger SQLite file")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init")
    company = commands.add_parser("company-create")
    company.add_argument("company")
    company.add_argument("name")
    company.add_argument("base_currency")
    company.add_argument("base_scale", type=int)
    account = commands.add_parser("account-create")
    account.add_argument("company")
    account.add_argument("account")
    account.add_argument("code")
    account.add_argument("name")
    account.add_argument("type", choices=list(AccountType))
    rename = commands.add_parser("account-rename")
    rename.add_argument("company")
    rename.add_argument("account")
    rename.add_argument("name")
    archive = commands.add_parser("account-archive")
    archive.add_argument("company")
    archive.add_argument("account")
    post = commands.add_parser("post")
    post.add_argument("company")
    post.add_argument("file", help="Entry request JSON path, or - for standard input")
    reverse = commands.add_parser("reverse")
    reverse.add_argument("company")
    reverse.add_argument("original_id")
    reverse.add_argument("request_key")
    reverse.add_argument("accounting_date", type=_date)
    reverse.add_argument("description")
    for name in ("trial-balance", "account-ledger"):
        report = commands.add_parser(name)
        report.add_argument("company")
        if name == "account-ledger":
            report.add_argument("account")
        report.add_argument("--through", required=True, type=_date)
        report.add_argument("--format", choices=("json", "csv"), default="json")
    return parser


def _run(args: argparse.Namespace, ledger: Ledger) -> None:
    result: LedgerModel
    match args.command:
        case "init":
            ledger.initialize()
            return
        case "company-create":
            result = ledger.create_company(Company(
                id=args.company, name=args.name, base_currency=args.base_currency, base_scale=args.base_scale,
            ))
        case "account-create":
            result = ledger.create_account(args.company, AccountDraft(
                id=args.account, code=args.code, name=args.name, type=args.type,
            ))
        case "account-rename":
            result = ledger.rename_account(args.company, args.account, args.name)
        case "account-archive":
            result = ledger.archive_account(args.company, args.account)
        case "post":
            body = sys.stdin.buffer.read() if args.file == "-" else Path(args.file).read_bytes()
            result = ledger.post(args.company, EntryRequest.model_validate_json(body))
        case "reverse":
            result = ledger.reverse(args.company, ReversalRequest(
                original_id=args.original_id, request_key=args.request_key,
                accounting_date=args.accounting_date, description=args.description,
            ))
        case "trial-balance":
            trial = ledger.trial_balance(args.company, args.through)
            result = trial
            if args.format == "csv":
                output = io.StringIO(newline="")
                write_trial_balance(trial, output)
                sys.stdout.buffer.write(output.getvalue().encode("utf-8"))
                return
        case "account-ledger":
            account_report = ledger.account_ledger(args.company, args.account, args.through)
            result = account_report
            if args.format == "csv":
                output = io.StringIO(newline="")
                write_account_ledger(account_report, output)
                sys.stdout.buffer.write(output.getvalue().encode("utf-8"))
                return
    print(result.model_dump_json(indent=2))


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        _run(args, Ledger(args.books))
    except (OSError, SQLAlchemyError, ValueError) as error:
        detail = error.orig if isinstance(error, SQLAlchemyError) and hasattr(error, "orig") else error
        print(f"ledger: {detail}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
