import assert from "node:assert/strict";
import type {
    ExpectedDocument,
    TestStep
} from "../../deterministic-tests/src/test-definition";
import type { Mutation, ReferenceModel } from "./model";

export interface Branch {
    client: number;
    actions: Mutation[];
}
export interface PartitionRound {
    branches: Branch[];
    resetClient?: { client: number; mode: "soft" | "hard" };
    resetServer?: "soft" | "hard";
}
export interface ReconnectFault {
    client: number;
    drop?: {
        kind: "create" | "content" | "manifest";
        point: "before" | "after";
        count?: number;
    };
    crash?: "create" | "manifest";
    recoveryCrashes?: number;
    loadFailures?: number;
}
export type History =
    | {
          type: "partition";
          offline: number[];
          rounds: PartitionRound[];
          reconnect: number[];
          manifestRace?: boolean;
          faults?: ReconnectFault[];
      }
    | {
          type: "ignored";
          client: number;
          key: string;
          local: Mutation[];
          remote: Branch;
          reset?: "soft" | "hard";
          limitBytes?: number;
      };

export const fold = (path: string): string =>
    path.normalize("NFD").toLowerCase().toUpperCase().normalize("NFC");
const equal = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
const size = (part: string): number =>
    Buffer.byteLength(part.replace(/\{\{[^}]+\}\}/g, "0".repeat(36)));

