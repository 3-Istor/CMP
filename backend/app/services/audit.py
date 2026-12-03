"""
Journal of the changes requested through the CMP.

A middleware records every mutating API call once it has been answered, so a
route cannot forget it. Routes that know more than the request shows (the
values a config change replaced, say) add it with ``note``.
"""

import asyncio
import json
import logging
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import delete
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.audit import ActivityRecord, AuditEvent
from app.models.deployment import Deployment
from app.models.security import SecurityException
from app.services import issue_reports, notifications
from app.services.keycloak_service import decode_platform_token

logger = logging.getLogger(__name__)

_MUTATING = {"POST", "PUT", "PATCH", "DELETE"}

ACTIONS: dict[tuple[str, str], str] = {
    ("POST", "/api/projects/"): "project.create",
    ("DELETE", "/api/projects/{project_name}"): "project.delete",
    ("POST", "/api/projects/{project_name}/members"): "project.member.add",
    ("POST", "/api/projects/{project_name}/export"): "project.export",
    ("POST", "/api/projects/{project_name}/move"): "project.move",
    (
        "POST",
        "/api/projects/{project_name}/moves/{move_id}/retry",
    ): "project.move.retry",
    (
        "POST",
        "/api/projects/{project_name}/moves/{move_id}/cancel",
    ): "project.move.cancel",
    (
        "POST",
        "/api/projects/{project_name}/exports/{export_id}/link",
    ): "project.export.link",
    (
        "DELETE",
        "/api/projects/{project_name}/members/{username}",
    ): "project.member.remove",
    (
        "PUT",
        "/api/projects/{project_name}/deletion-protection",
    ): "project.deletion_protection.update",
    (
        "PUT",
        "/api/projects/{project_name}/customer-access",
    ): "project.customer_access.update",
    ("POST", "/api/deployments/"): "app.create",
    ("DELETE", "/api/deployments/{deployment_id}"): "app.delete",
    ("PATCH", "/api/deployments/{deployment_id}/config"): "app.config.update",
    (
        "PUT",
        "/api/deployments/{deployment_id}/secrets/{name}",
    ): "app.secret.set",
    (
        "PUT",
        "/api/deployments/{deployment_id}/security-data",
    ): "app.exposure.update",
    ("POST", "/api/security/scans"): "security.scan.request",
    (
        "POST",
        "/api/security/findings/{fingerprint}/exception",
    ): "security.exception.request",
    (
        "POST",
        "/api/security/exceptions/{exception_id}/approve",
    ): "security.exception.approve",
    (
        "DELETE",
        "/api/security/exceptions/{exception_id}",
    ): "security.exception.revoke",
    ("PUT", "/api/security/settings"): "security.settings.update",
    ("PUT", "/api/security/policy"): "security.policy.update",
    ("PUT", "/api/security/alerts"): "security.alerts.update",
    ("POST", "/api/security/alerts/test"): "security.alerts.test",
    ("POST", "/api/security/backups"): "database.backup",
    ("POST", "/api/security/restores"): "database.restore",
    ("PUT", "/api/finops/budgets/{project_name}"): "finops.budget.update",
    ("POST", "/api/finops/close/{period}"): "finops.month.close",
    ("PUT", "/api/finops/cost-centers"): "finops.cost_centers.update",
    (
        "POST",
        "/api/finops/recommendations/{rec_id}/apply",
    ): "finops.recommendation.apply",
    (
        "POST",
        "/api/finops/recommendations/{rec_id}/ignore",
    ): "finops.recommendation.ignore",
    (
        "POST",
        "/api/finops/recommendations/{rec_id}/notify",
    ): "finops.recommendation.notify",
    (
        "POST",
        "/api/deployments/{deployment_id}/release/tags",
    ): "release.cut",
    (
        "POST",
        "/api/deployments/{deployment_id}/release/promote",
    ): "release.promote",
    (
        "POST",
        "/api/deployments/{deployment_id}/release/skip",
    ): "release.skip",
    (
        "POST",
        "/api/deployments/{deployment_id}/release/abort",
    ): "release.abort",
    (
        "POST",
        "/api/deployments/{deployment_id}/release/retry",
    ): "release.retry",
    (
        "PUT",
        "/api/deployments/{deployment_id}/release/settings",
    ): "release.settings.update",
    (
        "POST",
        "/api/deployments/{deployment_id}/release/traffic",
    ): "release.traffic.start",
    (
        "DELETE",
        "/api/deployments/{deployment_id}/release/traffic",
    ): "release.traffic.stop",
    (
        "POST",
        "/api/deployments/{deployment_id}/environments/staging",
    ): "app.staging.enable",
    (
        "DELETE",
        "/api/deployments/{deployment_id}/environments/staging",
    ): "app.staging.disable",
    (
        "PUT",
        "/api/deployments/{deployment_id}/environments/staging/offhours",
    ): "app.staging.schedule",
    (
        "POST",
        "/api/deployments/{deployment_id}/environments/staging/wake",
    ): "app.staging.wake",
    (
        "PUT",
        "/api/deployments/{deployment_id}/promotion-policy",
    ): "app.promotion_policy.update",
    (
        "POST",
        "/api/deployments/{deployment_id}/environments/{environment}/runs",
    ): "app.run.start",
    (
        "POST",
        "/api/deployments/{deployment_id}/runs/{run_id}/cancel",
    ): "app.run.cancel",
    (
        "POST",
        "/api/deployments/{deployment_id}/promotions",
    ): "app.promotion.start",
    (
        "POST",
        "/api/deployments/{deployment_id}/promotions/{promotion_id}/approve",
    ): "app.promotion.approve",
    (
        "POST",
        "/api/deployments/{deployment_id}/promotions/{promotion_id}/steps/"
        "{index}/accept",
    ): "app.promotion.step.accept",
    (
        "POST",
        "/api/deployments/{deployment_id}/promotions/{promotion_id}/cancel",
    ): "app.promotion.cancel",
    ("PUT", "/api/deployments/{deployment_id}/icon"): "app.icon.update",
    ("DELETE", "/api/deployments/{deployment_id}/icon"): "app.icon.reset",
    ("POST", "/api/deployments/{deployment_id}/sleep"): "app.sleep",
    ("POST", "/api/deployments/{deployment_id}/wake"): "app.wake",
    ("POST", "/api/deployments/{deployment_id}/pause"): "app.pause",
    ("POST", "/api/deployments/{deployment_id}/resume"): "app.resume",
    ("POST", "/api/deployments/{deployment_id}/restart"): "app.restart",
    ("PUT", "/api/alerting/{alert_id}"): "alerting.update",
    ("POST", "/api/catalog/sync"): "catalog.sync",
    ("PUT", "/api/projects/{project_name}/ai"): "ai.configure",
    ("POST", "/api/projects/{project_name}/ai/apps/{app}"): "ai.app",
    ("POST", "/api/projects/{project_name}/ai/reconcile"): "ai.reconcile",
    ("POST", "/api/projects/{project_name}/agents"): "ai.agent.create",
    (
        "PATCH",
        "/api/projects/{project_name}/agents/{agent}",
    ): "ai.agent.update",
    (
        "DELETE",
        "/api/projects/{project_name}/agents/{agent}",
    ): "ai.agent.delete",
    (
        "POST",
        "/api/projects/{project_name}/agents/{agent}/suspend",
    ): "ai.agent.suspend",
    (
        "POST",
        "/api/projects/{project_name}/agents/{agent}/resume",
    ): "ai.agent.resume",
    (
        "POST",
        "/api/projects/{project_name}/agents/{agent}/test",
    ): "ai.agent.test",
    ("POST", "/api/admin/mcp-servers"): "mcp_server.decide",
    ("POST", "/api/projects/{project_name}/imports"): "import.create",
    ("POST", "/api/projects/{project_name}/topology/links"): "app.link",
    ("DELETE", "/api/projects/{project_name}/topology/links"): "app.unlink",
    (
        "POST",
        "/api/projects/{project_name}/imports/{source_id}/apply",
    ): "import.apply",
    (
        "POST",
        "/api/projects/{project_name}/imports/{source_id}/rebuild",
    ): "import.rebuild",
    (
        "DELETE",
        "/api/projects/{project_name}/imports/{source_id}",
    ): "import.delete",
    (
        "PUT",
        "/api/projects/{project_name}/imports/{source_id}/settings",
    ): "import.settings.update",
    ("POST", "/api/account/picture"): "account.picture.update",
    (
        "POST",
        "/api/agents/requests/{request_id}/approve",
    ): "agent.connect",
    ("DELETE", "/api/agents/grants/{grant_id}"): "agent.disconnect",
    (
        "DELETE",
        "/api/agents/admin/grants/{grant_id}",
    ): "agent.admin.revoke",
    (
        "DELETE",
        "/api/agents/admin/users/{username}/grants",
    ): "agent.admin.revoke_user",
    (
        "POST",
        "/api/agents/confirmations/{confirmation_id}/{decision}",
    ): "agent.confirmation.decide",
    (
        "PUT",
        "/api/projects/{project_name}/agent-settings",
    ): "project.agents.update",
    (
        "POST",
        "/api/account/github-installation",
    ): "account.github.link",
    ("POST", "/api/access/requests"): "access.request",
    (
        "POST",
        "/api/access/requests/{request_id}/approve",
    ): "access.approve",
    ("POST", "/api/access/requests/{request_id}/deny"): "access.deny",
    ("POST", "/api/access/requests/{request_id}/cancel"): "access.cancel",
    ("POST", "/api/access/requests/{request_id}/end"): "access.end",
    (
        "PUT",
        "/api/platform-roles/{group}/members/{username}",
    ): "platform_role.add",
    (
        "DELETE",
        "/api/platform-roles/{group}/members/{username}",
    ): "platform_role.remove",
    ("POST", "/api/issue-reports"): "issue.report",
    ("PATCH", "/api/issue-reports/{report_id}"): "issue.report.update",
    ("POST", "/api/access-reviews/campaigns"): "access_review.start",
    (
        "POST",
        "/api/access-reviews/campaigns/{campaign_id}/close",
    ): "access_review.close",
    (
        "POST",
        "/api/access-reviews/items/{item_id}/decision",
    ): "access_review.decide",
    (
        "POST",
        "/api/access-reviews/items/{item_id}/task-done",
    ): "access_review.task_done",
    (
        "POST",
        "/api/access-reviews/accounts/{user_id}/enable",
    ): "access_review.account.enable",
}

