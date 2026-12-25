import assert from "node:assert/strict";
import { test } from "node:test";
import { planMoves } from "../../src/sync-operations/moves";
import { pathsConflict } from "../../src/utils/portable-path";

test("a blocked swap also holds its dependent writes, leaving other moves free", () => {
    const a = { from: "a", to: "b/one" };
    const b = { from: "b", to: "a" };
    const write = { from: undefined, to: "b/two" };
    const other = { from: "c", to: "d" };
    const plan = planMoves([write, a, b, other]);

    plan.block(a);

    assert.deepEqual(plan.blocked, new Set([a, b, write]));
});

test("parking always frees a cycle member, including with multiple blockers", () => {
    const moves = [
        { from: "0", to: "b/three" },
        { from: "a", to: "b/two" },
        { from: "b", to: "a/one" },
        { from: "x", to: "y" },
        { from: "y", to: "x" },
        { from: "c/first", to: "d" },
        { from: "c/second", to: "e" },
        { from: "f", to: "c" }
    ];

    for (let start = 0; start < moves.length; start++) {
        const order = moves.slice(start).concat(moves.slice(0, start));
        const { steps } = planMoves(order);
        const occupied = new Set(moves.map((move) => move.from));
        const parked = new Set<string>();

        for (const { move, park } of steps) {
            occupied.delete(move.from);

            if (park) {
                assert.ok(["a", "b", "x", "y"].includes(move.from));
                assert.ok(!parked.has(move.from));

                parked.add(move.from);
            } else {
                for (const path of occupied) {
                    assert.ok(!pathsConflict(path, move.to));
                }

                occupied.add(move.to);
            }
        }

        assert.equal(parked.size, 2);
        assert.equal(steps.length, moves.length + 2);
    }
});

test("local moves through their own alias need a parking step", () => {
    for (const to of ["A", "a/child"]) {
        const move = { from: "a", to };

        assert.deepEqual(planMoves([move], true).steps, [
            { move, park: true },
            { move, park: false }
        ]);
        assert.deepEqual(planMoves([move]).steps, [{ move, park: false }]);
    }
});
