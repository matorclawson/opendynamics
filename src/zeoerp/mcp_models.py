"""Closed seven-tool wire models; no identity or approval supplied by the model."""
from typing import Annotated, Generic, Literal, TypeVar
from pydantic import BaseModel, ConfigDict, Field, create_model, model_validator

ID = Annotated[str, Field(pattern=r"^ord_[0-9a-f]{24}$")]
Revision = Annotated[int, Field(ge=1, le=2147483647)]
ProductID = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")]


class Closed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Empty(Closed):
    pass


class Line(Closed):
    product_id: ProductID
    quantity: Annotated[int, Field(ge=1, le=1000)]


class Lines(Closed):
    lines: Annotated[list[Line], Field(min_length=1, max_length=25)]

    @model_validator(mode="after")
    def distinct_products(self):
        if len({item.product_id for item in self.lines}) != len(self.lines):
            raise ValueError("DUPLICATE_PRODUCT")
        return self


class Confirm(Closed):
    order_id: ID
    draft_version: Revision


class Cancel(Closed):
    order_id: ID
    expected_version: Revision


class OrderID(Closed):
    order_id: ID


class PricedLine(Line):
    unit_price_minor: Annotated[int, Field(ge=0)]
    currency: Annotated[str, Field(pattern=r"^[A-Z]{3}$")]
    scale: Annotated[int, Field(ge=0, le=4)]


class Order(Closed):
    order_id: ID
    customer_id: Annotated[str, Field(pattern=r"^cus_[0-9a-f]{24}$")]
    state: Literal["draft", "confirmed", "fulfilled", "cancelled"]
    version: Revision
    lines: list[PricedLine]
    currency: str
    scale: int
    total_minor: Annotated[int, Field(ge=0)]
    expires_at_epoch: float
    operation_id: str | None = None


class Stock(Closed):
    product_id: ProductID
    quantity: int
    available: int
    sufficient: bool


class CatalogProduct(Closed):
    product_id: ProductID
    name: str
    currency: str
    price_minor: int
    scale: int
    stock_total: int
    capacity_total: int
    reserved: int
    fulfilled: int
    available: int
    exception: str | None


T = TypeVar("T")


class BusinessResult(Closed, Generic[T]):
    ok: Literal[True] = True
    state: Literal["completed", "pending"]
    data: T
    projection: Literal["confirmed", "pending", "not_requested"]
    operation_id: str | None = None

    @model_validator(mode="after")
    def projection_matches_phase(self):
        if (self.state == "pending") != (self.projection == "pending"):
            raise ValueError("INCONSISTENT_PROJECTION_PHASE")
        return self


class Error(Closed):
    code: str
    message: Literal["Operation refused"] = "Operation refused"


class Refusal(Closed):
    ok: Literal[False] = False
    state: Literal["refused"] = "refused"
    error: Error


INPUTS = {"list_products": Empty, "check_stock": Lines, "create_draft_order": Lines,
          "confirm_order": Confirm, "order_status": OrderID, "cancel_order": Cancel, "my_orders": Empty}
DATA = {"list_products": list[CatalogProduct], "check_stock": list[Stock],
        "create_draft_order": Order, "confirm_order": Order, "order_status": Order,
        "cancel_order": Order, "my_orders": list[Order]}
# Specialize generic types explicitly; runtime loop variables are not static types.
OUTPUT_DATA = {
    "list_products": BusinessResult[list[CatalogProduct]] | Refusal,
    "check_stock": BusinessResult[list[Stock]] | Refusal,
    "create_draft_order": BusinessResult[Order] | Refusal,
    "confirm_order": BusinessResult[Order] | Refusal,
    "order_status": BusinessResult[Order] | Refusal,
    "cancel_order": BusinessResult[Order] | Refusal,
    "my_orders": BusinessResult[list[Order]] | Refusal,
}
OUTPUTS = {name: create_model(name+"_Output", __base__=Closed,
           success=(Literal[True], True), data=(result, ...))
           for name, result in OUTPUT_DATA.items()}
