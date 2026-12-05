import { Random } from "../../test-support/random";
import type { AdversarialScenario } from "./scenarios";
import type { Mutation } from "./model";
import { conflictPath } from "./histories";

export function generateAdversarialScenario(
    random: Random,
    family: number,
    writer: number,
    peer: number,
    prefix: string,
    key: () => string,
    filesystem: "memory" | "node"
): AdversarialScenario {
    const first = key(),
        second = key();
    const initial: Extract<Mutation, { type: "create" }>[] = [
        {
            type: "create",
            key: first,
            path: `${prefix}/base.md`,
            content: [255, 1, 0]
        },
        {
            type: "create",
            key: second,
            path: `${prefix}/editor.md`,
            content: [255, 2, 0]
        }
    ];
    const setup = { writer, peer, initial };
    const binary = () => [255, random.int(256), 0, random.int(256)];
    const revisions = () =>
        Array.from({ length: 3 + random.int(6) }, (_, index) =>
            index % 2 ? binary() : `revision ${prefix} ${index}\n日本語\r\n`
        );
    if (family === 24 || family === 25)
        return {
            ...setup,
            type: "pipeline",
            revisions: revisions(),
            peerRevisions: revisions(),
            path: `${prefix}/renamed.bin`,
            point: random.pick(["before", "after"]),
            drops: 2 + random.int(4),
            delayed: family === 24 && !!random.int(2),
            liveReset: family === 25,
            ...(family === 25 && random.int(2)
                ? { saveFailures: random.pick(["before", "durable"] as const) }
                : {}),
            ...(random.int(3) === 0 ? { resetServer: "hard" as const } : {})
        };
    if (family === 26) {
        const mode = random.int(4);
        initial[0].content = mode === 0 ? binary() : "header\nBASE\nfooter\n";
        return {
            ...setup,
            type: "classification",
            local: mode === 1 ? binary() : "header\nLOCAL\nfooter\n",
            remote: mode === 2 ? binary() : "header\nREMOTE\nfooter\n",
            path: `${prefix}/classified.${mode === 3 ? "bin" : random.pick(["md", "txt"])}`,
            drops: 2 + random.int(3)
        };
    }
    if (family === 27) {
        const limit = random.pick([32, 64, 255, 1024]);
        return {
            ...setup,
            type: "limits",
            limit,
            local: Array.from({ length: limit + 1 }, (_, i) =>
                i % 2 ? 255 : 1
            ),
            remote: Array.from({ length: limit + 17 }, (_, i) =>
                i % 2 ? 255 : 2
            ),
            path: `${prefix}/remote-moved.bin`,
            reset: random.pick(["soft", "hard"])
        };
    }
    if (family === 28 || family === 29) {
        const variant = random.int(6);
        const point = [
            "read:snapshot:$old",
            "before:mkdir:$new",
            "before:write:$old",
            "durable:write:$old",
            "before:rename:$old->$new",
            "before:unlink:$old"
        ][variant];
        const target =
            variant === 1 ? `${prefix}/new-parent` : `${prefix}/moved.md`;
        const destination = variant === 1 ? `${target}/moved.md` : target;
        const operation =
            variant === 1 || variant === 4
                ? "rename"
                : variant === 5
                  ? "delete"
                  : "write";
        return {
            ...setup,
            type: "application",
            operation,
            point,
            content: binary(),
            path: variant === 1 ? target : destination,
            drops: 2 + random.int(3),
            editor:
                family === 28
                    ? {
                          type: "rename",
                          oldPath: initial[1].path,
                          newPath: `${prefix}/editor-moved.bin`
                      }
                    : variant % 2
                      ? { type: "delete", path: initial[1].path }
                      : {
                            type: "write",
                            path: initial[1].path,
                            content: binary()
                        }
        };
    }
    if (family === 30 && filesystem === "node")
        return {
            ...setup,
            type: "native-crash",
            point: random.pick([
                "native:truncated",
                "native:partial-write",
                "native:copied",
                "native:unlinked"
            ]),
            content: Array.from(
                { length: 257 + random.int(1024) },
                (_, index) => (index % 3 ? random.int(256) : 255)
            ),
            path: `${prefix}/native-moved.bin`,
            recoveryCrashes: 1 + random.int(3),
            loadFailures: 1 + random.int(3)
        };
    const mode = random.int(filesystem === "node" ? 5 : 7);
    let wanted = [
        `${prefix}/CON.md`,
        `${prefix}/bad?.md`,
        `${prefix}/trail. `,
        `${prefix}/Deep/Branch/file.bin`,
        `${prefix}/aux /COM¹/note.bin`,
        `${prefix}/${"🦊é".repeat(90)}.md`,
        `${prefix}/stem.${"界".repeat(120)}`
    ][mode];
    // Existing directory spelling is retained by case-insensitive native disks.
    // In-memory histories cover ancestor aliases without that OS constraint.
    if (mode === 3 && filesystem === "node")
        wanted = `${prefix}/deep/branch/blocker?.bin`;
    initial[0].path = conflictPath(wanted, second, []);
    if (mode === 3 && filesystem === "memory")
        initial[0].path = `${prefix}/deep/branch/blocker.bin`;
    return {
        ...setup,
        type: "namespace",
        wanted,
        blockers: 2 + random.int(4),
        drops: 2 + random.int(3)
    };
}
