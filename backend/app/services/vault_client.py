"""Minimal Vault KV v2 client, with the CMP's own token."""

import asyncio
import json
from typing import Any

import httpx

from app.core.config import settings
from app.services import vault_auth

REQUEST_TIMEOUT = 10.0


class VaultError(Exception):
    pass


def _url(mount: str, path: str) -> str:
    if not vault_auth.is_configured():
        raise VaultError("Vault is not configured on the CMP.")
    return f"{settings.VAULT_URL}/v1/{mount}/data/{path}"


async def _headers() -> dict[str, str]:
    try:
        token = await asyncio.to_thread(vault_auth.token)
    except vault_auth.VaultAuthError as exc:
        raise VaultError(str(exc)) from exc
    return {"X-Vault-Token": token}


async def read_kv(mount: str, path: str) -> dict[str, Any]:
    """The secret's data, or an empty dict when it does not exist yet."""
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.get(
                _url(mount, path),
                headers=await _headers(),
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code == 404:
        return {}
    if response.status_code != 200:
        raise VaultError(f"Vault read failed ({response.status_code})")
    return ((response.json().get("data") or {}).get("data")) or {}


async def write_kv(mount: str, path: str, data: dict[str, Any]) -> None:
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.post(
                _url(mount, path),
                headers=await _headers(),
                json={"data": data},
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 204):
        raise VaultError(f"Vault write failed ({response.status_code})")


async def patch_kv(mount: str, path: str, data: dict[str, str]) -> None:
    """
    Set some keys of a secret and leave the others alone (KV v2 PATCH).

    A secret that does not exist yet is created (cas=0: only if still absent).
    Errors carry the status only, never the request or response body.
    """
    url = _url(mount, path)
    headers = await _headers()
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.patch(
                url,
                headers={
                    **headers,
                    "Content-Type": "application/merge-patch+json",
                },
                content=json.dumps({"data": data}),
            )
            if response.status_code == 404:
                response = await client.post(
                    url,
                    headers=headers,
                    json={"options": {"cas": 0}, "data": data},
                )
    except httpx.HTTPError:
        raise VaultError("Vault unreachable") from None
    if response.status_code not in (200, 204):
        raise VaultError(f"Vault write failed ({response.status_code})")


async def delete_kv(mount: str, path: str) -> None:
    """Every version and the metadata of a secret; absent is fine."""
    if not vault_auth.is_configured():
        raise VaultError("Vault is not configured on the CMP.")
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.delete(
                f"{settings.VAULT_URL}/v1/{mount}/metadata/{path}",
                headers=await _headers(),
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 204, 404):
        raise VaultError(f"Vault delete failed ({response.status_code})")


async def read_key_names(mount: str, path: str) -> list[str]:
    """
    The names of the keys of a secret, never its values.

    KV v2 has no endpoint listing a secret's keys without its data, so the
    response is read here and reduced to ``sorted(data.keys())`` before
    anything leaves this function. Nothing from the response body is logged,
    cached or put in an exception message.
    """
    names: list[str] | None = None
    failure: str | None = None
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.get(
                _url(mount, path),
                headers=await _headers(),
            )
        if response.status_code == 404:
            names = []
        elif response.status_code != 200:
            failure = f"Vault read failed ({response.status_code})"
        else:
            data = (response.json().get("data") or {}).get("data") or {}
            names = sorted(str(key) for key in data.keys())
    except httpx.HTTPError:
        failure = "Vault unreachable"
    except (ValueError, AttributeError, TypeError):
        failure = "Vault answered with an unexpected response"
    if names is None:
        raise VaultError(failure or "Vault read failed")
    return names


async def list_paths(mount: str, prefix: str = "") -> list[str]:
    """Every secret path under *prefix* of a KV v2 mount, recursively."""
    if not vault_auth.is_configured():
        raise VaultError("Vault is not configured on the CMP.")
    headers = await _headers()
    paths: list[str] = []
    pending = [prefix]
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
        while pending:
            folder = pending.pop()
            try:
                response = await client.request(
                    "LIST",
                    f"{settings.VAULT_URL}/v1/{mount}/metadata/{folder}",
                    headers=headers,
                )
            except httpx.HTTPError as exc:
                raise VaultError(f"Vault unreachable: {exc}") from exc
            if response.status_code == 404:
                continue
            if response.status_code != 200:
                raise VaultError(f"Vault list failed ({response.status_code})")
            for key in (response.json().get("data") or {}).get("keys") or []:
                if key.endswith("/"):
                    pending.append(f"{folder}{key}")
                else:
                    paths.append(f"{folder}{key}")
    return sorted(paths)


def _role_url(mount: str, name: str) -> str:
    if not vault_auth.is_configured():
        raise VaultError("Vault is not configured on the CMP.")
    return f"{settings.VAULT_URL}/v1/auth/{mount}/role/{name}"


async def write_app_role(mount: str, name: str, policy: str) -> None:
    """
    A kubernetes auth role the Vault Secrets Operator logs in with for one
    app, as app-templates' k3s-gitops-app creates for a template app. The
    cmp-backend policy only lets these bindings and project-* policies through.
    """
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.post(
                _role_url(mount, name),
                headers=await _headers(),
                json={
                    "bound_service_account_names": ["vault-secrets-operator"],
                    "bound_service_account_namespaces": [
                        "vault-secrets-operator"
                    ],
                    "token_policies": [policy],
                    "token_ttl": 86400,
                },
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 204):
        raise VaultError(f"Vault role write failed ({response.status_code})")


async def app_role_exists(mount: str, name: str) -> bool:
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.get(
                _role_url(mount, name), headers=await _headers()
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 404):
        raise VaultError(f"Vault role read failed ({response.status_code})")
    return response.status_code == 200


def _policy_url(name: str) -> str:
    if not vault_auth.is_configured():
        raise VaultError("Vault is not configured on the CMP.")
    return f"{settings.VAULT_URL}/v1/sys/policies/acl/{name}"


async def write_policy(name: str, policy: str) -> None:
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.put(
                _policy_url(name),
                headers=await _headers(),
                json={"policy": policy},
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 204):
        raise VaultError(f"Vault policy write failed ({response.status_code})")


async def delete_policy(name: str) -> None:
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.delete(
                _policy_url(name), headers=await _headers()
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 204, 404):
        raise VaultError(
            f"Vault policy delete failed ({response.status_code})"
        )


async def delete_app_role(mount: str, name: str) -> None:
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.delete(
                _role_url(mount, name), headers=await _headers()
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code not in (200, 204, 404):
        raise VaultError(f"Vault role delete failed ({response.status_code})")


async def list_names(path: str) -> list[str]:
    """The keys a Vault LIST on *path* returns (auth roles, ACL policies),
    empty when there is nothing under it."""
    if not vault_auth.is_configured():
        raise VaultError("Vault is not configured on the CMP.")
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            response = await client.request(
                "LIST",
                f"{settings.VAULT_URL}/v1/{path}",
                headers=await _headers(),
            )
    except httpx.HTTPError as exc:
        raise VaultError(f"Vault unreachable: {exc}") from exc
    if response.status_code == 404:
        return []
    if response.status_code != 200:
        raise VaultError(
            f"Vault list of {path} failed ({response.status_code})"
        )
    return list((response.json().get("data") or {}).get("keys") or [])
