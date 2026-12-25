"""Regression tests for the Render deploy failure: web started without a separate migrate step."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from marketdesk.api.app import create_app
from marketdesk.api.errors import database_failure
from marketdesk.db import get_engine
from marketdesk.db.migrations import current_revision, ensure_migrated, head_revision

from .conftest import OWNER_PW, Api, make_settings


def test_web_start_migrates_an_empty_database_so_login_works(tmp_path):
    s = make_settings(tmp_path)  # deliberately NOT migrated, like a fresh platform disk
    assert current_revision(s.effective_database_url) is None
    with TestClient(create_app(s)) as client:
        api = Api(client)
        assert api.get("/api/readiness").json() == {"status": "ready"}
        wrong = api.post("/api/auth/login", json={"username": "owner", "password": "wrong"})
        assert wrong.status_code == 401  # not a 500 from missing tables
        ok = api.post("/api/auth/login", json={"username": "owner", "password": OWNER_PW})
        assert ok.status_code == 200
    assert current_revision(s.effective_database_url) == head_revision()


def test_ensure_migrated_is_idempotent(tmp_path):
    s = make_settings(tmp_path)
    assert ensure_migrated(s.effective_database_url, s.data_dir) is True
    assert ensure_migrated(s.effective_database_url, s.data_dir) is False


def test_database_failure_is_an_explicit_503(tmp_path):
    s = make_settings(tmp_path)
    with TestClient(create_app(s)) as client:
        with get_engine().begin() as conn:
            conn.execute(text("DROP TABLE login_attempts"))
        r = client.post("/api/auth/login", json={"username": "owner", "password": "x"})
        assert r.status_code == 503
        assert r.json()["error"]["code"] == "database_unavailable"
        assert "not initialised" in r.json()["error"]["message"]


@pytest.mark.parametrize(
    ("driver_text", "cause"),
    [
        ("no such table: login_attempts", "not_initialised"),
        ("ERROR: Your account or project has exceeded the compute time quota.", "allowance_used_up"),
        ('FATAL: password authentication failed for user "owner"', "credentials_refused"),
        ("connection timeout expired", "timeout"),
        ("server closed the connection unexpectedly", "connection_refused_or_dropped"),
    ],
)
def test_database_failure_cause_for_the_log(driver_text, cause):
    assert database_failure(OperationalError("SELECT 1", {}, Exception(driver_text))) == cause


def test_unreachable_database_is_not_reported_as_a_missing_migration(tmp_path, monkeypatch):
    s = make_settings(tmp_path)
    with TestClient(create_app(s)) as client:

        def refuse(*_a, **_k):
            raise OperationalError("SELECT 1", {}, Exception('connection to "db.internal" refused for user "owner"'))

        monkeypatch.setattr("sqlalchemy.orm.Session.execute", refuse)
        monkeypatch.setattr("sqlalchemy.orm.Session.scalar", refuse)
        r = client.post("/api/auth/login", json={"username": "owner", "password": "x"})
    body = r.json()["error"]
    assert r.status_code == 503 and body["code"] == "database_unavailable"
    assert "cannot reach its database" in body["message"] and "migrations" not in body["message"]
    assert "db.internal" not in r.text and "owner" not in r.text  # the driver's text stays out of the response
