// User-authored changes stay ordered even when different devices publish them
// in a different order. Only eligible changes enter a partial server view.
import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { digest, Tree } from "./oracle.ts";
import {
    eventId,
    type AcceptedWrite,
    type Ledger,
    type Settings
} from "./types.ts";

const require = createRequire(import.meta.url);
const { Minimatch } = require("minimatch") as typeof import("minimatch");
const { reconcile } =
    require("reconcile-text") as typeof import("reconcile-text");

interface Change {
    sequence: number;
    documentId?: string;
    carried?: boolean;
    since: number;
    owner: string | undefined;
    path: string;
    value: Buffer | undefined;
    size: number;
    mergeBase?: Buffer;
    initialInput?: string;
    from?: string;
    replace?: boolean;
    confirmed: boolean;
    offered: boolean;
}

interface Retention {
    path: string;
    value: Buffer;
    competing?: [Change, Change];
}

interface Candidate {
    size: number;
    sources: (Change | undefined)[];
}

export class ReplicaModel {
    local = new Tree();
    readonly identities = new Map<string, string>();
    readonly downloads = new Map<string, Set<string>>();
    hasSynced = false;
    online = true;
    started = false;
    settings: Settings = {};
    private ignores: InstanceType<typeof Minimatch>[] = [];

    received(path: string, hash: string) {
        const versions = this.downloads.get(path) ?? new Set<string>();
        versions.add(hash);
        this.downloads.set(path, versions);
    }

    knows(path: string, hash: string) {
        const local = this.local.files.get(path);

        return (
            this.downloads.get(path)?.has(hash) ||
            (local && digest(local) === hash)
        );
    }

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

    canOffer(path: string, size: number) {
        return this.connected && !this.excludes(path, size);
    }

