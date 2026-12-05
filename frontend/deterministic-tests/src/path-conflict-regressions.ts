import type { TestDefinition, TestStep } from "./test-definition";

const online: TestStep[] = [
    { type: "enable-sync", client: 0 },
    { type: "enable-sync", client: 1 },
    { type: "barrier" }
];
const offline: TestStep[] = [
    { type: "disable-sync", client: 0 },
    { type: "disable-sync", client: 1 }
];
const longName = `${"🦊".repeat(60)}.md`;
// 255 bytes minus the 48-byte UUID suffix and 3-byte extension leaves 51 foxes.
const longConflict = `${"🦊".repeat(51)} (conflict {{loser}}).md`;

export const PATH_CONFLICT_TESTS: Record<string, TestDefinition> = {
    "v4-path-conflict-long-utf8-name-survives-reconnect": {
        clients: 2,
        steps: [
            ...online,
            ...offline,
            { type: "create", client: 0, path: longName, content: "winner" },
            { type: "create", client: 1, path: longName, content: "loser" },
            {
                type: "remember-local-identity",
                client: 1,
                key: "loser",
                path: longName
            },
            ...online,
            {
                type: "assert-documents",
                expected: [
                    { key: "winner", path: longName, content: "winner" },
                    { key: "loser", path: longConflict, content: "loser" }
                ]
            },
            {
                type: "update",
                client: 1,
                path: longConflict,
                content: "edited conflict"
            },
            { type: "barrier" },
            { type: "reset", client: 0 },
            { type: "reset", client: 1 },
            { type: "barrier" },
            {
                type: "assert-documents",
                expected: [
                    { key: "winner", path: longName, content: "winner" },
                    {
                        key: "loser",
                        path: longConflict,
                        content: "edited conflict"
                    }
                ]
            }
        ]
    },
    "v4-path-conflict-existing-suffix-is-preserved": {
        clients: 2,
        steps: [
            ...online,
            ...offline,
            { type: "create", client: 1, path: "note.md", content: "loser" },
            {
                type: "remember-local-identity",
                client: 1,
                key: "loser",
                path: "note.md"
            },
            { type: "create", client: 0, path: "note.md", content: "winner" },
            {
                type: "create",
                client: 0,
                path: "note (conflict {{loser}}).md",
                content: "user-owned suffix"
            },
            ...online,
            {
                type: "assert-documents",
                expected: [
                    { key: "winner", path: "note.md", content: "winner" },
                    {
                        key: "blocker",
                        path: "note (conflict {{loser}}).md",
                        content: "user-owned suffix"
                    },
                    {
                        key: "loser",
                        path: "note (conflict {{loser}}) (1).md",
                        content: "loser"
                    }
                ]
            },
            { type: "reset", client: 0 },
            { type: "reset", client: 1 },
            { type: "barrier" },
            {
                type: "assert-documents",
                expected: [
                    { key: "winner", path: "note.md", content: "winner" },
                    {
                        key: "blocker",
                        path: "note (conflict {{loser}}).md",
                        content: "user-owned suffix"
                    },
                    {
                        key: "loser",
                        path: "note (conflict {{loser}}) (1).md",
                        content: "loser"
                    }
                ]
            }
        ]
    },
    "v4-path-conflict-directory-aliases-rename-the-ancestor": {
        clients: 2,
        steps: [
            ...online,
            ...offline,
            {
                type: "create",
                client: 0,
                path: "Notes/kept.md",
                content: "uppercase directory"
            },
            {
                type: "create",
                client: 0,
                path: "Straße/kept.md",
                content: "Unicode directory"
            },
            {
                type: "create",
                client: 1,
                path: "notes/branch/leaf.md",
                content: "lowercase directory"
            },
            {
                type: "create",
                client: 1,
                path: "STRASSE/leaf.md",
                content: "expanded Unicode directory"
            },
            {
                type: "remember-local-identity",
                client: 1,
                key: "case-loser",
                path: "notes/branch/leaf.md"
            },
            {
                type: "remember-local-identity",
                client: 1,
                key: "unicode-loser",
                path: "STRASSE/leaf.md"
            },
            ...online,
            {
                type: "assert-documents",
                expected: [
                    {
                        key: "case-winner",
                        path: "Notes/kept.md",
                        content: "uppercase directory"
                    },
                    {
                        key: "unicode-winner",
                        path: "Straße/kept.md",
                        content: "Unicode directory"
                    },
                    {
                        key: "case-loser",
                        path: "notes (conflict {{case-loser}})/branch/leaf.md",
                        content: "lowercase directory"
                    },
                    {
                        key: "unicode-loser",
                        path: "STRASSE (conflict {{unicode-loser}})/leaf.md",
                        content: "expanded Unicode directory"
                    }
                ]
            }
        ]
    },
    "v4-path-conflict-file-blocks-a-nested-directory": {
        clients: 2,
        steps: [
            ...online,
            ...offline,
            {
                type: "create",
                client: 0,
                path: "folder.with.dots",
                content: "blocking file"
            },
            {
                type: "create",
                client: 1,
                path: "folder.with.dots/deep/leaf.md",
                content: "nested file"
            },
            {
                type: "remember-local-identity",
                client: 1,
                key: "nested",
                path: "folder.with.dots/deep/leaf.md"
            },
            ...online,
            {
                type: "assert-documents",
                expected: [
                    {
                        key: "blocker",
                        path: "folder.with.dots",
                        content: "blocking file"
                    },
                    {
                        key: "nested",
                        path: "folder.with.dots (conflict {{nested}})/deep/leaf.md",
                        content: "nested file"
                    }
                ]
            }
        ]
    }
};
