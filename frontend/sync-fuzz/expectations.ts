// User-authored changes stay ordered even when different devices publish them
// in a different order. Only eligible changes enter a partial server view.
import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { Tree } from "./oracle.ts";
import type { Settings } from "./types.ts";

const requireClient = createRequire(
    new URL("../../frontend/sync-client/package.json", import.meta.url)
);
const { Minimatch } = requireClient("minimatch") as typeof import("minimatch");
const { reconcile } = requireClient(
    "reconcile-text"
) as typeof import("reconcile-text");

interface Change {
    owner?: string;
    path: string;
    value?: Buffer;
    size: number;
    mergeBase?: Buffer;
    confirmed: boolean;
    offered: boolean;
}
interface Retention {
    path: string;
    value: Buffer;
    competing?: [Change, Change];
}
export class ReplicaModel {
    local = new Tree();
    hasSynced = false;
    online = true;
    started = false;
    settings: Settings = {};
    private ignores: InstanceType<typeof Minimatch>[] = [];

    configure(settings: Settings) {
        Object.assign(this.settings, settings);
        if (settings.ignorePatterns) {
            this.ignores = settings.ignorePatterns.map(
                (glob) => new Minimatch(glob, { dot: true })
            );
        }
    }
    get connected() {
        return (
            this.started && this.online && this.settings.isSyncEnabled !== false
        );
    }
    excludes(path: string, size: number) {
        if (size > (this.settings.maxFileSizeMB ?? 10) * 1024 * 1024) {
            return true;
        }
        if (
            /^(?:\.vault-link-sync|\.vaultlink)(?:\/|$)|(?:^|\/)plugins\/vault-link\/data\.json(?:[./]|$)/iu.test(
                path
            )
        ) {
            return true;
        }
        for (let part = path; part !== "."; part = posix.dirname(part)) {
            if (
                this.ignores.some(
                    (glob) => glob.match(part) || glob.match(part + "/")
                )
            ) {
                return true;
            }
        }
        return false;
    }
    protects(path: string, shared: Tree) {
        return this.excludes(
            path,
            Math.max(
                this.local.files.get(path)?.length ?? 0,
                shared.files.get(path)?.length ?? 0
            )
        );
    }
    project(shared: Tree) {
        const disk = new Tree();
        for (const [path, value] of shared.files) {
            if (!this.protects(path, shared)) {
                disk.write(path, value);
            }
        }
        for (const [path, value] of this.local.files) {
            if (this.protects(path, shared)) {
                disk.write(path, value);
            }
        }
        return disk;
    }
}

