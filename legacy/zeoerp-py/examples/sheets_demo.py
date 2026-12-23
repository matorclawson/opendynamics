"""Synthetic demonstration only; no Broker, Google, or channel calls."""
import json

from zeoerp.demo import build_demo
from zeoerp.ports import DraftApproval, RequestContext

demo = build_demo()
try:
    request = RequestContext("demo", "draft-1", "demo-customer")
    draft = demo.engine.create_draft_order(request, [{"product_id": "tea", "quantity": 2}])
    draft_projection = demo.sheets.sync(demo.engine)
    demo.authority.approval = DraftApproval(draft["order_id"], draft["version"])
    confirmed = demo.engine.confirm_order(RequestContext("demo", "confirm-1", "demo-customer"),
                                          draft["order_id"], draft["version"])
    confirmed_projection = demo.sheets.sync(demo.engine)
    print(json.dumps({"mode": "synthetic", "order": confirmed,
                      "draft_projection": draft_projection, "confirmed_projection": confirmed_projection,
                      "product_sheet": demo.values.tables["Products"],
                      "order_sheet": demo.values.tables["Orders"]}, indent=2))
finally:
    demo.engine.close()
