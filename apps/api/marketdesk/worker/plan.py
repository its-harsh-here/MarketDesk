"""When the embedded alert worker needs the database (docs/DECISIONS.md #87).

A hosted database such as Neon's free plan bills the time it is awake and sleeps after five minutes without a query, so
a worker that reads it every five minutes keeps it awake for as long as the server runs. While somebody uses the site
the database is awake anyway and every cycle runs in full. While nobody does, a cycle runs only when it has work:

- a session briefing has become due (known from the exchange calendars);
- a cooldown or quiet period ends;
- a watched price has reached its target. Prices are still sampled at every tick while the listing's market is open,
  through the in-memory quote cache, and compared with the alerts read in the last full cycle;
- CATCH_UP has passed since the last full cycle (filing checks, results reminders, screener snapshots).

Alerts changed through the site need no special case: the change is itself use of the site.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from marketdesk.models import Alert, AlertDelivery, AlertEvent
from marketdesk.providers.venues import MARKETS
from marketdesk.services.alerts import EVALUABLE_STATUSES, matches
from marketdesk.services.briefings import due_briefings
from marketdesk.services.sessions import session_state

IN_USE_SECONDS = 300.0  # a request this recent means the database is awake (or about to be) for a reader
CATCH_UP = timedelta(hours=3)


@dataclass(frozen=True)
class Watched:
    """An armed price alert as the last full cycle left it."""

    symbol: str
    country: str | None
    rule: str  # PRICE | CROSS
    direction: str
    target: Decimal
    last_price: Decimal | None


@dataclass(frozen=True)
class Plan:
    made_at: datetime
    watched: tuple[Watched, ...] = ()
    next_due: datetime | None = None
    briefings: frozenset = field(default_factory=frozenset)


def _briefing_keys(now: datetime) -> frozenset:
    return frozenset((kind, code, day) for kind, code, day, _info in due_briefings(now))


def make_plan(db: Session, provider: str, started: datetime) -> Plan:
    """Read once at the end of a full cycle. `started` is when that cycle began, so nothing due since is skipped."""
    watched = tuple(
        Watched(a.instrument.symbol, a.instrument.country, a.rule, a.direction, a.target_price, a.last_observed_price)
        for a in db.scalars(select(Alert).where(Alert.active.is_(True), Alert.rule.in_(("PRICE", "CROSS"))))
        if a.instrument.provider == provider
    )
    rearm = db.scalar(select(func.min(Alert.rearm_at)).where(Alert.active.is_(False)))
    held = db.scalar(
        select(func.min(AlertEvent.deliver_after))
        .join(AlertDelivery, AlertDelivery.event_id == AlertEvent.id)
        .where(AlertDelivery.status == "held")
    )
    return Plan(started, watched, min((t for t in (rearm, held) if t is not None), default=None),
                _briefing_keys(started))  # fmt: skip


def reason_for_cycle(plan: Plan | None, now: datetime, in_use: bool) -> str | None:
    """Why this tick needs a full cycle before any price is looked at, or None."""
    if plan is None:
        return "first cycle"
    if in_use:
        return "site in use"
    if now - plan.made_at >= CATCH_UP:
        return "catch-up"
    if plan.next_due is not None and plan.next_due <= now:
        return "cooldown or quiet period ended"
    if _briefing_keys(now) - plan.briefings:
        return "briefing due"
    return None


def _market_closed(country: str | None, now: datetime) -> bool:
    market = MARKETS.get(country or "")
    return market is not None and session_state(market["calendar"], now)["state"] == "closed"


def symbols_to_check(plan: Plan, now: datetime) -> list[str]:
    """Watched listings whose price can change now; without a known calendar the listing is always checked."""
    closed: dict[str | None, bool] = {}
    out: dict[str, None] = {}
    for w in plan.watched:
        if w.country not in closed:
            closed[w.country] = _market_closed(w.country, now)
        if not closed[w.country]:
            out.setdefault(w.symbol, None)
    return list(out)


def reached(plan: Plan, quotes: dict) -> list[str]:
    """Symbols whose price needs a full evaluation: a PRICE target is met, or a CROSS alert's price has changed side
    since it was last recorded (in either direction, so that the next crossing is judged from the right side)."""
    out: dict[str, None] = {}
    for w in plan.watched:
        r = quotes.get(w.symbol)
        if r is None or r.value is None or r.meta.status not in EVALUABLE_STATUSES:
            continue
        beyond = matches(w.direction, w.target, r.value.last_price)
        if w.rule == "PRICE":
            hit = beyond
        else:
            hit = w.last_price is None or beyond != matches(w.direction, w.target, w.last_price)
        if hit:
            out.setdefault(w.symbol, None)
    return list(out)
