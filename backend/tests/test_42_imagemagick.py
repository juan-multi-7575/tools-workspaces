from pathlib import Path

import pytest

from app import paths
from app.runners.subprocess_runner import SubprocessResult
from app.tools.base import ToolRunContext
from app.tools.image_tools import ImageMagickTool


@pytest.fixture
def runner_control(monkeypatch):
    calls = []
    control = {"result": None, "exception": None, "write_output": True}

    class FakeRunner:
        def __init__(self, command, cwd, tool_id=None, timeout=None):
            self.command = list(command)
            self.cwd = Path(cwd)
            self.tool_id = tool_id
            self.timeout = timeout

        async def run(self, cancel_event=None, progress_queue=None):
            calls.append(self)
            if control["exception"] is not None:
                raise control["exception"]
            if control["result"] is not None:
                return control["result"]
            if control["write_output"]:
                Path(self.command[-1]).write_bytes(b"converted")
            return SubprocessResult(
                exit_code=0,
                stdout="",
                stderr="",
                duration_seconds=0.01,
            )

    monkeypatch.setattr("app.tools.image_tools.AsyncSubprocessRunner", FakeRunner)
    return calls, control


@pytest.fixture
def source_image():
    paths.UPLOADS.mkdir(parents=True, exist_ok=True)
    source = paths.UPLOADS / "photo.png"
    source.write_bytes(b"source-image")
    return source


def make_context(source: Path, **overrides) -> ToolRunContext:
    params = {"input_path": str(source), "format": "keep", "quality": 85}
    params.update(overrides)
    return ToolRunContext(kind="standalone", destination="", params=params)


@pytest.mark.anyio
async def test_keep_source_and_repeated_runs_never_overwrite(source_image, runner_control):
    calls, _ = runner_control
    tool = ImageMagickTool()

    first = await tool.execute(make_context(source_image))
    second = await tool.execute(make_context(source_image))

    assert first.status == second.status == "completed"
    first_path = Path(first.artifacts[0].path)
    second_path = Path(second.artifacts[0].path)
    assert first_path != second_path
    assert first_path.read_bytes() == second_path.read_bytes() == b"converted"
    assert source_image.read_bytes() == b"source-image"
    assert first_path.parent == paths.DOWNLOADS / "imagemagick"
    assert second_path.parent == paths.DOWNLOADS / "imagemagick"
    assert first_path.suffix == second_path.suffix == ".png"
    assert all(call.timeout == 120 for call in calls)


@pytest.mark.anyio
async def test_crop_is_applied_before_resize(source_image, runner_control):
    calls, _ = runner_control
    result = await ImageMagickTool().execute(
        make_context(
            source_image,
            format="webp",
            crop="320x200+10+20",
            resize="800x600^",
        )
    )

    assert result.status == "completed"
    command = calls[0].command
    assert command[1] == str(source_image)
    assert command[2:5] == ["-crop", "320x200+10+20", "+repage"]
    assert command[5:7] == ["-resize", "800x600^"]
    assert command[-3:-1] == ["-quality", "85"]
    assert result.artifacts[0].name.endswith(".webp")


@pytest.mark.anyio
@pytest.mark.parametrize(
    "overrides",
    [
        {"format": "../../escape"},
        {"format": "/../escaped.png"},
        {"format": "txt"},
        {"quality": 0},
        {"quality": 101},
        {"quality": True},
        {"quality": "not-a-number"},
        {"resize": "1200x0"},
        {"resize": "0x1200"},
        {"resize": "-strip"},
        {"resize": "800x600;rm"},
        {"crop": "0x600+0+0"},
        {"crop": "800x600;rm"},
    ],
)
async def test_invalid_parameters_are_rejected_before_execution(source_image, runner_control, overrides):
    calls, _ = runner_control
    result = await ImageMagickTool().execute(make_context(source_image, **overrides))

    assert result.status == "failed"
    assert result.error
    assert calls == []


