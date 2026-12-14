import json
import time
from pathlib import Path
from typing import Any

from app import paths

def _default_canvas_nodes() -> list[dict[str, Any]]:
    """Build the starter canvas from the canonical starter template so the
    default layout never drifts from the starter list served by the API."""
    from app.registry import get
    from app.workspaces import DEFAULT_STARTER_TEMPLATES

    chain = DEFAULT_STARTER_TEMPLATES[0]["chain"]
    nodes: list[dict[str, Any]] = []
    for i, tool_id in enumerate(chain):
        try:
            label = get(tool_id).manifest.name
        except Exception:
            label = tool_id
        nodes.append({
            "id": f"{tool_id}-{i + 1}",
            "type": "toolNode",
            "position": {"x": 60 + i * 360, "y": 140},
            "data": {
                "label": label,
                "toolId": tool_id,
                "params": {},
            },
        })
    return nodes


DEFAULT_CANVAS_NODES: list[dict[str, Any]] = _default_canvas_nodes()

DEFAULT_CANVAS_EDGES: list[dict[str, Any]] = [
    {
        "id": f"edge-{DEFAULT_CANVAS_NODES[i]['id']}-{DEFAULT_CANVAS_NODES[i + 1]['id']}",
        "source": DEFAULT_CANVAS_NODES[i]["id"],
        "target": DEFAULT_CANVAS_NODES[i + 1]["id"],
        "type": "deletableEdge",
        "animated": True,
        "style": {"stroke": "#9D6638", "strokeWidth": 2.5},
    }
    for i in range(len(DEFAULT_CANVAS_NODES) - 1)
]


def _canvas_state_file(workspace_id: str) -> Path:
    root = paths.workspace_root(workspace_id)
    root.mkdir(parents=True, exist_ok=True)
    return root / "canvas_state.json"


def get_workspace_canvas(workspace_id: str) -> dict[str, Any]:
    """Retrieve persisted canvas state for a workspace, or initialize with defaults."""
    state_file = _canvas_state_file(workspace_id)
    if state_file.exists():
        try:
            data = json.loads(state_file.read_text(encoding="utf-8"))
            if isinstance(data, dict) and "nodes" in data:
                return data
        except Exception:
            pass

    # Default starter canvas for fresh workspace
    default_state = {
        "workspace_id": workspace_id,
        "updated_at": time.time(),
        "nodes": DEFAULT_CANVAS_NODES,
        "edges": DEFAULT_CANVAS_EDGES,
        "viewport": {"x": 0, "y": 0, "zoom": 1.0},
    }
    # Save default state so it's initialized on disk
    save_workspace_canvas(workspace_id, default_state)
    return default_state


def save_workspace_canvas(workspace_id: str, state: dict[str, Any]) -> dict[str, Any]:
    """Persist canvas state atomically for a workspace."""
    state_file = _canvas_state_file(workspace_id)
    payload = dict(state)
    payload["workspace_id"] = workspace_id
    payload["updated_at"] = time.time()

    temp_file = state_file.with_suffix(".tmp")
    temp_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    temp_file.replace(state_file)
    return payload


def reset_workspace_canvas(workspace_id: str) -> dict[str, Any]:
    """Reset canvas state to empty or default starter layout."""
    default_state = {
        "workspace_id": workspace_id,
        "updated_at": time.time(),
        "nodes": [],
        "edges": [],
        "viewport": {"x": 0, "y": 0, "zoom": 1.0},
    }
    return save_workspace_canvas(workspace_id, default_state)
