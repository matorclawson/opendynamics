"""Entirely synthetic domain + in-memory Sheets composition, never live auth."""
from dataclasses import dataclass

from .ordering import Ordering, Refused
from .ports import AccessGrant, CustomerIdentity
from .sheets import SheetsBackend, PRODUCTS, ORDERS, CUSTOMERS
from .values import InMemoryValues


class DemoAuthority:
    """No HTTP exposure or live-user authorization is provided by this fixture."""
    def __init__(self):
        self.approval = None

    def authorize(self, context, action):
        if context.principal_ref not in ("demo-customer", "demo-admin"):
            raise Refused("UNAUTHENTICATED")
        admin = context.principal_ref == "demo-admin"
        if action == "fulfill_order" and not admin:
            raise Refused("FORBIDDEN")
        return AccessGrant("demo", CustomerIdentity("demo", "admin" if admin else "customer"),
                           self.approval, role="admin" if admin else "customer")


@dataclass
class Demo:
    engine: Ordering
    sheets: SheetsBackend
    values: InMemoryValues
    authority: DemoAuthority


def build_demo(database=":memory:"):
    values = InMemoryValues({
        "Products": [PRODUCTS[:], ["tea", "Demo Tea", "USD", 250, 2, 12, "TRUE"],
                     ["coffee", "Demo Coffee", "USD", 400, 2, 6, "TRUE"]],
        "Orders": [ORDERS[:]], "Customers": [CUSTOMERS[:]],
    })
    sheets = SheetsBackend(values, company_id="demo")
    authority = DemoAuthority()
    return Demo(Ordering("demo", sheets, authority, database), sheets, values, authority)
