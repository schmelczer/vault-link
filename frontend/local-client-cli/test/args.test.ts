import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as assert from "node:assert/strict";
import { parseArgs } from "../src/args";
import { MAX_PORT, MAX_TIMER_DELAY_MS, SYNC_INTERVAL_MS } from "../src/consts";
import { DEFAULT_SETTINGS, LogLevel } from "sync-client";

const original = { ...process.env };

test.beforeEach(() => {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("VAULTLINK_")) {
            Reflect.deleteProperty(process.env, key);
        }
    }
});

test.after(() => {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("VAULTLINK_")) {
            Reflect.deleteProperty(process.env, key);
        }
    }

    for (const [key, value] of Object.entries(original)) {
        if (key.startsWith("VAULTLINK_")) {
            process.env[key] = value;
        }
    }
});

const required = [
    "node",
    "cli.js",
    "-l",
    "notes",
    "-r",
    "https://EXAMPLE.test/",
    "-t",
    "token",
    "-v",
    " Notes "
];

test("a missing value cannot consume a standalone long option", () => {
    for (const flag of ["--config", "-l", "-v", "-t"]) {
        assert.throws(
            () => parseArgs([...required, flag, "--unknown"]),
            /Missing value for/u
        );
    }

    const options = parseArgs([...required, "--token=--literal"]);

    assert.equal(options.settings.token, "--literal");
});

test("validate raw vault names and printable tokens before starting", () => {
    for (const name of ["\tNotes", "Notes\n", "\uFEFFNotes", "Notes\uFEFF"]) {
        assert.throws(
            () => parseArgs([...required, "-v", name]),
            /vault-name/u
        );
    }

    for (const value of [
        " test",
        "test ",
        "test\n",
        "a\tb",
        "café",
        "a\u007fb"
    ]) {
        assert.throws(() => parseArgs([...required, "-t", value]), /--token/u);
    }

    const options = parseArgs([...required, "--token", "a b!~"]);

    assert.equal(options.settings.token, "a b!~");
});

test("required flags, canonical identity and defaults", () => {
    const opts = parseArgs(required);

    assert.equal(opts.settings.remoteUri, "https://example.test");
    assert.equal(opts.settings.vaultName, "notes");
    assert.equal(opts.logLevel, LogLevel.INFO);
    assert.equal(opts.quiet, false);

    for (let i = 2; i < required.length; i += 2) {
        const flag = required[i];
        assert.ok(flag !== undefined);

        assert.throws(
            () => parseArgs(required.filter((_, j) => j !== i && j !== i + 1)),
            /required option/
        );
        assert.throws(() => parseArgs([...required, flag, " "]));
    }

    for (const uri of [
        "http://",
        "http:///notes",
        "file:///a",
        "http://a/path?q=1",
        "http://a/#f",
        "https://user:secret@a"
    ]) {
        assert.throws(() => parseArgs([...required, "-r", uri]), /remote-uri/);
    }

    for (const name of ["..", "x/y", "x\\y", "n\nx"]) {
        assert.throws(() => parseArgs([...required, "-v", name]), /vault-name/);
    }
});

test("the quiet flag overrides the environment", () => {
    process.env.VAULTLINK_QUIET = "false";

    const result = parseArgs([...required, "--quiet"]);

    assert.equal(result.quiet, true);
    assert.equal(parseArgs(required).quiet, false);
});

test("the WebSocket retry interval must fit a timer", () => {
    const retry = [...required, "--websocket-retry-interval-ms"];

    const options = parseArgs([...retry, String(MAX_TIMER_DELAY_MS)]);

    assert.equal(options.settings.webSocketRetryIntervalMs, MAX_TIMER_DELAY_MS);

    for (const value of ["0", "1.5", String(MAX_TIMER_DELAY_MS + 1), "12ms"]) {
        assert.throws(() => parseArgs([...retry, value]), /retry-interval/);
    }
});

