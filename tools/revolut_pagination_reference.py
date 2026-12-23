"""Conservative timestamp-page assessment for synthetic fixtures, not a connector."""
from dataclasses import dataclass
from datetime import datetime, timezone
import re


@dataclass(frozen=True)
class Assessment:
    next_to: datetime | None
    boundary_may_be_incomplete: bool


def parse_time(value):
    if not isinstance(value, str) or not re.fullmatch(
        r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})', value
    ):
        raise ValueError('unsupported timestamp or precision')
    try:
        result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except (AttributeError, TypeError, ValueError) as error:
        raise ValueError('invalid timestamp') from error
    if result.tzinfo is None or result.utcoffset() is None:
        raise ValueError('timestamp must include an offset')
    return result.astimezone(timezone.utc)


def assess_page(rows, limit, upper_bound):
    """Assess one page under the documented exclusive `to` boundary.

    A full page is ambiguous: unseen records can share its last timestamp.
    This does not establish snapshot consistency or whole-sync completeness.
    """
    if type(limit) is not int or not 1 <= limit <= 1000 or len(rows) > limit:
        raise ValueError('invalid page limit or count')
    upper = parse_time(upper_bound)
    times = [parse_time(row['created_at']) for row in rows]
    if any(t >= upper for t in times) or any(a < b for a, b in zip(times, times[1:])):
        raise ValueError('page violates exclusive upper bound or ordering')
    if not times:
        return Assessment(None, False)
    return Assessment(times[-1], len(rows) == limit)
