import assert from "node:assert/strict";
import { test } from "node:test";
import { FileChanges } from "./editor-utils";

test("file notifications coalesce repeated edits and retain each distinct path", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const batches: string[][] = [];
    const changes = new FileChanges((paths) => {
        batches.push(paths);
    });

    changes.add("a.md");
    changes.add("b.md");
    changes.add("a.md");
    changes.add("b.md");

    assert.deepEqual(batches, [["a.md"]]);

    context.mock.timers.tick(250);

    assert.deepEqual(batches, [["a.md"], ["b.md", "a.md"]]);

    changes.add("a.md");
    context.mock.timers.tick(250);

    assert.deepEqual(batches.at(-1), ["a.md"]);

    context.mock.timers.tick(250);
    changes.add("c.md");

    assert.deepEqual(batches.at(-1), ["c.md"]);

    changes.add("late.md");
    changes.dispose();
    context.mock.timers.tick(250);

    assert.equal(batches.length, 4);
});