test("the health listener accepts the highest valid port", () => {
    process.env.VAULTLINK_HEALTH_PORT = String(MAX_PORT);

    const options = parseArgs(required);

    assert.equal(options.healthPort, MAX_PORT);
});

function configFile(t: TestContext, contents: string): string {
    const directory = mkdtempSync(join(tmpdir(), "vaultlink-config-"));
    t.after(() => {
        rmSync(directory, { recursive: true, force: true });
    });

    const file = join(directory, "client.yaml");
    writeFileSync(file, contents);

    return file;
}

const yamlSettings = `local_path: files
remote_uri: http://127.0.0.1:3000
vault_name: notes
token: file-token
health_port: 8374
websocket_retry_interval_ms: 1200
log_level: warning
quiet: true`;

test("a YAML block scalar with a trailing newline cannot enter the network retry loop", (t) => {
    const config = configFile(
        t,
        yamlSettings.replace("file-token", "|\n  secret")
    );

    assert.throws(
        () => parseArgs(["node", "cli.js", "--config", config]),
        /--token requires printable ASCII/u
    );
});

test("YAML config accepts all client settings and resolves paths beside the file", (t) => {
    const file = configFile(t, yamlSettings);
    const args = parseArgs(["node", "cli.js", "--config", file]);

    assert.deepEqual(args, {
        configPath: file,
        localPath: join(dirname(file), "files"),
        settings: {
            ...DEFAULT_SETTINGS,
            remoteUri: "http://127.0.0.1:3000",
            vaultName: "notes",
            token: "file-token",
            isSyncEnabled: true,
            webSocketRetryIntervalMs: 1200,
            syncIntervalMs: SYNC_INTERVAL_MS
        },
        healthPort: 8374,
        logLevel: LogLevel.WARNING,
        quiet: true
    });
});

test("flags override environment, environment overrides YAML, and override paths retain their base", (t) => {
    const file = configFile(t, yamlSettings);
    const env = {
        VAULTLINK_CONFIG: file,
        VAULTLINK_HEALTH_PORT: "8351",
        VAULTLINK_TOKEN: "env-token",
        VAULTLINK_LOG_LEVEL: "warning"
    };
    const saved = { ...process.env };

    Object.assign(process.env, env);
    t.after(() => {
        for (const key of Object.keys(env)) {
            if (saved[key] === undefined) {
                Reflect.deleteProperty(process.env, key);
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const args = parseArgs([
        "node",
        "cli.js",
        "-l",
        "cli-files",
        "--log-level",
        "DEBUG"
    ]);

    assert.equal(args.localPath, "cli-files");
    assert.equal(args.healthPort, 8351);
    assert.equal(args.settings.token, "env-token");
    assert.equal(args.logLevel, LogLevel.DEBUG);

    const override = configFile(t, "quiet: false");
    const partial = parseArgs([...required, "--config", override]);

    assert.equal(partial.settings.token, "token");
    assert.equal(partial.quiet, false);
});

test("config fails early for missing files, malformed YAML, unknown keys, and invalid values", (t) => {
    const file = configFile(t, "");

    assert.throws(
        () => parseArgs([...required, "--config", file + ".missing"]),
        /ENOENT/u
    );

    for (const [yaml, expected] of [
        ["token: [private-token", /Invalid YAML/u],
        ["vault_name: one\nvault_name: two", /Invalid YAML/u],
        ["[not, a, mapping]", /mapping/u],
        ["unknown: true", /Unknown option 'unknown'/u],
        ["local_path: ' '", /local_path/u],
        [`health_port: ${MAX_PORT + 1}`, /health.port/u],
        ["quiet: 'false'", /quiet/u],
        ["websocket_retry_interval_ms: 1.5", /websocket-retry-interval-ms/u]
    ] as const) {
        writeFileSync(file, yaml);

        assert.throws(
            () => parseArgs([...required, "--config", file]),
            expected
        );
    }
});
