"""SQLite lifecycle and SQLAlchemy table expressions for the ledger."""

import os
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import column, create_engine, event, table
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.pool import NullPool

REVISION = "0002_expenses"
LEDGER_REVISION = "0001_books"
TABLE_NAMES = {"alembic_version", "company", "account", "journal_entry", "journal_line"}

EXPENSE_TABLES = {
    "expense_document", "expense_source", "expense_extraction", "expense_review",
    "expense_posting", "expense_dismissal",
}
EXPENSE_TRIGGERS = {
    f"{table}_{action}" for table in EXPENSE_TABLES for action in ("update", "delete")
} | {"expense_posting_validate", "expense_dismissal_validate"}

companies = table("company", *(column(name) for name in ("id", "name", "base_currency", "base_scale")))
accounts = table(
    "account", *(column(name) for name in ("company_id", "id", "code", "name", "type", "archived_at"))
)
entries = table(
    "journal_entry",
    *(column(name) for name in (
        "company_id", "id", "request_key", "payload_digest", "accounting_date", "description",
        "posted_at", "sequence", "reverses_id", "currency", "scale", "base_currency", "base_scale",
        "valuation_note",
    )),
)
lines = table(
    "journal_line",
    *(column(name) for name in (
        "company_id", "entry_id", "number", "account_id", "currency", "scale", "side", "amount",
        "base_amount",
    )),
)


class BooksError(ValueError):
    """An invalid ledger operation or books file."""


class LedgerStore:
    def __init__(self, path: str | Path):
        self.path = Path(path).resolve()

    def _engine(self) -> Engine:
        uri = self.path.as_uri() + "?mode=rw"

        def connect() -> sqlite3.Connection:
            connection = sqlite3.connect(uri, uri=True, timeout=10)
            connection.isolation_level = None
            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA recursive_triggers = ON")
            return connection

        engine = create_engine("sqlite://", creator=connect, poolclass=NullPool)

        @event.listens_for(engine, "begin")
        def begin(connection: Connection) -> None:
            statement = "BEGIN IMMEDIATE" if connection.get_execution_options().get("write") else "BEGIN"
            connection.exec_driver_sql(statement)

        return engine

    def initialize(self) -> None:
        """Initialize or explicitly upgrade the selected books file."""
        try:
            descriptor = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(descriptor)
        with self._transaction(write=True) as connection:
            if self._objects(connection):
                if self._schema_matches(connection, REVISION):
                    return
                if not self._schema_matches(connection, LEDGER_REVISION):
                    raise BooksError("Unrecognized books schema. Select an initialized ledger file.")
            elif any(connection.exec_driver_sql(f"PRAGMA {name}").scalar_one()
                   for name in ("application_id", "user_version")):
                raise BooksError("The selected file belongs to another application")
            config = Config()
            config.set_main_option("script_location", str(Path(__file__).with_name("migrations")).replace("%", "%%"))
            config.attributes["connection"] = connection
            command.upgrade(config, REVISION)
            self._check_revision(connection)

    @staticmethod
    def _objects(connection: Connection) -> set[tuple[str, str]]:
        return set(connection.exec_driver_sql(
            "SELECT type, name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'"
        ).tuples())

    def _schema_matches(self, connection: Connection, revision: str) -> bool:
        objects = self._objects(connection)
        tables = {name for kind, name in objects if kind == "table"}
        expected_triggers = {
            "company_protect", "company_no_replace", "account_protect", "account_no_replace",
            "account_code_collision", "journal_entry_update", "journal_entry_delete",
            "journal_line_update", "journal_line_delete", "journal_line_before_post", "journal_entry_post",
        }
        expected_tables = TABLE_NAMES
        if revision == REVISION:
            expected_tables = expected_tables | EXPENSE_TABLES
            expected_triggers = expected_triggers | EXPENSE_TRIGGERS
        return (
            tables == expected_tables
            and {name for kind, name in objects if kind == "trigger"} == expected_triggers
            and connection.exec_driver_sql("SELECT version_num FROM alembic_version").scalars().all()
            == [revision]
        )

    def _check_revision(self, connection: Connection) -> None:
        if self._schema_matches(connection, REVISION):
            return
        if self._schema_matches(connection, LEDGER_REVISION):
            raise BooksError("Run init to upgrade this ledger to the expense schema.")
        raise BooksError("Unrecognized books schema. Select an initialized ledger file.")

    @contextmanager
    def _transaction(self, *, write: bool) -> Iterator[Connection]:
        engine = self._engine()
        try:
            with engine.connect() as connection:
                connection = connection.execution_options(write=write)
                with connection.begin():
                    yield connection
        finally:
            engine.dispose()

    @contextmanager
    def transaction(self, *, write: bool = False) -> Iterator[Connection]:
        with self._transaction(write=write) as connection:
            self._check_revision(connection)
            yield connection
