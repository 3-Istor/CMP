import re
from typing import Any

from pydantic import BaseModel

SECRET_NAME_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")

# Written by the platform (database, SSO): never from the CMP's secret form.
RESERVED_KEYS = frozenset({"username", "password", "client-secret"})


class AppSecret(BaseModel):
    name: str
    set: bool


class SecretPresence(BaseModel):
    secrets: list[AppSecret]
    vault_path: str | None = None


def expected_names(values_files: list[dict[str, Any]]) -> list[str]:
    names: set[str] = set()
    for values in values_files:
        secrets = values.get("secrets")
        if not isinstance(secrets, dict):
            continue
        keys = secrets.get("keys")
        if not isinstance(keys, list):
            continue
        names.update(
            key
            for key in keys
            if isinstance(key, str) and SECRET_NAME_PATTERN.match(key)
        )
    return sorted(names)


def vault_location(
    values_files: list[dict[str, Any]],
    project: str,
    app: str,
    env: str = "prod",
) -> tuple[str, str] | None:
    """(mount, path) of the env's VaultSecret: the chart derives it and ignores
    secrets.vaultPath."""
    if not (project and app):
        return None
    if any(
        isinstance(v.get("secrets"), dict) and v["secrets"].get("enabled")
        for v in values_files
    ):
        return f"project-{project}", f"{app}/{env}/secrets"
    return None


def compute(
    expected: list[str],
    present: list[str],
    location: tuple[str, str] | None = None,
) -> SecretPresence:
    """Declared keys, set or missing, plus every key present in Vault except
    the platform's."""
    present_set = set(present) - RESERVED_KEYS
    return SecretPresence(
        secrets=[
            AppSecret(name=name, set=name in present_set)
            for name in sorted(present_set | set(expected))
        ],
        vault_path=f"{location[0]}/{location[1]}" if location else None,
    )