@pytest.mark.anyio
async def test_input_outside_artifact_roots_is_rejected(source_image, runner_control, tmp_path):
    calls, _ = runner_control
    outside = tmp_path / "private.png"
    outside.write_bytes(b"private")

    result = await ImageMagickTool().execute(make_context(outside))

    assert result.status == "failed"
    assert "inside uploads, downloads, or workspaces" in result.error
    assert calls == []


@pytest.mark.anyio
async def test_symlink_escape_is_rejected(source_image, runner_control, tmp_path):
    calls, _ = runner_control
    outside = tmp_path / "private.png"
    outside.write_bytes(b"private")
    link = paths.UPLOADS / "link.png"
    link.symlink_to(outside)

    result = await ImageMagickTool().execute(make_context(link))

    assert result.status == "failed"
    assert calls == []


@pytest.mark.anyio
async def test_standalone_output_symlink_escape_is_rejected(source_image, runner_control, tmp_path):
    calls, _ = runner_control
    outside = tmp_path / "outside"
    outside.mkdir()
    destination = paths.DOWNLOADS / "imagemagick"
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.symlink_to(outside, target_is_directory=True)

    result = await ImageMagickTool().execute(make_context(source_image))

    assert result.status == "failed"
    assert "outside downloads storage" in result.error
    assert calls == []
    assert list(outside.iterdir()) == []


@pytest.mark.anyio
async def test_workspace_ids_cannot_traverse_output_directory(source_image, runner_control):
    calls, _ = runner_control
    context = ToolRunContext(
        kind="workspace",
        destination="",
        workspace_id="../escape",
        run_id="run",
        params={"input_path": str(source_image), "format": "png"},
    )

    result = await ImageMagickTool().execute(context)

    assert result.status == "failed"
    assert calls == []


@pytest.mark.anyio
async def test_failed_process_removes_partial_output(source_image, runner_control):
    _, control = runner_control
    control["result"] = SubprocessResult(
        exit_code=1,
        stdout="",
        stderr="encoder failed",
        duration_seconds=0.01,
    )

    result = await ImageMagickTool().execute(make_context(source_image))

    assert result.status == "failed"
    assert result.error == "encoder failed"
    assert list((paths.DOWNLOADS / "imagemagick").glob("*.png")) == []
    assert list((paths.DOWNLOADS / "imagemagick").glob(".*.tmp.*")) == []


@pytest.mark.anyio
async def test_timeout_removes_partial_output(source_image, runner_control):
    _, control = runner_control
    control["result"] = SubprocessResult(
        exit_code=-1,
        stdout="",
        stderr="",
        duration_seconds=120,
        timed_out=True,
    )

    result = await ImageMagickTool().execute(make_context(source_image))

    assert result.status == "failed"
    assert result.error == "ImageMagick timed out"
    assert list((paths.DOWNLOADS / "imagemagick").glob(".*.tmp.*")) == []


@pytest.mark.anyio
async def test_zero_exit_without_output_is_a_failure(source_image, runner_control):
    _, control = runner_control
    control["write_output"] = False

    result = await ImageMagickTool().execute(make_context(source_image))

    assert result.status == "failed"
    assert result.error == "ImageMagick did not create an output file"


def test_execute_endpoint_defaults_to_keep_and_rejects_format_traversal(client, source_image, runner_control):
    def execute(params):
        return client.post(
            "/api/tools/imagemagick/execute",
            json={"kind": "standalone", "destination": "", "params": params},
        )

    first = execute({"input_path": str(source_image)})
    second = execute({"input_path": str(source_image)})
    assert first.status_code == second.status_code == 200
    assert first.json()["status"] == second.json()["status"] == "completed"
    assert Path(first.json()["artifacts"][0]["path"]).suffix == ".png"
    assert first.json()["artifacts"][0]["path"] != second.json()["artifacts"][0]["path"]

    rejected = execute({"input_path": str(source_image), "format": "/../escaped.png"})
    assert rejected.status_code == 200
    assert rejected.json()["status"] == "failed"
    assert not (paths.ROOT / "escaped.png").exists()
