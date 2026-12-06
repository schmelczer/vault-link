import assert from "node:assert/strict";
import type {
    ExpectedDocument,
    TestStep,
    FilesystemEditorAction
} from "../../deterministic-tests/src/test-definition";
import type { Content, Mutation, ReferenceModel } from "./model";
import { compileHistory, conflictPath } from "./histories";

type Create = Extract<Mutation, { type: "create" }>;
interface Setup {
    writer: number;
    peer: number;
    initial: Create[];
}
export type AdversarialScenario = Setup &
    (
        | {
              type: "pipeline";
              revisions: Content[];
              peerRevisions: Content[];
              path: string;
              point: "before" | "after";
              drops: number;
              delayed: boolean;
              saveFailures?: "before" | "durable";
              liveReset?: boolean;
              resetServer?: "soft" | "hard";
          }
        | {
              type: "classification";
              local: Content;
              remote: Content;
              path: string;
              drops: number;
          }
        | {
              type: "limits";
              limit: number;
              local: number[];
              remote: number[];
              path: string;
              reset: "soft" | "hard";
          }
        | {
              type: "application";
              operation: "write" | "rename" | "delete";
              point: string;
              content: Content;
              path: string;
              editor: FilesystemEditorAction;
              drops?: number;
          }
        | {
              type: "native-crash";
              point:
                  | "native:truncated"
                  | "native:partial-write"
                  | "native:copied"
                  | "native:unlinked";
              content: number[];
              path: string;
              recoveryCrashes: number;
              loadFailures: number;
          }
        | { type: "namespace"; wanted: string; blockers: number; drops: number }
    );

/** Each scenario owns fresh IDs, so its byte expectations remain independent of
 * earlier merge bases even when an earlier epoch is removed by the reducer. */
