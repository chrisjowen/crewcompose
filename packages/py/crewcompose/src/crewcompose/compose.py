"""compose/v1: the crew-compose.yaml file `crew-compose up` runs (validation only in this port).

Running the services (`crew-compose up`, `down`, `ps`, `logs` and `run`) is in the TypeScript
CLI only; this port validates compose files and locks the files their services name.
"""

from __future__ import annotations

import os
import re
from typing import Any

from .diagnostics import Diagnostic, DiagnosticCode, sort_diagnostics
from .handlers import HandlerCatalog
from .locations import is_object, pointer
from .lock import Lock, parse_lock
from .reference import FileReference, ReferenceParseError, parse_reference
from .resolver import FileResolver, RegistryResolver, ResolveError
from .schemas import compose_validator, validate_issues
from .validate import ValidationResult, read_text, validate_file
from .yaml_load import parse_yaml

#: The default port of the local chat page and API.
DEFAULT_COMPOSE_PORT = 7400
#: The harnesses a compose file can name without a `file:` module.
BUILTIN_HARNESSES = ("echo", "claude-agent-sdk", "pi", "deepagents")

_PLACEHOLDER = re.compile(r"^\$\{(secret|env):([A-Za-z_][A-Za-z0-9_]*)\}$")


def _lock_beside(path: str) -> Lock | None:
    stem, _ = os.path.splitext(path)
    lock_path = f"{stem}.lock"
    return parse_lock(read_text(lock_path)) if os.path.exists(lock_path) else None


def _file_of(base_dir: str, ref: str) -> str:
    return os.path.normpath(os.path.join(base_dir, ref[len("file:") :]))


def _check_file(base_dir: str, ref: str, ptr: str, diagnostics: list[Diagnostic]) -> bool:
    """Check a `file:` reference exists and stays inside the compose file's directory."""
    try:
        parsed = parse_reference(ref)
    except ReferenceParseError as error:
        diagnostics.append(Diagnostic(error.code, ptr, error.message))
        return False
    if not isinstance(parsed, FileReference):
        return False
    try:
        FileResolver(base_dir).resolve(parsed)
        return True
    except ResolveError as error:
        code: DiagnosticCode = "file-escape" if error.code == "file-escape" else "file-not-found"
        diagnostics.append(Diagnostic(code, ptr, error.message))
        return False


def _check_service_file(
    base_dir: str,
    kind: str,
    ref: str,
    ptr: str,
    registry: RegistryResolver | None,
    handlers: HandlerCatalog | None,
    ignore_service_locks: bool,
    diagnostics: list[Diagnostic],
) -> None:
    """Validate one service's agent or crew file, its diagnostics reported at the service's reference."""
    path = _file_of(base_dir, ref)
    parsed = parse_yaml(read_text(path))
    spec = parsed.value.get("spec") if is_object(parsed.value) else None
    allowed = ["agent/v1"] if kind == "agent" else ["crew/v1", "crew/v2"]
    if not parsed.diagnostics and spec not in allowed:
        what = "not a spec file" if spec is None else f"a {spec} file"
        diagnostics.append(Diagnostic("reference-kind", ptr, f"{ref} is {what}; {kind} needs {' or '.join(allowed)}"))
        return
    lock = None if ignore_service_locks else _lock_beside(path)
    result = validate_file(path, registry, handlers, lock=lock)
    shown = os.path.relpath(path, base_dir)
    for d in result.diagnostics:
        at = f"{shown}:{d.line}:{d.column if d.column is not None else 1}" if d.line is not None else shown
        diagnostics.append(Diagnostic(d.code, ptr, f"{at} {d.pointer or '/'}: {d.message}"))


def validate_compose(
    doc: Any,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    ignore_service_locks: bool = False,
) -> ValidationResult:
    """Validate a parsed compose/v1 document: its shape, that every service has a harness, that `env`
    holds placeholders and never a value, and that every service's file exists, stays inside the
    project, has the right spec and is itself valid (with its lock, when it has one).
    """
    diagnostics: list[Diagnostic] = []
    for issue in validate_issues(compose_validator, doc):
        if issue.keyword in ("oneOf", "anyOf"):
            continue
        diagnostics.append(Diagnostic("unknown-key" if issue.keyword == "additionalProperties" else "schema", issue.pointer, issue.message))
    if is_object(doc) and is_object(doc.get("services")):
        directory = os.path.abspath(base_dir if base_dir is not None else ".")
        harness = doc.get("harness")
        if isinstance(harness, str) and harness.startswith("file:"):
            _check_file(directory, harness, "/harness", diagnostics)
        for name, service in doc["services"].items():
            if not is_object(service):
                continue

            def at(*keys: str, _name: str = name) -> str:
                return pointer(["services", _name, *keys])

            if "harness" not in service and harness is None:
                diagnostics.append(Diagnostic("schema", at(), f'service "{name}" needs a harness (set harness: on it, or a default at the top level)'))
            own = service.get("harness")
            if isinstance(own, str) and own.startswith("file:"):
                _check_file(directory, own, at("harness"), diagnostics)
            env = service.get("env")
            if is_object(env):
                for variable, value in env.items():
                    if isinstance(value, str) and not _PLACEHOLDER.match(value):
                        message = f"env values are ${{secret:NAME}} or ${{env:NAME}} placeholders, never literal values; set {variable} in the environment (or a vault) instead"
                        diagnostics.append(Diagnostic("literal-secret", at("env", variable), message))
            for kind in ("agent", "crew"):
                ref = service.get(kind)
                if not isinstance(ref, str) or not ref.startswith("file:"):
                    continue
                if _check_file(directory, ref, at(kind), diagnostics):
                    _check_service_file(directory, kind, ref, at(kind), registry, handlers, ignore_service_locks, diagnostics)
    ordered = sort_diagnostics(diagnostics)
    return ValidationResult(valid=not ordered, diagnostics=ordered, extensions=[], handlers_checked=handlers is not None)


def compose_service_files(doc: Any, base_dir: str | os.PathLike[str]) -> list[str]:
    """The agent and crew files a compose file's services run, absolute and without repeats, for `lock`."""
    if not is_object(doc) or not is_object(doc.get("services")):
        return []
    out: list[str] = []
    for service in doc["services"].values():
        if not is_object(service):
            continue
        for ref in (service.get("agent"), service.get("crew")):
            if isinstance(ref, str) and ref.startswith("file:"):
                path = _file_of(os.path.abspath(base_dir), ref)
                if path not in out:
                    out.append(path)
    return out