# Matched on the raw path rather than on the route FastAPI selected: since
# FastAPI 0.13x the selected route only knows its path inside its router,
# without the /api/<prefix> the table is keyed on.
_ACTION_PATTERNS = [
    (
        method,
        re.compile(
            "^" + re.sub(r"\{(\w+)\}", r"(?P<\1>[^/]+)", template) + "$"
        ),
        action,
    )
    for (method, template), action in ACTIONS.items()
]


def match_action(method: str, path: str) -> tuple[str | None, dict]:
    for pattern_method, pattern, action in _ACTION_PATTERNS:
        if pattern_method != method:
            continue
        found = pattern.match(path)
        if found:
            return action, found.groupdict()
    return None, {}


# A change worth a second look, shown with a badge in the activity feed.
NOTABLE = {
    "project.delete",
    "project.move",
    "project.member.add",
    "project.member.remove",
    "project.deletion_protection.update",
    # Kept for entries written before customer access had modes.
    "project.customer_signup.update",
    "project.customer_access.update",
    "app.delete",
    "app.exposure.update",
    "security.exception.approve",
    "security.policy.update",
    "database.restore",
    "release.skip",
    "release.abort",
    "release.settings.update",
    "agent.connect",
    "ai.agent.delete",
    "ai.agent.suspend",
    "agent.admin.revoke",
    "agent.admin.revoke_user",
    "project.agents.update",
    "access.request",
    "access.approve",
    "access.end",
    "access.expire",
    "access.unmanaged",
    "platform_role.add",
    "platform_role.remove",
    "access_review.start",
    "access_review.decide",
    "access_review.escalate",
    "access_review.terraform_task",
    "access_review.account.flag",
    "access_review.account.disable",
    "access_review.account.enable",
}

