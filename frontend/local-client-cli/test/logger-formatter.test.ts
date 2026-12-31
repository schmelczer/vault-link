import { test } from "node:test";
import assert from "node:assert/strict";
import type { LogLine } from "sync-client";
import { Logger, LogLevel } from "sync-client";
import { formatLogLine } from "../src/logger-formatter";

test("headless logging filters at source, keeps no history and preserves message bytes", () => {
    const logger = new Logger(0, LogLevel.WARNING);
    const lines: LogLine[] = [];
    logger.onLogEmitted.add((line) => lines.push(line));
    logger.info("unwanted");

    const message = 'Read "notes/2.md" with version v1.2.3';
    logger.error(message);

    assert.equal(lines.length, 1);
    assert.deepEqual(logger.getMessages(LogLevel.DEBUG), []);

    const [line] = lines;
    assert.ok(line);

    assert.equal(
        formatLogLine(line),
        `${line.timestamp.toISOString()} ERROR ${message}`
    );
    assert.ok(formatLogLine(line, true).endsWith(" " + message));
});
