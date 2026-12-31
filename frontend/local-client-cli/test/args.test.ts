import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as assert from "node:assert/strict";
import { parseArgs } from "../src/args";
import { MAX_PORT, MAX_TIMER_DELAY_MS } from "../src/consts";
import { createIgnoreMatcher, LogLevel } from "sync-client";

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

test("sync is the default mode and preview is opt-in", () => {
    const sync = parseArgs(required);
    const preview = parseArgs([...required, "--preview"]);

    assert.equal(sync.mode, "sync");
    assert.equal(preview.mode, "preview");
});

test("a missing value cannot consume a standalone preview request", () => {
    for (const flag of ["--ignore-pattern", "--config", "-l", "-v", "-t"]) {
        assert.throws(
            () => parseArgs([...required, flag, "--preview"]),
            /Missing option value before --preview/u
        );
    }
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

    assert.equal(options.token, "a b!~");
});

test("required flags, canonical identity and defaults", () => {
    const opts = parseArgs(required);

    assert.equal(opts.remoteUri, "https://example.test");
    assert.equal(opts.vaultName, "notes");
    assert.equal(opts.maxFileSizeMb, Infinity);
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

test("environment lists, booleans and CLI overrides", () => {
    process.env.VAULTLINK_IGNORE_PATTERNS = '["private notes/**","**/*.tmp"]';
    process.env.VAULTLINK_QUIET = "false";

    const result = parseArgs(required);

    assert.equal(result.quiet, false);
    assert.deepEqual(result.ignorePattern, ["private notes/**", "**/*.tmp"]);

    process.env.VAULTLINK_QUIET = "true";
    assert.equal(parseArgs(required).quiet, true);

    process.env.VAULTLINK_IGNORE_PATTERNS = "broken";
    assert.throws(() => parseArgs(required), /JSON array/);
    assert.deepEqual(
        parseArgs([
            ...required,
            "--ignore-pattern",
            "one",
            "two",
            "--ignore-pattern",
            "three"
        ]).ignorePattern,
        ["one", "two", "three"]
    );
});

test("numeric limits", () => {
    assert.equal(
        parseArgs([
            ...required,
            "--max-file-size-mb",
            "50",
            "--max-file-size-mb",
            "0.5"
        ]).maxFileSizeMb,
        0.5
    );

    for (const value of ["-1", "Infinity", "1e100"]) {
        assert.throws(
            () => parseArgs([...required, "--max-file-size-mb", value]),
            /max-file-size/
        );
    }

    const retry = [...required, "--websocket-retry-interval-ms"];

    const options = parseArgs([...retry, String(MAX_TIMER_DELAY_MS)]);

    assert.equal(options.websocketRetryIntervalMs, MAX_TIMER_DELAY_MS);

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
ignore_patterns: ['*.tmp', '**/.DS_Store']
max_file_size_mb: 0.5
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

test("CLI, YAML and environment exclusions share the same glob policy", (t) => {
    const config = configFile(t, "");
    const fromSources = (pattern: string): (() => string[])[] => {
        const patterns = JSON.stringify([pattern]);
        writeFileSync(config, "ignore_patterns: " + patterns);
        Reflect.deleteProperty(process.env, "VAULTLINK_IGNORE_PATTERNS");

        return [
            (): string[] =>
                parseArgs([...required, "--ignore-pattern", pattern])
                    .ignorePattern,
            (): string[] =>
                parseArgs([...required, "--config", config]).ignorePattern,
            (): string[] => {
                process.env.VAULTLINK_IGNORE_PATTERNS = patterns;

                return parseArgs(required).ignorePattern;
            }
        ];
    };

    for (const read of fromSources("#private/**")) {
        const ignore = createIgnoreMatcher(read());

        assert.equal(ignore("#private/draft.md"), true);
        assert.equal(ignore("draft.md"), false);
    }

    for (const read of fromSources("\\!private/**")) {
        const ignore = createIgnoreMatcher(read());

        assert.equal(ignore("!private/draft.md"), true);
        assert.equal(ignore("draft.md"), false);
    }

    for (const invalid of ["", "  ", "!notes/**", "a".repeat(65537)]) {
        for (const read of fromSources(invalid)) {
            assert.throws(read, /ignore/iu);
        }
    }
});

test("YAML config accepts all client settings and resolves paths beside the file", (t) => {
    const file = configFile(t, yamlSettings);
    const args = parseArgs(["node", "cli.js", "--config", file]);

    assert.deepEqual(args, {
        mode: "sync",
        configPath: file,
        localPath: join(dirname(file), "files"),
        remoteUri: "http://127.0.0.1:3000",
        vaultName: "notes",
        token: "file-token",
        healthPort: 8374,
        ignorePattern: ["*.tmp", "**/.DS_Store"],
        maxFileSizeMb: 0.5,
        websocketRetryIntervalMs: 1200,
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
        VAULTLINK_MAX_FILE_SIZE_MB: "2"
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
        "--max-file-size-mb",
        "0",
        "--ignore-pattern",
        "*.log"
    ]);

    assert.equal(args.localPath, "cli-files");
    assert.equal(args.healthPort, 8351);
    assert.equal(args.token, "env-token");
    assert.equal(args.maxFileSizeMb, 0);
    assert.deepEqual(args.ignorePattern, ["*.log"]);

    const override = configFile(t, "quiet: false\nignore_patterns: []");
    const partial = parseArgs([...required, "--config", override]);

    assert.equal(partial.token, "token");
    assert.equal(partial.quiet, false);
    assert.deepEqual(partial.ignorePattern, []);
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
        ["ignore_patterns: '*.tmp'", /ignore_patterns/u],
        ["ignore_patterns: [true]", /ignore_patterns/u],
        ["quiet: 'false'", /quiet/u],
        ["max_file_size_mb: -2", /max-file-size-mb/u],
        ["websocket_retry_interval_ms: 1.5", /websocket-retry-interval-ms/u]
    ] as const) {
        writeFileSync(file, yaml);

        assert.throws(
            () => parseArgs([...required, "--config", file]),
            expected
        );
    }
});
