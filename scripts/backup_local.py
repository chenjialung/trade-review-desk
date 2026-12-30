#!/usr/bin/env python3
"""Create a timestamped local backup of Trade Review Desk, including private data.

Nothing is uploaded. The backup contains `userdata/` (API keys, databases,
charts and personal settings), so keep the destination private.

Usage:
    python scripts/backup_local.py
    python scripts/backup_local.py --dest "D:\\my-private-backups"
    python scripts/backup_local.py --dest "D:\\my-private-backups" --keep 7

Tip: close 复盘台 first for a cold snapshot. The SQLite database is copied with
SQLite's online backup API, so a live backup is also supported.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import zipfile
from datetime import datetime
from pathlib import Path

SQLITE_MAGIC = b"SQLite format 3\x00"
SQLITE_SUFFIXES = (".db", ".sqlite", ".sqlite3")
SQLITE_SIDECARS = ("-wal", "-shm", "-journal")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def is_within(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def backup_sqlite(src: Path, dst: Path) -> None:
    """Use SQLite's backup API so committed WAL pages are included."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    src_con = sqlite3.connect(str(src), timeout=15)
    try:
        dst_con = sqlite3.connect(str(dst), timeout=15)
        try:
            src_con.backup(dst_con)
            result = dst_con.execute("PRAGMA integrity_check").fetchone()
            if not result or str(result[0]).lower() != "ok":
                raise sqlite3.DatabaseError(f"integrity_check failed: {result!r}")
        finally:
            dst_con.close()
    finally:
        src_con.close()
    try:
        stat = src.stat()
        os.utime(dst, (stat.st_atime, stat.st_mtime))
    except OSError:
        pass


def copy_regular(src: Path, dst: Path, retries: int = 3) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    last_error: Exception | None = None
    for attempt in range(retries):
        try:
            shutil.copy2(src, dst)
            return
        except (PermissionError, OSError) as exc:
            last_error = exc
            time.sleep(0.2 * (attempt + 1))
    raise last_error if last_error else OSError(f"cannot copy {src}")