export class Expectations {
    readonly authored = new Tree();
    readonly replicas = new Map<string, ReplicaModel>();
    private readonly changes: Change[] = [];
    private readonly latest = new Map<string, Change>();
    private readonly retained: Retention[] = [];
    replica(owner: string) {
        if (!this.replicas.has(owner)) {
            this.replicas.set(owner, new ReplicaModel());
        }
        return this.replicas.get(owner)!;
    }
    offer(owner: string) {
        const r = this.replica(owner);
        if (r.connected) {
            for (const change of this.changes) {
                if (
                    change.owner === owner &&
                    !r.excludes(change.path, change.size)
                ) {
                    change.offered = true;
                }
            }
        }
    }
    change(
        owner: string | undefined,
        path: string,
        value: Buffer | undefined,
        options: {
            local?: Buffer;
            seen?: Buffer;
            overwrite?: boolean;
        } = {}
    ) {
        const r = owner === undefined ? undefined : this.replica(owner);
        const previous = this.latest.get(path);
        const current = this.authored.files.get(path);
        const size =
            value?.length ??
            r?.local.files.get(path)?.length ??
            previous?.size ??
            0;
        const change: Change = {
            owner,
            path,
            value,
            size,
            confirmed: !r,
            offered: !r || (r.connected && !r.excludes(path, size))
        };
        if (
            options.overwrite &&
            previous &&
            current &&
            !value?.equals(current) &&
            !options.seen?.equals(current)
        ) {
            // A first scan can adopt a published document at the same path.
            // Two already-synced devices creating that path allocate distinct IDs.
            const base =
                options.seen ??
                (!r?.hasSynced && previous.confirmed
                    ? Buffer.alloc(0)
                    : undefined);
            if (
                base &&
                value &&
                /\.(md|txt)$/iu.test(path) &&
                [base, value, current].every((b) => isUtf8(b) && !b.includes(0))
            ) {
                change.mergeBase = base;
            } else {
                this.retained.push({
                    path,
                    value: current,
                    competing: [previous, change]
                });
            }
        }
        this.changes.push(change);
        this.latest.set(path, change);
        if (value) {
            this.authored.write(
                path,
                expectedContent(value, current, change.mergeBase)
            );
            r?.local.write(path, options.local ?? value);
        } else {
            this.authored.files.delete(path);
            r?.local.files.delete(path);
        }
    }
    moveObligations(from: string, to: string) {
        for (const hold of this.retained) {
            if (hold.path === from) {
                hold.path = to;
            }
        }
    }
    retain(value: Buffer, path?: string) {
        if (path === undefined) {
            const matches = new Set(
                this.retained
                    .filter((r) => r.value.equals(value))
                    .map((r) => r.path)
            );
            if (!matches.size) {
                for (const c of this.changes) {
                    if (c.value?.equals(value)) {
                        matches.add(c.path);
                    }
                }
            }
            assert.equal(
                matches.size,
                1,
                "retain requires a source path for ambiguous or unknown bytes"
            );
            path = [...matches][0];
        }
        this.retained.push({ path, value });
    }
    shared(names: readonly string[], actual: Tree) {
        const selected = new Set(names);
        const tree = new Tree();
        const included = new Set<Change>();
        for (const c of this.changes) {
            const value =
                c.value &&
                expectedContent(c.value, tree.files.get(c.path), c.mergeBase);
            const r = c.owner === undefined ? undefined : this.replica(c.owner);
            if (!c.confirmed && r) {
                const participating =
                    selected.has(c.owner!) && !r.excludes(c.path, c.size);
                // An omitted worker may already have published its own allowed edit.
                const visible = actual.files.get(c.path);
                const published =
                    c.offered && (value ? visible?.equals(value) : !visible);
                if (!participating && !published) {
                    continue;
                }
            }
            included.add(c);
            if (value) {
                tree.write(c.path, value);
            } else {
                tree.files.delete(c.path);
            }
        }
        const required = new Map<string, Buffer[]>();
        for (const hold of this.retained) {
            if (
                hold.competing &&
                !hold.competing.every((c) => included.has(c))
            ) {
                continue;
            }
            if (
                !hold.competing &&
                selected.size !== this.replicas.size &&
                ![...included].some(
                    (c) => c.path === hold.path && c.value?.equals(hold.value)
                )
            ) {
                continue;
            }
            const values = required.get(hold.path) ?? [];
            if (!values.some((v) => v.equals(hold.value))) {
                values.push(hold.value);
            }
            required.set(hold.path, values);
        }
        const recoveryPaths = new Map<string, Set<string>>();
        for (const [path, values] of required) {
            recoveryPaths.set(
                path,
                allowRecoveryFiles(tree, actual, path, values, this.authored)
            );
        }
        return {
            tree,
            recoveryPaths,
            confirm: () => {
                for (const c of included) {
                    c.confirmed = true;
                }
                for (const name of names) {
                    this.replica(name).hasSynced = true;
                }
            }
        };
    }
}

function expectedContent(
    value: Buffer,
    current?: Buffer,
    base?: Buffer
): Buffer {
    if (!base || !current) {
        return value;
    }
    return Buffer.from(
        reconcile(base.toString(), value.toString(), current.toString()).text
    );
}

// Only a new conflict sibling of this document may discharge its obligation.
// Bind the chosen path to the same expected bytes for every participating reader.
function allowRecoveryFiles(
    tree: Tree,
    actual: Tree,
    path: string,
    retained: Buffer[],
    authored: Tree
) {
    const siblings = new Set<string>();
    const primary = tree.files.get(path);
    const needed = retained.filter((v) => !primary?.equals(v));
    if (primary) {
        needed.push(primary);
    }
    const ext = posix.extname(path);
    const stem = ext ? path.slice(0, -ext.length) : path;
    const prefix = stem + " (conflict ";
    for (const [candidate, value] of actual.files) {
        if (candidate !== path) {
            if (
                authored.files.has(candidate) ||
                !candidate.startsWith(prefix) ||
                !candidate.endsWith(ext)
            ) {
                continue;
            }
            const suffix = candidate.slice(
                prefix.length,
                ext ? -ext.length : undefined
            );
            if (
                !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\)(?: \([0-9]+\))?$/iu.test(
                    suffix
                )
            ) {
                continue;
            }
        }
        const index = needed.findIndex((v) => v.equals(value));
        if (index >= 0) {
            tree.write(candidate, needed.splice(index, 1)[0]);
            if (candidate !== path) {
                siblings.add(candidate);
            }
        }
    }
    assert(
        !needed.length,
        "retained edit absent from " + path + " and its recovery files"
    );
    return siblings;
}
