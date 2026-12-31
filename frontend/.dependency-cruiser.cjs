const { workspaces } = require("./package.json");

const clientEntries = Object.values(
    require("./sync-client/package.json").exports
)
    .map((entry) => entry["vault-link-source"])
    .filter(Boolean)
    .map((file) => RegExp.escape(file.slice(2)));
const client = "^sync-client/(" + clientEntries.join("|") + ")$";

// Each app consumes the client through its package entry points. The replay
// driver also needs CLI adapters and the server's generated protocol types.
function boundaries(name) {
    const other = workspaces.filter((workspace) => workspace !== name);
    const path = "^" + name + "/";
    const target = "^(" + other.join("|") + ")/";
    const tests = path + "(test/|.*\\.test\\.ts$)";
    const allowed = [client];

    if (name === "sync-fuzz") {
        allowed.push(
            "^local-client-cli/src/(vault-state|http|file-watcher)\\.ts$",
            "^sync-client/src/services/types/"
        );
    }

    return [
        {
            name: name + "-workspace-boundary",
            severity: "error",
            from: { path, pathNot: tests },
            to: { path: target, pathNot: allowed }
        },
        {
            name: name + "-test-boundary",
            severity: "error",
            from: { path: tests },
            // Adapter tests compare the same sync internals across hosts.
            to: {
                path: target,
                pathNot: [...allowed, "^sync-client/(src|test)/"]
            }
        }
    ];
}

module.exports = {
    forbidden: [
        {
            name: "no-runtime-cycles",
            severity: "error",
            from: {},
            to: {
                circular: true,
                viaOnly: {
                    dependencyTypesNot: ["type-only", "pre-compilation-only"]
                }
            }
        },
        ...workspaces.flatMap(boundaries),
        {
            name: "browser-safe-client",
            severity: "error",
            from: { path: "^(web-app|sync-client/src)/" },
            to: { path: "^sync-client/node/" }
        }
    ],
    options: {
        includeOnly: { path: "^(" + workspaces.join("|") + ")/" },
        exclude: { path: "(^|/)(node_modules|dist)/" },
        tsPreCompilationDeps: "specify",
        enhancedResolveOptions: {
            exportsFields: ["exports"],
            conditionNames: [
                "vault-link-source",
                "import",
                "require",
                "default"
            ]
        }
    }
};
