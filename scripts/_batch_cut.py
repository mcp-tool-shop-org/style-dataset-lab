#!/usr/bin/env python3
"""Batch alpha-cut cast turnaround views via ComfyUI's native BiRefNet (RGBA out).
For each character, cuts its 8 restylized views -> out/<char>/<view>.png on transparency.
Free Qwen (POST /free) before running so BiRefNet doesn't co-reside with the 28 GB transformer.

    python _batch_cut.py --restylized <dir-of-per-char> --out <dir> --chars rustgrave,hearthframe,dustwhisper
"""
from __future__ import annotations
import argparse, json, shutil, time, urllib.parse, urllib.request, uuid
from pathlib import Path

COMFY = "http://127.0.0.1:8188"
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
COMFY_OUT = Path(r"E:/AI-Models/ComfyUI_windows_portable/ComfyUI/output")
COMFY_IN = Path(r"E:/AI-Models/ComfyUI_windows_portable/ComfyUI/input")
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


def cut_one(src: Path, staged_name: str, dst: Path):
    shutil.copyfile(src, COMFY_IN / f"{staged_name}.png")
    g = graph(f"{staged_name}.png", f"cut_{staged_name}")
    pid = post("/prompt", {"prompt": g, "client_id": uuid.uuid4().hex})["prompt_id"]
    for _ in range(600):
        with _open_loopback(f"{COMFY}/history/{pid}", timeout=30) as resp:
            hist = json.loads(resp.read())
        if pid in hist and hist[pid].get("outputs"):
            img = hist[pid]["outputs"]["6"]["images"][0]
            srcp = COMFY_OUT / img["subfolder"] / img["filename"]
            for _w in range(120):
                if srcp.exists():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(srcp, dst)
                    return
                time.sleep(0.5)
        time.sleep(0.5)
    raise RuntimeError(f"cut timed out: {src}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--restylized", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--chars", required=True)
    args = ap.parse_args()
    rdir = Path(args.restylized); odir = Path(args.out)
    n = 0
    for c in args.chars.split(","):
        c = c.strip()
        for v in sorted((rdir / c).glob("*.png")):
            cut_one(v, f"{c}_{v.stem}", odir / c / f"{v.stem}.png")
            n += 1
            print(f"  cut {c}/{v.stem}", flush=True)
    print(f"BATCH CUT DONE: {n} sprites -> {odir}", flush=True)


if __name__ == "__main__":
    main()