    excludes(path: string, size: number) {
        if (size > (this.settings.maxFileSizeMB ?? Infinity) * 1024 * 1024) {
            return true;
        }

        if (/^(?:\.vault-link-sync|\.vaultlink)(?:\/|$)/iu.test(path)) {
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
    private readonly displaced = new Map<string, number>();
    private readonly allowed = new Map<string, Map<string, Candidate>>();
    private readonly latestSaves = new Map<string, Map<string, string>>();
    private readonly merges = new Map<
        string,
        Map<string, Map<string, string>>
    >();
    private head = 0;
    private sequence = 0;

    get authoredThrough() {
        return this.sequence;
    }

    // A legitimate intermediate version need not survive in the final tree.
    // A private local value becomes eligible only when its owner offers it.
    allow(path: string, value: Buffer, change?: Change, authors?: string[]) {
        const versions = this.allowed.get(path) ?? new Map<string, Candidate>();
        const hash = digest(value);
        const candidate = versions.get(hash) ?? {
            size: value.length,
            sources: []
        };

        // A generated rendering is an allowed result, not evidence that
        // every worker has received its contributors. Track the last save
        // from each participating writer, including explicit partial merges.
        if (
            (authors || !change?.owner || !change.value?.equals(value)) &&
            this.permitsMerge(path)
        ) {
            const inputs = new Map(this.latestSaves.get(path));

            if (authors) {
                assert(
                    authors.every((actor) => inputs.has(actor)),
                    "unknown merge contributor"
                );

                for (const actor of inputs.keys()) {
                    if (!authors.includes(actor)) {
                        inputs.delete(actor);
                    }
                }
            }

            if (change?.initialInput) {
                inputs.set("", change.initialInput);
            }

            if (inputs.size > 1 && ![...inputs.values()].includes(hash)) {
                const results = this.merges.get(path) ?? new Map();
                results.set(hash, inputs);
                this.merges.set(path, results);
            }
        }

        candidate.sources.push(change);
        versions.set(hash, candidate);
        this.allowed.set(path, versions);
    }

    checkUpload(path: string, hash: string, actor?: string, createId?: string) {
        let unseen = false;
        const eligible = (source: string) => {
            const candidate = this.allowed.get(source)?.get(hash);

            const reader = actor && this.replica(actor);

            if (
                !candidate ||
                (reader && reader.excludes(path, candidate.size))
            ) {
                return false;
            }

            const merged = this.merges.get(source)?.get(hash);

            if (merged && reader && !reader.knows(source, hash)) {
                const known = this.knownInputs(reader, source);

                for (const input of merged.values()) {
                    if (!known.has(input)) {
                        unseen = true;
                        return false;
                    }
                }
            }

            return candidate.sources.some((change) => {
                // Explicit intermediate results are checked by revisions.
                if (!change || change.owner === undefined) {
                    return true;
                }

                if (!change.offered || change.carried) {
                    return false;
                }

                if (
                    !reader ||
                    change.owner === actor ||
                    merged ||
                    reader.knows(source, hash)
                ) {
                    return true;
                }

                unseen = true;
                return false;
            });
        };

        // A directory replacing a file can require a temporary parent name.
        // The same writer must have removed the conflicting server path.
        const stage = createId && stagedDestination(path, createId);

        assert(
            eligible(path) ||
                eligible(conflictSource(path)) ||
                (stage &&
                    actor &&
                    this.changes.some(
                        (change) =>
                            blocksReplacement(change.path, stage) &&
                            change.owner === actor &&
                            change.offered &&
                            !change.value
                    ) &&
                    eligible(stage)) ||
                [...this.displaced].some(
                    ([source, index]) =>
                        conflictSource(path, index) === source &&
                        eligible(source)
                ),
            unseen
                ? "unseen upload by " + actor + " at " + path
                : "unauthored or excluded upload at " + path + " (" + hash + ")"
        );
    }

    private knownInputs(reader: ReplicaModel, path: string) {
        const known = new Set(reader.downloads.get(path));
        const local = reader.local.files.get(path);

        if (local) {
            known.add(digest(local));
        }

        for (const result of known) {
            for (const input of this.merges.get(path)?.get(result)?.values() ??
                []) {
                known.add(input);
            }
        }

        return known;
    }

    preserves(path: string, input: string, result: string) {
        const contributions = this.merges.get(path)?.get(result);

        return (
            input === result ||
            (!!contributions && [...contributions.values()].includes(input))
        );
    }

    checkRename(path: string, actor: string) {
        const known =
            this.allowed.has(path) || this.allowed.has(conflictSource(path));

        assert(
            known && !this.replica(actor).excludes(path, 0),
            "unauthored or excluded rename to " + path
        );
    }

    // Independent creations can collide at a directory component. Only that
    // component may acquire a suffix. The already accepted name must stay put.
    displace(path: string, occupied: string) {
        assert(
            path !== occupied &&
                this.authored.files.has(path) &&
                this.authored.files.has(occupied)
        );

        const parts = path.split("/");
        const other = occupied.split("/");
        let index = 0;

        while (parts[index] === other[index]) {
            index++;
        }

        if (index === Math.min(parts.length, other.length)) {
            index--;
        } else {
            assert.equal(
                parts[index]!.normalize().toLowerCase(),
                other[index]!.normalize().toLowerCase(),
                "unrelated displacement"
            );
        }

        this.displaced.set(path, index);
    }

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
                    !r.excludes(change.path, change.size) &&
                    (!change.value ||
                        r.local.files.get(change.path)?.equals(change.value))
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
            local?: Buffer | undefined;
            seen?: Buffer | undefined;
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
            sequence: ++this.sequence,
            ...(options.local &&
                !options.local.equals(value!) && { carried: true }),
            since: this.head,
            owner,
            path,
            value,
            size,
            confirmed: !r,
            offered: !r || r.canOffer(path, size)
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

            if (base && value && mergeable(path, base, value, current)) {
                change.mergeBase = base;

                if (previous.owner === undefined) {
                    change.initialInput = digest(current);
                }
            } else {
                this.retained.push({
                    path,
                    value: current,
                    competing: [previous, change]
                });
            }
        }

        const id = r?.identities.get(path);

        if (id) {
            change.documentId = id;
        }

        this.changes.push(change);
        this.latest.set(path, change);

        this.applyChange(change, current, r, options.local);
    }

    private applyChange(
        change: Change,
        current: Buffer | undefined,
        r: ReplicaModel | undefined,
        local: Buffer | undefined
    ) {
        const { value, path } = change;

        if (value) {
            if (change.owner && !change.carried) {
                const saves =
                    this.latestSaves.get(path) ?? new Map<string, string>();
                saves.set(change.owner, digest(value));
                this.latestSaves.set(path, saves);
            }

            const result = expectedContent(value, current, change.mergeBase);
            this.allow(path, value, change);
            if (result !== value) {
                this.allow(path, result, change);
            }

            this.authored.write(path, result);
            r?.local.write(path, local ?? value);
        } else {
            this.authored.files.delete(path);
            r?.local.files.delete(path);
        }
    }

    permitsMerge(path: string) {
        return this.changes.some(
            (change) => change.path === path && change.mergeBase !== undefined
        );
    }

    get settledHead() {
        return this.head;
    }

