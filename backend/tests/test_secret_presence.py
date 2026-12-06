import asyncio
import json
import logging
from datetime import datetime, timezone
from unittest import mock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.database import get_db
from app.models.environment import AppEnvironment
from app.routers import deployments as deployments_router
from app.routers import secrets_presence as presence_router
from app.services import keycloak_service
from app.services import secret_presence as sp
from app.services import vault_client
from app.services.github_service import GitHubAppError
from app.services.keycloak_service import get_current_user
from tests.test_app_security_data import (  # noqa: F401
    FakeRepo,
    add_deployment,
    session_factory,
)

PLANTED_VALUE = "hunter2-PLANTED-s3cr3t-value"

BACKEND_YAML = """\
secrets:
  enabled: true
  vaultPath: "project-demo/shop"
  keys:
    - DATABASE_URL
    - STRIPE_KEY
"""

FRONTEND_YAML = """\
secrets:
  keys:
    - PUBLIC_API_KEY
"""

FULLSTACK_FILES = {
    "deploy/values-frontend.yaml": FRONTEND_YAML,
    "deploy/values-backend.yaml": BACKEND_YAML,
}


PROD_PATH = "/v1/project-demo/data/shop/prod/secrets"
STAGING_PATH = "/v1/project-demo/data/shop/staging/secrets"

STAGING_BACKEND_YAML = """\
secrets:
  keys:
    - ANTHROPIC_API_KEY
"""


class Repo(FakeRepo):
    """GitHub answers "not found" for a file the repository does not hold."""

    async def get(self, installation_token, repo_full_name, file_path, ref="main"):
        if file_path not in self.files:
            raise GitHubAppError(f"{file_path} not found")
        return await super().get(installation_token, repo_full_name, file_path, ref)


def add_staging(factory, deployment_id: int) -> None:
    with factory() as db:
        db.add(
            AppEnvironment(
                deployment_id=deployment_id,
                name="staging",
                state="ready",
                hostname="shop-demo-staging.3istor.com",
                updated_at=datetime.now(timezone.utc),
            )
        )
        db.commit()


def vault_answering(status: int, body, path: str = PROD_PATH):
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == path
        if isinstance(body, Exception):
            raise body
        if isinstance(body, str):
            return httpx.Response(status, text=body)
        return httpx.Response(status, json=body)

    return handler


def kv_body(data: dict) -> dict:
    return {"data": {"data": data, "metadata": {"version": 3}}}


@pytest.fixture
def vault(monkeypatch):
    monkeypatch.setattr(settings, "VAULT_URL", "https://vault.test")
    monkeypatch.setattr(settings, "VAULT_TOKEN", "cmp-token")
    real_client = httpx.AsyncClient

    def install(handler):
        def factory(*args, **kwargs):
            return real_client(transport=httpx.MockTransport(handler))

        monkeypatch.setattr(vault_client.httpx, "AsyncClient", factory)

    return install


@pytest.fixture
def client_factory(session_factory):
    started = []

    def build(role, files=None, app_type="fullstack"):
        deployment_id = add_deployment(session_factory, app_type)
        repo = Repo(files or FULLSTACK_FILES)
        app = FastAPI()
        app.include_router(presence_router.router, prefix="/api")

        def override_db():
            with session_factory() as db:
                yield db

        app.dependency_overrides[get_db] = override_db
        app.dependency_overrides[get_current_user] = lambda: {"sub": "user-1"}
        patches = [
            mock.patch.object(
                deployments_router, "get_file_content", repo.get
            ),
            mock.patch.object(
                deployments_router,
                "get_org_installation_token",
                mock.AsyncMock(return_value="tok"),
            ),
            mock.patch.object(
                keycloak_service, "get_project_role", lambda u, p: role
            ),
        ]
        for patch in patches:
            patch.start()
        started.extend(patches)
        return TestClient(app), deployment_id

    yield build
    for patch in started:
        patch.stop()


def presence_url(deployment_id: int) -> str:
    return f"/api/deployments/{deployment_id}/secrets/presence"


def test_compute_marks_each_expected_key_set_or_missing():
    result = sp.compute(["A", "B"], ["A"])

    assert [(s.name, s.set) for s in result.secrets] == [
        ("A", True),
        ("B", False),
    ]


def test_compute_lists_undeclared_keys_but_not_the_platform_ones():
    result = sp.compute(["A"], ["Z", "A", "password", "client-secret"])

    assert [(s.name, s.set) for s in result.secrets] == [("A", True), ("Z", True)]


