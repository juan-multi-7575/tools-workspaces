import asyncio
import json
import os
import re
import tempfile
import time
import threading
import uuid
from dataclasses import dataclass, field
from collections import deque
from typing import Any
from urllib.parse import urlsplit, urlunsplit

TERMINAL = ("completed", "failed", "cancelled", "interrupted")
# Deliberately exclude authentication, arbitrary arguments, headers and paths.
RETRY_FIELDS = frozenset({"url", "download_mode", "format_preset", "format_id", "audio_format",
    "audio_quality", "merge_output_format", "extract_audio", "keep_video", "writesubtitles",
    "writeautomaticsub", "subtitleslangs", "embed_subs", "writethumbnail", "embed_thumbnail",
    "playlist_items", "no_playlist", "max_downloads", "playlist_start", "playlist_end", "playlist_reverse",
    "write_thumbnail", "embed_metadata", "embed_chapters", "limit_rate", "concurrent_fragments", "retries",
    "socket_timeout", "windows_filenames", "force_overwrites", "format", "restrict_filenames", "output_template",
    "sponsorblock_remove", "sponsorblock_mark", "download_sections"})


def public_url(value: Any) -> str:
    try:
        parts = urlsplit(value if isinstance(value, str) else "")
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return ""
        host = parts.hostname
        if ":" in host:
            host = f"[{host}]"
        if parts.port:
            host += f":{parts.port}"
        return urlunsplit((parts.scheme, host, parts.path, "", ""))
    except ValueError:
        return ""


def durable_params(params: dict[str, Any]) -> dict[str, Any] | None:
    url = params.get("url")
    if not isinstance(url, str) or not public_url(url) or public_url(url) != url:
        return None
    safe = {}
    for key, value in params.items():
        if key == "cookies_from_browser" and value == "none":
            safe[key] = value  # preserve the explicit override of global settings
        elif key in RETRY_FIELDS:
            if not isinstance(value, (str, int, float, bool, type(None))):
                return None
            safe[key] = value
        elif value not in (None, ""):
            return None
    return safe


def safe_error(error: Any, params: dict[str, Any]) -> str | None:
    if not error:
        return None
    text = re.sub(r"https?://[^\s\"'<>]+", "[URL redacted]", str(error), flags=re.IGNORECASE)
    for key in ("url", "cookies_file", "cookies_from_browser", "extractor_args", "raw_args", "user_agent"):
        value = params.get(key)
        if isinstance(value, str) and value:
            text = text.replace(value, "[redacted]")
    return text[:2000]


class ProgressHistory(asyncio.Queue):
    """Bounded replay history; subscribers never consume each other's events."""
    def __init__(self):
        super().__init__()
        self.events = deque(maxlen=50)
        self.sequence = 0
        self.lock = threading.Lock()
        self.latest: dict[str, Any] = {}

    def put_nowait(self, item):
        with self.lock:
            self.sequence += 1
            self.events.append((self.sequence, item))
            if item.get("status") not in TERMINAL:
                self.latest = item

    def snapshot(self):
        with self.lock:
            return list(self.events)


@dataclass
class DownloadTask:
    id: str
    params: dict[str, Any]
    status: str = "queued"
    progress: dict[str, Any] = field(default_factory=dict)
    error: str | None = None
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    progress_queue: asyncio.Queue = field(default_factory=ProgressHistory)
    result: dict[str, Any] | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    completed_at: float | None = None
    retryable: bool = True
    display_title: str | None = None