# Body fields copied into the journal. Anything else, config values in
# particular, may be a secret and is only listed by name.
_SAFE_FIELDS = {
    "project",
    "project_id",
    "project_name",
    "app",
    "name",
    "username",
    "role",
    "exposure",
    "reason",
    "mode",
    "template_id",
    "target",
    "enabled",
    "keep_after_delete",
    "retention_policy",
    "amount",
    "monthly_budget",
}

_SECRET_HINTS = ("password", "secret", "token", "key", "credential")


def note(request: Request, **fields: Any) -> None:
    """Attach details only the route knows to the journal entry."""
    request.state.audit = {**getattr(request.state, "audit", {}), **fields}


def masked(path: str, value: Any) -> Any:
    if any(hint in path.lower() for hint in _SECRET_HINTS):
        return "***"
    if isinstance(value, str) and len(value) > 120:
        return value[:117] + "..."
    return value


def changes(before: Any, patch: Any, prefix: str = "") -> list[dict]:
    """The leaves a deep merge of ``patch`` into ``before`` would change."""
    out: list[dict] = []
    if isinstance(patch, dict):
        old = before if isinstance(before, dict) else {}
        for key, value in patch.items():
            path = f"{prefix}.{key}" if prefix else str(key)
            out.extend(changes(old.get(key), value, path))
        return out
    if before != patch:
        out.append(
            {
                "path": prefix,
                "before": masked(prefix, before),
                "after": masked(prefix, patch),
            }
        )
    return out


