"""
Which secrets an app expects and whether each one is set in Vault.

Only key names leave the Vault client, never values. Members and up read, like
the other app reads; admins set a value, write-only.
"""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.roles import ProjectRole
from app.models.deployment import Deployment
from app.routers.deployments import (
    _app_type_of,
    _extract_repo_full_name,
    _get_github_token_for_deployment,
    _get_kubernetes_deployment_or_404,
    _load_values_file,
    _values_files,
)
from app.services import app_repo, audit, secret_presence, vault_client
from app.services.environments import layout, runs
from app.services.imports import generate
from app.services.keycloak_service import get_current_user

router = APIRouter(prefix="/deployments", tags=["Secrets"])

CurrentUser = Annotated[dict, Depends(get_current_user)]


async def _repo_values(
    deployment: Deployment, env: layout.Environment
) -> list[dict[str, Any]]:
    gh_token = await _get_github_token_for_deployment(deployment)
    repo = _extract_repo_full_name(deployment)
    base_files = _values_files(deployment)
    if env == "prod":
        files = list(dict.fromkeys(reversed(base_files)))
        return [(await _load_values_file(gh_token, repo, f))[0] for f in files]
    # Staging: each component's overlay on its base file. Helm replaces
    # lists, so overlay secrets.keys win over the base ones.
    values_files: list[dict[str, Any]] = []
    for index, component in enumerate(
        layout.components(_app_type_of(deployment))
    ):
        base, _ = await _load_values_file(gh_token, repo, base_files[index])
        try:
            overlay, _ = await _load_values_file(
                gh_token, repo, layout.env_values_file(env, component)
            )
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            overlay = {}
        secrets = {
            **(base.get("secrets") or {}),
            **(overlay.get("secrets") or {}),
        }
        values_files.append({**base, "secrets": secrets})
    return values_files


def _import_values(
    db: Session, deployment: Deployment
) -> list[dict[str, Any]]:
    """
    The secrets block the import generated for the app, from its spec: the
    same whether or not its repository is managed, and no GitHub call.
    """
    found = app_repo.import_source_of(db, deployment.id)
    if found is None:
        return []
    source, service = found
    spec = generate.AppSpec.from_dict(service.spec or {})
    if not generate.needs_secret(spec):
        return []
    return [
        {
            "secrets": {
                "enabled": True,
                "vaultPath": f"project-{source.project_name}/"
                f"{generate.secret_path(service.app_name)}",
                "keys": sorted({e["env"] for e in spec.secret_env}),
            }
        }
    ]


async def _expected_and_location(
    db: Session, deployment: Deployment, env: layout.Environment
) -> tuple[list[str], tuple[str, str] | None]:
    if env == "staging" and not runs.staging_ready(db, deployment.id):
        raise HTTPException(status_code=404, detail="This app has no staging.")
    if app_repo.is_imported(deployment.template_id):
        values_files = _import_values(db, deployment)
    else:
        values_files = await _repo_values(deployment, env)
    location = secret_presence.vault_location(
        values_files, deployment.project_id or "", deployment.name, env
    )
    return secret_presence.expected_names(values_files), location


@router.get(
    "/{deployment_id}/secrets/presence",
    response_model=secret_presence.SecretPresence,
)
async def get_secret_presence(
    deployment_id: int,
    token: CurrentUser,
    env: Annotated[layout.Environment, Query()] = "prod",
    db: Session = Depends(get_db),
) -> secret_presence.SecretPresence:
    deployment = _get_kubernetes_deployment_or_404(
        deployment_id, db, token, ProjectRole.MEMBER, allow_import=True
    )
    expected, location = await _expected_and_location(db, deployment, env)
    if location is None:
        return secret_presence.compute(expected, [])

    try:
        present = await vault_client.read_key_names(*location)
    except vault_client.VaultError as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Secrets cannot be checked right now: {exc}",
        ) from None
    return secret_presence.compute(expected, present, location)


class SecretValue(BaseModel):
    value: str = Field(min_length=1)


@router.put("/{deployment_id}/secrets/{name}", status_code=204)
async def set_secret_value(
    deployment_id: int,
    name: str,
    body: SecretValue,
    request: Request,
    token: CurrentUser,
    env: Annotated[layout.Environment, Query()] = "prod",
    db: Session = Depends(get_db),
) -> Response:
    deployment = _get_kubernetes_deployment_or_404(
        deployment_id, db, token, ProjectRole.ADMIN, allow_import=True
    )
    _, location = await _expected_and_location(db, deployment, env)
    if name in secret_presence.RESERVED_KEYS:
        raise HTTPException(
            status_code=422, detail=f"{name} is managed by the platform."
        )
    if not secret_presence.SECRET_NAME_PATTERN.match(name):
        raise HTTPException(
            status_code=422,
            detail="A secret name is letters, digits and _, not starting with a digit.",
        )
    if location is None:
        raise HTTPException(
            status_code=422, detail="This app has no Vault secrets."
        )
    audit.note(request, name=name, environment=env)
    try:
        await vault_client.patch_kv(*location, {name: body.value})
    except vault_client.VaultError as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Secrets cannot be saved right now: {exc}",
        ) from None
    return Response(status_code=204)
