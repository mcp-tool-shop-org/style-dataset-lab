#!/usr/bin/env python3
"""Alpha-cut sprites via ComfyUI's native BiRefNet background removal, for the A1 seam-test.

Replicates the shipped "Remove Background (BiRefNet)" subgraph:
  LoadImage -> LoadBackgroundRemovalModel -> RemoveBackground -> InvertMask -> JoinImageWithAlpha -> SaveImage
Outputs RGBA PNGs (figure on transparency) and copies them to the Godot seam-test sprites dir.

Inputs must already be in ComfyUI/input. Run with ComfyUI's embedded python:
    python _seam_cutout.py seam_front seam_pitch30 seam_pitch40
"""
from __future__ import annotations

import json
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

COMFY = "http://127.0.0.1:8188"
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
COMFY_OUT = Path(r"E:/AI-Models/ComfyUI_windows_portable/ComfyUI/output")
GODOT_SPRITES = Path(r"E:/AI/hesperia/game/seam_test/sprites")
MODEL = "birefnet.safetensors"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"Redirect blocked ({newurl})", headers, fp)


_LOOPBACK_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())


def _open_loopback(req_or_url, timeout: int):
    url = req_or_url.full_url if isinstance(req_or_url, urllib.request.Request) else str(req_or_url)
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or (parsed.hostname or "").lower() not in _LOOPBACK_HOSTS:
        raise ValueError(f"Refusing non-loopback ComfyUI URL: {url}")
    return _LOOPBACK_OPENER.open(req_or_url, timeout=timeout)


def graph(image_filename: str, out_prefix: str) -> dict:
    return {
        "1": {"class_type": "LoadImage", "inputs": {"image": image_filename}},
        "2": {"class_type": "LoadBackgroundRemovalModel", "inputs": {"bg_removal_name": MODEL}},
        "3": {"class_type": "RemoveBackground", "inputs": {"image": ["1", 0], "bg_removal_model": ["2", 0]}},
        "4": {"class_type": "InvertMask", "inputs": {"mask": ["3", 0]}},
        "5": {"class_type": "JoinImageWithAlpha", "inputs": {"image": ["1", 0], "alpha": ["4", 0]}},
        "6": {"class_type": "SaveImage", "inputs": {"filename_prefix": out_prefix, "images": ["5", 0]}},
    }


def post(path: str, payload: dict):
    req = urllib.request.Request(
        f"{COMFY}{path}", json.dumps(payload).encode(), {"Content-Type": "application/json"}
    )
    with _open_loopback(req, timeout=120) as resp:
        return json.loads(resp.read())


def run_one(name: str) -> Path:
    g = graph(f"{name}.png", f"seamcut_{name}")
    pid = post("/prompt", {"prompt": g, "client_id": uuid.uuid4().hex})["prompt_id"]
    for _ in range(600):
        with _open_loopback(f"{COMFY}/history/{pid}", timeout=30) as resp:
            hist = json.loads(resp.read())
        if pid in hist and hist[pid].get("outputs"):
            img = hist[pid]["outputs"]["6"]["images"][0]
            src = COMFY_OUT / img["subfolder"] / img["filename"]
            for _w in range(120):
                if src.exists():
                    GODOT_SPRITES.mkdir(parents=True, exist_ok=True)
                    dst = GODOT_SPRITES / f"{name}.png"
                    shutil.copyfile(src, dst)
                    return dst
                time.sleep(0.5)
        time.sleep(0.5)
    raise RuntimeError(f"cutout timed out for {name}")


def main() -> None:
    names = sys.argv[1:]
    if not names:
        print("usage: _seam_cutout.py <name> [<name> ...]  (names are ComfyUI/input stems, no .png)")
        sys.exit(2)
    for n in names:
        dst = run_one(n)
        print(f"  cut {n} -> {dst}", flush=True)
    print(f"\nSEAMCUT DONE: {len(names)} sprite(s) -> {GODOT_SPRITES}")


if __name__ == "__main__":
    main()
