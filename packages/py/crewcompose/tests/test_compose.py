"""Port of test/compose.test.ts (validation only: running services is in the TypeScript CLI)."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

from crewcompose import DirectoryRegistry, validate_file
from helpers import ROOT, at, write_files

REGISTRY = DirectoryRegistry(os.path.join(ROOT, "registry"), default_registry="crewcompose")
AGENT = "spec: agent/v1\nname: helper\nprompt: Be helpful.\n"
CREW = "spec: crew/v1\nname: pair\npattern: parallel@1\nmembers:\n  a: { agent: file:./helper.yaml }\n  b: { agent: file:./helper.yaml }\nparallel:\n  branches: [{ key: a, run: a }, { key: b, run: b }]\n"


def project(compose: str, files: dict[str, str] | None = None) -> str:
    """A compose project in a fresh directory: crew-compose.yaml plus the given files."""
    directory = write_files(Path(tempfile.mkdtemp(prefix="crewcompose-test-")), {**(files if files is not None else {"helper.yaml": AGENT}), "crew-compose.yaml": f"spec: compose/v1\n{compose}"})
    return os.path.join(directory, "crew-compose.yaml")


def test_accepts_the_single_agent_example() -> None:
    result = validate_file(os.path.join(ROOT, "examples/compose-agent/crew-compose.yaml"), REGISTRY)
    assert result.diagnostics == []


def test_needs_a_harness_on_every_service() -> None:
    assert at(validate_file(project("services:\n  helper: { agent: file:./helper.yaml }\n")), "schema") == ["/services/helper"]
    assert validate_file(project("harness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n")).valid


def test_refuses_literal_env_values_and_unknown_keys() -> None:
    result = validate_file(
        project(
            "services:\n  helper:\n    agent: file:./helper.yaml\n    harness: openai\n    restart: sometimes\n    image: nope\n"
            "    env:\n      TOKEN: sk-live-123\n      URL: ${env:ORDERS_URL}\n      KEY: ${secret:ORDERS_KEY}\n"
        )
    )
    assert at(result, "literal-secret") == ["/services/helper/env/TOKEN"]
    assert at(result, "unknown-key") == ["/services/helper/image"]
    assert "/services/helper/harness" in at(result, "schema")
    assert "/services/helper/restart" in at(result, "schema")


def test_checks_service_files_exist_stay_inside_and_have_the_right_spec() -> None:
    result = validate_file(
        project(
            "harness: echo\nservices:\n  gone: { agent: file:./missing.yaml }\n  outside: { agent: file:../elsewhere.yaml }\n"
            "  wrong: { crew: file:./helper.yaml }\n  module: { agent: file:./helper.yaml, harness: file:./harness.ts }\n"
        )
    )
    assert at(result, "file-not-found") == ["/services/gone/agent", "/services/module/harness"]
    assert at(result, "file-escape") == ["/services/outside/agent"]
    assert at(result, "reference-kind") == ["/services/wrong/crew"]


def test_reports_a_service_files_own_problems_at_the_service() -> None:
    result = validate_file(project("harness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n", {"helper.yaml": "spec: agent/v1\nname: helper\nprompt: hi\npersona: { name: x }\n"}))
    assert [d.code for d in result.diagnostics] == ["unknown-key"]
    assert result.diagnostics[0].pointer == "/services/helper/agent"
    assert result.diagnostics[0].message.startswith("helper.yaml:4:10 /persona: unknown top-level key")


def cli(*args: str, cwd: Path = ROOT) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, "-m", "crewcompose", *args], cwd=cwd, capture_output=True, encoding="utf-8")


def test_locks_every_service_file_a_compose_file_names() -> None:
    file = project("harness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n  pair: { crew: file:./crew.yaml }\n", {"helper.yaml": AGENT, "crew.yaml": CREW})
    flags = ["--registry", "registry", "--default-registry", "crewcompose"]
    assert cli("validate", file, *flags).returncode == 0
    assert cli("lock", file, *flags, "--check").returncode == 1
    locked = cli("lock", file, *flags)
    assert locked.returncode == 0, locked.stderr
    assert os.path.exists(os.path.join(os.path.dirname(file), "helper.lock"))
    assert os.path.exists(os.path.join(os.path.dirname(file), "crew.lock"))
    assert cli("lock", file, *flags, "--check").returncode == 0


def test_points_the_runtime_commands_at_the_typescript_cli() -> None:
    run = cli("up")
    assert run.returncode == 2
    assert "runs in the TypeScript CLI (npx crew-compose up)" in run.stderr
