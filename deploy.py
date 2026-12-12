#!/usr/bin/env python3
"""Build and upload the production bundle through the deployment service.

Configuration is read from environment variables first, then from the JSON file
named by DEPLOY_CONFIG (defaults to ``deploy.config.json``). Secret values must
never be committed to this repository.
"""

import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import Any

import requests


CONFIG_PATH = Path(os.environ.get("DEPLOY_CONFIG", "deploy.config.json"))
DEFAULT_BASE_URL = "https://storage.noahcohn.com"
SETUP_HINT = (
    f"Copy deploy.config.example.json to {CONFIG_PATH.name}, set your deploy token, "
    "or export DEPLOY_TOKEN (and optionally DEPLOY_BASE_URL)."
)


def load_config(path: Path = CONFIG_PATH) -> dict[str, Any]:
    """Load optional local configuration without logging secret values."""
    if not path.exists():
        return {}

    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"Could not read deployment config '{path}': {exc}") from exc

    if not isinstance(config, dict):
        raise RuntimeError(f"Deployment config '{path}' must contain a JSON object")
    return config


def setting(config: dict[str, Any], env_name: str, config_name: str, default: str = "") -> str:
    """Return an environment override, JSON value, or default as a string."""
    value = os.environ.get(env_name, config.get(config_name, default))
    return str(value).strip() if value is not None else ""


def required_setting(
    config: dict[str, Any],
    env_name: str,
    config_name: str,
    *,
    hint: str = "",
) -> str:
    value = setting(config, env_name, config_name)
    if not value:
        message = (
            f"Missing deployment setting: set {env_name} or '{config_name}' in {CONFIG_PATH}"
        )
        if hint:
            message = f"{message}\n{hint}"
        raise RuntimeError(message)
    return value



def fetch_remote_sizes(
    base_url: str,
    project_name: str,
    target_folder: str,
    deploy_token: str,
    target_site: str = "test",
) -> dict[str, int]:
    """Ask the deploy service for {rel_path: bytes} already on the target."""
    url = f"{base_url.rstrip('/')}/api/deploy/{project_name}/sizes"
    headers = {}
    if deploy_token:
        headers["X-Deploy-Token"] = deploy_token
    params = {"target_site": target_site or "test"}
    if target_folder:
        params["target_folder"] = target_folder
    try:
        response = requests.get(url, params=params, headers=headers, timeout=60)
        if response.status_code == 200:
            files = response.json().get("files") or {}
            print(f"Remote size map: {len(files)} file(s)")
            return {str(k).replace("\\", "/"): int(v) for k, v in files.items()}
        print(f"  ! sizes HTTP {response.status_code}; uploading all files")
    except Exception as exc:
        print(f"  ! Could not fetch remote sizes ({exc}); uploading all files")
    return {}


def build_zip(build_path: Path, skip_sizes=None) -> bytes:
    """Zip the contents of build_path into an in-memory archive."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file in sorted(build_path.rglob("*")):
            if file.is_dir():
                continue
            rel = file.relative_to(build_path)
            if any(part in (".git", "node_modules", "__pycache__") for part in rel.parts):
                continue
            rel_s = str(rel).replace("\\", "/")
            local_size = file.stat().st_size
            if (skip_sizes or {}).get(rel_s) == local_size:
                print(f"  = {rel} ({local_size} bytes, unchanged)")
                continue
            zf.write(file, rel_s)
            print(f"  + {rel}")
    return buf.getvalue()


def deploy_bundle(
    build_path: Path,
    base_url: str,
    project_name: str,
    target_folder: str,
    deploy_token: str,
) -> bool:
    """Zip the build and upload it as a single authenticated bundle."""
    url = f"{base_url.rstrip('/')}/api/deploy/{project_name}/bundle"
    headers = {"X-Deploy-Token": deploy_token}

    print("Building zip archive...")
    target_site = os.environ.get("DEPLOY_TARGET", "test").strip() or "test"
    print("Checking remote file sizes...")
    skip_sizes = fetch_remote_sizes(
        base_url, project_name, target_folder, deploy_token, target_site
    )
    zip_bytes = build_zip(build_path, skip_sizes)
    print(f"Archive size: {len(zip_bytes) / 1024:.1f} KB\n")

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as _zf:
        if not _zf.namelist():
            print("All files identical in size on the target; nothing to upload.")
            return True

    print("Uploading bundle...")
    try:
        response = requests.post(
            url,
            files={"bundle": ("build.zip", zip_bytes, "application/zip")},
            data={"target_folder": target_folder},
            headers=headers,
            timeout=300,
        )
    except requests.RequestException as exc:
        print(f"  Upload exception: {exc}")
        return False

    if response.status_code == 200:
        data = response.json()
        print(f"  {data.get('uploaded', 0)} files uploaded")
        if data.get("failed"):
            print("  Failures:")
            for failure in data["failed"]:
                print(f"    {failure['path']}: {failure['error']}")
        return not data.get("failed")

    print(f"  Upload failed with HTTP {response.status_code}: {response.text[:400]}")
    return False


def build_with_proxy(data_proxy_url: str) -> None:
    """Run the production build with the sky-feed proxy baked in (see proxy/)."""
    env = dict(os.environ)
    if data_proxy_url:
        env["VITE_DATA_PROXY_URL"] = data_proxy_url
    print(f"Building (VITE_DATA_PROXY_URL={data_proxy_url or '<none>'}) ...")
    subprocess.run(["npm", "run", "build"], check=True, env=env)


def bundle_mentions(build_path: Path, needle: str) -> bool:
    """True if any built JS asset contains needle (the proxy base URL)."""
    for file in build_path.rglob("*.js"):
        try:
            if needle in file.read_text(encoding="utf-8", errors="ignore"):
                return True
        except OSError:
            continue
    return False


def main() -> None:
    try:
        config = load_config()
        base_url = setting(config, "DEPLOY_BASE_URL", "base_url", DEFAULT_BASE_URL)
        deploy_token = required_setting(config, "DEPLOY_TOKEN", "token", hint=SETUP_HINT)
        project_name = setting(config, "DEPLOY_PROJECT_NAME", "project_name", "weather-clock")
        build_dir = setting(config, "DEPLOY_BUILD_DIR", "build_dir", "dist")
        target_folder = setting(config, "DEPLOY_FOLDER", "target_folder", project_name)
        data_proxy_url = setting(config, "DATA_PROXY_URL", "data_proxy_url")
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(2)

    if "--build" in sys.argv[1:]:
        build_with_proxy(data_proxy_url)

    build_path = Path(build_dir)
    if data_proxy_url and build_path.is_dir() and not bundle_mentions(build_path, data_proxy_url):
        print(
            f"WARNING: data_proxy_url '{data_proxy_url}' is not in {build_dir}/; "
            "rerun with --build so the sky feeds go through the proxy.",
            file=sys.stderr,
        )
    if not build_path.is_dir():
        print(f"ERROR: Build directory '{build_dir}/' does not exist.", file=sys.stderr)
        print("Run the production build before deploying.", file=sys.stderr)
        sys.exit(1)

    print(f"\n=== Deploying '{project_name}' ===\n")
    success = deploy_bundle(build_path, base_url, project_name, target_folder, deploy_token)
    print(f"\n=== {'Deployment complete' if success else 'Deployment finished with errors'} ===")
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
