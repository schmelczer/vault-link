import { checkpointEntry } from "./checkpoint.ts";
import type { Step } from "./types.ts";
import { conflictSource } from "./expectations.ts";
import assert from "node:assert/strict";
import {
    lstat,
    mkdir,
    readFile,
    writeFile,
    rename,
    unlink,
    rmdir
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import {
    Tree,
    digest,
    bytes,
    readDisk,
    moveIdentities,
    replaceOnce,
    safePath
} from "./oracle.ts";
import type { ProtectedEdit, Replicas } from "./replicas.ts";

type DiskStep = Extract<
    Step,
    [
        (
            | "write"
            | "atomic"
            | "edit"
            | "competing-move"
            | "move"
            | "remove"
            | "mkdir"
            | "rmdir"
            | "disk"
            | "discard-sibling"
            | "protect"
        ),
        ...unknown[]
    ]
>;

export async function applyDiskStep(
    replicas: Replicas,
    command: DiskStep,
    step: (command: Step) => Promise<void>
): Promise<void> {
    const {
        model,
        expected,
        identities,
        retired,
        client,
        checkpoint,
        protectedEdits
    } = replicas;
    const [op, a, b, c, d] = command;

    function protect(
        actor: string,
        path: string,
        data: Buffer,
        explicit = false
    ) {
        const edits =
            protectedEdits.get(actor) ?? new Map<string, ProtectedEdit>();

        edits.set(path, {
            hash: digest(data),
            sequence: explicit
                ? (edits.get(path)?.sequence ?? 0)
                : model.authoredThrough,
            since: explicit
                ? (edits.get(path)?.since ?? model.settledHead)
                : model.settledHead,
            destinations: new Set<string>(),
            explicit: explicit || edits.get(path)?.explicit === true
        });
        protectedEdits.set(actor, edits);
    }

    switch (op) {
        case "write":
        case "atomic": {
            const path = join(client(a).root, safePath(b));
            await mkdir(dirname(path), { recursive: true });

            const data = bytes(c);
            const seen = await readExistingFile(path);

            if (op === "atomic") {
                const temp = path + "." + randomUUID() + ".tmp";
                await writeFile(temp, data, { flag: "wx" });
                await rename(temp, path);
            } else {
                await writeFile(path, data);
            }

            model.change(a, b, data, { overwrite: true, seen });
            protect(a, b, data);
            break;
        }

        case "edit": {
            const path = join(client(a).root, safePath(b));
            const seen = await readFile(path);
            const data = replaceOnce(seen, c, d);

            await writeFile(path, data);
            model.change(a, b, data, { overwrite: true, seen });
            protect(a, b, data);
            break;
        }

        case "competing-move": {
            // This device still has the last agreed identity under its old
            // name, while another writer is scheduled to publish the winner.
            const replica = model.replica(a);
            const value = replica.local.files.get(b);
            const id = identities.get(d);

            const stored = await checkpoint(a);

            assert(
                value &&
                    id &&
                    checkpointEntry(stored.sync?.docs, id)?.path === b,
                "competing rename must share a settled source identity"
            );
            assert(
                !expected.files.has(b) && expected.files.has(d),
                "winner must already be modeled"
            );

            const dest = join(client(a).root, safePath(c));

            assert(
                !(await readExistingFile(dest)) && !expected.files.has(c),
                "occupied competing destination"
            );

            const source = join(client(a).root, safePath(b));
            assert.deepEqual(await readFile(source), value);

            await mkdir(dirname(dest), { recursive: true });
            await rename(source, dest);

            replica.local.files.delete(b);
            replica.local.write(c, value);
            model.allow(c, value);
            break;
        }

        case "move": {
            const path = join(client(a).root, safePath(b));

            assert(
                expected.files.has(b) || expected.dirs.has(b),
                "move needs source"
            );
            assert(
                d === "replace" ||
                    (!expected.files.has(c) && !expected.dirs.has(c)),
                "occupied destination"
            );

            const dest = join(client(a).root, safePath(c));

            const previousTarget =
                d === "replace" && expected.files.has(b)
                    ? await readExistingFile(dest)
                    : undefined;

            const moved = (p: string) => p === b || p.startsWith(b + "/");
            const moves = new Map<
                string,
                { to: string; data: Buffer; tracked: boolean }
            >();

            for (const source of [...expected.files.keys()].filter(moved)) {
                const to = c + source.slice(b.length);
                const data =
                    model.replica(a).local.files.get(source) ??
                    expected.files.get(source)!;
                const id = identities.get(source);
                const publication = id && client(a).publications?.get(id);
                let tracked = false;

                if (publication) {
                    const stat = await lstat(join(client(a).root, source), {
                        bigint: true
                    });
                    tracked =
                        publication ===
                        `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
                }

                moves.set(source, { to, data, tracked });
            }

            await mkdir(dirname(dest), { recursive: true });
            await rename(path, dest);

            for (const source of [...expected.dirs].filter(moved)) {
                expected.dirs.delete(source);
                expected.mkdir(c + source.slice(b.length));
            }

            for (const [source, { to, data: local }] of moves) {
                const data = expected.files.get(source)!;

                model.change(a, to, data, {
                    local,
                    overwrite: true,
                    seen: source === b ? previousTarget : undefined
                });
                model.change(a, source, undefined);
                model.moveObligations(source, to, previousTarget !== undefined);

                moveProtectedEdits(protectedEdits, a, source, to);
            }

            moveIdentities(
                identities,
                retired,
                moves,
                previousTarget !== undefined
            );
            break;
        }

        case "remove": {
            const path = join(client(a).root, safePath(b));
            const seen = await readFile(path);

            await unlink(path);
            protectedEdits.get(a)?.delete(b);
            model.change(a, b, undefined, { overwrite: true, seen });
            model.replica(a).identities.delete(b);
            identities.delete(b);
            break;
        }

        case "mkdir": {
            const path = join(client(a).root, safePath(b));
            await mkdir(path, { recursive: true });

            expected.mkdir(b);
            break;
        }

        case "rmdir": {
            const path = join(client(a).root, safePath(b));
            await rmdir(path);

            expected.dirs.delete(b);
            break;
        }

        case "disk": {
            const tree = new Tree();

            for (const [p, v] of Object.entries(b)) {
                if (v === null) {
                    tree.mkdir(safePath(p));
                } else {
                    tree.write(safePath(p), bytes(v));
                }
            }

            tree.compare(await readDisk(client(a).root), a);
            break;
        }

        case "discard-sibling": {
            const matches = [...expected.files].filter(
                ([path, value]) =>
                    path !== b &&
                    conflictSource(path) === b &&
                    value.equals(bytes(c))
            );

            assert.equal(
                matches.length,
                1,
                "expected exactly one matching conflict sibling"
            );
            const [sibling] = matches[0]!;
            assert.deepEqual(
                await readFile(join(client(a).root, sibling)),
                bytes(c)
            );

            await step(["remove", a, sibling]);
            if (client(a).started) {
                await step(["notify", a, sibling]);
            }
            break;
        }

        case "protect": {
            const value = model.replica(a).local.files.get(b);
            assert(value, "missing authored edit at " + b);

            protect(a, b, value, true);
            break;
        }
    }
}

async function readExistingFile(path: string): Promise<Buffer | undefined> {
    return readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
            return undefined;
        }

        throw error;
    });
}

function moveProtectedEdits(
    protectedEdits: Replicas["protectedEdits"],
    actor: string,
    source: string,
    to: string
) {
    for (const [owner, edits] of protectedEdits) {
        if (owner === actor) {
            const pending = edits.get(source);

            if (pending) {
                edits.delete(source);
                edits.set(to, pending);
            }
        } else {
            // A disconnected editor may still have its save at
            // the old name until it learns of this move.
            for (const [name, save] of edits) {
                if (name === source || save.destinations.has(source)) {
                    save.destinations.add(to);
                }
            }
        }
    }
}
