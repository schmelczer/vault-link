import { Random } from "../../test-support/random";
import {
    ReferenceModel,
    type Content,
    type Epoch,
    type Mutation,
    type Program
} from "./model";
import type { StatefulTrace } from "./workload";
import {
    compileHistory,
    conflictPath,
    type Branch,
    type History
} from "./histories";
import { compileScenario } from "./scenarios";
import { generateAdversarialScenario } from "./adversarial-workload";

const words = [
    "alpha",
    "日本語",
    "café",
    "e\u0301",
    "🦊",
    "🌍",
    "مرحبا",
    "שלום",
    "नमस्ते",
    "\ufeff",
    "\r\n",
    "\n",
    " ",
    "\t"
];
export function randomContent(random: Random): Content {
    const kind = random.int(8);
    if (kind === 0) return "";
    if (kind === 1)
        return Array.from(
            { length: random.pick([1, 2, 255, 1023, 1024, 1025, 4096]) },
            () => random.int(256)
        );
    if (kind === 2) return [0, 255, 254, 128, 13, 10];
    const text = Array.from({ length: 1 + random.int(30) }, () =>
        random.pick(words)
    ).join("");
    return kind === 3 ? text.repeat(128) : text;
}

/** Persistent editor intent, independent replicas, and full-state oracles. */
export function generateStatefulTrace(
    seed: number,
    iterations: number
): StatefulTrace {
    const random = new Random(seed);
    const clients = 3;
    const model = new ReferenceModel();
    let serial = 0;
    const key = () => `d${serial++}`;
    const path = () =>
        `${random.pick(["shared", "日本語", "café", "space folder"])}/${key()}.${random.pick(["md", "txt", "bin"])}`;
    const initialCount = random.pick([4, 12, 70, 130]);
    const program: Program = {
        clients,
        cacheBytes: random.pick([0, 1024, 4096, 65536]),
        filesystem: seed % 2 ? "node" : "memory",
        runtime: "worker",
        initial: [],
        epochs: [],
        bootstrap: { locals: [] }
    };
    for (let i = 0; i < initialCount; i++) {
        const doc: Extract<Mutation, { type: "create" }> = {
            type: "create",
            key: key(),
            path:
                i === 0
                    ? `${"é".repeat(126)}.md`
                    : i === 1
                      ? "bootstrap/shared.md"
                      : path(),
            content:
                i === 0
                    ? [255, 0, 17]
                    : i === 1
                      ? "REMOTE BOOTSTRAP\n"
                      : randomContent(random)
        };
        program.initial.push(doc);
        model.apply(doc);
    }
    for (let client = 0; client < clients; client++) {
        const local: Extract<Mutation, { type: "create" }> = {
            type: "create",
            key: key(),
            path: `bootstrap/client-${client}.bin`,
            content: randomContent(random)
        };
        program.bootstrap!.locals.push({
            client,
            documents: [
                {
                    ...structuredClone(program.initial[0]),
                    path:
                        client === 2 && program.filesystem === "memory"
                            ? program.initial[0].path.slice(0, -3) + ".MD"
                            : program.initial[0].path,
                    content:
                        client < 2
                            ? [255, 0, 91 + client]
                            : structuredClone(program.initial[0].content)
                },
                ...(client === 0
                    ? [
                          {
                              ...structuredClone(program.initial[1]),
                              content: "LOCAL BOOTSTRAP\n"
                          }
                      ]
                    : []),
                local
            ]
        });
        model.apply(local);
    }
    // No shared edit base exists at first contact. Binary adopts remote bytes;
    // disjoint text inserts into an empty base preserve both complete strings.
    const protectedKey = key();
    program.bootstrap!.ignored = {
        client: 1,
        keys: [program.initial[0].key],
        preserveAs: { [program.initial[0].key]: protectedKey }
    };
    model.add(
        protectedKey,
        conflictPath(
            program.initial[0].path,
            protectedKey,
            model.expected().map((doc) => doc.path)
        ),
        [255, 0, 92]
    );
    program.bootstrap!.downloadEdit = {
        client: 0,
        key: program.initial[1].key,
        content: "LOCAL BOOTSTRAP CHANGED\n"
    };
    program.bootstrap!.expected = [
        {
            key: program.initial[1].key,
            content: "LOCAL BOOTSTRAP CHANGED\nREMOTE BOOTSTRAP\n",
            alternatives: ["REMOTE BOOTSTRAP\nLOCAL BOOTSTRAP CHANGED\n"]
        }
    ];
    model.get(program.initial[1].key).content =
        "LOCAL BOOTSTRAP CHANGED\nREMOTE BOOTSTRAP\n";
    model.get(program.initial[1].key).alternatives = [
        "REMOTE BOOTSTRAP\nLOCAL BOOTSTRAP CHANGED\n"
    ];
    const chooseDoc = () => random.pick([...model.documents.values()]);
    const push = (epoch: Epoch, action: Mutation) => {
        epoch.actions.push(action);
        model.apply(action);
    };
    const families: number[] = [];
    let temporarySerial = 0;
    const temporary = () => `editor-${temporarySerial++}.vault-link-editor-tmp`;
    const binary = (): Content => [
        0,
        255,
        random.int(256),
        random.int(256),
        random.int(256)
    ];
    const branch = (
        client: number,
        base: ReferenceModel,
        round: number,
        namespaceOnly = false,
        protectedKeys = new Set<string>()
    ): Branch => {
        const view = base.fork();
        const actions: Mutation[] = [];
        const append = (action: Mutation) => {
            actions.push(action);
            view.apply(action);
        };
        for (let i = 0, count = 2 + random.int(8); i < count; i++) {
            const docs = [...view.documents.values()].filter(
                (doc) => !protectedKeys.has(doc.key)
            );
            const kind = docs.length ? random.int(6) : 0;
            if (kind === 0) {
                let target = `namespace-${round}/slot-${random.int(8)}.bin`;
                if (docs.some((doc) => doc.path === target))
                    target = `namespace-${round}/new-${key()}.bin`;
                append({
                    type: "create",
                    key: key(),
                    path: target,
                    content: binary()
                });
                continue;
            }
            const doc = random.pick(docs);
            if (kind === 1 && !namespaceOnly) {
                append(
                    random.int(2)
                        ? { type: "write", key: doc.key, content: binary() }
                        : {
                              type: "atomic-write",
                              key: doc.key,
                              content: binary(),
                              temporary: temporary()
                          }
                );
            } else if (kind === 2 || kind === 1) {
                const target =
                    random.int(3) === 0
                        ? random.pick(docs).path
                        : `namespace-${round}/slot-${random.int(8)}.bin`;
                if (target !== doc.path)
                    append({
                        type: "rename",
                        key: doc.key,
                        path: target,
                        replace: true
                    });
            } else if (kind === 3) {
                append({ type: "delete", key: doc.key });
            } else if (kind === 4 && docs.length > 1) {
                const other = random.pick(
                    docs.filter((other) => other.key !== doc.key)
                );
                append({
                    type: "swap",
                    key: doc.key,
                    other: other.key,
                    temporary: `swap-${round}-${key()}.bin`
                });
            } else {
                append({ type: "delete", key: doc.key });
                append({
                    type: "create",
                    key: key(),
                    path: doc.path,
                    content: binary()
                });
            }
        }
        if (namespaceOnly || !actions.length)
            append({
                type: "create",
                key: key(),
                path: `namespace-${round}/survivor-${key()}.bin`,
                content: binary()
            });
        return { client, actions };
    };
    const appendHistory = (epoch: Epoch, history: History) => {
        epoch.history = history;
        compileHistory(model, history, clients, [], (action, _client, state) =>
            state.apply(action)
        );
        program.epochs.push(epoch);
    };
    for (let round = 0; round < iterations; round++) {
        if (!model.documents.size) {
            const refill: Epoch = { writer: random.int(clients), actions: [] };
            for (let i = 0; i < 2 + random.int(3); i++)
                push(refill, {
                    type: "create",
                    key: key(),
                    path: path(),
                    content: randomContent(random)
                });
            program.epochs.push(refill);
        }
        const writer = random.int(clients);
        const epoch: Epoch = { writer, actions: [] };
        // Cover each fault family in shuffled cycles, composing it with the
        // arbitrary primitive history and identities left by earlier rounds.
        if (!families.length) {
            families.push(...Array.from({ length: 32 }, (_, index) => index));
            for (let i = families.length - 1; i > 0; i--) {
                const j = random.int(i + 1);
                [families[i], families[j]] = [families[j], families[i]];
            }
        }
        const family = families.pop()!;
        if (family >= 24) {
            epoch.scenario = generateAdversarialScenario(
                random,
                family,
                writer,
                (writer + 1 + random.int(clients - 1)) % clients,
                `adversarial-${round}-${key()}`,
                key,
                program.filesystem!
            );
            compileScenario(
                model,
                epoch.scenario,
                clients,
                [],
                (action, _client, state) => state.apply(action)
            );
            program.epochs.push(epoch);
            continue;
        } else if (family === 16 || family === 17) {
            const documents = [...model.documents.values()];
            const targets =
                family === 17 ? documents : [random.pick(documents)];
            for (const doc of targets)
                push(epoch, { type: "delete", key: doc.key });
            // Empty and deleted states survive both lifecycle transitions before
            // the next epoch is allowed to create replacement identities.
            epoch.resetClient = random.pick(["soft", "hard"]);
            epoch.resetServer = random.pick(["soft", "hard"]);
            epoch.resetAfter = family === 17 || random.int(2) === 0;
        } else if (family === 18 || family === 19) {
            if (model.documents.size < 2) {
                const prepare: Epoch = { writer, actions: [] };
                push(prepare, {
                    type: "create",
                    key: key(),
                    path: path(),
                    content: binary()
                });
                program.epochs.push(prepare);
            }
            const order = [0, 1, 2];
            for (let i = order.length - 1; i > 0; i--) {
                const j = random.int(i + 1);
                [order[i], order[j]] = [order[j], order[i]];
            }
            const first = chooseDoc(),
                second = random.pick(
                    [...model.documents.values()].filter(
                        (doc) => doc.key !== first.key
                    )
                );
            const protectedKeys = new Set([first.key, second.key]);
            const actions = order.map((client) =>
                branch(client, model, round, family === 18, protectedKeys)
            );
            const target = `race-${round}/target.bin`,
                otherTarget = `race-${round}/other.bin`;
            const mode = random.int(family === 18 ? 6 : 8);
            const left: Mutation =
                mode === 2 || mode === 6
                    ? { type: "delete", key: first.key }
                    : mode === 4
                      ? {
                            type: "create",
                            key: key(),
                            path: target,
                            content: binary()
                        }
                      : mode === 7
                        ? { type: "write", key: first.key, content: binary() }
                        : { type: "rename", key: first.key, path: target };
            const right: Mutation =
                mode === 1 || mode === 7
                    ? { type: "delete", key: first.key }
                    : mode === 5
                      ? {
                            type: "create",
                            key: key(),
                            path: target,
                            content: binary()
                        }
                      : mode === 6
                        ? { type: "write", key: first.key, content: binary() }
                        : {
                              type: "rename",
                              key: mode === 3 ? second.key : first.key,
                              path: mode === 0 ? otherTarget : target
                          };
            actions[0].actions.push(left);
            actions[1].actions.push(right);
            appendHistory(epoch, {
                type: "partition",
                offline: order,
                rounds: [{ branches: actions }],
                reconnect: order,
                manifestRace: family === 18,
                faults:
                    family === 18
                        ? [
                              {
                                  client: order[2],
                                  drop: {
                                      kind: "create",
                                      point: random.pick(["before", "after"]),
                                      count: 2 + random.int(3)
                                  }
                              }
                          ]
                        : [
                              {
                                  client: order[0],
                                  crash: "create",
                                  recoveryCrashes: 1 + random.int(2),
                                  loadFailures: 1 + random.int(2)
                              }
                          ]
            });
            continue;
        } else if (family === 20) {
            const offline = writer;
            const views = Array.from({ length: clients }, () => model.fork());
            const onlineView = model.fork();
            const rounds: Extract<History, { type: "partition" }>["rounds"] =
                [];
            for (
                let turn = 0, count = 3 + random.int(3);
                turn < count;
                turn++
            ) {
                const local = branch(
                    offline,
                    views[offline],
                    round * 10 + turn
                );
                for (const action of local.actions)
                    views[offline].apply(action);
                const peer = (writer + 1 + (turn % 2)) % clients;
                const online = branch(
                    peer,
                    onlineView,
                    round * 10 + turn + 10000
                );
                for (const action of online.actions) onlineView.apply(action);
                rounds.push({
                    branches: [local, online],
                    resetClient: {
                        client: offline,
                        mode: turn % 2 ? "hard" : "soft"
                    },
                    ...(turn === 1
                        ? {
                              resetServer: random.pick([
                                  "soft",
                                  "hard"
                              ] as const)
                          }
                        : {})
                });
            }
            appendHistory(epoch, {
                type: "partition",
                offline: [offline],
                rounds,
                reconnect: [offline]
            });
            continue;
        } else if (family === 21) {
            const candidates = [...model.documents.values()].filter(
                (doc) =>
                    !Array.from(doc.path.replace(/\{\{[^}]+\}\}/g, "id")).some(
                        (character) => "[]{}*?!".includes(character)
                    )
            );
            if (!candidates.length) {
                push(epoch, {
                    type: "create",
                    key: key(),
                    path: path(),
                    content: binary()
                });
            } else {
                const doc = random.pick(candidates);
                const kind = random.int(3);
                const remote: Mutation =
                    kind === 0
                        ? { type: "write", key: doc.key, content: binary() }
                        : kind === 1
                          ? { type: "rename", key: doc.key, path: path() }
                          : { type: "delete", key: doc.key };
                appendHistory(epoch, {
                    type: "ignored",
                    client: writer,
                    key: doc.key,
                    local: [
                        {
                            type: "atomic-write",
                            key: doc.key,
                            content: binary(),
                            temporary: temporary()
                        }
                    ],
                    remote: {
                        client: (writer + 1) % clients,
                        actions: [remote]
                    },
                    reset: random.pick(["soft", "hard"])
                });
                continue;
            }
        } else if (family === 22 || family === 23) {
            const doc = chooseDoc();
            push(epoch, {
                type: "atomic-write",
                key: doc.key,
                content: randomContent(random),
                temporary: temporary()
            });
            push(epoch, { type: "rename", key: doc.key, path: path() });
            epoch.resetClient = family === 22 ? "soft" : "hard";
            epoch.resetServer = family === 22 ? "soft" : "hard";
        } else if (family === 0) {
            const first = key(),
                second = key();
            const names = random.pick([
                [`alias-${round}/note.md`, `alias-${round}/note.md`],
                [`alias-${round}/README.md`, `alias-${round}/readme.md`],
                [`alias-${round}/café.md`, `alias-${round}/cafe\u0301.md`],
                [`alias-${round}/folder/note.md`, `alias-${round}/folder`]
            ]);
            push(epoch, {
                type: "pair",
                key: first,
                other: second,
                peer: (writer + 1) % clients,
                path: names[0],
                peerPath: names[1],
                content: randomContent(random),
                peerContent: randomContent(random)
            });
            epoch.drop = {
                kind: random.pick(["create", "manifest"]),
                point: random.pick(["before", "after"])
            };
        } else if (family === 1) {
            // Three writers replace three separated fields of one established base.
            const doc = chooseDoc();
            const base = `header ${round}\n\nfirst field\n\nsecond field\n\nthird field\n\nfooter\n`;
            // Establish a known text base; the following epoch races all three writes.
            const prepare: Epoch = {
                writer,
                actions: [
                    { type: "rename", key: doc.key, path: `merge-${round}.md` },
                    { type: "write", key: doc.key, content: base }
                ]
            };
            for (const action of prepare.actions) model.apply(action);
            program.epochs.push(prepare);
            const fields = ["first field", "second field", "third field"];
            const replacements = fields.map(
                (_, i) =>
                    `changed ${i} ${random.pick(["日本語", "🦊", "café"])}`
            );
            push(epoch, {
                type: "concurrent",
                key: doc.key,
                writes: fields.map((field, client) => ({
                    client,
                    content: base.replace(field, replacements[client])
                })),
                expected: [
                    fields.reduce(
                        (text, field, i) =>
                            text.replace(field, replacements[i]),
                        base
                    )
                ]
            });
        } else if (family === 8 || family === 9) {
            const doc = chooseDoc();
            const text = family === 8;
            const base: Content = text ? "the quick brown fox\n" : [0, 255, 12];
            const prepare: Epoch = {
                writer,
                actions: [
                    {
                        type: "rename",
                        key: doc.key,
                        path: `overlap-${round}.${text ? "md" : "bin"}`
                    },
                    { type: "write", key: doc.key, content: base }
                ]
            };
            for (const action of prepare.actions) model.apply(action);
            program.epochs.push(prepare);
            const values: Content[] = text
                ? ["the slow brown fox\n", "the fast brown fox\n"]
                : [
                      [0, 254, random.int(256)],
                      [0, 253, random.int(256)]
                  ];
            push(epoch, {
                type: "concurrent",
                key: doc.key,
                writes: values.map((content, i) => ({
                    client: (writer + i) % clients,
                    content
                })),
                expected: text
                    ? ["the fast slow brown fox\n", "the slow fast brown fox\n"]
                    : [values[0]]
            });
        } else if (family === 15) {
            const doc = chooseDoc();
            const base = `header ${round}\n\nfirst field\n\nsecond field\n\nfooter\n`;
            const prepare: Epoch = {
                writer,
                actions: [
                    { type: "rename", key: doc.key, path: `stale-${round}.md` },
                    { type: "write", key: doc.key, content: base }
                ]
            };
            for (const action of prepare.actions) model.apply(action);
            program.epochs.push(prepare);
            epoch.contender = (writer + 1) % clients;
            push(epoch, {
                type: "concurrent",
                key: doc.key,
                writes: [
                    {
                        client: writer,
                        content: base.replace("first field", "local 🦊")
                    },
                    {
                        client: epoch.contender,
                        content: base.replace("second field", "remote 日本語")
                    }
                ],
                expected: [
                    base
                        .replace("first field", "local 🦊")
                        .replace("second field", "remote 日本語")
                ]
            });
            epoch.hold = { kind: "content", point: "before" };
            epoch.tail = [
                {
                    type: "rename",
                    key: doc.key,
                    path: `stale-renamed-${round}.md`
                }
            ];
            for (const action of epoch.tail) model.apply(action);
        } else if (family >= 12 && family <= 14) {
            const doc = chooseDoc();
            const content = `content ${round} 日本語\r\n`;
            push(epoch, { type: "write", key: doc.key, content });
            epoch.tail = [
                {
                    type: "write",
                    key: doc.key,
                    content: content + "EDIT DURING UNCERTAIN OUTCOME\r\n"
                }
            ];
            if (family === 12) {
                epoch.hold = {
                    kind: "content",
                    point: random.pick(["before", "after"])
                };
                epoch.drop = {
                    kind: "content",
                    point: random.pick(["before", "after"])
                };
                epoch.tail.push({ type: "rename", key: doc.key, path: path() });
            } else {
                epoch.crash =
                    family === 13
                        ? { stopAt: "content" }
                        : {
                              stopAtBoundary: {
                                  type: "persistence",
                                  label: random.pick([
                                      "before:save",
                                      "durable:save"
                                  ]),
                                  afterAccepted: "content"
                              }
                          };
                epoch.serverCrash = random.int(2) === 0;
            }
            for (const action of epoch.tail) model.apply(action);
        } else if (family === 10) {
            const doc = chooseDoc();
            const crashPath = `download-${round}.md`;
            const base = `BASE ${round}\n`;
            const prepare: Epoch = {
                writer,
                actions: [
                    { type: "rename", key: doc.key, path: crashPath },
                    { type: "write", key: doc.key, content: base }
                ]
            };
            for (const action of prepare.actions) model.apply(action);
            program.epochs.push(prepare);
            // Unrelated local work survives the interrupted remote installation too.
            push(epoch, {
                type: "create",
                key: key(),
                path: `unrelated-${round}.bin`,
                content: [0, 255, 13, 10]
            });
            const remote: Mutation = {
                type: "write",
                key: doc.key,
                content: base + "REMOTE\n"
            };
            epoch.download = {
                peer: (writer + 1) % clients,
                actions: [remote],
                crashPath,
                point: random.pick(["before", "visible", "durable"])
            };
            model.apply(remote);
            epoch.tail = [
                {
                    type: "write",
                    key: doc.key,
                    content: base + "REMOTE\nAFTER INTERRUPTION\n"
                }
            ];
            for (const action of epoch.tail) model.apply(action);
        } else {
            epoch.online = family === 2;
            if (family === 2 && random.int(2) === 0) {
                epoch.online = false;
                epoch.saveFailure = random.pick(["before", "durable"]);
                push(epoch, {
                    type: "rename",
                    key: chooseDoc().key,
                    path: path()
                });
            }
            const count = 2 + random.int(11);
            for (let i = 0; i < count; i++) {
                if (!model.documents.size) break;
                const doc = chooseDoc();
                switch (random.int(6)) {
                    case 0:
                        push(epoch, {
                            type: "create",
                            key: key(),
                            path: path(),
                            content: randomContent(random)
                        });
                        break;
                    case 1:
                        push(
                            epoch,
                            random.int(3) === 0
                                ? {
                                      type: "atomic-write",
                                      key: doc.key,
                                      content: randomContent(random),
                                      temporary: temporary()
                                  }
                                : {
                                      type: "write",
                                      key: doc.key,
                                      content: randomContent(random)
                                  }
                        );
                        break;
                    case 2:
                        push(epoch, {
                            type: "rename",
                            key: doc.key,
                            path: path()
                        });
                        break;
                    case 3: {
                        const oldPath = doc.path;
                        push(epoch, { type: "delete", key: doc.key });
                        if (random.int(2))
                            push(epoch, {
                                type: "create",
                                key: key(),
                                path: oldPath,
                                content: randomContent(random)
                            });
                        break;
                    }
                    case 4: {
                        if (model.documents.size < 2) {
                            push(epoch, {
                                type: "create",
                                key: key(),
                                path: path(),
                                content: randomContent(random)
                            });
                            break;
                        }
                        const other = random.pick(
                            [...model.documents.values()].filter(
                                (d) => d.key !== doc.key
                            )
                        );
                        push(epoch, {
                            type: "swap",
                            key: doc.key,
                            other: other.key,
                            temporary: `temporary-${round}-${i}.md`
                        });
                        break;
                    }
                    default:
                        push(epoch, {
                            type: "write",
                            key: doc.key,
                            content:
                                typeof doc.content === "string"
                                    ? Array.from(doc.content)
                                          .slice(
                                              random.int(
                                                  Array.from(doc.content)
                                                      .length + 1
                                              )
                                          )
                                          .join("") +
                                      `\nreplacement ${round}-${i} 🦊\n`
                                    : [
                                          ...doc.content.slice(
                                              random.int(doc.content.length + 1)
                                          ),
                                          0,
                                          random.int(256)
                                      ]
                        });
                }
            }
            if (family >= 3 && family <= 7) {
                // A fresh surviving upload guarantees the chosen fault is exercised,
                // regardless of coalescing in the preceding primitive history.
                const target = key();
                push(epoch, {
                    type: "create",
                    key: target,
                    path: `fault-${round}.md`,
                    content: `fault base ${round}\n`
                });
                if (family === 3 || family === 4) {
                    epoch.hold = {
                        kind: "create",
                        point: family === 3 ? "before" : "after"
                    };
                    epoch.drop = {
                        kind: "manifest",
                        point: random.pick(["before", "after"])
                    };
                    epoch.tail = [
                        {
                            type: "write",
                            key: target,
                            content: `fault base ${round}\nTAIL ${round}\n`
                        }
                    ];
                    if (family === 3)
                        epoch.tail.push({
                            type: "rename",
                            key: target,
                            path: `tail-${round}.md`
                        });
                    epoch.delayedTail = family === 4;
                    for (const action of epoch.tail) model.apply(action);
                } else {
                    const kind = family === 5 ? "create" : "manifest";
                    epoch.crash =
                        family === 7
                            ? {
                                  stopAtBoundary: {
                                      type: "persistence",
                                      label: random.pick([
                                          "before:save",
                                          "durable:save"
                                      ]),
                                      afterAccepted: kind
                                  }
                              }
                            : { stopAt: kind };
                    epoch.serverCrash = family === 6;
                    epoch.tail = [
                        {
                            type: "write",
                            key: target,
                            content: `fault base ${round}\nAFTER CRASH ${round}\n`
                        }
                    ];
                    for (const action of epoch.tail) model.apply(action);
                }
            }
        }
        program.epochs.push(epoch);
        if (family === 0) {
            const pair = epoch.actions[0];
            if (pair.type !== "pair")
                throw new Error("Missing independent creates");
            const follow: Epoch = { writer: random.int(clients), actions: [] };
            push(follow, {
                type: "write",
                key: pair.other,
                content: randomContent(random)
            });
            push(follow, { type: "rename", key: pair.other, path: path() });
            if (random.int(2)) {
                const previous = model.get(pair.other).path;
                push(follow, { type: "delete", key: pair.other });
                push(follow, {
                    type: "create",
                    key: key(),
                    path: previous,
                    content: randomContent(random)
                });
            }
            program.epochs.push(follow);
        }
    }
    return {
        version: 2,
        seed,
        iterations,
        clients,
        program
    };
}
