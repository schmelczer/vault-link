import assert from "node:assert/strict";
import {
    blocksReplacement,
    conflictSource,
    stagedDestination
} from "./expectations.ts";
import type { Attempt, Ledger } from "./types.ts";

export interface NameChange {
    sequence: number;
    owner?: string;
    documentId?: string;
    path: string;
    since: number;
    deleted: boolean;
    from?: string;
    replace?: boolean;
}

export interface NameWindow {
    through: number;
    changes: NameChange[];
}

interface StagedUpload {
    blockers: string[];
    destination: string;
    upload: Attempt;
}

// Match user actions to committed events, even when their acknowledgements
// were lost. A move may collapse several edges. Each edge can be used once.
export function checkNames(
    events: ReadonlyMap<number, Attempt>,
    ledger: Ledger
) {
    if (!ledger.names) {
        return;
    }

    const live = new Map<string, string>();
    const staged = new Map<string, StagedUpload>();
    let index = 0;
    const consumed = new Set<NameChange>();
    const removed = new Set<NameChange>();

    for (const [version, attempt] of [...events].sort(([a], [b]) => a - b)) {
        const { documentId, request, authoredThrough } = attempt;
        const previous = live.get(documentId);
        const path = request.path;

        if (
            previous === undefined ||
            (previous === path && request.hash !== undefined)
        ) {
            assert(path !== null, "deletion without prior name");

            if (
                previous === undefined &&
                request.hash !== undefined &&
                request.parentVersionId === null
            ) {
                const destination = stagedDestination(path, documentId);
                if (destination) {
                    const blockers = [...live]
                        .filter(([, name]) =>
                            blocksReplacement(name, destination)
                        )
                        .map(([id]) => id);

                    if (blockers.length) {
                        staged.set(documentId, {
                            blockers,
                            destination,
                            upload: attempt
                        });
                    }
                }
            }

            live.set(documentId, path);
            continue;
        }

        while (ledger.names[index] && ledger.names[index]!.through < version) {
            index++;
        }

        const available: NameChange[] = (
            ledger.names[index]?.changes ?? []
        ).filter((change) => {
            if (
                (change.owner &&
                    attempt.actor &&
                    change.owner !== attempt.actor) ||
                (change.documentId &&
                    change.documentId !== documentId &&
                    !change.replace) ||
                change.since >= version ||
                (authoredThrough !== undefined &&
                    change.sequence > authoredThrough)
            ) {
                return false;
            }

            // A replacement can supply both edges. An ordinary unlink
            // used to infer a move has spent its one deletion.
            if (change.replace) {
                return !(path === null ? removed : consumed).has(change);
            }

            return !removed.has(change) && !consumed.has(change);
        });

        if (path === null) {
            const removal = available.find(
                (change) =>
                    change.path === previous &&
                    (change.deleted || change.replace)
            );
            assert(
                removal,
                "unexplained deletion of " + previous + " at " + version
            );

            removed.add(removal);
            staged.delete(documentId);
            live.delete(documentId);
            continue;
        }

        assert(previous !== path, "redundant rename at " + version);

        // Only the creator may finish a staged write. The blocker must
        // have existed during its upload and been removed in the meantime.
        const stage = staged.get(documentId);
        staged.delete(documentId);

        if (
            stage &&
            stage.upload.actor === attempt.actor &&
            stage.upload.request.path === previous &&
            stage.destination === path &&
            request.hash === undefined &&
            stage.blockers.every((id) => !live.has(id))
        ) {
            const creation = available.find(
                (change) =>
                    !change.deleted &&
                    change.path === path &&
                    change.from === undefined &&
                    change.sequence <= (stage.upload.authoredThrough ?? 0)
            );

            if (creation) {
                consumed.add(creation);
                live.set(documentId, path);
                continue;
            }
        }

        const edges = moves(available, previous, path);
        assert(
            edges,
            "unexplained rename " + previous + " -> " + path + " at " + version
        );

        for (const edge of edges) {
            consumed.add(edge);
        }

        live.set(documentId, path);
    }
}

function moves(changes: NameChange[], from: string, to: string) {
    const chain: NameChange[] = [];
    let current = from;

    for (const change of changes) {
        if (change.from === current) {
            chain.push(change);
            current = change.path;

            if (
                current === to ||
                (change.replace && conflictSource(to) === current)
            ) {
                return chain;
            }
        }
    }

    // Discovery may infer a rename from an unlink and a separate creation.
    const removal = changes.find(
        (change) => change.deleted && change.path === from
    );
    const creation = changes.find(
        (change) =>
            !change.deleted && change.from === undefined && change.path === to
    );

    return removal && creation ? [removal, creation] : undefined;
}