def test_expected_names_merges_components_and_drops_invalid_names():
    files = [
        {"secrets": {"keys": ["B", "A", "bad name", 3]}},
        {"secrets": {"keys": ["A", "C"]}},
        {"secrets": None},
    ]

    assert sp.expected_names(files) == ["A", "B", "C"]


@pytest.mark.parametrize(
    "secrets,expected",
    [
        (
            {"enabled": True, "vaultPath": "project-x/app"},
            ("project-x", "app/prod/secrets"),
        ),
        (
            {"enabled": True, "vaultPath": "kvv2/arcl-cmp/credentials"},
            ("project-x", "app/prod/secrets"),
        ),
        ({"enabled": True}, ("project-x", "app/prod/secrets")),
        ({"enabled": False, "vaultPath": "project-x/app"}, None),
    ],
)
def test_vault_location_is_the_path_the_chart_derives(secrets, expected):
    assert sp.vault_location([{"secrets": secrets}], "x", "app") == expected


def test_vault_location_of_staging():
    assert sp.vault_location(
        [{"secrets": {"enabled": True}}], "x", "app", "staging"
    ) == ("project-x", "app/staging/secrets")


def test_presence_staging_uses_overlay_keys(
    client_factory, vault, session_factory
):
    vault(
        vault_answering(
            200, kv_body({"ANTHROPIC_API_KEY": PLANTED_VALUE}), STAGING_PATH
        )
    )
    files = {
        **FULLSTACK_FILES,
        "deploy/env/staging/backend.yaml": STAGING_BACKEND_YAML,
    }
    client, deployment_id = client_factory("member", files)
    add_staging(session_factory, deployment_id)

    body = client.get(presence_url(deployment_id) + "?env=staging").json()

    assert body["secrets"] == [
        {"name": "ANTHROPIC_API_KEY", "set": True},
        {"name": "PUBLIC_API_KEY", "set": False},
    ]
    assert body["vault_path"] == "project-demo/shop/staging/secrets"


def test_presence_staging_without_overlay_files_uses_base_keys(
    client_factory, vault, session_factory
):
    vault(vault_answering(200, kv_body({}), STAGING_PATH))
    client, deployment_id = client_factory("member")
    add_staging(session_factory, deployment_id)

    response = client.get(presence_url(deployment_id) + "?env=staging")

    assert response.status_code == 200
    assert [s["name"] for s in response.json()["secrets"]] == [
        "DATABASE_URL",
        "PUBLIC_API_KEY",
        "STRIPE_KEY",
    ]


def test_presence_staging_without_staging_returns_404(client_factory, vault):
    client, deployment_id = client_factory("member")

    response = client.get(presence_url(deployment_id) + "?env=staging")

    assert response.status_code == 404


def test_presence_reports_missing_and_extra(client_factory, vault):
    vault(
        vault_answering(
            200, kv_body({"DATABASE_URL": PLANTED_VALUE, "LEGACY": "x"})
        )
    )
    client, deployment_id = client_factory("member")

    response = client.get(presence_url(deployment_id))

    assert response.json() == {
        "secrets": [
            {"name": "DATABASE_URL", "set": True},
            {"name": "LEGACY", "set": True},
            {"name": "PUBLIC_API_KEY", "set": False},
            {"name": "STRIPE_KEY", "set": False},
        ],
        "vault_path": "project-demo/shop/prod/secrets",
    }


def test_presence_treats_a_secret_that_does_not_exist_as_all_missing(
    client_factory, vault
):
    vault(vault_answering(404, {"errors": []}))
    client, deployment_id = client_factory("member")

    response = client.get(presence_url(deployment_id))

    assert all(not s["set"] for s in response.json()["secrets"])


def test_presence_allows_project_members(client_factory, vault):
    vault(vault_answering(200, kv_body({})))
    client, deployment_id = client_factory("member")

    assert client.get(presence_url(deployment_id)).status_code == 200


def test_presence_rejects_users_outside_the_project(client_factory, vault):
    vault(vault_answering(200, kv_body({})))
    client, deployment_id = client_factory(None)

    assert client.get(presence_url(deployment_id)).status_code == 403


def test_presence_returns_404_for_an_unknown_app(client_factory):
    client, _ = client_factory("member")

    assert client.get(presence_url(9999)).status_code == 404


def test_presence_returns_503_when_vault_is_unreachable(client_factory, vault):
    vault(vault_answering(200, httpx.ConnectError("connection refused")))
    client, deployment_id = client_factory("member")

    response = client.get(presence_url(deployment_id))

    assert response.status_code == 503
    assert "Vault unreachable" in response.json()["detail"]