class DownloadManager:
    def __init__(self, max_concurrent: int = 2):
        self.max_concurrent = max_concurrent
        self.tasks: dict[str, DownloadTask] = {}
        self._workers: set[asyncio.Task] = set()
        self._persistence = False

    def load(self) -> None:
        """Load once at application startup, never start recovered work implicitly."""
        from app import paths
        self.tasks = {}
        path = paths.CONFIG / "downloads.json"
        if path.exists():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if data.get("version") != 1 or not isinstance(data.get("tasks"), list):
                    raise ValueError("unsupported download history format")
                for row in data["tasks"]:
                    status = row["status"]
                    if status in ("queued", "running"):
                        status = "interrupted"
                    if status not in TERMINAL:
                        raise ValueError("invalid download status")
                    task = DownloadTask(id=row["id"], params=row.get("params") or {}, status=status,
                        result=row.get("result"), error=row.get("error"), created_at=row["created_at"],
                        started_at=row.get("started_at"), completed_at=row.get("completed_at"),
                        retryable=bool(row.get("retryable")), display_title=row.get("display_title"))
                    if status == "interrupted":
                        task.error = "Download interrupted by application shutdown or restart."
                        task.completed_at = time.time()
                    task.progress_queue.latest = row.get("progress") or {}
                    self.tasks[task.id] = task
            except (ValueError, KeyError, TypeError, OSError) as exc:
                raise RuntimeError(f"Cannot load download history from {path}: {exc}") from exc
        self._persistence = True
        self._save()

    def _save(self) -> None:
        if not self._persistence:
            return
        from app import paths
        paths.CONFIG.mkdir(parents=True, exist_ok=True)
        rows = []
        for t in self.tasks.values():
            safe_params = durable_params(t.params) if t.retryable else None
            rows.append({"id": t.id, "status": t.status,
                "params": safe_params or {"url": public_url(t.params.get("url")),
                    "format_preset": t.params.get("format_preset"), "download_mode": t.params.get("download_mode")},
                "retryable": safe_params is not None, "display_title": t.display_title if safe_params is not None else None,
                "progress": t.progress_queue.latest, "result": t.result if t.status == "completed" else None,
                # yt-dlp errors can include signed URLs or credentials.
                "error": "Download failed; see the original session for details." if t.status == "failed" else None,
                "created_at": t.created_at, "started_at": t.started_at, "completed_at": t.completed_at})
        fd, name = tempfile.mkstemp(prefix=".downloads-", suffix=".tmp", dir=paths.CONFIG)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"version": 1, "tasks": rows}, f, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(name, paths.CONFIG / "downloads.json")
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def set_max_concurrent(self, value: int) -> None:
        self.max_concurrent = max(1, int(value))

    def enqueue(self, params: dict[str, Any]) -> DownloadTask:
        params = dict(params)
        title = params.pop("_display_title", None)
        title = re.sub(r"https?://\S+", "[URL]", title, flags=re.IGNORECASE).strip()[:160] if isinstance(title, str) else None
        task = DownloadTask(id=uuid.uuid4().hex[:12], params=params, display_title=title or None)
        self.tasks[task.id] = task
        self._save()
        return task

    def retry(self, task_id: str) -> DownloadTask | None:
        task = self.get(task_id)
        if task is None or task.status not in ("failed", "cancelled", "interrupted") or not task.retryable:
            return None
        return self.enqueue({**task.params, "_display_title": task.display_title})

    def get(self, task_id: str) -> DownloadTask | None:
        return self.tasks.get(task_id)

    def list_tasks(self) -> list[dict[str, Any]]:
        return [{"id": t.id, "status": t.status, "progress": t.progress_queue.latest,
            "error": t.error, "params": {"url": public_url(t.params.get("url")),
                "format_preset": t.params.get("format_preset"), "download_mode": t.params.get("download_mode")},
            "result": t.result, "retryable": t.retryable, "display_title": t.display_title,
            "cancelling": t.status == "running" and t.cancel_event.is_set(), "created_at": t.created_at,
            "started_at": t.started_at, "completed_at": t.completed_at} for t in self.tasks.values()]

    def clear_history(self) -> int:
        to_delete = [tid for tid, t in self.tasks.items() if t.status in TERMINAL]
        for tid in to_delete:
            del self.tasks[tid]
        self._save()
        return len(to_delete)

    def remove_task(self, task_id: str) -> bool:
        task = self.tasks.get(task_id)
        if task is None or task.status == "running":
            return False
        if task.status == "queued":
            self.cancel(task_id)
        del self.tasks[task_id]
        self._save()
        return True

    def cancel(self, task_id: str) -> bool:
        task = self.tasks.get(task_id)
        if task is None or task.status in TERMINAL:
            return False
        task.cancel_event.set()
        if task.status == "queued":
            task.status = "cancelled"
            task.completed_at = time.time()
            self._save()
        return True

    def active_count(self) -> int:
        return sum(1 for t in self.tasks.values() if t.status == "running")

    async def start(self) -> None:
        while True:
            if self.active_count() < self.max_concurrent:
                for t in self.tasks.values():
                    if t.status == "queued":
                        t.status = "running"
                        t.started_at = time.time()
                        self._save()
                        worker = asyncio.create_task(self._run(t))
                        self._workers.add(worker)
                        worker.add_done_callback(self._workers.discard)
                        break
            await asyncio.sleep(0.2)

    async def shutdown(self) -> None:
        interrupted = {task.id for task in self.tasks.values() if task.status == "running"}
        for task in self.tasks.values():
            if task.id in interrupted:
                task.cancel_event.set()
        if self._workers:
            await asyncio.gather(*list(self._workers), return_exceptions=True)
        for task in self.tasks.values():
            if task.status in ("queued", "running") or (task.id in interrupted and task.status == "cancelled"):
                task.status = "interrupted"
                task.error = "Download interrupted by application shutdown or restart."
                task.completed_at = time.time()
        self._save()

    async def _run(self, task: DownloadTask) -> None:
        from app.tools.base import ToolRunContext
        from app.tools.downloader import DownloaderTool

        tool = DownloaderTool()
        params = {k: v for k, v in task.params.items() if k != "outdir"}
        ctx = ToolRunContext(kind="standalone", destination=task.params.get("outdir", ""),
            params=params, cancel_event=task.cancel_event, progress_queue=task.progress_queue)
        try:
            result = await tool.execute(ctx)
            task.completed_at = time.time()
            if task.cancel_event.is_set() and result.status != "completed":
                task.status = "cancelled"
            else:
                task.status = result.status
                task.error = safe_error(result.error, task.params)
                task.result = result.model_dump() if result.status == "completed" else None
        except Exception as e:
            task.completed_at = time.time()
            task.status = "failed"
            task.error = safe_error(e, task.params)
        finally:
            self._save()


manager = DownloadManager()


def get_manager() -> DownloadManager:
    return manager
