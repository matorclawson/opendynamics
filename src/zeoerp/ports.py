"""Channel-neutral ERP contracts; authentication belongs to the calling adapter."""

from dataclasses import dataclass
from typing import Protocol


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
class CustomerIdentity:
    channel: str
    user_id: str


@dataclass(frozen=True)
class DraftApproval:
    order_id: str
    draft_version: int


@dataclass(frozen=True)
class RequestContext:
    company_id: str
    request_id: str
    principal_ref: str


@dataclass(frozen=True)
class AccessGrant:
    company_id: str
    customer: CustomerIdentity
    approval: DraftApproval | None = None
    role: str = "customer"


class AuthorityPort(Protocol):
    def authorize(self, context: RequestContext, action: str) -> AccessGrant:
        """Resolve authenticated caller and action permission.

        Context strings are correlation, not authentication. An external adapter
        must verify its caller and any explicit approval before issuing a grant.
        The domain does not import a channel or accept an arbitrary actor string.
        """
        ...


class CatalogPort(Protocol):
    def products(self) -> tuple[Product, ...]: ...


class InMemoryCatalog:
    """Small catalog for synthetic tests and local operator fixtures."""

    def __init__(self, products: tuple[Product, ...]):
        self.rows = products

    def products(self) -> tuple[Product, ...]:
        return self.rows
