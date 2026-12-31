import assert from "node:assert/strict";
import type { CapturedWrite, Step } from "./types.ts";

interface Counter {
    actor: string;
    id: string;
    path?: string;
    count: number;
}

// A busy vault can advance its head forever while one document stalls.
// Count repeated successful transfers and identical rejected operations.
export class Progress {
    private readonly repeats = new Map<string, Counter>();
    private readonly committed = new Map<string, number>();

    action(step: Step) {
        const [op, actor] = step;

        if (op === "restore") {
            this.committed.clear();
            this.repeats.clear();
        } else if (op === "server" || op === "storage") {
            this.repeats.clear();
        } else if (
            [
                "network",
                "settings",
                "start",
                "kill",
                "reload",
                "powerloss",
                "reset",
                "pause",
                "resume"
            ].includes(op)
        ) {
            this.restart(String(actor));
        } else if (
            [
                "write",
                "atomic",
                "edit",
                "move",
                "competing-move",
                "discard-sibling",
                "remove",
                "rmdir",
                "mkdir"
            ].includes(op)
        ) {
            const paths =
                op === "move" || op === "competing-move"
                    ? [step[2], step[3]]
                    : [step[2]];

            for (const [key, counter] of this.repeats) {
                const path = counter.path;

                if (
                    counter.actor === actor &&
                    path &&
                    paths.some((p) => path === p || path.startsWith(p + "/"))
                ) {
                    this.repeats.delete(key);
                }
            }
        }
    }

    restart(actor: string) {
        for (const [key, counter] of this.repeats) {
            if (counter.actor === actor) {
                this.repeats.delete(key);
            }
        }
    }

    accepted(id: string, version: number) {
        if (version <= (this.committed.get(id) ?? 0)) {
            return;
        }

        this.committed.set(id, version);

        for (const [key, counter] of this.repeats) {
            if (counter.id === id) {
                this.repeats.delete(key);
            }
        }
    }

    downloaded(actor: string, id: string, version: number, path?: string) {
        this.count(actor, id, "download", [version], path);
    }

    conflict(actor: string, id: string, request: CapturedWrite) {
        this.count(
            actor,
            id,
            "conflict cycle",
            [],
            request.path ?? undefined,
            12
        );
        this.count(
            actor,
            id,
            "conflict",
            [request.parentVersionId, request.path, request.hash],
            request.path ?? undefined
        );
    }

    private count(
        actor: string,
        id: string,
        kind: string,
        operation: unknown[],
        path?: string,
        limit = 6
    ) {
        const key = JSON.stringify([actor, id, kind, ...operation]);
        const counter = this.repeats.get(key) ?? {
            actor,
            id,
            count: 0,
            ...(path && { path })
        };

        this.repeats.set(key, counter);
        assert(
            ++counter.count <= limit,
            "repeated " + kind + " without progress " + key
        );
    }
}
