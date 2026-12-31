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
SERVER = Path(os.getenv("VAULTLINK_TEST_SERVER", ROOT / "sync-server/target/release/sync_server")).resolve()
CLI = Path(os.getenv("VAULTLINK_TEST_CLI", ROOT / "frontend/local-client-cli/dist/cli.js")).resolve()

MIB = 1024 * 1024
BUDGET = 128_000_000
LIMIT = 120_000_000  # Leave headroom for kernel accounting overshoot.
NODE_IMAGE = "node:26-slim"

DEFAULT_CASES = [(1, 0), (1, 4096), (1, 16 * MIB), (1, 256 * MIB + 1)]
MERGE_BYTES = 16 * 1024
ATTACHMENT_BYTES = 96 * MIB


def workload(value):
    if not re.fullmatch(r"[1-9]\d*x\d+", value):
        raise argparse.ArgumentTypeError("expected COUNTxBYTES, e.g. 512x4096")

    return tuple(map(int, value.split("x")))


def seed_vault(directory, count, size):
    directory.mkdir(exist_ok=True)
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


def downloaded_hashes(directory, container):
    if container:
        # The CI runner and Docker daemon may have different filesystems.
        # Always inspect a fresh copy so removed files and leftovers are visible.
        with tempfile.TemporaryDirectory() as temp:
            docker("cp", f"{container}:/work/{directory.name}/.", temp)
            return downloaded_hashes(Path(temp), None)

    actual = {}

    for path in directory.rglob("*"):
        relative = path.relative_to(directory)

        # SQLite state and offline recovery copies stay local to each client.
        if relative.parts[0] in {".vaultlink", ".vault-link-sync"} or not path.is_file():
            continue

        digest = hashlib.sha256()
        with path.open("rb") as source:
            for chunk in iter(lambda: source.read(MIB), b""):
                digest.update(chunk)

        actual[str(relative)] = digest.digest()

    return actual


def verify_download(actual, expected):
    for name in sorted(actual.keys() | expected.keys()):
        if actual.get(name) != expected.get(name):
            raise RuntimeError(f"download verification failed for {name}")


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=120).strip()


@contextmanager
def sandbox(directory, server_image):
    if not server_image:
        yield None
        return

    # Use a private network namespace and a single memory charge domain.
    # A keeper retains the high-water mark across restarts.
    if docker("info", "-f", "{{.CgroupVersion}}") != "2":
        raise RuntimeError("the combined memory test requires Linux cgroup v2")

    source = docker("create", server_image)
    try:
        docker("cp", source + ":/app/sync_server", str(directory / "sync_server"))
    finally:
        docker("rm", "-v", source)

    container = docker(
        "run", "-d", "--network=none", "--memory", str(LIMIT),
        "--memory-swap", str(LIMIT), "--cpus=1", "--no-healthcheck",
        "-v", "/work", "-w", "/work", NODE_IMAGE, "sleep", "infinity"
    )

    try:
        docker("cp", str(CLI), container + ":/cli.js")
        docker("cp", str(directory / "sync_server"), container + ":/work/sync_server")
        yield container
    finally:
        try:
            # Probe from a sibling so the measurement includes neither Python
            # nor the shell utilities used to collect the kernel counters.
            output = docker(
                "run", "--rm", "--network=none", "--pid=container:" + container,
                "--cgroupns=host", NODE_IMAGE, "sh", "-ec",
                """cd "/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/1/cgroup)"
                for k in memory.peak memory.max memory.swap.max; do
                    echo "$k $(cat "$k")"
                done
                cat memory.events"""
            )

            counters = dict(line.split() for line in output.splitlines())
            print("  cgroup:", output.replace("\n", ", "), flush=True)

            if not (0 < int(counters["memory.max"]) <= LIMIT
                    and counters["memory.swap.max"] == "0"
                    and 0 < int(counters["memory.peak"]) <= BUDGET
                    and counters["oom"] == counters["oom_kill"] == "0"):
                raise RuntimeError("combined memory budget or OOM check failed")
        finally:
            docker("rm", "-fv", container)


