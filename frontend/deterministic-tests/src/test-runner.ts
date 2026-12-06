import type { TestDefinition, TestResult, TestStep } from "./test-definition";
import { DeterministicAgent } from "./deterministic-agent";
import { WorkerAgent } from "./worker-agent";
import type { ServerControl } from "./server-control";
import type { SyncSettings, Logger } from "sync-client";
import { assert } from "./utils/assert";
import { AssertableState } from "./utils/assertable-state";
import { sleep } from "./utils/sleep";
import { withTimeout } from "./utils/with-timeout";
import {
    CONVERGENCE_TIMEOUT_MS,
    CONVERGENCE_RETRY_DELAY_MS,
    AGENT_INIT_TIMEOUT_MS,
    IS_SYNC_ENABLED_BY_DEFAULT
} from "./consts";
import { randomUUID } from "node:crypto";
import {
    assertCanonical,
    getJson,
    type CanonicalSnapshot
} from "../../test-support/canonical";
import { ContentLedger } from "../../test-support/oracles";

export class TestRunner {
    private agents: DeterministicAgent[] = [];
    private readonly serverControl: ServerControl;
    private readonly token: string;
    private readonly remoteUri: string;
    private readonly logger: Logger;
    private vaultName = "";
    private readonly identities = new Map<string, string>();
    private readonly coverage: Record<string, number> = {};
    private readonly uploadWatches = new Map<number, number>();

    public constructor(
        serverControl: ServerControl,
        logger: Logger,
        token: string,
        remoteUri: string
    ) {
        this.serverControl = serverControl;
        this.logger = logger;
        this.token = token;
        this.remoteUri = remoteUri;
    }

    public async runTest(
        name: string,
        test: TestDefinition
    ): Promise<TestResult> {
        const startTime = Date.now();
        this.logger.info(`Running test: ${name}`);
        if (test.description !== undefined && test.description !== "") {
            this.logger.info(`Description: ${test.description}`);
        }
        this.logger.info(`Clients: ${test.clients}`);
        this.logger.info(`Steps: ${test.steps.length}`);
        this.identities.clear();
        this.uploadWatches.clear();
        for (const key of Object.keys(this.coverage)) delete this.coverage[key];
        let diagnostics: TestResult["diagnostics"];
        let evidence: Pick<TestResult, "coverage" | "schedule"> | undefined;

        try {
            assert(
                this.serverControl.isRunning(),
                "Server is not running before test start"
            );

            await this.initializeAgents(
                test.clients,
                test.filesystem,
                test.runtime
            );

            for (let i = 0; i < test.steps.length; i++) {
                const step = test.steps[i];
                this.logger.info(
                    `Step ${i + 1}/${test.steps.length}: ${JSON.stringify(step)}`
                );
                this.coverage[`step:${step.type}`] =
                    (this.coverage[`step:${step.type}`] ?? 0) + 1;
                if (
                    step.type === "reset-client" ||
                    step.type === "reset-server"
                ) {
                    const key = `step:${step.type}:${step.mode}`;
                    this.coverage[key] = (this.coverage[key] ?? 0) + 1;
                }
                await this.executeStep(this.resolveStep(step));
            }

            assert(
                this.serverControl.isRunning(),
                "Server died before test completion"
            );
            diagnostics = this.captureDiagnostics();
            evidence = this.captureEvidence();
            await this.cleanup();

            const duration = Date.now() - startTime;
            this.logger.info(`\n✓ Test passed: ${name} (${duration}ms)`);

            return {
                success: true,
                duration,
                ...evidence
            };
        } catch (error) {
            diagnostics ??= this.captureDiagnostics();
            evidence ??= this.captureEvidence();
            const duration = Date.now() - startTime;
            const errorMessage =
                error instanceof Error ? error.message : String(error);
            this.logger.info(`\n✗ Test failed: ${name}`);
            this.logger.info(`Error: ${errorMessage}`);

            try {
                await this.cleanup();
            } catch (cleanupError) {
                return {
                    success: false,
                    error: `${errorMessage}\nCleanup: ${String(cleanupError)}`,
                    duration,
                    diagnostics,
                    ...evidence
                };
            }

            return {
                success: false,
                error: errorMessage,
                diagnostics,
                duration,
                ...evidence
            };
        }
    }

