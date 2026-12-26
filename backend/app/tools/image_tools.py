from __future__ import annotations

from pathlib import Path
import json
import math
import re
import uuid

from app import paths
from app.paths import resolve_input_file, run_dir, tool_downloads_dir
from app.runners.subprocess_runner import AsyncSubprocessRunner, SubprocessResult
from app.tools.base import Artifact, PortKind, Tool, ToolManifest, ToolResult, ToolRunContext

#: exiftool ships as the managed dependency ``conda.exiftool``, which the
#: dependency manager installs root-free. Naming a distro package here sent users
#: to a privileged install the app no longer performs or needs.
EXIFTOOL_MISSING = (
    "exiftool is not installed. It is the managed dependency conda.exiftool and can be "
    "installed from the Dependencies console on this page."
)


_IMAGE_MAGICK_TIMEOUT_SECONDS = 120
_FORMAT_EXTENSIONS = {"png": "png", "jpg": "jpg", "jpeg": "jpg", "webp": "webp"}
# Keeping a source format is safe only for known image suffixes. The mapping
# also normalizes common aliases without allowing a suffix to become a path.
_KEEP_EXTENSIONS = {
    "png": "png",
    "jpg": "jpg",
    "jpeg": "jpg",
    "webp": "webp",
    "gif": "gif",
    "bmp": "bmp",
    "tif": "tiff",
    "tiff": "tiff",
    "avif": "avif",
}
_RESIZE_RE = re.compile(
    r"^(?:(?P<percent>\d+(?:\.\d+)?)%|(?P<width>\d+)x(?P<height>\d+)?|x(?P<height_only>\d+))(?P<operator>[><^!@]?)$"
)
_CROP_RE = re.compile(
    r"^(?P<width>\d+)x(?P<height>\d+)(?:(?P<x>[+-]\d+)(?P<y>[+-]\d+)?)?$"
)


def _failed(message: str) -> ToolResult:
    return ToolResult(artifacts=[], status="failed", error=message)


def _resolve_image_input(value: object) -> tuple[Path | None, str | None]:
    if not isinstance(value, (str, Path)) or not str(value).strip():
        return None, "input_path is required"
    try:
        src = resolve_input_file(value)
    except (OSError, ValueError):
        src = None
    if src is None or not src.is_file():
        return None, f"input file not found: {value}"
    roots = (paths.UPLOADS, paths.DOWNLOADS, paths.WORKSPACES)
    if not any(src.is_relative_to(root.resolve()) for root in roots):
        return None, "input file must be inside uploads, downloads, or workspaces"
    return src, None


def _is_within(path: Path, root: Path) -> bool:
    try:
        return path.resolve().is_relative_to(root.resolve())
    except (OSError, RuntimeError):
        return False


def _image_destination(context: ToolRunContext) -> tuple[Path | None, str | None]:
    if context.kind == "standalone":
        downloads = paths.DOWNLOADS
        candidate = downloads / "imagemagick"
        if not _is_within(candidate, downloads):
            return None, "output directory is outside downloads storage"
        dest_dir = tool_downloads_dir("imagemagick")
        if not _is_within(dest_dir, downloads):
            return None, "output directory is outside downloads storage"
        return dest_dir, None
    if context.kind != "workspace":
        return None, "unsupported execution kind"
    # Import lazily: app.workspaces imports the dependency manager, which can
    # otherwise form a cycle while app.tools is being imported.
    from app.workspaces import validate_id

    try:
        workspace_id = validate_id(context.workspace_id or "", "workspace id")
        run_id = validate_id(context.run_id or "", "run id")
    except ValueError as exc:
        return None, str(exc)
    # Check before run_dir creates anything: a pre-existing symlink in the
    # workspace tree must not redirect artifact creation outside storage.
    candidate = paths.WORKSPACES / workspace_id / "runs" / run_id / "artifacts"
    if not _is_within(candidate, paths.WORKSPACES):
        return None, "output directory is outside workspace storage"
    dest_dir = run_dir(workspace_id, run_id)
    if not _is_within(dest_dir, paths.WORKSPACES):
        return None, "output directory is outside workspace storage"
    return dest_dir, None


def _parse_quality(value: object) -> int:
    if isinstance(value, bool):
        raise ValueError("quality must be a number from 1 to 100")
    if isinstance(value, str):
        if not re.fullmatch(r"\d+", value.strip()):
            raise ValueError("quality must be a number from 1 to 100")
        value = int(value.strip())
    if isinstance(value, int):
        quality = value
    elif isinstance(value, float) and math.isfinite(value) and value.is_integer():
        quality = int(value)
    else:
        raise ValueError("quality must be a number from 1 to 100")
    if not 1 <= quality <= 100:
        raise ValueError("quality must be from 1 to 100")
    return quality