export function compileScenario(
    model: ReferenceModel,
    scenario: AdversarialScenario,
    clients: number,
    steps: TestStep[],
    emit: (action: Mutation, client: number, state: ReferenceModel) => void
): void {
    const { writer, peer, initial } = scenario;
    assert(
        writer !== peer &&
            [writer, peer].every(
                (id) => Number.isInteger(id) && id >= 0 && id < clients
            ),
        "Invalid scenario clients"
    );
    assert(initial.length === 2, "Scenario needs two fresh documents");
    const count = (value: number, minimum = 0): void => {
        assert(
            Number.isSafeInteger(value) && value >= minimum,
            "Invalid scenario fault count"
        );
    };
    if ("drops" in scenario && scenario.drops !== undefined)
        count(scenario.drops, 1);
    if (scenario.type === "namespace") count(scenario.blockers);
    if (scenario.type === "native-crash") {
        count(scenario.recoveryCrashes);
        count(scenario.loadFailures);
    }
    if (scenario.type === "pipeline")
        assert(
            !scenario.saveFailures || !scenario.delayed,
            "Save faults require immediate identity notifications"
        );
    const all = (type: "enable-sync" | "disable-sync", wait = true): void => {
        for (let client = 0; client < clients; client++)
            steps.push(
                type === "enable-sync"
                    ? { type, client, wait }
                    : { type, client }
            );
    };
    const checkpoint = (): void => {
        steps.push(
            { type: "barrier" },
            { type: "assert-documents", expected: model.expected() }
        );
    };
    const change = (action: Mutation, client = writer): void => {
        emit(action, client, model);
    };
    const write = (key: string, content: Content, client = writer): void => {
        change({ type: "write", key, content }, client);
    };
    all("disable-sync");
    for (const doc of scenario.type === "namespace"
        ? [...initial].reverse()
        : initial)
        change(doc);
    all("enable-sync");
    checkpoint();
    all("disable-sync");
    const [doc, other] = initial;
    if (scenario.type === "pipeline") {
        assert(
            scenario.revisions.length >= 3 &&
                scenario.peerRevisions.length >= 3,
            "Pipeline must span multiple unresolved revisions"
        );
        write(doc.key, scenario.revisions[0]);
        write(other.key, scenario.peerRevisions[0], peer);
        for (const [client, point] of [
            [writer, scenario.point],
            [peer, "after"]
        ] as const)
            steps.push(
                { type: "hold-request", client, kind: "content", point },
                { type: "enable-sync", client, wait: false },
                { type: "wait-for-request", client }
            );
        // Both requests stay outstanding while alternating editor revisions
        // and an independent transport failure are introduced.
        steps.push({
            type: "drop-response",
            client: peer,
            kind: "content",
            point: scenario.drops > 1 ? "before" : "after",
            count: scenario.drops
        });
        if (scenario.delayed)
            steps.push({ type: "delay-notifications", client: writer });
        for (
            let index = 1;
            index <
            Math.max(scenario.revisions.length, scenario.peerRevisions.length);
            index++
        ) {
            if (index < scenario.revisions.length) {
                if (scenario.saveFailures)
                    steps.push({
                        type: "fail-save",
                        client: writer,
                        point: scenario.saveFailures
                    });
                write(doc.key, scenario.revisions[index]);
                if (scenario.saveFailures) {
                    // Content notifications only wake reconciliation. Identity
                    // notifications persist immediately, while the CAS stays held.
                    change({
                        type: "rename",
                        key: doc.key,
                        path: index % 2 ? `${scenario.path}.pending` : doc.path
                    });
                    steps.push({
                        type: "wait-for-save-failure",
                        client: writer
                    });
                }
            }
            if (index < scenario.peerRevisions.length)
                write(other.key, scenario.peerRevisions[index], peer);
        }
        if (!scenario.delayed && model.get(doc.key).path !== scenario.path)
            change({ type: "rename", key: doc.key, path: scenario.path });
        if (scenario.saveFailures)
            steps.push({ type: "drain-notifications", client: writer });
        if (scenario.resetServer)
            steps.push({ type: "reset-server", mode: scenario.resetServer });
        if (scenario.delayed)
            steps.push({ type: "flush-notifications", client: writer });
        if (scenario.liveReset)
            steps.push({ type: "reset-client", client: writer, mode: "hard" });
        else steps.push({ type: "release-request", client: writer });
        steps.push({ type: "release-request", client: peer });
        all("enable-sync", false);
        steps.push({ type: "wait-for-response-drop", client: peer });
    } else if (scenario.type === "classification") {
        write(doc.key, scenario.local);
        steps.push(
            {
                type: "hold-request",
                client: writer,
                kind: "content",
                point: "before"
            },
            { type: "enable-sync", client: writer, wait: false },
            { type: "wait-for-request", client: writer }
        );
        write(doc.key, scenario.remote, peer);
        steps.push({ type: "enable-sync", client: peer });
        // Extension changes race with a request encoded against the old base.
        change({ type: "rename", key: doc.key, path: scenario.path });
        steps.push(
            {
                type: "drop-response",
                client: writer,
                kind: "manifest",
                point: scenario.drops > 1 ? "before" : "after",
                count: scenario.drops
            },
            { type: "release-request", client: writer }
        );
        all("enable-sync", false);
        steps.push(
            { type: "wait-for-response-drop", client: writer },
            {
                type: "assert-response",
                client: writer,
                kind: "content",
                responseType: "StaleBase",
                sinceCheckpoint: true
            }
        );
        // At least one of base/local/remote is invalid UTF-8, or the destination
        // extension is unmergeable: the first remote commit owns the bytes.
        model.get(doc.key).content = structuredClone(scenario.remote);
    } else if (scenario.type === "limits") {
        assert(
            scenario.local.length > scenario.limit &&
                scenario.remote.length > scenario.limit,
            "Limit scenario needs protected local and remote bytes"
        );
        compileHistory(
            model,
            {
                type: "ignored",
                client: writer,
                key: doc.key,
                limitBytes: scenario.limit,
                local: [
                    { type: "write", key: doc.key, content: scenario.local }
                ],
                remote: {
                    client: peer,
                    actions: [
                        {
                            type: "write",
                            key: doc.key,
                            content: scenario.remote
                        },
                        { type: "rename", key: doc.key, path: scenario.path }
                    ]
                },
                reset: scenario.reset
            },
            clients,
            steps,
            emit
        );
        checkpoint();
        // Exercise byte lengths just below, exactly at, and just above the
        // configured limit. Equal-to-limit must remain syncable.
        for (const length of [
            scenario.limit - 1,
            scenario.limit,
            scenario.limit + 1
        ]) {
            all("disable-sync");
            steps.push({
                type: "set-settings",
                client: writer,
                settings: { maxFileSizeMB: scenario.limit / (1024 * 1024) }
            });
            const before = model.fork();
            const content = Array.from({ length }, (_, index) =>
                index % 2 ? 255 : length % 251
            );
            write(doc.key, content);
            if (length > scenario.limit)
                steps.push({ type: "watch-uploads", client: writer });
            steps.push({ type: "enable-sync", client: writer });
            if (length > scenario.limit) {
                steps.push(
                    {
                        type: "assert-local-files",
                        client: writer,
                        expected: model.expected()
                    },
                    {
                        type: "assert-server-documents",
                        expected: before.expected()
                    },
                    { type: "assert-no-uploads", client: writer }
                );
                steps.push({
                    type: "set-settings",
                    client: writer,
                    settings: { maxFileSizeMB: 10 }
                });
            }
            all("enable-sync", false);
            checkpoint();
        }
        steps.push({
            type: "set-settings",
            client: writer,
            settings: { maxFileSizeMB: 10 }
        });
    } else if (scenario.type === "application") {
        const oldPath = model.get(doc.key).path;
        if (scenario.operation === "write")
            write(doc.key, scenario.content, peer);
        else if (scenario.operation === "rename")
            change(
                {
                    type: "rename",
                    key: doc.key,
                    path: scenario.point.startsWith("before:mkdir:")
                        ? `${scenario.path}/moved.md`
                        : scenario.path
                },
                peer
            );
        else change({ type: "delete", key: doc.key }, peer);
        if (scenario.drops)
            steps.push({
                type: "drop-response",
                client: peer,
                kind: scenario.operation === "write" ? "content" : "manifest",
                point: scenario.drops > 1 ? "before" : "after",
                count: scenario.drops
            });
        steps.push({ type: "enable-sync", client: peer });
        const label = scenario.point
            .replaceAll("$old", oldPath)
            .replaceAll("$new", scenario.path);
        steps.push(
            {
                type: "edit-at-filesystem-boundary",
                client: writer,
                label,
                action: scenario.editor
            },
            { type: "enable-sync", client: writer, wait: false },
            { type: "wait-for-filesystem-edit", client: writer }
        );
        // The injected editor operation affects the second, independent ID.
        const action = scenario.editor;
        if (action.type === "rename") {
            assert(action.oldPath === other.path);
            model.apply({
                type: "rename",
                key: other.key,
                path: action.newPath
            });
        } else if (action.type === "delete") {
            assert(action.path === other.path);
            model.apply({ type: "delete", key: other.key });
        } else {
            assert(action.path === other.path);
            model.apply({
                type: "write",
                key: other.key,
                content: action.content
            });
        }
        all("enable-sync", false);
    } else if (scenario.type === "native-crash") {
        let label: string;
        if (
            scenario.point === "native:unlinked" ||
            scenario.point === "native:copied"
        ) {
            change({ type: "rename", key: doc.key, path: scenario.path }, peer);
            label = `${scenario.point}:${doc.path}->${scenario.path}`;
        } else {
            write(doc.key, scenario.content, peer);
            label =
                scenario.point === "native:partial-write"
                    ? scenario.point
                    : `${scenario.point}:${doc.path}`;
        }
        steps.push(
            { type: "enable-sync", client: peer },
            {
                type: "crash-client",
                client: writer,
                at: { stopAtBoundary: { type: "filesystem", label } }
            }
        );
        for (let index = 0; index < scenario.recoveryCrashes; index++)
            steps.push({
                type: "crash-recovery",
                client: writer,
                loadFailures: scenario.loadFailures,
                at: {
                    stopAtBoundary: { type: "filesystem", label: "read:list:" }
                }
            });
        steps.push({ type: "restart-client", client: writer });
        all("enable-sync", false);
        if (scenario.point === "native:copied") {
            const key = `${doc.key}-interrupted-copy`;
            const path = conflictPath(
                scenario.path,
                key,
                model.expected().map((doc) => doc.path)
            );
            for (let owner = 0; owner < clients; owner++)
                steps.push({ type: "sync", client: owner });
            steps.push({ type: "remember-allocated-identity", key, path });
            model.add(key, path, doc.content);
        }
    } else {
        // The second ID claims a path already occupied by the first. Bind its
        // UUID before constructing several literal suffix blockers on the peer.
        const local = model.fork();
        emit(
            { type: "rename", key: other.key, path: scenario.wanted },
            writer,
            local
        );
        const occupied = model
            .expected()
            .filter((entry) => entry.key !== other.key)
            .map((entry) => entry.path);
        for (let index = 0; index < scenario.blockers; index++) {
            const target = conflictPath(scenario.wanted, other.key, occupied);
            const blocker: Create = {
                type: "create",
                key: `${other.key}-blocker-${index}`,
                path: target,
                content: [255, index, 0]
            };
            change(blocker, peer);
            occupied.push(target);
        }
        steps.push(
            { type: "enable-sync", client: peer },
            {
                type: "drop-response",
                client: writer,
                kind: "manifest",
                point: scenario.drops > 1 ? "before" : "after",
                count: scenario.drops
            },
            { type: "enable-sync", client: writer, wait: false }
        );
        const expected: ExpectedDocument[] = model
            .expected()
            .filter((entry) => entry.key !== other.key);
        expected.push({
            key: other.key,
            path: conflictPath(scenario.wanted, other.key, occupied),
            content: structuredClone(other.content)
        });
        model.replace(expected);
        all("enable-sync", false);
        steps.push({ type: "wait-for-response-drop", client: writer });
    }
}