    private resolvePath(path: string, unboundKey?: string): string {
        return path.replace(/\{\{([^}]+)\}\}/g, (_, key: string) => {
            if (key === unboundKey) return `{{${key}}}`;
            const id = this.identities.get(key);
            assert(id !== undefined, `Unknown path identity ${key}`);
            return id;
        });
    }

    private bindIdentity(key: string, id: string): void {
        const previous = this.identities.get(key);
        assert(
            previous === undefined || previous === id,
            `Identity ${key} changed before publication`
        );
        assert(
            previous !== undefined ||
                ![...this.identities.values()].includes(id),
            `New document ${key} reused an identity`
        );
        this.identities.set(key, id);
    }

    private captureEvidence(): Pick<TestResult, "coverage" | "schedule"> {
        const coverage = { ...this.coverage };
        const count = (key: string) => {
            coverage[key] = (coverage[key] ?? 0) + 1;
        };
        for (const agent of this.agents) {
            for (const request of agent.network.requests) {
                count(
                    `response:${request.kind}:${request.responseType ?? request.status ?? "interrupted"}`
                );
                const payload = request.body.content as
                    | { type?: string }
                    | undefined;
                if (payload?.type) count(`payload:${payload.type}`);
            }
            for (const event of agent.network.schedule) {
                count(`checkpoint:${event.type}`);
                if (event.type === "reached") {
                    const { spec } = event.detail as {
                        spec: { kind: string; point: string };
                    };
                    count(`held:${spec.kind}:${spec.point}`);
                } else if (event.type === "crash") {
                    const { at, boundary } = event.detail as {
                        at: { stopAt?: string };
                        boundary?: string;
                    };
                    count(
                        `crash:${at.stopAt ?? boundary?.split(":").slice(0, 2).join(":")}`
                    );
                } else if (event.type === "save-failure")
                    count(`save-failure:${event.detail}`);
                else if (event.type === "recovery-crash") {
                    const { boundary, at, loadFailures } = event.detail as {
                        boundary?: string;
                        at: { stopAt?: string };
                        loadFailures: number;
                    };
                    count(`recovery-crash:${at.stopAt ?? boundary}`);
                    coverage["recovery-load-failure"] =
                        (coverage["recovery-load-failure"] ?? 0) + loadFailures;
                }
            }
        }
        return {
            coverage,
            schedule: this.agents.map((agent) => ({
                client: agent.clientId,
                events: structuredClone(agent.network.schedule)
            }))
        };
    }

    private resolveStep(step: TestStep): TestStep {
        const next = { ...step };
        for (const field of [
            "path",
            "oldPath",
            "newPath",
            "temporary"
        ] as const)
            if (field in next)
                (next as unknown as Record<string, unknown>)[field] =
                    this.resolvePath(
                        (next as unknown as Record<string, string>)[field],
                        next.type === "remember-allocated-identity"
                            ? next.key
                            : undefined
                    );
        if (
            next.type === "assert-documents" ||
            next.type === "assert-local-files" ||
            next.type === "assert-server-documents"
        )
            next.expected = next.expected.map((doc) => ({
                ...doc,
                path: this.resolvePath(doc.path)
            }));
        if (next.type === "set-settings" && next.settings.ignorePatterns) {
            next.settings = {
                ...next.settings,
                ignorePatterns: next.settings.ignorePatterns.map((pattern) =>
                    this.resolvePath(pattern)
                )
            };
        }
        if (
            (next.type === "crash-client" || next.type === "crash-recovery") &&
            next.at.stopAtBoundary
        )
            next.at = {
                ...next.at,
                stopAtBoundary: {
                    ...next.at.stopAtBoundary,
                    label: this.resolvePath(next.at.stopAtBoundary.label)
                }
            };
        if (next.type === "edit-at-filesystem-boundary") {
            next.label = this.resolvePath(next.label);
            next.action = { ...next.action };
            for (const field of ["path", "oldPath", "newPath"] as const)
                if (field in next.action)
                    (next.action as unknown as Record<string, string>)[field] =
                        this.resolvePath(
                            (next.action as unknown as Record<string, string>)[
                                field
                            ]
                        );
        }
        return next;
    }

    private captureDiagnostics(): unknown {
        return this.agents.map((agent) => ({
            client: agent.clientId,
            database: agent.database(),
            disk: agent.disk.image(),
            requests: structuredClone(agent.network.requests),
            schedule: structuredClone(agent.network.schedule)
        }));
    }

    private async initializeAgents(
        count: number,
        filesystem: "memory" | "node" = "memory",
        runtime: "inline" | "worker" = "inline"
    ): Promise<void> {
        assert(count > 0, `Client count must be positive, got ${count}`);
        const vaultName = `test-${randomUUID()}`;
        this.vaultName = vaultName;
        this.logger.info(
            `Initializing ${count} agents with vault: ${vaultName}`
        );

        for (let i = 0; i < count; i++) {
            const settings: Partial<SyncSettings> = {
                isSyncEnabled: IS_SYNC_ENABLED_BY_DEFAULT,
                token: this.token,
                vaultName,
                remoteUri: this.remoteUri
            };

            const log = (msg: string) => {
                this.logger.info(msg);
            };
            const agent =
                runtime === "worker"
                    ? new WorkerAgent(i, settings, log, filesystem)
                    : new DeterministicAgent(i, settings, log, filesystem);

            // Push before init so cleanup() handles this agent if init fails
            this.agents.push(agent);
            await withTimeout(
                agent.init(fetch),
                AGENT_INIT_TIMEOUT_MS,
                `Client ${i} init timed out after ${AGENT_INIT_TIMEOUT_MS}ms`
            );
            this.logger.info(`Initialized client ${i}`);
        }

        this.logger.info("All agents initialized");
    }

    private getAgent(index: number): DeterministicAgent {
        assert(
            index >= 0 && index < this.agents.length,
            `Client index ${index} out of bounds (have ${this.agents.length} agents)`
        );
        return this.agents[index];
    }

    private async executeStep(step: TestStep): Promise<void> {
        switch (step.type) {
            case "drain-notifications":
                await this.getAgent(step.client).drainNotifications();
                break;
            case "remember-allocated-identity": {
                const snapshot = await getJson<CanonicalSnapshot>(
                    `${this.remoteUri}/vaults/${encodeURIComponent(this.vaultName)}/vault-snapshot`,
                    this.token
                );
                const candidates = Object.entries(
                    snapshot.fileManifest.entries
                ).filter(
                    ([id, path]) =>
                        step.path.replaceAll(`{{${step.key}}}`, id) === path
                );
                assert(
                    candidates.length === 1,
                    `Expected exactly one independently allocated path for ${step.key}`
                );
                this.bindIdentity(step.key, candidates[0][0]);
                break;
            }
            case "assert-no-document-uploads": {
                const id = this.identities.get(step.key);
                assert(
                    id !== undefined,
                    "Missing protected bootstrap identity"
                );
                assert(
                    !this.getAgent(step.client).network.requests.some(
                        (request) => request.url.endsWith(`/documents/${id}`)
                    ),
                    "Excluded bootstrap file was uploaded"
                );
                break;
            }
            case "edit-at-filesystem-boundary":
                this.getAgent(step.client).editAtFilesystemBoundary(
                    step.label,
                    step.action
                );
                break;
            case "wait-for-filesystem-edit":
                await this.getAgent(step.client).waitForFilesystemEdit();
                break;
            case "seed-local": {
                const agent = this.getAgent(step.client);
                assert(
                    agent.database()?.cursor === undefined,
                    "Local bootstrap must precede initialization"
                );
                for (const doc of step.documents)
                    await agent.disk.userWrite(
                        doc.path,
                        this.contentBytes(doc.content)
                    );
                break;
            }
            case "seed-server": {
                const url = `${this.remoteUri}/vaults/${encodeURIComponent(this.vaultName)}`;
                const entries: Record<string, string> = {};
                const put = async (path: string, body: unknown) => {
                    const response = await fetch(url + path, {
                        method: "PUT",
                        headers: {
                            Authorization: `Bearer ${this.token}`,
                            "Device-Id": "fuzz-bootstrap",
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify(body),
                        signal: AbortSignal.timeout(5_000)
                    });
                    assert(
                        response.ok,
                        `Bootstrap PUT ${path}: HTTP ${response.status}`
                    );
                    const receipt = (await response.json()) as { type: string };
                    assert(
                        receipt.type === "Accepted",
                        "Bootstrap CAS was not accepted"
                    );
                };
                for (const doc of step.documents) {
                    assert(
                        !this.identities.has(doc.key),
                        "Duplicate bootstrap identity"
                    );
                    const id = randomUUID();
                    this.identities.set(doc.key, id);
                    entries[id] = doc.path;
                    await put(`/documents/${id}`, {
                        requestId: randomUUID(),
                        parentVersionId: null,
                        content: {
                            type: "Snapshot",
                            value: Buffer.from(
                                this.contentBytes(doc.content)
                            ).toString("base64")
                        }
                    });
                }
                await put("/file-manifest", {
                    requestId: randomUUID(),
                    parentFileManifestId: 0,
                    changes: entries
                });
                break;
            }
            case "atomic-save":
                await this.getAgent(step.client).atomicSave(
                    step.path,
                    step.temporary,
                    this.contentBytes(step.content)
                );
                break;
            case "assert-local-files": {
                const files = this.getAgent(step.client).files();
                assert(
                    files.size === step.expected.length,
                    "Local expected file count differs"
                );
                assert(
                    new Set(step.expected.map((doc) => doc.path)).size ===
                        step.expected.length,
                    "Local oracle has duplicate paths"
                );
                for (const doc of step.expected) {
                    const actual = files.get(doc.path);
                    const variants = [
                        doc.content,
                        ...(doc.alternatives ?? [])
                    ].map((value) => this.contentBytes(value));
                    assert(
                        actual !== undefined &&
                            variants.some((value) =>
                                Buffer.from(actual).equals(Buffer.from(value))
                            ),
                        `Local bytes differ at ${doc.path}`
                    );
                }
                break;
            }
            case "assert-server-documents": {
                const url = `${this.remoteUri}/vaults/${encodeURIComponent(this.vaultName)}`;
                const snapshot = await getJson<CanonicalSnapshot>(
                    `${url}/vault-snapshot`,
                    this.token
                );
                const bytes = new Map<string, Uint8Array>();
                const files = new Map<string, string>();
                const heads = Object.fromEntries(
                    snapshot.documents.map((doc) => [doc.documentId, doc])
                );
                for (const [id, path] of Object.entries(
                    snapshot.fileManifest.entries
                )) {
                    const versionId = heads[id]?.vaultUpdateId;
                    assert(
                        versionId !== undefined,
                        `Missing head metadata for ${id}`
                    );
                    const response = await fetch(
                        `${url}/documents/${id}/versions/${versionId}/content`,
                        { headers: { Authorization: `Bearer ${this.token}` } }
                    );
                    assert(
                        response.ok,
                        `GET content failed: ${response.status}`
                    );
                    const content = new Uint8Array(
                        await response.arrayBuffer()
                    );
                    bytes.set(path, content);
                    files.set(
                        path,
                        new TextDecoder("utf-8", { ignoreBOM: true }).decode(
                            content
                        )
                    );
                }
                new AssertableState({
                    files,
                    bytes,
                    canonical: snapshot.fileManifest.entries,
                    clientFiles: [],
                    manifests: []
                }).assertDocuments(step.expected, this.identities);
                break;
            }
            case "watch-uploads":
                this.uploadWatches.set(
                    step.client,
                    this.getAgent(step.client).network.requests.length
                );
                break;
            case "assert-no-uploads": {
                const after = this.uploadWatches.get(step.client);
                assert(after !== undefined, "No upload watch was started");
                assert(
                    this.getAgent(step.client).network.requests.length ===
                        after,
                    "Ignored editor work emitted a CAS upload"
                );
                this.uploadWatches.delete(step.client);
                break;
            }
            case "reset-client":
                if (step.mode === "soft")
                    await this.getAgent(step.client).reset();
                else await this.getAgent(step.client).hardReset();
                break;
            case "reset-server":
                for (const agent of this.agents)
                    await agent.network.beginServerReset();
                try {
                    await this.serverControl.reset(step.mode);
                } finally {
                    for (const agent of this.agents)
                        await agent.network.endServerReset();
                }
                break;
            case "fail-save":
                this.getAgent(step.client).failSave(step.point);
                break;
            case "wait-for-save-failure":
                await this.getAgent(step.client).waitForSaveFailure();
                break;
            case "crash-client":
                await this.getAgent(step.client).crashDuringSync(
                    step.at,
                    step.powerLoss
                );
                break;
            case "restart-client":
                await this.getAgent(step.client).restartAfterCrash();
                break;
            case "crash-recovery":
                await this.getAgent(step.client).crashRecovery(
                    step.at,
                    step.loadFailures
                );
                break;
            case "set-settings":
                await this.getAgent(step.client).setSettings(step.settings);
                break;
            case "remember-local-identity": {
                const agent = this.getAgent(step.client);
                await agent.drain();
                const stored = agent.persistence.snapshot();
                const created = stored.sync?.pendingEvents
                    ?.filter(
                        (change) =>
                            change.type === "create" &&
                            change.path === step.path
                    )
                    .at(-1);
                const id =
                    (created?.type === "create"
                        ? created.documentId
                        : undefined) ??
                    Object.entries(agent.database()?.docs ?? {}).find(
                        ([, doc]) => doc.path === step.path
                    )?.[0];
                assert(id !== undefined, `No local identity at ${step.path}`);
                this.bindIdentity(step.key, id);
                break;
            }
            case "hold-request":
                this.getAgent(step.client).network.hold(step);
                break;
            case "wait-for-request":
                await withTimeout(
                    this.getAgent(step.client).network.waitForHeldRequest(),
                    CONVERGENCE_TIMEOUT_MS,
                    "Request checkpoint never reached"
                );
                break;
            case "release-request":
                this.getAgent(step.client).network.resumeRequest();
                break;
            case "assert-response": {
                const { network } = this.getAgent(step.client);
                const matching = (
                    step.sinceCheckpoint
                        ? network.requestsSinceCheckpoint()
                        : network.requests
                ).filter(
                    (r) =>
                        r.kind === step.kind &&
                        r.responseType === step.responseType
                );
                assert(
                    step.count === undefined
                        ? matching.length > 0
                        : matching.length === step.count,
                    `Expected ${step.count ?? "at least one"} ${step.kind} ${step.responseType} response, got ${matching.length}`
                );
                break;
            }
            case "pause-observation":
                this.getAgent(step.client).pauseObservation();
                break;
            case "resume-observation":
                this.getAgent(step.client).resumeObservation();
                break;
            case "wait-for-observation":
                await this.getAgent(step.client).waitForObservation();
                break;
            case "create-bytes":
                await this.getAgent(step.client).write(
                    step.path,
                    new Uint8Array(step.bytes)
                );
                break;
            case "drop-response":
                this.getAgent(step.client).dropNextResponse(
                    step.kind,
                    step.point,
                    step.count
                );
                break;
            case "wait-for-response-drop":
                await this.getAgent(step.client).waitForDroppedCreateResponse();
                break;
            case "delay-notifications":
                this.getAgent(step.client).delayNotifications();
                break;
            case "flush-notifications":
                this.getAgent(step.client).flushNotifications();
                break;
            case "remember-identity":
            case "assert-identity":
                await this.assertConsistent((state) => {
                    if (step.type === "remember-identity")
                        this.identities.set(
                            step.key,
                            state.documentId(step.path)
                        );
                    else {
                        const id = this.identities.get(step.key);
                        assert(
                            id !== undefined,
                            `Identity ${step.key} was never recorded`
                        );
                        state.assertIdentity(step.path, id);
                    }
                });
                break;
            case "assert-files":
                await this.assertConsistent((state) => {
                    for (const [path, value] of Object.entries(step.expected))
                        state.assertContent(path, value);
                    for (const path of step.absent ?? [])
                        state.assertFileNotExists(path);
                    if (step.count !== undefined)
                        state.assertFileCount(step.count);
                });
                break;
            case "assert-documents":
                await this.assertConsistent((state) =>
                    state.assertDocuments(step.expected, this.identities)
                );
                break;
            case "assert-markers": {
                const ledger = new ContentLedger();
                for (const marker of step.markers) ledger.add(marker);
                for (const marker of step.removed ?? [])
                    ledger.removedBy(
                        marker,
                        "trace records explicit deletion/overwrite"
                    );
                for (const agent of this.agents)
                    ledger.assertPreserved(agent.files());
                break;
            }
            case "crash-server":
                await this.serverControl.crash();
                break;
            case "restart-server":
                await this.serverControl.restart();
                break;
            case "create":
            case "update":
                await this.getAgent(step.client).write(
                    step.path,
                    new TextEncoder().encode(step.content)
                );
                break;

            case "rename":
                await this.getAgent(step.client).rename(
                    step.oldPath,
                    step.newPath
                );
                break;

            case "rename-next-write":
                this.getAgent(step.client).renameNextWrite(
                    step.oldPath,
                    step.newPath
                );
                break;

            case "delete":
                await this.getAgent(step.client).delete(step.path);
                break;

            case "sync":
                if (step.client !== undefined) {
                    await this.getAgent(step.client).waitForSync();
                } else {
                    for (const agent of this.agents) {
                        await agent.waitForSync();
                    }
                }
                break;

            case "disable-sync":
                await this.getAgent(step.client).disableSync();
                break;

            case "enable-sync":
                await this.getAgent(step.client).enableSync(
                    step.wait ?? !this.serverControl.isPaused
                );
                break;

            case "pause-server":
                this.serverControl.pause();
                break;

            case "resume-server":
                this.serverControl.resume();
                // Verify the server is actually responsive before proceeding.
                // This replaces relying solely on hardcoded waits.
                await this.serverControl.waitForReady();
                break;

            case "resume-server-until-history-then-pause": {
                const agent = this.getAgent(step.client);
                const historySeen = agent.waitForHistoryEntry(
                    (entry) =>
                        entry.details.type === step.syncType &&
                        entry.details.relativePath === step.path,
                    () => {
                        this.serverControl.pause();
                    }
                );
                this.serverControl.resume();
                await historySeen;
                break;
            }

            case "barrier":
                await this.waitForConvergence();
                break;

            case "assert-consistent":
                await this.assertConsistent(
                    step.verify
                        ? (state) => {
                              step.verify!(state);
                              state.assertComplete();
                          }
                        : undefined
                );
                break;

            case "pause-websocket":
                this.getAgent(step.client).pauseWebSocket();
                break;

            case "resume-websocket":
                this.getAgent(step.client).resumeWebSocket();
                break;

            case "drop-next-create-response":
                this.getAgent(step.client).dropNextCreateResponse();
                break;

            case "wait-for-dropped-create-response":
                await this.getAgent(step.client).waitForDroppedCreateResponse();
                break;

            case "sleep":
                await sleep(step.ms);
                break;

            case "reset":
                await this.getAgent(step.client).reset();
                break;

            default: {
                const unknownStep = step as { type: string };
                throw new Error(`Unknown step type: ${unknownStep.type}`);
            }
        }
    }

    private contentBytes(content: string | number[]): Uint8Array {
        return typeof content === "string"
            ? new TextEncoder().encode(content)
            : new Uint8Array(content);
    }

    /**
     * Wait for all agents to reach a consistent state.
     *
     * Waiting for agents is done in two full rounds: the first round
     * drains in-flight operations, but completing those operations can
     * trigger new work on OTHER agents via server broadcasts. The second
     * round waits for that cascading work to settle. Deeper cascades
     * are handled by the outer retry loop.
     */
    private async waitForConvergence(): Promise<void> {
        this.logger.info("Barrier: waiting for convergence...");

        const deadline = Date.now() + CONVERGENCE_TIMEOUT_MS;
        let lastError: Error | undefined = undefined;

        while (Date.now() < deadline) {
            await this.waitAllAgentsSettled();

            try {
                await this.assertConsistent();
                this.logger.info("Barrier complete: all clients converged");
                return;
            } catch (error) {
                lastError =
                    error instanceof Error ? error : new Error(String(error));
                this.logger.info("Barrier: not yet converged, retrying...");
                await sleep(CONVERGENCE_RETRY_DELAY_MS);
            }
        }

        throw new Error(
            `Convergence timed out after ${CONVERGENCE_TIMEOUT_MS}ms: ${lastError?.message ?? "no consistency check ran"}`,
            { cause: lastError }
        );
    }

    /**
     * Wait for all agents to be simultaneously idle.
     *
     * Completing work on agent A can trigger a server broadcast that
     * enqueues new work on agent B, which can cascade further. With N
     * agents the worst-case cascade depth is N (a chain A→B→C→…→A),
     * so we run N+1 sequential passes to drain it. Extra passes are
     * essentially free when there is no outstanding work.
     *
     * The outer {@link waitForConvergence} loop with consistency checks
     * remains the ultimate guarantee — this method just minimizes how
     * many slow retry iterations are needed.
     */
    private async waitAllAgentsSettled(): Promise<void> {
        const rounds = this.agents.length + 1;
        for (let round = 0; round < rounds; round++) {
            for (const agent of this.agents) {
                await agent.waitForSync();
            }
        }
    }

    private async assertConsistent(
        verify?: (state: AssertableState) => void
    ): Promise<void> {
        this.logger.info("Asserting all clients are consistent...");
        assert(
            this.agents.length >= 2,
            "Need at least 2 agents for consistency check"
        );

        // Snapshot all agents' file states upfront to minimize the window
        // where background sync could mutate state between reads.
        const canonical = await assertCanonical(
            this.agents,
            `${this.remoteUri}/vaults/${encodeURIComponent(this.vaultName)}`,
            this.token
        );
        const clientFiles: Map<string, string>[] = [];
        for (const agent of this.agents) {
            const sortedFiles = (await agent.listFilesRecursively()).sort();
            const fileMap = new Map<string, string>();
            for (const file of sortedFiles) {
                const content = await agent.getFileContent(file);
                fileMap.set(file, content);
            }
            clientFiles.push(fileMap);
        }

        const referenceFiles = Array.from(clientFiles[0].keys());

        this.logger.info(
            `Reference client has ${referenceFiles.length} files: ${referenceFiles.join(", ")}`
        );

        for (let i = 1; i < clientFiles.length; i++) {
            const agentFileKeys = Array.from(clientFiles[i].keys());

            this.logger.info(
                `Client ${i} has ${agentFileKeys.length} files: ${agentFileKeys.join(", ")}`
            );

            assert(
                agentFileKeys.length === referenceFiles.length,
                `File count mismatch: client 0 has ${referenceFiles.length} files, client ${i} has ${agentFileKeys.length} files`
            );

            for (let j = 0; j < agentFileKeys.length; j++) {
                assert(
                    agentFileKeys[j] === referenceFiles[j],
                    `File list mismatch at index ${j}: client 0 has "${referenceFiles[j]}", client ${i} has "${agentFileKeys[j]}"`
                );
            }

            for (const file of referenceFiles) {
                const referenceContent = clientFiles[0].get(file);
                const agentContent = clientFiles[i].get(file);

                assert(
                    referenceContent === agentContent,
                    `Content mismatch for ${file}:\nClient 0: "${referenceContent}"\nClient ${i}: "${agentContent}"`
                );
            }
        }

        this.logger.info("✓ All clients are consistent");

        if (verify) {
            this.logger.info("Running custom verification...");
            try {
                verify(
                    new AssertableState({
                        files: clientFiles[0],
                        clientFiles,
                        manifests: this.agents.map((agent) =>
                            Object.fromEntries(
                                Object.entries(agent.database()!.docs).flatMap(
                                    ([id, doc]) =>
                                        doc.path !== undefined
                                            ? [[id, doc.path]]
                                            : []
                                )
                            )
                        ),
                        canonical: canonical.fileManifest.entries,
                        bytes: this.agents[0].files()
                    })
                );
            } catch (error) {
                const msg =
                    error instanceof Error ? error.message : String(error);
                throw new Error(`Custom verification failed: ${msg}`);
            }
            this.logger.info("✓ Custom verification passed");
        }
    }

    private async cleanup(): Promise<void> {
        // Always resume the server in case a test paused it and then
        // failed before reaching the resume step. Without this, all
        // subsequent tests would hang because the server process is
        // frozen (SIGSTOP) and can't respond to HTTP or WebSocket.
        try {
            this.serverControl.resume();
        } catch {
            // Server wasn't paused or isn't running — safe to ignore
        }

        this.logger.info("\nCleaning up agents...");
        const errors: unknown[] = [];
        for (const agent of this.agents.splice(0)) {
            try {
                await agent.cleanup();
            } catch (error) {
                errors.push(error);
                this.logger.warn(
                    `Agent cleanup error: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        }
        this.agents = [];
        this.logger.info("Cleanup complete");
        if (errors.length)
            throw new AggregateError(
                errors,
                `Cleanup failed: ${errors.map(String).join("; ")}`
            );
    }
}