    recordWindow(ledger: Ledger, through: number) {
        const changes = this.changes.flatMap((change) =>
            change.owner === undefined
                ? []
                : [
                      {
                          sequence: change.sequence,
                          owner: change.owner,
                          ...(change.documentId && {
                              documentId: change.documentId
                          }),
                          since: change.since,
                          path: change.path,
                          deleted: change.value === undefined,
                          ...(change.from !== undefined && {
                              from: change.from
                          }),
                          ...(change.replace && { replace: true })
                      }
                  ]
        );

        (ledger.names ??= []).push({ through, changes });
        recordSaveOrder(this.changes, ledger, through, this.merges);
    }

    moveObligations(from: string, to: string, replace = false) {
        const target = this.latest.get(to);

        if (target) {
            target.from = from;
            target.replace = replace;
            const replica = target.owner && this.replica(target.owner);
            const id = replica && replica.identities.get(from);

            if (replica && id) {
                target.documentId = id;
                replica.identities.delete(from);
                replica.identities.set(to, id);
            }
        }

        // Another replica can still own an unpublished edit under the old
        // name. Its eligibility follows the move when that replica rejoins.
        const value = this.authored.files.get(to);
        const candidate = value && this.allowed.get(from)?.get(digest(value));

        if (candidate && value) {
            for (const source of candidate.sources) {
                if (source && source.owner !== this.latest.get(to)?.owner) {
                    this.allow(to, value, source);
                }
            }
        }

        for (const hold of this.retained) {
            if (hold.path === from) {
                hold.path = to;
            }
        }
    }

    retain(path: string, value: Buffer) {
        this.retained.push({ path, value });
    }

    private projectChanges(selected: ReadonlySet<string>, actual: Tree) {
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

        for (const [path, index] of this.displaced) {
            const value = tree.files.get(path);
            if (!value) {
                continue;
            }

            const sibling = [...actual.files.keys()].find(
                (name) =>
                    !tree.files.has(name) &&
                    conflictSource(name, index) === path
            );

            assert(sibling, "missing displaced file for " + path);
            tree.files.delete(path);
            tree.write(sibling, value);
        }

        return { tree, included };
    }

    shared(
        names: readonly string[],
        actual: Tree,
        writes: readonly AcceptedWrite[] = []
    ) {
        const selected = new Set(names);
        const { tree, included } = this.projectChanges(selected, actual);

        const required = new Map<string, Buffer[]>();
        const since = new Map<string, number>();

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

            if (hold.competing && !since.has(hold.path)) {
                since.set(hold.path, hold.competing[0].since);
            }
        }

        const recoveryPaths = new Map<string, Set<string>>();

        for (const [path, values] of required) {
            const primary = tree.files.get(path);
            const start = since.get(path);

            // Preserve the first committed competitor at the original path.
            // Receipt arrival order can differ from server commit order.
            if (primary && start !== undefined) {
                const candidates = new Set([...values, primary].map(digest));
                const live = actual.files.get(path);

                for (const w of writes) {
                    if (eventId(w) <= start || w.request.path !== path) {
                        continue;
                    }

                    const { hash } = w.request;
                    if (hash && candidates.has(hash)) {
                        assert(
                            live && digest(live) === hash,
                            "first accepted conflict version displaced at " +
                                path
                        );
                    }
                }
            }

            recoveryPaths.set(
                path,
                allowRecoveryFiles(tree, actual, path, values, this.authored)
            );
        }

        return {
            tree,
            recoveryPaths,
            confirm: (head = this.head, ledger?: Ledger) => {
                this.head = head;

                for (const c of included) {
                    c.confirmed = true;
                }

                for (const name of names) {
                    this.replica(name).hasSynced = true;
                }

                if (
                    selected.size !== this.replicas.size ||
                    included.size !== this.changes.length
                ) {
                    return;
                }

                if (ledger) {
                    this.recordWindow(ledger, head);
                }

                // Remember the winner even if the first reply never arrived.
                // The history walk resolves those requests by ID after recovery.
                for (const [path, start] of since) {
                    const primary = tree.files.get(path);
                    const siblings = recoveryPaths.get(path);

                    if (ledger && primary && siblings?.size) {
                        const paths = [path, ...siblings];
                        const candidates = new Set(
                            paths.map((p) => digest(tree.files.get(p)!))
                        );

                        (ledger.conflicts ??= []).push({
                            path,
                            since: start,
                            through: head,
                            winner: digest(primary),
                            candidates
                        });
                    }
                }

                // All obligations have been discharged. Start the next window
                // from the verified assignment, including any recovery names.
                // Previously superseded bytes are no longer upload candidates.
                this.changes.length = 0;
                this.retained.length = 0;
                this.displaced.clear();
                this.latest.clear();
                this.latestSaves.clear();
                this.authored.files.clear();

                for (const [path, value] of tree.files) {
                    this.change(undefined, path, value);
                }

                this.allowed.clear();
                this.merges.clear();
            }
        };
    }
}

