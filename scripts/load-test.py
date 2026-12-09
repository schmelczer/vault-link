#!/usr/bin/env python3
"""Measure the combined resident memory of a real VaultLink CLI and server."""

import argparse
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "sync-server/target/release/sync_server"
CLI = ROOT / "frontend/local-client-cli/dist/cli.js"
MIB = 1024 * 1024
BUDGET = 200_000_000
DEFAULT_CASES = [(1, 4096), (1, 16 * MIB), (512, 4096)]


def workload(value):
    if not re.fullmatch(r"[1-9]\d*x\d+", value):
        raise argparse.ArgumentTypeError("expected COUNTxBYTES, e.g. 512x4096")
    return tuple(map(int, value.split("x")))


def seed_vault(directory, count, size):
    directory.mkdir()
    expected = {}
    for i in range(count):
        path = directory / f"file-{i}.bin"
        digest = hashlib.sha256()
        remaining = size
        with path.open("wb") as output:
            while remaining:
                chunk = os.urandom(min(MIB, remaining))
                output.write(chunk)
                digest.update(chunk)
                remaining -= len(chunk)
        expected[path.name] = digest.digest()
    return expected


def verify_download(directory, expected):
    actual = {}
    for path in directory.rglob("*"):
        relative = path.relative_to(directory)
        if relative.parts[0] == ".vaultlink" or not path.is_file():
            continue
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for chunk in iter(lambda: source.read(MIB), b""):
                digest.update(chunk)
        actual[str(relative)] = digest.digest()
    for name in sorted(actual.keys() | expected.keys()):
        if actual.get(name) != expected.get(name):
            raise RuntimeError(f"download verification failed for {name}")


@contextmanager
def running(command, directory, name, env):
    log = directory / f"{name}.log"
    with log.open("w") as output:
        process = subprocess.Popen(
            command, cwd=directory, env=env, stdout=output, stderr=subprocess.STDOUT
        )
        try:
            yield process, log
        except Exception:
            with log.open("rb") as source:
                source.seek(max(0, log.stat().st_size - 1500))
                print(source.read().decode(errors="replace"), file=sys.stderr)
            raise
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def rss_sample(processes):
    pids = [p.pid for p in processes]
    output = subprocess.check_output(
        ["ps", "-o", "pid=,rss=", "-p", ",".join(map(str, pids))], text=True
    )
    rows = (line.split() for line in output.splitlines())
    rss = {int(pid): int(kib) * 1024 for pid, kib in rows}
    if any(pid not in rss for pid in pids):
        raise RuntimeError("a measured process disappeared during RSS sampling")
    return tuple(rss[pid] for pid in pids)


def wait_for(pattern, log, processes, timeout, peaks=None):
    deadline = time.monotonic() + timeout
    with log.open(errors="replace") as lines:
        while time.monotonic() < deadline:
            for process in processes:
                if process.poll() is not None:
                    raise RuntimeError(f"{process.args[0]} exited with {process.returncode}")
            if peaks is not None:
                sample = rss_sample(processes)
                peaks[log.stem] = max(peaks.get(log.stem, sample), sample, key=sum)
            for line in lines:
                if "Sync status: failed" in line:
                    raise RuntimeError(f"sync failed in {log.name}")
                match = re.search(pattern, line)
                if match:
                    return match
            time.sleep(0.02)
    raise RuntimeError(f"timed out after {timeout}s waiting for {pattern!r} in {log.name}")


def run_case(directory, count, size, timeout, peaks):
    expected = seed_vault(directory / "upload", count, size)
    # The HTTP request carries base64 in a JSON envelope. Set both size limits
    # from the fixture so a skipped or rejected large file cannot pass the test.
    file_mib = (size + MIB - 1) // MIB
    config = directory / "config.yml"
    config.write_text(
        f"server:\n  host: 127.0.0.1\n  port: 0\n  max_body_size_mb: {2 * file_mib + 1}\n"
        "users:\n  - name: load-test\n    token: load-test\n"
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith("VAULTLINK_")}
    server_env = {**env, "RUST_LOG": "warn,sync_server::server=info"}
    with running([SERVER, config, "--color", "never"], directory, "server", server_env) as (server, log):
        ready = wait_for(r"Listening on (http://127\.0\.0\.1:\d+)", log, [server], timeout)
        for phase in ("upload", "download"):
            command = [
                "node", CLI, "-l", directory / phase, "-r", ready[1], "-v", "load-test",
                "-t", "load-test", "--max-file-size-mb", str(file_mib),
            ]
            with running(command, directory, phase, env) as (cli, cli_log):
                wait_for(r"Sync status: idle", cli_log, [server, cli], timeout, peaks)
        verify_download(directory / "download", expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", type=workload, nargs="*", metavar="COUNTxBYTES",
                        help="files and bytes per file (default: 1x4096 1x16777216 512x4096)")
    parser.add_argument("--timeout", type=int, default=300, help="seconds per phase (default: 300)")
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error("--timeout must be positive")
    if not SERVER.is_file() or not CLI.is_file():
        parser.error("build the release sync-server and local-client-cli first (see README.md)")

    maximum = 0
    maximum_label = None
    failed = False
    for count, size in args.cases or DEFAULT_CASES:
        peaks = {}
        print(f"Syncing {count} file(s) of {size} bytes", flush=True)
        with tempfile.TemporaryDirectory(prefix="vaultlink-load-") as temp:
            try:
                run_case(Path(temp), count, size, args.timeout, peaks)
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                print(f"FAIL {count}x{size}: {error}", file=sys.stderr)
                failed = True
        for phase, (server, cli) in peaks.items():
            total = server + cli
            print(f"  {phase}: {total / 1e6:.2f} MB (server {server / 1e6:.2f}, CLI {cli / 1e6:.2f})")
            if maximum_label is None or total > maximum:
                maximum, maximum_label = total, f"{count}x{size} {phase}"
    if maximum_label:
        print(f"Maximum sampled combined RSS: {maximum:,} bytes ({maximum / 1e6:.2f} MB)"
              f" during {maximum_label}.")
    if maximum > BUDGET:
        print("FAIL: combined RSS exceeded the 200 MB budget.")
        failed = True
    elif not failed:
        print("PASS: verified all downloads within the sampled 200 MB budget.")
    return int(failed)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