def _parse_resize(value: object) -> str:
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise ValueError("resize must be an ImageMagick geometry such as 800x600 or 50%")
    geometry = value.strip()
    if not geometry:
        return ""
    match = _RESIZE_RE.fullmatch(geometry)
    if not match:
        raise ValueError("resize must be an ImageMagick geometry such as 800x600, 1200x, x1200, or 50%")
    if match.group("percent") is not None and float(match.group("percent")) <= 0:
        raise ValueError("resize percentage must be greater than zero")
    for group in ("width", "height", "height_only"):
        number = match.group(group)
        if number is not None and int(number) <= 0:
            raise ValueError("resize dimensions must be greater than zero")
    return geometry


def _parse_crop(value: object) -> str:
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise ValueError("crop must be a geometry such as 800x600+0+0")
    geometry = value.strip()
    if not geometry:
        return ""
    match = _CROP_RE.fullmatch(geometry)
    if not match or int(match.group("width")) <= 0 or int(match.group("height")) <= 0:
        raise ValueError("crop must be WIDTHxHEIGHT with optional +X+Y offsets, such as 800x600+0+0")
    return geometry


def _output_extension(src: Path, value: object) -> str:
    if value is None:
        value = "keep"
    if not isinstance(value, str):
        raise ValueError("format must be keep, png, jpg, or webp")
    fmt = value.strip().lower() or "keep"
    if fmt == "keep":
        extension = _KEEP_EXTENSIONS.get(src.suffix.lower().lstrip("."))
        if extension is None:
            raise ValueError("Keep source does not support this file suffix; choose png, jpg, or webp")
        return extension
    extension = _FORMAT_EXTENSIONS.get(fmt)
    if extension is None:
        raise ValueError("format must be keep, png, jpg, or webp")
    return extension


def _safe_stem(src: Path) -> str:
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", src.stem).strip("._-")
    return (stem or "image")[:80]