// Independent namespace oracle. Resolve collisions at the first conflicting
// component; symbolic identities stand in for UUIDs chosen by the real clients.
function collisionAt(path: string, other: string): number | undefined {
    const left = path.split("/"),
        right = other.split("/");
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
        if (fold(left[i]) !== fold(right[i])) return undefined;
        if (
            left[i] !== right[i] ||
            i === left.length - 1 ||
            i === right.length - 1
        )
            return i;
    }
    return undefined;
}
const truncate = (text: string, budget: number): string => {
    let result = "";
    for (const character of text) {
        if (size(result + character) > budget) break;
        result += character;
    }
    return result;
};
const sanitize = (text: string): string => {
    let result =
        text
            .normalize("NFC")
            .replace(/[<>:"\\|?*\p{Cc}]/gu, "_")
            .replace(/[ .]+$/u, "_") || "_";
    if (
        /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/u.test(
            result.split(".")[0].trimEnd().toUpperCase()
        )
    )
        result = "_" + result;
    return result;
};
const fit = (component: string, suffix: string, file: boolean): string => {
    const dot = file ? component.lastIndexOf(".") : -1;
    const split = dot > 0 ? dot : component.length;
    const extension = truncate(component.slice(split), 64);
    return sanitize(
        truncate(component.slice(0, split), 255 - size(suffix + extension)) +
            suffix +
            extension
    );
};
export function conflictPath(
    path: string,
    key: string,
    occupied: string[]
): string {
    const original = path.split("/").map((part, index, parts) => {
        const portable = sanitize(part);
        return size(portable) > 255
            ? fit(
                  portable,
                  ` (conflict {{${key}}})`,
                  index === parts.length - 1
              )
            : portable;
    });
    if (fold(original[0]) === ".VAULT-LINK-SYNC")
        original[0] = "_" + original[0];
    let candidate = original.join("/");
    for (let attempt = 0; attempt < 1000; attempt++) {
        const currentPath = candidate;
        const collisions = occupied.flatMap((other) => {
            const index = collisionAt(currentPath, other);
            return index === undefined ? [] : [index];
        });
        if (!collisions.length) return candidate;
        const at = Math.min(...collisions);
        const parts = candidate.split("/");
        const component = original[at];
        const suffix = ` (conflict {{${key}}})${attempt ? ` (${attempt})` : ""}`;
        parts[at] = fit(component, suffix, at === original.length - 1);
        candidate = parts.join("/");
    }
    throw new Error("Independent conflict allocation did not terminate");
}

/** Per-ID three-way policy with an exact binary first-committed-winner oracle.
 * Histories use invalid UTF-8 for competing replacements. We never call the
 * production namespace allocator or text merge implementation. */
export function mergeReplica(
    base: ReferenceModel,
    local: ReferenceModel,
    remote: ReferenceModel
): ExpectedDocument[] {
    const proposed: ExpectedDocument[] = [];
    for (const key of new Set([
        ...base.documents.keys(),
        ...local.documents.keys(),
        ...remote.documents.keys()
    ])) {
        const b = base.documents.get(key),
            l = local.documents.get(key),
            r = remote.documents.get(key);
        const path = r?.path === b?.path ? l?.path : r?.path;
        if (path === undefined) continue;
        const value = l && (!r || equal(r.content, b?.content)) ? l : r;
        assert(value, "Missing content for an expected namespace member");
        if (
            l &&
            r &&
            !equal(l.content, b?.content) &&
            !equal(r.content, b?.content) &&
            !equal(l.content, r.content)
        )
            assert(
                Array.isArray(l.content) && Array.isArray(r.content),
                "Concurrent arbitrary text requires an explicit merge oracle"
            );
        proposed.push({ ...structuredClone(value), key, path });
    }
    // Canonical remote claimants retain their paths. Local paths are unique
    // before merging, so remote priority determines every generated collision.
    proposed.sort(
        (a, b) =>
            Number(remote.documents.get(b.key)?.path === b.path) -
            Number(remote.documents.get(a.key)?.path === a.path)
    );
    const occupied: string[] = [];
    for (const doc of proposed) {
        doc.path = conflictPath(doc.path, doc.key, occupied);
        occupied.push(doc.path);
    }
    return proposed;
}

type EmitMutation = (
    action: Mutation,
    client: number,
    state: ReferenceModel
) => void;

export function compileHistory(
    model: ReferenceModel,
    history: History,
    clients: number,
    steps: TestStep[],
    emit: EmitMutation
): void {
    const validClient = (client: number): void => {
        assert(
            Number.isInteger(client) && client >= 0 && client < clients,
            "Invalid history client"
        );
    };
    const serverCheck = (): void => {
        steps.push({
            type: "assert-server-documents",
            expected: model.expected()
        });
    };
    const localCheck = (client: number, state: ReferenceModel): void => {
        steps.push({
            type: "assert-local-files",
            client,
            expected: state.expected()
        });
    };
    const created = new Set<string>();
    const mutate = (branch: Branch, state: ReferenceModel): void => {
        validClient(branch.client);
        for (const action of branch.actions) {
            assert(
                action.type !== "pair" && action.type !== "concurrent",
                "Nested multi-writer actions are invalid"
            );
            if (action.type === "create") {
                assert(
                    !created.has(action.key) &&
                        !model.documents.has(action.key),
                    "History reused a document key"
                );
                created.add(action.key);
            }
            emit(action, branch.client, state);
        }
    };
    if (history.type === "ignored") {
        validClient(history.client);
        assert(
            history.remote.client !== history.client,
            "Ignored history needs a distinct remote writer"
        );
        const base = model.fork(),
            local = model.fork(),
            remote = model.fork();
        const { path } = model.get(history.key);
        assert(
            !Array.from(path.replace(/\{\{[^}]+\}\}/g, "id")).some(
                (character) => "[]{}*?!".includes(character)
            ),
            "Ignored history needs a literal glob path"
        );
        assert(
            history.local.every(
                (action) =>
                    (action.type === "write" ||
                        action.type === "atomic-write") &&
                    action.key === history.key
            ),
            "Ignored local actions must edit the protected file"
        );
        assert(
            history.remote.actions.every(
                (action) =>
                    (action.type === "write" ||
                        action.type === "delete" ||
                        (action.type === "rename" &&
                            action.replace !== true)) &&
                    action.key === history.key
            ),
            "Ignored remote actions must update, move or delete the protected file"
        );
        for (let client = 0; client < clients; client++)
            steps.push({ type: "disable-sync", client });
        steps.push({
            type: "set-settings",
            client: history.client,
            settings:
                history.limitBytes === undefined
                    ? { ignorePatterns: ["**/*.vault-link-editor-tmp", path] }
                    : { maxFileSizeMB: history.limitBytes / (1024 * 1024) }
        });
        steps.push({ type: "watch-uploads", client: history.client });
        mutate({ client: history.client, actions: history.local }, local);
        // The protected client remains enabled while the peer publishes remote
        // writes, moves or deletions. Its visible bytes must stay unchanged.
        steps.push({ type: "enable-sync", client: history.client });
        mutate(history.remote, remote);
        steps.push({ type: "enable-sync", client: history.remote.client });
        model.replace(remote.expected());
        steps.push({ type: "sync", client: history.client });
        if (history.reset)
            steps.push({
                type: "reset-client",
                client: history.client,
                mode: history.reset
            });
        localCheck(history.client, local);
        serverCheck();
        steps.push({ type: "assert-no-uploads", client: history.client });
        const merged = mergeReplica(base, local, model);
        steps.push({
            type: "set-settings",
            client: history.client,
            settings:
                history.limitBytes === undefined
                    ? { ignorePatterns: ["**/*.vault-link-editor-tmp"] }
                    : { maxFileSizeMB: 10 }
        });
        model.replace(merged);
        for (let client = 0; client < clients; client++)
            steps.push({ type: "enable-sync", client });
        model.reserve(created);
        return;
    }

    assert(history.rounds.length > 0, "Empty partition history");
    assert(
        new Set(history.offline).size === history.offline.length &&
            history.offline.length > 0,
        "Invalid offline set"
    );
    assert(
        new Set(history.reconnect).size === history.offline.length &&
            history.reconnect.every((client) =>
                history.offline.includes(client)
            ),
        "Reconnect order must contain every offline client exactly once"
    );
    const offline = new Set(history.offline);
    const reconnectFault = (client: number): void => {
        const fault = history.faults?.find((fault) => fault.client === client);
        if (fault?.drop)
            steps.push({ type: "drop-response", client, ...fault.drop });
        if (fault?.crash) {
            assert(
                !fault.drop,
                "A reconnect cannot both drop and crash its first request"
            );
            steps.push({
                type: "crash-client",
                client,
                at: { stopAt: fault.crash }
            });
            for (let index = 0; index < (fault.recoveryCrashes ?? 0); index++)
                steps.push({
                    type: "crash-recovery",
                    client,
                    loadFailures: fault.loadFailures,
                    at: { stopAt: fault.crash }
                });
            steps.push({ type: "restart-client", client });
        }
    };
    assert(
        new Set(history.faults?.map((fault) => fault.client)).size ===
            (history.faults?.length ?? 0),
        "Duplicate reconnect fault client"
    );
    for (const fault of history.faults ?? [])
        assert(
            offline.has(fault.client),
            "Reconnect fault needs an offline client"
        );
    const replicas = Array.from({ length: clients }, () => model.fork());
    const bases = Array.from({ length: clients }, () => model.fork());
    for (const client of offline) {
        validClient(client);
        steps.push({ type: "disable-sync", client });
    }
    const observe = (): void => {
        for (let client = 0; client < clients; client++) {
            if (!offline.has(client)) {
                steps.push({ type: "sync", client });
                replicas[client].replace(model.expected());
                bases[client].replace(model.expected());
            }
            localCheck(client, replicas[client]);
        }
        serverCheck();
    };
    for (const round of history.rounds) {
        assert(round.branches.length > 0, "Empty partition round");
        for (const branch of round.branches) {
            validClient(branch.client);
            if (!offline.has(branch.client))
                steps.push({ type: "disable-sync", client: branch.client });
            mutate(branch, replicas[branch.client]);
            if (!offline.has(branch.client)) {
                const merged = mergeReplica(
                    bases[branch.client],
                    replicas[branch.client],
                    model
                );
                steps.push({ type: "enable-sync", client: branch.client });
                model.replace(merged);
                for (let client = 0; client < clients; client++)
                    if (!offline.has(client)) {
                        steps.push({ type: "sync", client });
                        replicas[client].replace(model.expected());
                        bases[client].replace(model.expected());
                    }
            }
        }
        if (round.resetClient) {
            validClient(round.resetClient.client);
            steps.push({ type: "reset-client", ...round.resetClient });
        }
        if (round.resetServer)
            steps.push({ type: "reset-server", mode: round.resetServer });
        observe();
    }
    let order = [...history.reconnect];
    if (history.manifestRace === true) {
        assert(order.length >= 2, "A manifest race needs two offline writers");
        const [held, winner] = order;
        reconnectFault(held);
        reconnectFault(winner);
        assert(
            !equal(
                replicas[held].expected().map((doc) => [doc.key, doc.path]),
                bases[held].expected().map((doc) => [doc.key, doc.path])
            ),
            "Manifest race must change the held client's namespace"
        );
        steps.push(
            {
                type: "hold-request",
                client: held,
                kind: "manifest",
                point: "before"
            },
            { type: "enable-sync", client: held, wait: false },
            { type: "wait-for-request", client: held }
        );
        const first = mergeReplica(bases[winner], replicas[winner], model);
        steps.push({ type: "enable-sync", client: winner });
        model.replace(first);
        const second = mergeReplica(bases[held], replicas[held], model);
        steps.push(
            { type: "release-request", client: held },
            { type: "sync", client: held }
        );
        model.replace(second);
        steps.push({
            type: "assert-response",
            client: held,
            kind: "manifest",
            responseType: "StaleBase",
            sinceCheckpoint: true
        });
        offline.delete(held);
        offline.delete(winner);
        order = order.slice(2);
        observe();
    }
    for (const client of order) {
        const merged = mergeReplica(bases[client], replicas[client], model);
        reconnectFault(client);
        steps.push({ type: "enable-sync", client });
        model.replace(merged);
        offline.delete(client);
        observe();
    }
    model.reserve(created);
}
