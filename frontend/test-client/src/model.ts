import assert from "node:assert/strict";
import type {
    ExpectedDocument,
    TestStep
} from "../../deterministic-tests/src/test-definition";
import type { CrashWorkerInput } from "../../deterministic-tests/src/crash-worker";
import type { RequestKind } from "../../test-support/network";
import { compileHistory, conflictPath, type History } from "./histories";
import { compileScenario, type AdversarialScenario } from "./scenarios";

export const EDITOR_TEMP_PATTERN = "**/*.vault-link-editor-tmp";

export type Content = string | number[];
export type Mutation =
    | { type: "create"; key: string; path: string; content: Content }
    | { type: "write"; key: string; content: Content }
    | { type: "atomic-write"; key: string; content: Content; temporary: string }
    | { type: "rename"; key: string; path: string; replace?: boolean }
    | { type: "delete"; key: string }
    | { type: "swap"; key: string; other: string; temporary: string }
    | {
          type: "pair";
          key: string;
          other: string;
          peer: number;
          path: string;
          peerPath?: string;
          content: Content;
          peerContent: Content;
      }
    | {
          type: "concurrent";
          key: string;
          writes: { client: number; content: Content }[];
          expected: Content[];
      };
export interface Epoch {
    writer: number;
    online?: boolean;
    actions: Mutation[];
    history?: History;
    scenario?: AdversarialScenario;
    resetClient?: "soft" | "hard";
    resetServer?: "soft" | "hard";
    resetAfter?: boolean;
    tail?: Mutation[];
    hold?: { kind: RequestKind; point: "before" | "after" };
    contender?: number;
    drop?: { kind: RequestKind; point: "before" | "after"; count?: number };
    crash?: Pick<CrashWorkerInput, "stopAt" | "stopAtBoundary">;
    serverCrash?: boolean;
    delayedTail?: boolean;
    saveFailure?: "before" | "durable";
    download?: {
        peer: number;
        actions: Mutation[];
        crashPath: string;
        point: "before" | "visible" | "durable";
    };
}
export interface Program {
    clients: number;
    initial: Extract<Mutation, { type: "create" }>[];
    epochs: Epoch[];
    cacheBytes: number;
    filesystem?: "memory" | "node";
    runtime?: "inline" | "worker";
    bootstrap?: {
        expected?: {
            key: string;
            content: Content;
            alternatives?: Content[];
        }[];
        ignored?: {
            client: number;
            keys: string[];
            preserveAs: Record<string, string>;
        };
        downloadEdit?: { client: number; key: string; content: Content };
        locals: {
            client: number;
            documents: Extract<Mutation, { type: "create" }>[];
        }[];
    };
}

/** The oracle only evaluates editor intent. It never imports sync/merge code or
 * reads an implementation result. Compilation is also used after shrinking:
 * removing an action recomputes every subsequent expected state. */
