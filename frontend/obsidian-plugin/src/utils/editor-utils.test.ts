import { describe, it, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import {
    lineAndColumnToPosition,
    positionToLineAndColumn,
    rateLimit
} from "./editor-utils";

describe("lineAndColumnToPosition", () => {
    it("should return the correct position for the first line", () => {
        assert.strictEqual(lineAndColumnToPosition("Hello\nWorld", 0, 3), 3);
    });

    it("should return the correct position for the second line", () => {
        assert.strictEqual(lineAndColumnToPosition("Hello\nWorld", 1, 2), 8);
    });

    it("should return the correct position for an empty string", () => {
        assert.strictEqual(lineAndColumnToPosition("", 0, 0), 0);
    });

    it("handles carriage returns", () => {
        assert.strictEqual(lineAndColumnToPosition("a\nb", 1, 1), 3);
        assert.strictEqual(lineAndColumnToPosition("a\r\nb", 1, 1), 3);
    });

    it("should handle multi-line strings with varying lengths", () => {
        assert.strictEqual(
            lineAndColumnToPosition("Line1\nLongerLine2\nShort3", 2, 4),
            22
        );
    });

    it("should throw an error if line or column is out of range", () => {
        assert.throws(() => lineAndColumnToPosition("Line1\nLine2", 3, 0));
        assert.throws(() => lineAndColumnToPosition("Line1\nLine2", 1, 10));
    });
});

describe("positionToLineAndColumn", () => {
    test("converts position to line and column in multi-line text", () => {
        const text = "ab\ncd\n";

        assert.deepStrictEqual(positionToLineAndColumn(text, 0), {
            line: 0,
            column: 0
        });
        assert.deepStrictEqual(positionToLineAndColumn(text, 3), {
            line: 1,
            column: 0
        });
        assert.deepStrictEqual(positionToLineAndColumn(text, 6), {
            line: 2,
            column: 0
        });
    });

    test("handles carriage returns", () => {
        assert.deepStrictEqual(positionToLineAndColumn("a\nb", 3), {
            line: 1,
            column: 1
        });
        assert.deepStrictEqual(positionToLineAndColumn("a\r\nb", 3), {
            line: 1,
            column: 1
        });
        assert.deepStrictEqual(
            positionToLineAndColumn("line1\r\nline2\r\nline3\r\n", 12),
            { line: 2, column: 0 }
        );
    });

    test("handles empty input and end-of-text", () => {
        assert.deepStrictEqual(positionToLineAndColumn("", 0), {
            line: 0,
            column: 0
        });
        assert.deepStrictEqual(positionToLineAndColumn("End", 3), {
            line: 0,
            column: 3
        });
    });

    test("throws error for position out of range", () => {
        assert.throws(() => positionToLineAndColumn("Short text", 15));
        assert.throws(() => positionToLineAndColumn("Short text", -1));
    });
});

describe("rateLimit", () => {
    beforeEach(() => {
        mock.timers.enable({ apis: ["setTimeout"] });
    });

    afterEach(() => {
        mock.timers.reset();
    });

    it("should call the function immediately on first invocation", async () => {
        const mockFn = mock.fn<() => Promise<string>>();
        mockFn.mock.mockImplementation(async () => "result");

        const rateLimited = rateLimit(mockFn, 100);

        const promise = rateLimited();
        assert.strictEqual(mockFn.mock.callCount(), 1);

        await promise;
    });

    it("should call the function again after the interval has passed", async () => {
        const mockFn = mock.fn<(value: number) => Promise<string>>();
        mockFn.mock.mockImplementation(async () => "result");

        const rateLimited = rateLimit(mockFn, 100);

        await rateLimited(1);
        mock.timers.tick(200);

        await rateLimited(2);

        assert.strictEqual(mockFn.mock.callCount(), 2);
        assert.deepStrictEqual(mockFn.mock.calls[1]?.arguments, [2]);
    });

    it("should use the most recent arguments if multiple calls are made within interval", async () => {
        const mockFn = mock.fn<(value: string) => Promise<string>>();
        mockFn.mock.mockImplementation(async (val: string) => `${val}-result`);

        const rateLimited = rateLimit(mockFn, 100);

        const promise1 = rateLimited("first");
        mock.timers.tick(10);

        const promise2 = rateLimited("second");
        mock.timers.tick(10);

        const promise3 = rateLimited("third");
        mock.timers.tick(1000);

        assert.strictEqual(await promise1, "first-result");
        assert.strictEqual(await promise2, "third-result");
        assert.strictEqual(await promise3, undefined);
        assert.strictEqual(mockFn.mock.callCount(), 2);
    });
});