export function blocksReplacement(blocker: string, destination: string) {
    return (
        blocker === destination ||
        blocker.startsWith(destination + "/") ||
        destination.startsWith(blocker + "/")
    );
}

export function stagedDestination(path: string, documentId: string) {
    const parts = path.split("/");

    for (const [index, part] of parts.entries()) {
        if (!part.includes(" (conflict " + documentId + ")")) {
            continue;
        }

        const source = conflictSource(path, index, documentId);
        if (source !== path) {
            return source;
        }
    }

    return undefined;
}

export function conflictSource(
    path: string,
    index?: number,
    documentId?: string
) {
    const parts = path.split("/");
    const i = index ?? parts.length - 1;
    const part = parts[i];

    if (!part) {
        return path;
    }

    const ext = i === parts.length - 1 ? posix.extname(part) : "";
    const stem = ext ? part.slice(0, -ext.length) : part;
    parts[i] =
        stem.replace(
            / \(conflict ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\)(?: \([0-9]+\))?$/iu,
            (suffix, id: string) =>
                documentId === undefined || id === documentId ? "" : suffix
        ) + ext;

    return parts.join("/");
}

// An authored sequence may coalesce. A return to older bytes requires a
// separate user save. Keep partial settlements in the same window until
// every writer has joined, including a writer with an outstanding receipt.
function recordSaveOrder(
    changes: Change[],
    ledger: Ledger,
    through: number,
    merges: Map<string, Map<string, Map<string, string>>>
) {
    const paths = new Map<string, Change[]>();

    for (const change of changes) {
        if (change.owner === undefined) {
            continue;
        }

        const saves = paths.get(change.path) ?? [];
        saves.push(change);
        paths.set(change.path, saves);
    }

    for (const [path, saves] of paths) {
        const results = merges.get(path);
        const writers = new Map<string, string[]>();

        for (const { owner, value, offered, carried } of saves) {
            if (owner !== undefined && value && offered && !carried) {
                const hashes = writers.get(owner) ?? [];
                hashes.push(digest(value));
                writers.set(owner, hashes);
            }
        }

        if (writers.size) {
            (ledger.orderedSaves ??= []).push({
                path,
                since: saves[0]!.since,
                through,
                ...(results && { merges: new Map(results) }),
                moved: saves.some((save) => save.from !== undefined),
                writers
            });
        }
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

    if (current.equals(value) || current.equals(base)) {
        return value;
    }

    if (value.equals(base)) {
        return current;
    }

    // Find a cut in the base with one whole change on each side. The
    // expected result is the edited prefix followed by the edited suffix.
    const original = Array.from(base.toString());
    const sides = [value, current].map((buffer) => {
        const chars = Array.from(buffer.toString());
        const first = original.findIndex((ch, i) => chars[i] !== ch);
        const prefix = first < 0 ? original.length : first;

        let suffix = 0;
        const limit = Math.min(original.length, chars.length) - prefix;
        while (
            suffix < limit &&
            chars.at(-1 - suffix) === original.at(-1 - suffix)
        ) {
            suffix++;
        }

        return { chars, prefix, suffix };
    });

    for (const before of sides) {
        for (const after of sides) {
            const cut = original.length - before.suffix;
            if (
                before === after ||
                cut > after.prefix ||
                (before.prefix === cut &&
                    after.prefix === cut &&
                    after.suffix === before.suffix)
            ) {
                continue;
            }

            return Buffer.from(
                before.chars
                    .slice(0, before.chars.length - before.suffix)
                    .join("") + after.chars.slice(cut).join("")
            );
        }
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

    for (const [candidate, value] of actual.files) {
        if (
            candidate !== path &&
            (authored.files.has(candidate) ||
                conflictSource(candidate) !== path)
        ) {
            continue;
        }

        const index = needed.findIndex((v) => v.equals(value));

        if (index >= 0) {
            const [match] = needed.splice(index, 1);
            assert(match);
            tree.write(candidate, match);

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

function mergeable(path: string, base: Buffer, value: Buffer, current: Buffer) {
    return (
        /\.(md|markdown|txt)$/iu.test(path) &&
        [base, value, current].every(
            (b) => b.length <= 16 * 1024 && isUtf8(b) && !b.includes(0)
        ) &&
        !(
            base.length &&
            [value, current].every(
                (side) =>
                    side.length > base.length &&
                    side.subarray(0, base.length).equals(base) &&
                    side.subarray(-base.length).equals(base)
            )
        )
    );
}
