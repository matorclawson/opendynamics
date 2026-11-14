"""Closed domain ports. Context values are not authentication by themselves."""

from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol


class Outcome(StrEnum):
    CONFIRMED = "confirmed"
    REFUSED = "refused"
    FAILED_SAFE = "failed_safe"
    AMBIGUOUS = "ambiguous"
    APPROVAL_REQUIRED = "approval_required"


@dataclass(frozen=True)
class EffectResult:
    """Domain adapter evidence, not a raw send response.

    For prompts, receipt is the CONFIRMED Broker SID-only result digest.
    provider_sid, recipient, and sent_at come from read reconciliation. The
    adapter must not turn a body/time candidate for UNKNOWN into this proof.
    """
    outcome: Outcome
    receipt: str | None = None
    sent_at: float | None = None
    provider_sid: str | None = None
    recipient: str | None = None


@dataclass(frozen=True)
class Product:
    product_id: str
    name: str
    currency: str
    price_minor: int
    scale: int
    stock_total: int
    active: bool = True


@dataclass(frozen=True)
class Confirmation:
    order_id: str
    draft_version: int
    prompt_event_id: str
    prompt_send_receipt: str
    explicit_reply: str


@dataclass(frozen=True)
class TrustedContext:
    """An internal argument from an admitted bridge, never a public tool field.

    A production HTTP boundary must authenticate the bridge and construct this
    from its verified Broker message binding. A caller-created dataclass proves
    nothing. Domain tests inject synthetic contexts, not real authentication.
    """

    company_id: str
    message_sid: str
    discriminator: str
    issued_at: float
    deadline: float
    confirmation: Confirmation | None = None


@dataclass(frozen=True)
class InboundMessage:
    """A record returned by the bound Broker, not an unsigned HTTP payload."""

    company_id: str
    message_sid: str
    sender: str
    recipient: str
    body: str
    sent_at: float


class InboundPort(Protocol):
    def lookup(self, message_sid: str) -> InboundMessage: ...

    def first_after(self, sender: str, recipient: str, sent_at: float) -> InboundMessage | None:
        """Return the proven first reply, or fail if history is incomplete."""
        ...


class SheetPort(Protocol):
    def products(self) -> tuple[Product, ...]: ...

    def project_order(self, row: dict, *, event_key: str) -> EffectResult: ...


class NotifierPort(Protocol):
    def send(self, event: dict, *, event_key: str) -> EffectResult: ...