def test_presence_returns_503_when_vault_refuses_the_cmp(
    client_factory, vault
):
    vault(vault_answering(403, {"errors": ["permission denied"]}))
    client, deployment_id = client_factory("member")

    assert client.get(presence_url(deployment_id)).status_code == 503


def test_presence_returns_503_when_vault_is_not_configured(
    client_factory, vault, monkeypatch
):
    vault(vault_answering(200, kv_body({})))
    monkeypatch.setattr(settings, "VAULT_TOKEN", "")
    client, deployment_id = client_factory("member")

    assert client.get(presence_url(deployment_id)).status_code == 503


def test_presence_without_vault_secrets_lists_expected_as_missing(
    client_factory,
):
    files = {"deploy/values.yaml": "secrets:\n  keys: [API_KEY]\n"}
    client, deployment_id = client_factory("member", files, "static")

    response = client.get(presence_url(deployment_id))

    assert response.json() == {
        "secrets": [{"name": "API_KEY", "set": False}],
        "vault_path": None,
    }


def test_presence_response_never_contains_a_secret_value(
    client_factory, vault
):
    vault(
        vault_answering(
            200,
            kv_body({"DATABASE_URL": PLANTED_VALUE, "LEGACY": PLANTED_VALUE}),
        )
    )
    client, deployment_id = client_factory("member")

    response = client.get(presence_url(deployment_id))

    assert PLANTED_VALUE not in response.text


def test_presence_logs_never_contain_a_secret_value(
    client_factory, vault, caplog
):
    vault(vault_answering(200, kv_body({"DATABASE_URL": PLANTED_VALUE})))
    client, deployment_id = client_factory("member")

    with caplog.at_level(logging.DEBUG):
        client.get(presence_url(deployment_id))

    assert PLANTED_VALUE not in caplog.text


@pytest.mark.parametrize("status", [200, 403, 500])
@pytest.mark.parametrize(
    "body_text",
    [f"not json {PLANTED_VALUE}", f'["{PLANTED_VALUE}"]'],
)
def test_read_key_names_errors_never_contain_the_response_body(
    vault, caplog, status, body_text
):
    vault(vault_answering(status, body_text))

    with caplog.at_level(logging.DEBUG):
        with pytest.raises(vault_client.VaultError) as raised:
            asyncio.run(vault_client.read_key_names("project-demo", "shop/prod/secrets"))

    assert PLANTED_VALUE not in str(raised.value)
    assert PLANTED_VALUE not in repr(raised.value.__context__)
    assert PLANTED_VALUE not in caplog.text


def test_read_key_names_returns_only_sorted_names(vault):
    vault(vault_answering(200, kv_body({"B": PLANTED_VALUE, "A": "1"})))

    names = asyncio.run(vault_client.read_key_names("project-demo", "shop/prod/secrets"))

    assert names == ["A", "B"]


def test_503_detail_never_contains_a_secret_value(client_factory, vault):
    vault(vault_answering(500, f'{{"errors": ["{PLANTED_VALUE}"]}}'))
    client, deployment_id = client_factory("member")

    response = client.get(presence_url(deployment_id))

    assert PLANTED_VALUE not in response.text


# --- Writing a value -------------------------------------------------------


def secret_url(deployment_id: int, name: str, env: str | None = None) -> str:
    url = f"/api/deployments/{deployment_id}/secrets/{name}"
    return f"{url}?env={env}" if env else url


def vault_recording(*answers):
    """A Vault that answers in turn and records each request."""
    calls: list[dict] = []
    queue = list(answers)

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(
            {
                "method": request.method,
                "path": request.url.path,
                "content_type": request.headers.get("content-type"),
                "body": json.loads(request.content or b"null"),
            }
        )
        status, text = queue.pop(0)
        return httpx.Response(status, text=text)

    return handler, calls


STAGING_FILES = {
    **FULLSTACK_FILES,
    "deploy/env/staging/backend.yaml": STAGING_BACKEND_YAML,
}


def test_write_patches_only_the_named_key(client_factory, vault):
    handler, calls = vault_recording((200, "{}"))
    vault(handler)
    client, deployment_id = client_factory("admin")

    response = client.put(
        secret_url(deployment_id, "STRIPE_KEY"), json={"value": PLANTED_VALUE}
    )

    assert response.status_code == 204
    assert response.content == b""
    assert calls == [
        {
            "method": "PATCH",
            "path": PROD_PATH,
            "content_type": "application/merge-patch+json",
            "body": {"data": {"STRIPE_KEY": PLANTED_VALUE}},
        }
    ]