def looks_like_sqlite(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            return handle.read(len(SQLITE_MAGIC)) == SQLITE_MAGIC
    except OSError:
        return path.suffix.lower() in SQLITE_SUFFIXES


def build_backup(root: Path, dest: Path, stamp: str) -> dict:
    root = root.resolve()
    dest = dest.resolve()
    version_dir = dest / stamp
    snapshot = version_dir / "复盘台"
    archive = dest / f"复盘台-完整本地备份-{stamp}.zip"
    if version_dir.exists() or archive.exists():
        raise FileExistsError(f"backup target already exists: {version_dir}")
    version_dir.mkdir(parents=True)
    snapshot.mkdir(parents=True)

    copied = 0
    total_bytes = 0
    sqlite_backups: list[dict] = []
    failed: list[dict] = []
    skipped: list[str] = []
    handled_dbs: set[Path] = set()
    handled_sidecars: set[Path] = set()

    for current, dirs, files in os.walk(root, topdown=True, followlinks=False):
        current_path = Path(current)
        kept_dirs = []
        for name in dirs:
            candidate = (current_path / name).resolve()
            if candidate == dest or is_within(candidate, dest):
                skipped.append(str(candidate.relative_to(root)))
                continue
            kept_dirs.append(name)
        dirs[:] = kept_dirs

        rel_dir = current_path.relative_to(root)
        out_dir = snapshot / rel_dir
        out_dir.mkdir(parents=True, exist_ok=True)
        for name in files:
            src = current_path / name
            rel = src.relative_to(root)
            lower = name.lower()
            if src in handled_sidecars:
                continue
            # If a SQLite database is handled via the backup API, don't copy stale sidecars.
            base = src
            for suffix in SQLITE_SIDECARS:
                if lower.endswith(suffix):
                    base = src.with_name(name[: -len(suffix)])
                    break
            if base != src and base in handled_dbs:
                continue
            dst = out_dir / name
            try:
                in_webview = (
                    len(rel.parts) >= 2
                    and rel.parts[0].lower() == "userdata"
                    and rel.parts[1].lower() == "webview"
                )
                if name.lower().endswith(SQLITE_SIDECARS) and not in_webview:
                    raise OSError("SQLite sidecar without a copied database")
                # WebView2 keeps its Chromium SQLite files open while 复盘台 is running;
                # SQLite's backup API would keep retrying forever on those locks, so copy
                # them with bounded retries and let the manifest report any locked file.
                if (
                    not in_webview
                    and (name.lower().endswith(SQLITE_SUFFIXES) or rel.parts[0].lower() == "userdata")
                    and looks_like_sqlite(src)
                ):
                    backup_sqlite(src, dst)
                    handled_dbs.add(src)
                    for suffix in SQLITE_SIDECARS:
                        handled_sidecars.add(src.with_name(name + suffix))
                    sqlite_backups.append({"path": rel.as_posix(), "integrity": "ok"})
                else:
                    copy_regular(src, dst)
                copied += 1
                total_bytes += dst.stat().st_size
            except Exception as exc:  # keep going; report failures in the manifest
                failed.append({"path": rel.as_posix(), "error": f"{type(exc).__name__}: {exc}"})

    manifest = {
        "format": 1,
        "created_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source_root": str(root),
        "snapshot_dir": str(snapshot),
        "archive": str(archive),
        "files_copied": copied,
        "source_bytes": total_bytes,
        "sqlite_backups": sqlite_backups,
        "skipped_directories": skipped,
        "failed_files": failed,
    }
    (version_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"version_dir": version_dir, "snapshot": snapshot, "archive": archive, "manifest": manifest}


def zip_snapshot(snapshot: Path, archive: Path, root_name: str, compresslevel: int) -> None:
    tmp = archive.with_suffix(archive.suffix + ".partial")
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=compresslevel) as zf:
        for current, _dirs, files in os.walk(snapshot):
            current_path = Path(current)
            for name in sorted(files):
                src = current_path / name
                arcname = (Path(root_name) / src.relative_to(snapshot)).as_posix()
                zf.write(src, arcname)
    os.replace(tmp, archive)


def write_checksums_and_notes(version_dir: Path, archive: Path, manifest: dict) -> str:
    digest = sha256_file(archive)
    archive_size = archive.stat().st_size
    (version_dir / "SHA256SUMS.txt").write_text(f"{digest}  {archive.name}\n", encoding="utf-8")
    notes = f"""复盘台本地备份 · {version_dir.name}
========================================
生成时间：{manifest['created_at']}
项目根目录：{manifest['source_root']}
快照文件数：{manifest['files_copied']}（复制失败 {len(manifest['failed_files'])}）
快照大小：{manifest['source_bytes'] / 1024 / 1024:.2f} MiB
压缩包：{archive.name}（{archive_size / 1024 / 1024:.2f} MiB）
压缩包 SHA-256：{digest}

【重要】本备份包含 userdata/，其中有交易数据库、只读 API 密钥、
画线/自选/提醒等私人配置。请仅保存在可信的本机磁盘，不要上传到 GitHub、
公开网盘或聊天工具。

恢复方法
--------
1. 先退出复盘台，再把当前项目目录改名留作保险。
2. 解压“{archive.name}”，把里面的“复盘台”文件夹重命名/移动为原项目目录
   （默认是原路径），或只把备份里的 userdata/ 复制回项目根目录。
3. 双击“复盘台.exe”即可恢复程序与数据；源码方式运行见项目 README。

校验
----
PowerShell:  Get-FileHash -Algorithm SHA256 -LiteralPath "{archive.name}"
Python:      python -c "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())" "{archive.name}"
应与 SHA256SUMS.txt 中的值一致。

备注
----
* 数据库使用 SQLite Online Backup API 复制，并已执行 PRAGMA integrity_check。
* 未压缩快照保留在同一版本目录的“复盘台”文件夹；manifest.json 记录明细。
* 备份过程只读写本机磁盘，不访问网络、不修改原项目数据。
"""
    (version_dir / "恢复说明.txt").write_text(notes, encoding="utf-8-sig")
    return digest