export class ReferenceModel {
    public readonly documents = new Map<string, ExpectedDocument>();
    private readonly used = new Set<string>();
    public fork(): ReferenceModel {
        const copy = new ReferenceModel();
        for (const key of this.used) copy.used.add(key);
        for (const [key, doc] of this.documents)
            copy.documents.set(key, structuredClone(doc));
        return copy;
    }
    public replace(documents: ExpectedDocument[]): void {
        this.documents.clear();
        for (const doc of documents) {
            this.used.add(doc.key);
            this.documents.set(doc.key, structuredClone(doc));
        }
    }
    public reserve(keys: Iterable<string>): void {
        for (const key of keys) this.used.add(key);
    }
    public get(key: string): ExpectedDocument {
        const doc = this.documents.get(key);
        assert(doc, `Invalid program: missing document ${key}`);
        return doc;
    }
    public add(key: string, path: string, content: Content): void {
        path = path.normalize("NFC");
        assert(!this.used.has(key), `Invalid program: reused key ${key}`);
        assert(
            ![...this.documents.values()].some((d) => d.path === path),
            `Invalid program: occupied path ${path}`
        );
        this.used.add(key);
        this.documents.set(key, {
            key,
            path,
            content: structuredClone(content)
        });
    }
    public apply(action: Mutation): void {
        switch (action.type) {
            case "create":
                this.add(action.key, action.path, action.content);
                break;
            case "pair": {
                this.add(
                    action.key,
                    action.path.normalize("NFC"),
                    action.content
                );
                const path = action.peerPath ?? action.path;
                const dot = path.lastIndexOf(".");
                const split =
                    dot > path.lastIndexOf("/") + 1 ? dot : path.length;
                this.add(
                    action.other,
                    `${path.slice(0, split)} (conflict {{${action.other}}})${path.slice(split)}`.normalize(
                        "NFC"
                    ),
                    action.peerContent
                );
                break;
            }
            case "atomic-write":
            case "write": {
                const doc = this.get(action.key);
                doc.content = structuredClone(action.content);
                delete doc.alternatives;
                break;
            }
            case "rename": {
                if (action.replace)
                    for (const [key, doc] of this.documents)
                        if (
                            key !== action.key &&
                            doc.path === action.path.normalize("NFC")
                        )
                            this.documents.delete(key);
                assert(
                    ![...this.documents.values()].some(
                        (d) =>
                            d.key !== action.key &&
                            d.path === action.path.normalize("NFC")
                    ),
                    "Invalid program: occupied rename"
                );
                this.get(action.key).path = action.path.normalize("NFC");
                break;
            }
            case "delete":
                this.get(action.key);
                this.documents.delete(action.key);
                break;
            case "swap": {
                const a = this.get(action.key),
                    b = this.get(action.other);
                assert(a !== b, "Invalid program: self swap");
                assert(
                    ![...this.documents.values()].some(
                        (d) => d.path === action.temporary.normalize("NFC")
                    ),
                    "Invalid program: occupied temporary path"
                );
                [a.path, b.path] = [b.path, a.path];
                break;
            }
            case "concurrent": {
                assert(
                    action.expected.length > 0 && action.writes.length >= 2,
                    "Invalid program: empty concurrency oracle"
                );
                const doc = this.get(action.key);
                doc.content = structuredClone(action.expected[0]);
                doc.alternatives = structuredClone(action.expected.slice(1));
                break;
            }
        }
    }
    public expected(): ExpectedDocument[] {
        return structuredClone([...this.documents.values()]);
    }
}