def test_write_creates_the_secret_when_absent(client_factory, vault):
    handler, calls = vault_recording((404, '{"errors": []}'), (200, "{}"))
    vault(handler)
    client, deployment_id = client_factory("admin")

    response = client.put(secret_url(deployment_id, "STRIPE_KEY"), json={"value": "v"})

    assert response.status_code == 204
    assert [c["method"] for c in calls] == ["PATCH", "POST"]
    assert calls[1]["path"] == PROD_PATH
    assert calls[1]["body"] == {"options": {"cas": 0}, "data": {"STRIPE_KEY": "v"}}


def test_write_staging_targets_the_staging_path(client_factory, vault, session_factory):
    handler, calls = vault_recording((200, "{}"))
    vault(handler)
    client, deployment_id = client_factory("admin", STAGING_FILES)
    add_staging(session_factory, deployment_id)

    response = client.put(
        secret_url(deployment_id, "ANTHROPIC_API_KEY", "staging"),
        json={"value": "v"},
    )

    assert response.status_code == 204
    assert calls[0]["path"] == STAGING_PATH


def test_write_accepts_a_key_not_declared(client_factory, vault, session_factory):
    handler, calls = vault_recording((200, "{}"))
    vault(handler)
    client, deployment_id = client_factory("admin", STAGING_FILES)
    add_staging(session_factory, deployment_id)

    response = client.put(
        secret_url(deployment_id, "DEVICE_API_KEY", "staging"), json={"value": "v"}
    )

    assert response.status_code == 204
    assert calls[0]["body"] == {"data": {"DEVICE_API_KEY": "v"}}


def test_write_refuses_an_invalid_name(client_factory, vault):
    handler, calls = vault_recording()
    vault(handler)
    client, deployment_id = client_factory("admin")

    response = client.put(secret_url(deployment_id, "1-BAD"), json={"value": "v"})

    assert response.status_code == 422
    assert calls == []


def test_write_refuses_reserved_keys(client_factory, vault):
    handler, calls = vault_recording()
    vault(handler)
    files = {
        "deploy/values-frontend.yaml": FRONTEND_YAML,
        "deploy/values-backend.yaml": BACKEND_YAML + "    - password\n",
    }
    client, deployment_id = client_factory("admin", files)

    response = client.put(secret_url(deployment_id, "password"), json={"value": "v"})

    assert response.status_code == 422
    assert calls == []


def test_write_refuses_an_empty_value(client_factory, vault):
    handler, calls = vault_recording()
    vault(handler)
    client, deployment_id = client_factory("admin")

    response = client.put(secret_url(deployment_id, "STRIPE_KEY"), json={"value": ""})

    assert response.status_code == 422
    assert calls == []


def test_write_keeps_the_value_verbatim(client_factory, vault):
    handler, calls = vault_recording((200, "{}"))
    vault(handler)
    client, deployment_id = client_factory("admin")

    client.put(secret_url(deployment_id, "STRIPE_KEY"), json={"value": " a\nb "})

    assert calls[0]["body"] == {"data": {"STRIPE_KEY": " a\nb "}}


def test_write_rejects_members(client_factory, vault):
    handler, calls = vault_recording()
    vault(handler)
    client, deployment_id = client_factory("member")

    response = client.put(secret_url(deployment_id, "STRIPE_KEY"), json={"value": "v"})

    assert response.status_code == 403
    assert calls == []


def test_write_without_staging_returns_404(client_factory, vault):
    handler, calls = vault_recording()
    vault(handler)
    client, deployment_id = client_factory("admin")

    response = client.put(
        secret_url(deployment_id, "STRIPE_KEY", "staging"), json={"value": "v"}
    )

    assert response.status_code == 404
    assert calls == []


def test_write_is_journaled_without_its_value():
    from app.services import audit

    action, _ = audit.match_action("PUT", "/api/deployments/7/secrets/STRIPE_KEY")

    assert action == "app.secret.set"
    assert audit._body_fields(json.dumps({"value": PLANTED_VALUE}).encode()) == {
        "keys": ["value"]
    }


def test_write_errors_never_contain_the_value(client_factory, vault, caplog):
    handler, _ = vault_recording((500, f'{{"errors": ["{PLANTED_VALUE}"]}}'))
    vault(handler)
    client, deployment_id = client_factory("admin")

    with caplog.at_level(logging.DEBUG):
        response = client.put(
            secret_url(deployment_id, "STRIPE_KEY"), json={"value": PLANTED_VALUE}
        )

    assert response.status_code == 503
    assert PLANTED_VALUE not in response.text
    assert PLANTED_VALUE not in caplog.text
