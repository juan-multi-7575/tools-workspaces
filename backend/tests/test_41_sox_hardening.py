"""Regression tests for the SoX tool.

Each case pins one of the bugs this tool shipped with and fails on the old code:

* ``execute`` defaulted a missing ``effect`` to ``"trim 0 10"``, silently
  truncating a ten-minute mix to ten seconds while the frontend previewed
  "(no effect tokens)".
* standalone runs all shared ``downloads/sox/``, so a second run's output
  clobbered the first run's artifact in place.
* the effect string was split on plain whitespace, so no effect argument could
  carry a space even though the page invites free-form effect text.
* the manifest declared only ``effect`` although the run requires
  ``input_path``, and effect carried no default, so the frontend could not seed
  a truthful command preview from the schema.

The SoX binary is never needed: ``AsyncSubprocessRunner`` is replaced with a
recording double, the same technique as test_24_media_security.py.
"""

from pathlib import Path

import pytest

from app.runners.subprocess_runner import SubprocessResult
from app.tools.base import ToolRunContext
from app.registry import get


class FakeRunner:
    """Records every command line and writes the output file sox would write."""

    commands: list[list[str]] = []

    def __init__(self, command, cwd=None, timeout=None, tool_id=None):
        self.command = command
        self.cwd = cwd

    async def run(self, cancel_event=None, progress_queue=None, **kwargs):
        FakeRunner.commands.append(self.command)
        src = Path(self.command[1])
        out = Path(self.command[2])
        out.parent.mkdir(parents=True, exist_ok=True)
        # The output keeps its input's bytes, so two runs stay distinguishable.
        out.write_bytes(src.read_bytes())
        return SubprocessResult(exit_code=0, stdout="", stderr="", duration_seconds=0.01)


@pytest.fixture
def fake_runner(monkeypatch):
    FakeRunner.commands.clear()
    monkeypatch.setattr("app.tools.mediainfo_tool.AsyncSubprocessRunner", FakeRunner)
    return FakeRunner


@pytest.fixture
def wav(tmp_path):
    path = tmp_path / "voice.wav"
    path.write_bytes(b"first run bytes")
    return path


def standalone(params: dict) -> ToolRunContext:
    return ToolRunContext(kind="standalone", destination="downloads", params=params)


@pytest.mark.anyio
async def test_missing_effect_applies_no_effect_tokens(fake_runner, wav):
    """No effect key must mean no effects, not a hidden ``trim 0 10``."""
    result = await get("sox").execute(standalone({"input_path": str(wav)}))
    assert result.status == "completed", result.error
    assert FakeRunner.commands[-1][3:] == []


@pytest.mark.anyio
async def test_quoted_effect_tokens_keep_their_spaces(fake_runner, wav):
    result = await get("sox").execute(
        standalone({"input_path": str(wav), "effect": 'pad 0 "1 2"'})
    )
    assert result.status == "completed", result.error
    assert FakeRunner.commands[-1][3:] == ["pad", "0", "1 2"]


@pytest.mark.anyio
async def test_unbalanced_quote_fails_loudly(fake_runner, wav):
    result = await get("sox").execute(
        standalone({"input_path": str(wav), "effect": 'pad "0'})
    )
    assert result.status == "failed"
    assert "effect" in (result.error or "")


@pytest.mark.anyio
async def test_standalone_runs_do_not_overwrite_each_other(fake_runner, tmp_path):
    """Two runs with same-stem inputs must keep separate outputs (test_37's rule)."""
    first_input = tmp_path / "one" / "voice.wav"
    first_input.parent.mkdir()
    first_input.write_bytes(b"first run bytes")
    second_input = tmp_path / "two" / "voice.wav"
    second_input.parent.mkdir()
    second_input.write_bytes(b"second run bytes")

    sox = get("sox")
    first = await sox.execute(standalone({"input_path": str(first_input), "effect": ""}))
    second = await sox.execute(standalone({"input_path": str(second_input), "effect": ""}))
    assert first.status == "completed", first.error
    assert second.status == "completed", second.error

    first_path = Path(first.artifacts[0].path)
    second_path = Path(second.artifacts[0].path)
    assert first_path != second_path
    assert first_path.read_bytes() == b"first run bytes"


@pytest.mark.anyio
async def test_relative_input_path_is_resolved_for_the_subprocess(fake_runner, tmp_path, monkeypatch):
    """The runner works with cwd=dest, so a bare relative input must be absolutised."""
    monkeypatch.chdir(tmp_path)
    (tmp_path / "voice.wav").write_bytes(b"first run bytes")

    result = await get("sox").execute(standalone({"input_path": "voice.wav"}))
    assert result.status == "completed", result.error
    used = Path(FakeRunner.commands[-1][1])
    assert used.is_absolute()
    assert used == (tmp_path / "voice.wav").resolve()


def test_manifest_declares_what_execute_requires():
    """The schema must name every parameter execute reads and seed its default."""
    schema = get("sox").manifest.parameters_schema
    assert "input_path" in schema
    assert "effect" in schema
    assert schema["effect"].get("default") == ""