def _body_fields(raw: bytes) -> dict:
    try:
        body = json.loads(raw or b"{}")
    except ValueError:
        return {}
    if not isinstance(body, dict):
        return {}
    fields: dict[str, Any] = {}
    for key, value in body.items():
        if key in _SAFE_FIELDS and not isinstance(value, (dict, list)):
            fields[key] = value
        elif key == "backup" and isinstance(value, dict):
            fields["backup"] = {
                k: v for k, v in value.items() if k in _SAFE_FIELDS
            }
    others = sorted(k for k in body if k not in fields and k != "_sha")
    if others:
        fields["keys"] = others
    return fields


def _actor(request: Request) -> str:
    header = request.headers.get("authorization", "")
    if not header.lower().startswith("bearer "):
        return "anonymous"
    try:
        claims = decode_platform_token(header[7:])
    except HTTPException:
        return "anonymous"
    return claims.get("preferred_username") or claims.get("sub") or "unknown"


def _assistant(request: Request) -> str | None:
    """The AI assistant behind the call, None when a person made it."""
    header = request.headers.get("authorization", "")
    if not header.lower().startswith("bearer "):
        return None
    try:
        claims = decode_platform_token(header[7:])
    except HTTPException:
        return None
    return (claims.get("cnp_agent") or {}).get("client")


def record_agent_event(
    claims: dict,
    action: str,
    project: str | None,
    app: str | None,
    target: str,
    succeeded: bool,
    details: dict,
) -> None:
    """
    Journal an assistant action that does not go through a REST endpoint,
    such as a commit or a release tag pushed straight to the app repository.
    """
    _store(
        AuditEvent(
            actor=claims.get("preferred_username") or claims.get("sub", ""),
            action=action,
            project=project,
            app=app,
            target=target,
            outcome="success" if succeeded else "failure",
            status_code=200 if succeeded else 400,
            source_ip="agent",
            details=json.dumps(
                {
                    **details,
                    "via": (claims.get("cnp_agent") or {}).get("client"),
                },
                default=str,
            ),
        )
    )


def record_system_event(
    action: str,
    target: str,
    details: dict,
    actor: str = "cmp",
    succeeded: bool = True,
    project: str | None = None,
    app: str | None = None,
) -> None:
    """
    Journal a change the CMP made on its own, such as a grant removed at
    expiry, which no REST call carries.
    """
    _store(
        AuditEvent(
            actor=actor,
            action=action,
            project=project,
            app=app,
            target=target,
            outcome="success" if succeeded else "failure",
            status_code=200 if succeeded else 500,
            source_ip="cmp",
            details=json.dumps(details, default=str),
        )
    )


def _client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else ""


def _deployment(deployment_id: Any) -> tuple[str | None, str | None]:
    try:
        key = int(deployment_id)
    except (TypeError, ValueError):
        return None, None
    with SessionLocal() as db:
        row = db.get(Deployment, key)
        return (row.project_id, row.name) if row else (None, None)


def _exception(exception_id: Any) -> tuple[str | None, str | None]:
    try:
        key = int(exception_id)
    except (TypeError, ValueError):
        return None, None
    with SessionLocal() as db:
        row = db.get(SecurityException, key)
        return (row.project, row.app) if row else (None, None)


def _store(event: AuditEvent) -> None:
    with SessionLocal() as db:
        db.add(event)
        db.commit()