@contextmanager
def running(command, directory, name, env, container):
    if container:
        command = [
            "docker", "exec", "-e", "RUST_LOG=" + env.get("RUST_LOG", ""),
            container, "sh", "-ec", 'echo $$ > "$0.pid"; exec "$@"', name, *command,
        ]

    log = directory / f"{name}.log"
    with log.open("w") as output:
        process = subprocess.Popen(
            command, cwd=directory, env=env, stdout=output, stderr=subprocess.STDOUT
        )

        try:
            yield process, log
            if process.poll() is not None:
                raise RuntimeError(f"{name} unexpectedly exited with {process.returncode}")
        except Exception:
            with log.open("rb") as source:
                source.seek(max(0, log.stat().st_size - 1500))
                print(source.read().decode(errors="replace"), file=sys.stderr)
            raise
        finally:
            if container and process.poll() is None:
                docker("exec", container, "sh", "-ec", 'kill -TERM "$(cat "$0.pid")"', name)
            else:
                process.terminate()

            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise RuntimeError(f"{name} did not shut down cleanly")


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


def wait_for(pattern, log, processes, timeout, peaks=None, require_commit=False):
    deadline = time.monotonic() + timeout
    committed = not require_commit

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

                # Reconciliation can briefly go idle before retrying a fork.
                if re.search(r"History entry: local .+ \(create\)$", line):
                    committed = True

                match = re.search(pattern, line)
                if committed and match:
                    return match

            time.sleep(0.02)

    raise RuntimeError(f"timed out after {timeout}s waiting for {pattern!r} in {log.name}")


def text_fixture(directory, value, size, container=None):
    directory.mkdir(exist_ok=True)
    content = value * size
    (directory / "note.md").write_bytes(content)

    if container:
        docker("cp", str(directory / "note.md"),
               f"{container}:/work/{directory.name}/note.md")

    return hashlib.sha256(content).digest()


