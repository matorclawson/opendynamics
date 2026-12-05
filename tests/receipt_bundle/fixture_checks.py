"""Controlled-fixture checks remain active under optimized Python.

No database, authority, process or provider is created by this helper.
"""


def require_fixture(condition, detail=None):
    if not condition:
        raise AssertionError(detail() if detail is not None else "fixture expectation failed")
