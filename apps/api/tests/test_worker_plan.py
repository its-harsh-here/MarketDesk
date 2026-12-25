"""The embedded worker leaves the database alone while nobody uses the site and nothing is due (DECISIONS #87)."""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from sqlalchemy import event

from marketdesk.db import db_session, get_engine
from marketdesk.models import Alert
from marketdesk.worker import plan as wp
from marketdesk.worker.embedded import EmbeddedWorker

SATURDAY = datetime(2026, 11, 14, 8, 0, tzinfo=UTC)
TUESDAY_NOON_IST = datetime(2026, 11, 17, 6, 30, tzinfo=UTC)


def watched(rule="PRICE", direction="ABOVE", target="100", last="90", country="IN"):
    return wp.Watched("X.NS", country, rule, direction, Decimal(target), None if last is None else Decimal(last))


def quotes(price, status="available"):
    return {
        "X.NS": SimpleNamespace(value=SimpleNamespace(last_price=Decimal(price)), meta=SimpleNamespace(status=status))
    }


def plan(at, *w, **kw):
    return wp.Plan(at, tuple(w), kw.get("next_due"), wp._briefing_keys(at))


def test_a_cycle_runs_only_for_a_reason():
    p = plan(SATURDAY)
    later = SATURDAY + timedelta(minutes=5)
    assert wp.reason_for_cycle(None, later, False) == "first cycle"
    assert wp.reason_for_cycle(p, later, True) == "site in use"
    assert wp.reason_for_cycle(p, later, False) is None
    assert wp.reason_for_cycle(p, SATURDAY + wp.CATCH_UP, False) == "catch-up"
    due = plan(SATURDAY, next_due=later)
    assert wp.reason_for_cycle(due, later - timedelta(seconds=1), False) is None
    assert wp.reason_for_cycle(due, later, False) == "cooldown or quiet period ended"


def test_a_briefing_that_becomes_due_wakes_the_worker_once():
    before_open = datetime(2026, 11, 17, 2, 0, tzinfo=UTC)  # 07:30 IST; the morning window opens at 07:45
    p = plan(before_open)
    assert wp.reason_for_cycle(p, before_open + timedelta(minutes=5), False) is None
    due_at = before_open + timedelta(minutes=20)
    assert wp.reason_for_cycle(p, due_at, False) == "briefing due"
    assert wp.reason_for_cycle(plan(due_at), due_at + timedelta(minutes=5), False) is None


def test_prices_are_checked_only_while_the_market_is_open():
    p = plan(SATURDAY, watched())
    assert wp.symbols_to_check(p, SATURDAY) == []
    assert wp.symbols_to_check(p, TUESDAY_NOON_IST) == ["X.NS"]
    assert wp.symbols_to_check(plan(SATURDAY, watched(country=None)), SATURDAY) == ["X.NS"]  # no known calendar


@pytest.mark.parametrize(
    ("alert", "price", "needs_cycle"),
    [
        (watched(), "99.99", False),
        (watched(), "100", True),
        (watched(direction="BELOW", target="80"), "80", True),
        (watched("CROSS", last="90"), "95", False),
        (watched("CROSS", last="90"), "101", True),
        (watched("CROSS", last="110"), "120", False),  # already beyond: no crossing, so no reason to wake
        (watched("CROSS", last="110"), "95", True),  # back below: recorded, so that the next rise counts as a crossing
        (watched("CROSS", last=None), "95", True),
    ],
)
def test_a_reached_target_needs_a_full_evaluation(alert, price, needs_cycle):
    assert bool(wp.reached(plan(TUESDAY_NOON_IST, alert), quotes(price))) is needs_cycle


def test_stale_or_missing_prices_never_count_as_reached():
    p = plan(TUESDAY_NOON_IST, watched())
    assert wp.reached(p, quotes("150", status="stale")) == [] and wp.reached(p, {}) == []


def test_plan_reads_armed_price_alerts(api, app):
    aid = api.post("/api/alerts", json={"symbol": "SX:AURORA", "direction": "ABOVE", "target_price": "9999"}).json()[
        "id"
    ]
    off = api.post("/api/alerts", json={"symbol": "SX:BANYAN", "direction": "ABOVE", "target_price": "9999"}).json()[
        "id"
    ]
    rearm = datetime(2030, 1, 1, tzinfo=UTC)
    with db_session() as db:
        a = db.get(Alert, off)
        a.active, a.rearm_at = False, rearm
        db.commit()
        p = wp.make_plan(db, "fixture", datetime.now(UTC))
    assert aid and [w.symbol for w in p.watched] == ["SX:AURORA"] and p.next_due == rearm


def test_resting_ticks_send_no_query(api, app):
    w = EmbeddedWorker(app.state, app.state.settings, start_delay=0)
    w.plan = plan(datetime.now(UTC))
    app.state.last_use = time.monotonic() - 3600
    seen = []

    def count(*args):
        seen.append(args[2])

    event.listen(get_engine(), "before_cursor_execute", count)
    try:
        assert asyncio.run(w._reason()) is None
    finally:
        event.remove(get_engine(), "before_cursor_execute", count)
    assert seen == []
    app.state.last_use = time.monotonic()
    assert asyncio.run(w._reason()) == "site in use"


def test_only_real_use_counts_as_use(api, app):
    app.state.last_use = 0.0
    for path in ("/api/health", "/api/readiness", "/api/auth/session"):
        api.get(path)
    api.get("/api/not-a-route")
    assert app.state.last_use == 0.0
    api.get("/api/watchlists")
    assert app.state.last_use > 0.0


def test_a_resting_worker_is_not_reported_as_stopped(api, app):
    from marketdesk.models import WorkerStatus

    old = datetime.now(UTC) - timedelta(hours=2)
    with db_session() as db:
        db.merge(WorkerStatus(name="alerts", provider="fixture", started_at=old, last_cycle_at=old, cycles=3))
        db.commit()
    assert api.get("/api/status").json()["worker"]["stale"] is True
    app.state.embedded_worker = SimpleNamespace(last_check_at=datetime.now(UTC))
    worker = api.get("/api/status").json()["worker"]
    assert worker["stale"] is False and worker["running"] is True