class AuditMiddleware:
    """
    Pure ASGI on purpose: Starlette's BaseHTTPMiddleware hides client
    disconnects from streaming endpoints, which left every closed SSE stream
    polling the cluster forever.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if (
            scope["type"] != "http"
            or scope["method"] not in _MUTATING
            or not scope["path"].startswith("/api/")
        ):
            await self.app(scope, receive, send)
            return
        action, params = match_action(scope["method"], scope["path"])
        if action is None:
            # Nothing to journal: the body is not buffered here, so routes
            # that cap it (webhooks, worker calls) stream it themselves.
            await self.app(scope, receive, send)
            return

        chunks = []
        while True:
            message = await receive()
            if message["type"] != "http.request":
                return
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        raw = b"".join(chunks)
        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if replayed:
                return await receive()
            replayed = True
            return {"type": "http.request", "body": raw, "more_body": False}

        status_code = 500

        async def capture(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
            await send(message)

        await self.app(scope, replay, capture)

        request = Request(scope)
        # 401s are anonymous noise; a dry run changes nothing.
        if status_code == 401 or request.query_params.get("dry_run") == "true":
            return

        try:
            await _record(request, action, params, raw, status_code)
        except Exception as exc:  # pylint: disable=broad-exception-caught
            # A journal failure must never turn a done change into an error.
            logger.error("Audit journal write failed: %s", exc, exc_info=True)


async def _record(
    request: Request,
    action: str,
    params: dict,
    raw: bytes,
    status_code: int,
) -> None:
    fields = _body_fields(raw)
    noted = dict(getattr(request.state, "audit", {}))

    # What the route noted, then what the acted-on id belongs to, and only
    # then what the client sent: a spoofed ?project= must not move the event.
    id_project = id_app = None
    # A recommendation id starts with its app's id.
    deployment_id = params.get("deployment_id") or (
        params["rec_id"].split(":", 1)[0] if "rec_id" in params else None
    )
    if deployment_id is not None:
        id_project, id_app = await run_in_threadpool(
            _deployment, deployment_id
        )
    elif "exception_id" in params:
        id_project, id_app = await run_in_threadpool(
            _exception, params["exception_id"]
        )
    project = (
        noted.pop("project", None)
        or id_project
        or params.get("project_name")
        or fields.get("project")
        or fields.get("project_id")
        or fields.get("project_name")
        or request.query_params.get("project")
    )
    app = noted.pop("app", None) or id_app or fields.get("app")
    if action == "app.create":
        app = app or fields.get("name")

    target = noted.pop("target", None) or next(
        (
            str(params[k])
            for k in (
                "username",
                "exception_id",
                "fingerprint",
                "rec_id",
                "alert_id",
            )
            if k in params
        ),
        app or project or "",
    )

    via = await run_in_threadpool(_assistant, request)
    if via:
        noted["via"] = via

    event = AuditEvent(
        actor=await run_in_threadpool(_actor, request),
        action=action,
        project=project,
        app=app,
        target=target,
        outcome="success" if status_code < 400 else "failure",
        status_code=status_code,
        source_ip=_client_ip(request),
        details=json.dumps({**fields, **noted}, default=str),
    )
    await run_in_threadpool(_store, event)


def purge_expired() -> int:
    cutoff = datetime.now(timezone.utc) - timedelta(
        days=settings.AUDIT_RETENTION_DAYS
    )
    with SessionLocal() as db:
        result = db.execute(
            delete(AuditEvent).where(AuditEvent.created_at < cutoff)
        )
        collected = db.execute(
            delete(ActivityRecord).where(ActivityRecord.time < cutoff)
        )
        db.commit()
        return (result.rowcount or 0) + (collected.rowcount or 0)


async def audit_retention_loop() -> None:
    while True:
        try:
            removed = await run_in_threadpool(purge_expired)
            if removed:
                logger.info(
                    "Audit journal: %d expired events removed", removed
                )
        except Exception as exc:  # pylint: disable=broad-exception-caught
            logger.error("Audit retention error: %s", exc, exc_info=True)
        try:
            await run_in_threadpool(notifications.purge_expired)
        except Exception as exc:  # pylint: disable=broad-exception-caught
            logger.error(
                "Notification retention error: %s", exc, exc_info=True
            )
        try:
            await run_in_threadpool(issue_reports.purge_expired_now)
        except Exception as exc:  # pylint: disable=broad-exception-caught
            logger.error(
                "Issue report retention error: %s", exc, exc_info=True
            )
        await asyncio.sleep(6 * 3600)
