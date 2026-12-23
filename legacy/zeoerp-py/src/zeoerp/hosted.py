"""Explicit hosted composition; no credential discovery, listener or poll on import.

The trusted launcher supplies admitted clients, verifiers and configuration.
A configuration object is not authority. This module never creates caller grants.
"""
import argparse
from dataclasses import dataclass
import importlib
import json
from typing import Callable

from pydantic import BaseModel, ConfigDict, Field, model_validator
from zeo_core.integrations.hosted.client import HostedOperationRequest

from .mcp_server import ERPServer
from .notices import BrokerNotices, NoticeAuthority, NoticeRoute, ShippingNoticePoller
from .ordering import Ordering
from .ports import AuthorityPort, RequestContext
from .sheets import SheetsBackend
from .values import BrokerValues


class HostedConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    company_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    database: str = Field(min_length=1, max_length=4096)
    sheets_connection_id: str = Field(min_length=1, max_length=200)
    spreadsheet_id: str = Field(pattern=r"^[A-Za-z0-9_-]{20,100}$")
    notice_connection_id: str = Field(min_length=1, max_length=200)
    notice_route: NoticeRoute
    hosts: tuple[str, ...]
    origins: tuple[str, ...]
    allow_missing_origin: bool = False

    @model_validator(mode="after")
    def explicit_transport(self):
        if (not self.hosts or not self.origins or
                any(not item or "*" in item for item in (*self.hosts, *self.origins))):
            raise ValueError("EXACT_HOST_ORIGIN_REQUIRED")
        return self


@dataclass
class HostedService:
    engine: Ordering
    sheets: SheetsBackend
    notices: ShippingNoticePoller
    server: ERPServer
    app: object

    def poll_once(self, admin_context: RequestContext):
        """One bounded notice poll followed by related projection/readback.

        This method can cause provider sends and Sheet writes. Call only under
        the actual admitted class route and run window. Never auto-retry it.
        """
        notices = self.notices.poll(self.engine, admin_context)
        try:
            projection = self.sheets.sync(self.engine)
        except Exception:
            # Dispatch may already have committed. Preserve that known outcome
            # separately from the unavailable projection, never imply rollback.
            projection = [{"state": "held", "reason": "PROJECTION_UNAVAILABLE"}]
        return {"notices": notices, "projection": projection}

    def close(self):
        self.engine.close()


def build_hosted_service(config: HostedConfig, *, sheets_client, sheets_expect,
                         notice_client, notice_expect, authority: AuthorityPort,
                         context_factory: Callable, notice_authority: NoticeAuthority):
    """Assemble existing contracts, with no network call or process startup.

    The explicit database is opened and bound to one company. Actual remote
    identity/admission is the injected composition's responsibility, not inferred
    from connection IDs or expected-binding strings here.
    """
    config = HostedConfig.model_validate(config)
    if (sheets_expect is None or notice_expect is None or not callable(context_factory) or not callable(getattr(authority, "authorize", None)) or
            not callable(getattr(notice_authority, "authorize_notice", None)) or
            not callable(getattr(sheets_client, "invoke", None)) or
            not callable(getattr(notice_client, "invoke", None))):
        raise ValueError("ADMITTED_COMPOSITION_REQUIRED")
    values = BrokerValues(sheets_client, HostedOperationRequest,
        connection_id=config.sheets_connection_id, spreadsheet_id=config.spreadsheet_id,
        expect=sheets_expect)
    sheets = SheetsBackend(values, company_id=config.company_id)
    channel = BrokerNotices(notice_client, HostedOperationRequest,
        connection_id=config.notice_connection_id, expect=notice_expect, route=config.notice_route)
    engine = Ordering(config.company_id, sheets, authority, config.database)
    try:
        server = ERPServer(engine, sheets, context_factory)
        app = server.app(hosts=config.hosts, origins=config.origins,
                         allow_missing_origin=config.allow_missing_origin)
        return HostedService(engine, sheets, ShippingNoticePoller(sheets, channel, notice_authority),
                             server, app)
    except BaseException:
        engine.close()
        raise


@dataclass
class HostedPollRun:
    """Return value of an owner-authored, reviewed local launcher factory."""
    service: HostedService
    admin_context: RequestContext


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run one admitted ERP Status poll and projection")
    parser.add_argument("--factory", required=True,
                        help="Reviewed owner module:function returning HostedPollRun; no fixture default")
    args = parser.parse_args(argv)
    service = None
    try:
        module, name = args.factory.split(":")
        if not all(part.isidentifier() for part in module.split(".")) or not name.isidentifier():
            raise ValueError("INVALID_FACTORY")
        run = getattr(importlib.import_module(module), name)()
        if not isinstance(run, HostedPollRun) or not isinstance(run.service, HostedService):
            raise ValueError("HOSTED_RUN_REQUIRED")
        service = run.service
        result = service.poll_once(run.admin_context)
        # Do not put customer/order IDs, recipients, bindings or payloads in stdout.
        states = [row["state"] for rows in result.values() for row in rows]
        print(json.dumps({"state": "held" if any(s != "confirmed" for s in states) else "confirmed",
                          "notice_count": len(result["notices"]),
                          "notice_states": [row["state"] for row in result["notices"]],
                          "projection_count": len(result["projection"]),
                          "projection_states": [row["state"] for row in result["projection"]]}))
        return 0 if all(s == "confirmed" for s in states) else 2
    except Exception:
        print(json.dumps({"state": "held", "reason": "HOSTED_POLL_UNAVAILABLE"}))
        return 2
    finally:
        if service is not None:
            service.close()


if __name__ == "__main__":
    raise SystemExit(main())