def _remove_partial(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _result_from_process(res: SubprocessResult, temp_path: Path) -> ToolResult | None:
    if res.cancelled:
        _remove_partial(temp_path)
        return ToolResult(artifacts=[], status="cancelled", error="cancelled")
    if res.timed_out:
        _remove_partial(temp_path)
        return _failed("ImageMagick timed out")
    if res.exit_code != 0:
        _remove_partial(temp_path)
        return _failed(res.stderr or f"magick exited with {res.exit_code}")
    if not temp_path.is_file() or temp_path.stat().st_size == 0:
        _remove_partial(temp_path)
        return _failed("ImageMagick did not create an output file")
    return None


class ImageMagickTool(Tool):
    manifest = ToolManifest(
        id="imagemagick",
        name="Image Converter & Resizer (ImageMagick)",
        description="Convert image formats (PNG, JPG, WebP), crop, optimize, and resize images.",
        category="Images",
        tags=["image", "imagemagick", "converter", "resizer"],
        input_kinds=[PortKind.image],
        output_kinds=[PortKind.image],
        parameters_schema={
            "input_path": {
                "type": "string",
                "title": "Input Image File",
                "description": "An uploaded image or an image in artifact storage.",
                "default": "",
            },
            "format": {"type": "string", "title": "Target Format", "enum": ["keep", "png", "jpg", "webp"], "default": "keep"},
            "quality": {"type": "number", "title": "Quality (1-100)", "default": 85},
            "resize": {"type": "string", "title": "Resize Geometry", "placeholder": "e.g. 800x600 or 50%", "default": ""},
            "crop": {"type": "string", "title": "Crop Geometry", "placeholder": "e.g. 800x600+0+0", "default": ""},
        },
    )

    async def execute(self, context: ToolRunContext) -> ToolResult:
        src, error = _resolve_image_input(context.params.get("input_path"))
        if error or src is None:
            return _failed(error or "input_path is required")
        dest_dir, error = _image_destination(context)
        if error or dest_dir is None:
            return _failed(error or "invalid output directory")

        try:
            extension = _output_extension(src, context.params.get("format", "keep"))
            quality = _parse_quality(context.params.get("quality", 85))
            resize = _parse_resize(context.params.get("resize", ""))
            crop = _parse_crop(context.params.get("crop", ""))
        except ValueError as exc:
            return _failed(str(exc))

        token = uuid.uuid4().hex
        out_name = f"{_safe_stem(src)}-{token}.{extension}"
        out_path = dest_dir / out_name
        # ImageMagick infers the encoder from the suffix. Keep the temporary
        # file in the destination directory so publishing it is atomic.
        temp_path = dest_dir / f".{token}.tmp.{extension}"
        cmd = ["magick", str(src)]
        if crop:
            cmd += ["-crop", crop, "+repage"]
        if resize:
            cmd += ["-resize", resize]
        cmd += ["-quality", str(quality), str(temp_path)]
        runner = AsyncSubprocessRunner(
            command=cmd,
            cwd=dest_dir,
            tool_id=self.manifest.id,
            timeout=_IMAGE_MAGICK_TIMEOUT_SECONDS,
        )
        try:
            res = await runner.run(cancel_event=context.cancel_event, progress_queue=context.progress_queue)
        except FileNotFoundError:
            _remove_partial(temp_path)
            return _failed("ImageMagick (magick) not installed")
        except Exception:
            _remove_partial(temp_path)
            raise

        process_error = _result_from_process(res, temp_path)
        if process_error is not None:
            return process_error
        if out_path.exists() or out_path.is_symlink():
            _remove_partial(temp_path)
            return _failed("Could not allocate a unique output file")
        try:
            temp_path.replace(out_path)
        except OSError as exc:
            _remove_partial(temp_path)
            return _failed(f"Could not save output: {exc}")

        return ToolResult(
            artifacts=[Artifact(path=str(out_path), kind=PortKind.image, name=out_name)],
            status="completed",
            output_text=f"Converted image saved to {out_name}",
        )


class ExifScrubberTool(Tool):
    manifest = ToolManifest(
        id="exif_scrubber",
        name="EXIF Metadata Privacy Scrubber (ExifTool)",
        description="Extract and scrub private EXIF, GPS location, and camera metadata from images and media.",
        category="Security",
        tags=["image", "metadata", "privacy", "exiftool", "security"],
        input_kinds=[PortKind.image, PortKind.video, PortKind.any],
        output_kinds=[PortKind.image, PortKind.json],
        parameters_schema={
            "input_path": {
                "type": "string",
                "title": "Input Media / Image File",
                "description": "Path to file to scrub or inspect metadata.",
                "default": "",
            },
            "action": {"type": "string", "title": "Operation", "enum": ["scrub", "inspect"], "default": "scrub"},
        },
    )

    async def execute(self, context: ToolRunContext) -> ToolResult:
        input_path = context.params.get("input_path")
        if not input_path:
            return ToolResult(artifacts=[], status="failed", error="input_path is required")

        src = Path(input_path)
        if not src.exists():
            return ToolResult(artifacts=[], status="failed", error=f"input file not found: {input_path}")

        dest_dir = tool_downloads_dir("exif_scrubber") if context.kind == "standalone" else run_dir(context.workspace_id or "tmp", context.run_id or "tmp")
        dest_dir.mkdir(parents=True, exist_ok=True)

        action = context.params.get("action", "scrub")
        if action == "inspect":
            out_name = f"{src.stem}_exif.json"
            out_path = dest_dir / out_name
            runner = AsyncSubprocessRunner(command=["exiftool", "-j", str(src)], cwd=dest_dir, tool_id=self.manifest.id)
            try:
                res = await runner.run(cancel_event=context.cancel_event, progress_queue=context.progress_queue)
            except FileNotFoundError:
                return ToolResult(artifacts=[], status="failed", error=EXIFTOOL_MISSING)
            if res.cancelled:
                return ToolResult(artifacts=[], status="cancelled", error="cancelled")
            if res.exit_code != 0:
                return ToolResult(artifacts=[], status="failed", error=res.stderr or f"exiftool exited with {res.exit_code}")
            out_path.write_text(res.stdout, encoding="utf-8")
            parsed = {}
            try:
                parsed = json.loads(res.stdout)
                if isinstance(parsed, list) and len(parsed) > 0:
                    parsed = parsed[0]
            except Exception:
                pass
            return ToolResult(
                artifacts=[Artifact(path=str(out_path), kind=PortKind.json, name=out_name)],
                status="completed",
                data=parsed if isinstance(parsed, dict) else {},
                output_text=res.stdout,
            )
        else:
            out_name = f"{src.stem}_clean{src.suffix}"
            out_path = dest_dir / out_name
            out_path.unlink(missing_ok=True)
            runner = AsyncSubprocessRunner(command=["exiftool", "-all=", "-o", str(out_path), str(src)], cwd=dest_dir, tool_id=self.manifest.id)
            try:
                res = await runner.run(cancel_event=context.cancel_event, progress_queue=context.progress_queue)
            except FileNotFoundError:
                return ToolResult(artifacts=[], status="failed", error=EXIFTOOL_MISSING)
            if res.cancelled:
                return ToolResult(artifacts=[], status="cancelled", error="cancelled")
            if res.exit_code != 0 or not out_path.exists():
                return ToolResult(artifacts=[], status="failed", error=res.stderr or f"exiftool exited with {res.exit_code}")
            return ToolResult(
                artifacts=[Artifact(path=str(out_path), kind=PortKind.image, name=out_name)],
                status="completed",
                data={"scrubbed": True, "clean_file": out_name, "size_bytes": out_path.stat().st_size},
            )