def prune_old_backups(dest: Path, keep: int, current: str) -> list[str]:
    """Keep only the newest `keep` timestamped backup sets in `dest`."""
    if keep <= 0:
        return []
    stamps = sorted(
        (p.name for p in dest.iterdir() if p.is_dir() and re.fullmatch(r"\d{8}-\d{6}", p.name)),
        reverse=True,
    )
    removed: list[str] = []
    for stamp in stamps[keep:]:
        if stamp == current:
            continue
        version_dir = dest / stamp
        archive = dest / f"复盘台-完整本地备份-{stamp}.zip"
        try:
            shutil.rmtree(version_dir)
            removed.append(version_dir.name)
        except OSError as exc:
            print(f"WARNING: could not remove old backup {version_dir.name}: {exc}", file=sys.stderr)
        try:
            archive.unlink()
            removed.append(archive.name)
        except FileNotFoundError:
            pass
        except OSError as exc:
            print(f"WARNING: could not remove old backup {archive.name}: {exc}", file=sys.stderr)
    return removed


def main() -> int:
    parser = argparse.ArgumentParser(description="Create a private local backup of Trade Review Desk")
    parser.add_argument("--dest", type=Path, default=None, help="backup root directory (default: sibling 'backups' folder)")
    parser.add_argument("--project", type=Path, default=Path(__file__).resolve().parents[1], help="project root")
    parser.add_argument("--keep", type=int, default=0, metavar="N", help="keep only the newest N timestamped backups (0 = keep all)")
    parser.add_argument("--compress-level", type=int, default=6, choices=range(0, 10), metavar="0..9")
    args = parser.parse_args()
    if args.keep < 0:
        parser.error("--keep must be 0 or greater")
    root = args.project.resolve()
    if not (root / "server.mjs").is_file():
        print(f"Not a Trade Review Desk project: {root}", file=sys.stderr)
        return 2
    dest = (args.dest or (root.parent / "backups")).resolve()
    if dest == root or is_within(root, dest):
        print("Backup destination must not be the project root or one of its parents.", file=sys.stderr)
        return 2
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    try:
        built = build_backup(root, dest, stamp)
    except FileExistsError:
        time.sleep(1)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        built = build_backup(root, dest, stamp)
    manifest = built["manifest"]
    archive = built["archive"]
    print(f"Snapshot: {built['snapshot']} ({manifest['files_copied']} files, {manifest['source_bytes'] / 1024 / 1024:.1f} MiB)")
    if manifest["failed_files"]:
        print(f"WARNING: {len(manifest['failed_files'])} file(s) failed to copy; see manifest.json")
        for item in manifest["failed_files"][:10]:
            print("  -", item["path"], item["error"])
    print("Compressing archive...")
    zip_snapshot(built["snapshot"], archive, "复盘台", args.compress_level)
    digest = write_checksums_and_notes(built["version_dir"], archive, manifest)
    removed = prune_old_backups(dest, args.keep, stamp)
    size_mb = archive.stat().st_size / 1024 / 1024
    print(f"Archive : {archive} ({size_mb:.1f} MiB)")
    print(f"SHA-256 : {digest}")
    print(f"Manifest: {built['version_dir'] / 'manifest.json'}")
    if args.keep > 0:
        print(f"Retention: kept newest {args.keep} backup(s), removed {len(removed)} old item(s)")
    print("This backup contains private data and API credentials. Do NOT upload it.")
    # WebView2/Chromium may keep a few runtime cache files locked while 复盘台 is open.
    # They are still listed in manifest.json, but only failures outside the WebView
    # runtime tree make the backup incomplete.
    fatal_failures = [
        item for item in manifest["failed_files"]
        if not item["path"].startswith("userdata/webview/")
    ]
    locked_webview = len(manifest["failed_files"]) - len(fatal_failures)
    if locked_webview:
        print(f"Note: {locked_webview} locked WebView runtime file(s) skipped; see manifest.json")
    return 1 if fatal_failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