def run_case(directory, count, size, timeout, peaks, container, conflicts=False):
    upload, download = directory / "upload", directory / "download"

    if conflicts:
        expected = {"note.md": text_fixture(upload, b"a", size)}
        file_mib = ATTACHMENT_BYTES // MIB
    else:
        expected = seed_vault(upload, count, size)
        file_mib = max(1, (size + MIB - 1) // MIB)

    (directory / "config.yml").write_text(
        f"server:\n  host: 127.0.0.1\n  port: 0\n  max_body_size_mb: {file_mib}\n"
        "users:\n  - name: load-test\n    token: load-test\n"
    )

    work = Path("/work") if container else directory
    if container:
        docker("cp", str(directory / "config.yml"), container + ":/work/config.yml")
        docker("cp", str(upload), container + ":/work/upload")

    server_path = work / "sync_server" if container else SERVER
    cli_path = "/cli.js" if container else CLI
    env = {k: v for k, v in os.environ.items() if not k.startswith("VAULTLINK_")}
    server_env = {**env, "RUST_LOG": "warn,sync_server::server=info"}

    @contextmanager
    def serve(name):
        command = [server_path, work / "config.yml", "--color", "never"]
        with running(command, directory, name, server_env, container) as (server, log):
            ready = wait_for(r"Listening on (http://127\.0\.0\.1:\d+)", log, [server], timeout)

            def sync(folder, label, require_commit=False):
                command = [
                    "node", "--max-old-space-size=16", "--max-semi-space-size=1",
                    cli_path, "--log-level", "DEBUG",
                    "-l", work / folder, "-r", ready[1], "-v", "load-test",
                    "-t", "load-test", "--max-file-size-mb", str(file_mib),
                ]

                with running(command, directory, label, env, container) as (cli, cli_log):
                    wait_for(r"Sync status: idle", cli_log, [server, cli], timeout,
                             None if container else peaks, require_commit)

            yield sync

    with serve("server") as sync:
        sync("upload", "upload", require_commit=True)

        if conflicts:
            sync("download", "download")
            verify_download(downloaded_hashes(download, container), expected)

            # First force a conflict on large text, then on two small edits
            # whose common ancestor is too large to load into the merge.
            for label, length in (("large", size), ("ancestor", 12)):
                expected["note.md"] = text_fixture(upload, b"b", length, container)
                saved = text_fixture(download, b"c", length, container)

                sync("upload", label + "-edit")
                sync("download", label + "-conflict", require_commit=True)

                actual = downloaded_hashes(download, container)
                siblings = actual.keys() - expected.keys()
                if len(siblings) != 1:
                    raise RuntimeError(f"missing or duplicate conflict copy ({label})")

                expected[siblings.pop()] = saved
                verify_download(actual, expected)

            # Interleave 256 substitutions per side. Each substitution costs
            # two edits, reaching the diff limit without forcing a conflict.
            chunk = b"a " * 16
            pairs = MERGE_BYTES // (2 * len(chunk))
            left = b"b " + chunk[2:]
            right = b"c " + chunk[2:]

            text_fixture(upload, chunk + chunk, pairs, container)
            sync("upload", "merge-base")
            sync("download", "merge-checkpoint")

            text_fixture(upload, left + chunk, pairs, container)
            text_fixture(download, chunk + right, pairs, container)

            # Exercise the large transfer in the same CLI process as the merge.
            expected.update(seed_vault(upload, 1, ATTACHMENT_BYTES))
            if container:
                docker("cp", str(upload / "file-0.bin"), container + ":/work/upload/")

            sync("upload", "merge-edit", require_commit=True)
            sync("download", "merge-and-download")

            merged = (left + right) * pairs
            expected["note.md"] = hashlib.sha256(merged).digest()
            verify_download(downloaded_hashes(download, container), expected)

    # Read committed versions through a fresh server, then resume a persisted
    # CLI checkpoint. Both CLI lifetimes count toward the same kernel peak.
    folder = "verify" if conflicts else "download"
    with serve("restart") as sync:
        sync(folder, folder)
        verify_download(downloaded_hashes(directory / folder, container), expected)

        sync(folder, "rescan")
        verify_download(downloaded_hashes(directory / folder, container), expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", type=workload, nargs="*", metavar="COUNTxBYTES",
                        help="files and bytes per file (default: one file each of 0 B, 4 KiB, 16 MiB, 256 MiB + 1 B)")
    parser.add_argument("--timeout", type=int, default=300, help="seconds per phase (default: 300)")
    parser.add_argument("--cgroup", metavar="SERVER_IMAGE",
                        help="run both processes in one 120 MB no-swap Docker cgroup and check the 128 MB peak")
    parser.add_argument("--conflicts", action="store_true",
                        help="also verify large conflicting text and oversized merge ancestors")
    args = parser.parse_args()

    if args.timeout < 1:
        parser.error("--timeout must be positive")

    if (not args.cgroup and not SERVER.is_file()) or not CLI.is_file():
        parser.error("check VAULTLINK_TEST_SERVER and VAULTLINK_TEST_CLI (see README.md)")

    maximum = 0
    maximum_label = None
    failed = False

    cases = [(n, size, False) for n, size in args.cases or DEFAULT_CASES]
    if args.conflicts:
        cases.append((1, 2 * MIB, True))

    for count, size, conflicts in cases:
        peaks = {}
        label = "text conflicts" if conflicts else f"{count}x{size}"
        print(f"Syncing {label}", flush=True)

        with tempfile.TemporaryDirectory(prefix="vaultlink-load-") as temp:
            try:
                with sandbox(Path(temp), args.cgroup) as container:
                    run_case(Path(temp), count, size, args.timeout, peaks, container, conflicts)
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                print(f"FAIL {label}: {error}", file=sys.stderr)
                failed = True

        for phase, (server, cli) in peaks.items():
            total = server + cli
            print(f"  {phase}: {total / 1e6:.2f} MB (server {server / 1e6:.2f}, CLI {cli / 1e6:.2f})")
            if maximum_label is None or total > maximum:
                maximum, maximum_label = total, f"{label} {phase}"

    if maximum_label:
        print(f"Maximum sampled combined RSS: {maximum:,} bytes ({maximum / 1e6:.2f} MB)"
              f" during {maximum_label}.")

    if maximum > BUDGET:
        print("FAIL: combined RSS exceeded the 128 MB budget.")
        failed = True
    elif not failed:
        method = "cgroup" if args.cgroup else "sampled RSS"
        print(f"PASS: verified all downloads within the 128 MB budget ({method}).")

    return int(failed)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))

    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