export function compileProgram(program: Program): TestStep[] {
    assert(
        Number.isInteger(program.clients) &&
            program.clients >= 2 &&
            program.clients <= 8,
        "Invalid program: clients"
    );
    assert(
        Number.isFinite(program.cacheBytes) && program.cacheBytes >= 0,
        "Invalid program: cache size"
    );
    assert(
        ["memory", "node"].includes(program.filesystem ?? "memory"),
        "Invalid program: filesystem"
    );
    assert(
        ["inline", "worker"].includes(program.runtime ?? "inline"),
        "Invalid program: runtime"
    );
    const steps: TestStep[] = [];
    const model = new ReferenceModel();
    const all = (type: "enable-sync" | "disable-sync", first = 0) => {
        for (let i = 0; i < program.clients; i++)
            steps.push({ type, client: (first + i) % program.clients });
    };
    const checkpoint = () =>
        steps.push(
            { type: "barrier" },
            { type: "assert-documents", expected: model.expected() }
        );
    const write = (client: number, path: string, content: Content) =>
        steps.push(
            typeof content === "string"
                ? { type: "update", client, path, content }
                : { type: "create-bytes", client, path, bytes: content }
        );
    const mutate = (
        action: Mutation,
        client: number,
        remember: boolean,
        state = model
    ) => {
        switch (action.type) {
            case "create":
                write(client, action.path, action.content);
                if (remember)
                    steps.push({
                        type: "remember-local-identity",
                        client,
                        path: action.path,
                        key: action.key
                    });
                break;
            case "pair":
                assert(
                    remember &&
                        action.peer !== client &&
                        Number.isInteger(action.peer) &&
                        action.peer >= 0 &&
                        action.peer < program.clients,
                    "Invalid program: independent creates must be offline on distinct clients"
                );
                for (const [owner, key, content] of [
                    [client, action.key, action.content],
                    [action.peer, action.other, action.peerContent]
                ] as const) {
                    const path =
                        owner === client
                            ? action.path
                            : (action.peerPath ?? action.path);
                    write(owner, path, content);
                    steps.push({
                        type: "remember-local-identity",
                        client: owner,
                        path,
                        key
                    });
                }
                break;
            case "write":
                write(client, state.get(action.key).path, action.content);
                break;
            case "atomic-write":
                steps.push({
                    type: "atomic-save",
                    client,
                    path: state.get(action.key).path,
                    temporary: action.temporary,
                    content: action.content
                });
                break;
            case "delete":
                steps.push({
                    type: "delete",
                    client,
                    path: state.get(action.key).path
                });
                break;
            case "rename":
                steps.push({
                    type: "rename",
                    client,
                    oldPath: state.get(action.key).path,
                    newPath: action.path
                });
                break;
            case "swap": {
                const a = state.get(action.key).path,
                    b = state.get(action.other).path;
                steps.push(
                    {
                        type: "rename",
                        client,
                        oldPath: a,
                        newPath: action.temporary
                    },
                    { type: "rename", client, oldPath: b, newPath: a },
                    {
                        type: "rename",
                        client,
                        oldPath: action.temporary,
                        newPath: b
                    }
                );
                break;
            }
            case "concurrent":
                assert(
                    remember,
                    "Invalid program: concurrent edits need an established offline base"
                );
                for (const edit of action.writes) {
                    assert(
                        edit.client >= 0 && edit.client < program.clients,
                        "Invalid program: writer"
                    );
                    write(
                        edit.client,
                        state.get(action.key).path,
                        edit.content
                    );
                }
                break;
        }
        state.apply(action);
    };
    if (!program.bootstrap) {
        all("enable-sync");
        steps.push({ type: "barrier" });
        all("disable-sync");
    }
    for (let client = 0; client < program.clients; client++)
        steps.push({
            type: "set-settings",
            client,
            settings: {
                diffCacheSizeMB: program.cacheBytes / (1024 * 1024),
                ignorePatterns: [EDITOR_TEMP_PATTERN]
            }
        });
    if (program.bootstrap) {
        assert(program.initial.length > 0, "Bootstrap needs remote files");
        steps.push({ type: "seed-server", documents: program.initial });
        for (const doc of program.initial) model.apply(doc);
        const localClients = new Set<number>();
        for (const local of program.bootstrap.locals) {
            assert(
                Number.isInteger(local.client) &&
                    local.client >= 0 &&
                    local.client < program.clients &&
                    !localClients.has(local.client) &&
                    local.documents.length,
                "Invalid local bootstrap inventory"
            );
            localClients.add(local.client);
            steps.push({
                type: "seed-local",
                client: local.client,
                documents: local.documents
            });
            for (const doc of local.documents) {
                const existing = model.documents.get(doc.key);
                if (existing)
                    assert.equal(
                        doc.path.normalize("NFC").toUpperCase(),
                        existing.path.normalize("NFC").toUpperCase(),
                        "Bootstrap adoption must target the remote path or an alias"
                    );
                else model.apply(doc);
            }
        }
        assert(
            localClients.size === program.clients,
            "Every client must bootstrap with existing files"
        );
        for (const expected of program.bootstrap.expected ?? []) {
            const doc = model.get(expected.key);
            doc.content = structuredClone(expected.content);
            if (expected.alternatives)
                doc.alternatives = structuredClone(expected.alternatives);
        }
    } else for (const doc of program.initial) mutate(doc, 0, true);
    if (program.bootstrap?.ignored) {
        const { client, keys } = program.bootstrap.ignored;
        assert(
            client >= 0 && client < program.clients && keys.length > 0,
            "Invalid bootstrap exclusion"
        );
        steps.push({
            type: "set-settings",
            client,
            settings: {
                ignorePatterns: [
                    EDITOR_TEMP_PATTERN,
                    ...keys.map((key) => model.get(key).path)
                ]
            }
        });
    }
    if (program.bootstrap?.downloadEdit) {
        const edit = program.bootstrap.downloadEdit;
        const local = program.bootstrap.locals
            .find((local) => local.client === edit.client)
            ?.documents.find((doc) => doc.key === edit.key);
        assert(
            local,
            "Bootstrap download edit needs a pre-existing local document"
        );
        steps.push(
            {
                type: "hold-request",
                client: edit.client,
                kind: "read-content",
                point: "before"
            },
            { type: "enable-sync", client: edit.client, wait: false },
            { type: "wait-for-request", client: edit.client }
        );
        write(edit.client, local.path, edit.content);
        steps.push({ type: "release-request", client: edit.client });
    }
    all("enable-sync");
    if (program.bootstrap?.ignored) {
        const { client, keys } = program.bootstrap.ignored;
        for (let pass = 0; pass <= program.clients; pass++)
            for (let owner = 0; owner < program.clients; owner++)
                steps.push({ type: "sync", client: owner });
        const expected = model.expected();
        for (const key of keys) {
            const local = program.bootstrap.locals
                .find((local) => local.client === client)
                ?.documents.find((doc) => doc.key === key);
            assert(local, "Excluded bootstrap file must exist locally");
            const doc = expected.find((doc) => doc.key === key)!;
            doc.path = local.path;
            doc.content = structuredClone(local.content);
            delete doc.alternatives;
            steps.push({ type: "assert-no-document-uploads", client, key });
        }
        steps.push(
            { type: "assert-local-files", client, expected },
            { type: "assert-server-documents", expected: model.expected() },
            {
                type: "set-settings",
                client,
                settings: { ignorePatterns: [EDITOR_TEMP_PATTERN] }
            }
        );
        steps.push({ type: "sync", client });
        for (const key of keys) {
            const local = program.bootstrap.locals
                .find((local) => local.client === client)!
                .documents.find((doc) => doc.key === key)!;
            const preservedKey = program.bootstrap.ignored.preserveAs[key];
            assert(
                preservedKey,
                "Excluded first-contact bytes need an independent preserved identity"
            );
            const path = conflictPath(
                model.get(key).path,
                preservedKey,
                model.expected().map((doc) => doc.path)
            );
            steps.push({
                type: "remember-allocated-identity",
                key: preservedKey,
                path
            });
            model.add(preservedKey, path, local.content);
        }
    }
    checkpoint();
    for (const epoch of program.epochs) {
        const writer = epoch.writer;
        assert(
            Number.isInteger(writer) &&
                writer >= 0 &&
                writer < program.clients &&
                (epoch.actions.length || epoch.history || epoch.scenario),
            "Invalid program: empty epoch or writer"
        );
        if (epoch.scenario) {
            assert(
                !epoch.actions.length &&
                    !epoch.history &&
                    !epoch.tail?.length &&
                    !epoch.hold &&
                    !epoch.drop &&
                    !epoch.crash &&
                    !epoch.online &&
                    !epoch.resetClient &&
                    !epoch.resetServer &&
                    !epoch.resetAfter &&
                    epoch.contender === undefined &&
                    !epoch.serverCrash &&
                    !epoch.delayedTail &&
                    !epoch.saveFailure &&
                    !epoch.download,
                "Scenario owns its mutation schedule"
            );
            assert(
                epoch.writer === epoch.scenario.writer,
                "Scenario writer must match its epoch"
            );
            assert(
                epoch.scenario.type !== "native-crash" ||
                    program.filesystem === "node",
                "Native crash scenario needs a native filesystem"
            );
            assert(
                epoch.scenario.type !== "pipeline" ||
                    !epoch.scenario.liveReset ||
                    program.runtime === "worker",
                "Active reset scenario needs a live worker runtime"
            );
            compileScenario(
                model,
                epoch.scenario,
                program.clients,
                steps,
                (action, client, state) => mutate(action, client, true, state)
            );
            checkpoint();
            continue;
        }
        if (epoch.history) {
            assert(
                !epoch.actions.length &&
                    !epoch.tail &&
                    !epoch.hold &&
                    !epoch.drop &&
                    !epoch.crash &&
                    !epoch.online &&
                    !epoch.resetClient &&
                    !epoch.resetServer &&
                    !epoch.resetAfter &&
                    epoch.contender === undefined &&
                    !epoch.serverCrash &&
                    !epoch.delayedTail &&
                    !epoch.saveFailure &&
                    !epoch.download,
                "History cannot mix epoch scheduling controls"
            );
            compileHistory(
                model,
                epoch.history,
                program.clients,
                steps,
                (action, client, state) => mutate(action, client, true, state)
            );
            checkpoint();
            continue;
        }
        assert(
            !epoch.online ||
                !(epoch.hold || epoch.drop || epoch.crash || epoch.serverCrash),
            "Invalid program: online fault setup"
        );
        assert(
            !epoch.tail?.length || epoch.hold || epoch.crash || epoch.download,
            "Invalid program: tail has no scheduling boundary"
        );
        assert(
            !epoch.serverCrash || epoch.crash,
            "Invalid program: server crash requires a client crash"
        );
        assert(
            !epoch.delayedTail || epoch.hold,
            "Invalid program: delayed tail requires a request gate"
        );
        if (epoch.contender !== undefined)
            assert(
                epoch.hold?.kind === "content" &&
                    epoch.hold.point === "before" &&
                    Number.isInteger(epoch.contender) &&
                    epoch.contender >= 0 &&
                    epoch.contender < program.clients &&
                    epoch.contender !== writer,
                "Invalid program: stale-content race needs a distinct contender and before-content gate"
            );
        if (!epoch.online) all("disable-sync");
        if (epoch.saveFailure)
            steps.push({
                type: "fail-save",
                client: writer,
                point: epoch.saveFailure
            });
        for (const [index, action] of epoch.actions.entries()) {
            mutate(action, writer, !epoch.online);
            if (epoch.saveFailure && index === 0)
                steps.push({ type: "wait-for-save-failure", client: writer });
        }
        if (epoch.resetClient && epoch.resetAfter !== true)
            steps.push({
                type: "reset-client",
                client: writer,
                mode: epoch.resetClient
            });
        if (epoch.resetServer && epoch.resetAfter !== true)
            steps.push({ type: "reset-server", mode: epoch.resetServer });
        if (epoch.drop)
            steps.push({
                type: "drop-response",
                client: writer,
                ...epoch.drop
            });
        if (epoch.download) {
            assert(
                !epoch.online && !epoch.hold && !epoch.drop && !epoch.crash,
                "Invalid program: download crash controls"
            );
            assert(
                epoch.download.peer !== writer,
                "Invalid program: self download"
            );
            for (const action of epoch.download.actions)
                mutate(action, epoch.download.peer, true);
            steps.push({ type: "enable-sync", client: epoch.download.peer });
            steps.push({ type: "disable-sync", client: epoch.download.peer });
            steps.push({
                type: "crash-client",
                client: writer,
                at: {
                    stopAtBoundary: {
                        type: "filesystem",
                        label: `${epoch.download.point}:write:${epoch.download.crashPath}`
                    }
                }
            });
            for (const action of epoch.tail ?? []) {
                assert(
                    action.type === "write",
                    "Invalid program: post-crash namespace notification"
                );
                mutate(action, writer, false);
            }
            steps.push({ type: "restart-client", client: writer });
        } else if (epoch.crash) {
            assert(
                !epoch.hold && !epoch.drop,
                "Invalid program: mixed crash gates"
            );
            steps.push({
                type: "crash-client",
                client: writer,
                at: epoch.crash
            });
            if (epoch.serverCrash)
                steps.push(
                    { type: "crash-server" },
                    { type: "restart-server" }
                );
            for (const action of epoch.tail ?? []) {
                assert(
                    action.type === "write",
                    "Invalid program: post-crash namespace notification"
                );
                mutate(action, writer, false);
            }
            steps.push({ type: "restart-client", client: writer });
        } else if (epoch.hold) {
            steps.push({ type: "hold-request", client: writer, ...epoch.hold });
            steps.push(
                { type: "enable-sync", client: writer, wait: false },
                { type: "wait-for-request", client: writer }
            );
            if (epoch.delayedTail)
                steps.push({ type: "delay-notifications", client: writer });
            if (epoch.contender !== undefined)
                steps.push({ type: "enable-sync", client: epoch.contender });
            for (const action of epoch.tail ?? [])
                mutate(action, writer, false);
            steps.push({ type: "release-request", client: writer });
        }
        if (epoch.drop)
            steps.push(
                { type: "enable-sync", client: writer, wait: false },
                { type: "wait-for-response-drop", client: writer }
            );
        if (!epoch.online) all("enable-sync", writer);
        checkpoint();
        if (epoch.resetAfter === true) {
            assert(
                epoch.resetClient || epoch.resetServer,
                "Post-checkpoint reset needs a reset target"
            );
            if (epoch.resetClient)
                steps.push({
                    type: "reset-client",
                    client: writer,
                    mode: epoch.resetClient
                });
            if (epoch.resetServer)
                steps.push({ type: "reset-server", mode: epoch.resetServer });
            checkpoint();
        }
        if (epoch.contender !== undefined)
            steps.push({
                type: "assert-response",
                client: writer,
                kind: "content",
                responseType: "StaleBase",
                sinceCheckpoint: true
            });
        if (epoch.delayedTail) {
            steps.push({ type: "flush-notifications", client: writer });
            checkpoint();
        }
    }
    return steps;
}
