import { posix } from "path";
import {
    parseRelativePath,
    type DocumentId,
    type RelativePath
} from "../domain";
import { SyncError } from "../errors/errors";
import type { FilePlan } from "../sync-operations/file-plan";
import type { Manifest } from "../sync-operations/manifest";
import { planMoves } from "../sync-operations/moves";
import { describeWrite, SyncType } from "../tracing/sync-history";
import { PathIndex } from "../utils/portable-path";
import type { FileBatch } from "./file-apply";
import {
    removeEmptyParents,
    resolveDestination,
    resolveIncoming
} from "./file-paths";
import { FileKind } from "./filesystem-operations";
import { moveFile } from "./rename";
import { deleteFile } from "./streams";

interface PendingMove {
    id: DocumentId;
    from: RelativePath | undefined;
    to: RelativePath;
}

export async function applyPathChanges(
    batch: FileBatch,
    { pathChanges, creates }: FilePlan,
    manifest: Manifest
): Promise<Manifest> {
    const { context, journal, files } = batch;
    const { fs, signal } = context;
    const moves: PendingMove[] = [];
    const retained = new PathIndex();
    const blockedIds = new Set(manifest.blockedIds);

    function retain(id: DocumentId, path: RelativePath): void {
        retained.reserve(path);
        blockedIds.add(id);
    }

    for (const change of pathChanges) {
        signal.throwIfAborted();

        const { id, file: doc } = change;
        if (context.deferred.reasons.has(id)) {
            retain(id, doc.path);
            continue;
        }

        const info = await fs.stat(doc.path);
        signal.throwIfAborted();

        if (info?.kind !== FileKind.File) {
            throw SyncError.localChange(doc.path);
        }

        if (change.kind === "move") {
            moves.push({ id, from: doc.path, to: change.to });
            continue;
        }

        await journal.beginFile(id, { kind: "delete" });

        try {
            await deleteFile(fs, doc.path, doc.observedHash);
            await removeEmptyParents(fs, doc.path);
        } catch (error) {
            context.deferred.storage(id, doc.path, error);
            retain(id, doc.path);
            continue;
        }

        await journal.finishFile(id, undefined);
        files.changes.set(id, {
            type: SyncType.DELETE,
            relativePath: doc.path
        });
    }

    if (!moves.length && blockedIds.size === manifest.blockedIds.size) {
        return manifest;
    }

    // A failed move can also block a new download at its source.
    for (const { id, path } of creates) {
        moves.push({ id, from: undefined, to: path });
    }

    const plan = planMoves(moves, true);

    for (const move of moves) {
        if (retained.conflicts(move.to)) {
            plan.block(move);
        }
    }

    for (const { move, park } of plan.steps) {
        signal.throwIfAborted();

        if (plan.blocked.has(move)) {
            continue;
        }

        const incoming = manifest.remoteDocs[move.id]?.path === move.to;
        const moved = await applyMove(batch, move, park, incoming);

        if (!moved) {
            plan.block(move);
        }
    }

    for (const { id } of plan.blocked) {
        blockedIds.add(id);
        context.deferred.dependent(id);
    }

    return { ...manifest, blockedIds };
}

async function applyMove(
    { context: { fs, signal, deferred }, journal, paths, files }: FileBatch,
    { id, from, to }: PendingMove,
    park: boolean,
    incoming: boolean
): Promise<boolean> {
    if (from === undefined) {
        return true;
    }

    const defer = (error: unknown): void => {
        deferred.storage(id, to, error);
    };

    const destination =
        incoming && !park
            ? await resolveIncoming(
                  fs,
                  paths,
                  id,
                  to,
                  files.movedDirectories,
                  signal
              ).catch(defer)
            : await resolveDestination(
                  fs,
                  paths,
                  id,
                  park ? parseRelativePath(posix.basename(from)) : to,
                  park
              ).catch(defer);

    if (!destination) {
        return false;
    }

    signal.throwIfAborted();

    // A parked incoming file must still follow the server after a restart.
    const remotePath = incoming ? destination.path : undefined;
    const moved = await moveFile(
        fs,
        journal,
        id,
        destination,
        remotePath,
        defer
    );

    if (moved && !park) {
        paths[id] = destination.path;
        files.changes.set(id, describeWrite(from, destination.path));
    }

    return moved;
}
