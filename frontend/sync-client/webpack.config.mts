import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Configuration } from "webpack";

// The Node build covers the package entry points and emits all declarations.
// The UMD build only needs JavaScript, including in watch mode.
function typescript(browser: boolean): NonNullable<Configuration["module"]> {
    const options = browser
        ? { transpileOnly: true }
        : { configFile: "tsconfig.build.json" };

    return {
        rules: [{ test: /\.ts$/u, use: { loader: "ts-loader", options } }]
    };
}

const common = {
    optimization: {
        // the consuming project should take care of minification
        minimize: false
    },

    resolve: {
        extensions: [".ts", ".js"]
    },

    performance: {
        hints: false // it's a library, no need to warn about its size
    }
} satisfies Configuration;

export default [
    {
        ...common,
        target: "web",
        module: typescript(true),
        entry: "./src/index.ts",
        output: {
            path: path.resolve(import.meta.dirname, "dist"),
            filename: "sync-client.web.js",
            library: {
                name: "SyncClient",
                type: "umd"
            },
            globalObject: "this"
        },
        resolve: {
            ...common.resolve,
            fallback: {
                path: fileURLToPath(import.meta.resolve("path-browserify"))
            }
        }
    },

    {
        ...common,
        target: "node26",
        module: typescript(false),
        entry: {
            "sync-client.node": "./src/index.ts",
            presentation: "./src/presentation.ts",
            node: "./node/index.ts"
        },
        // Share error classes and runtime state with the host's client.
        externals: { "sync-client": "commonjs sync-client" },
        output: {
            path: path.resolve(import.meta.dirname, "dist"),
            filename: "[name].js",
            clean: { keep: /^sync-client\.web\.js$/u },
            library: { type: "commonjs2" }
        }
    }
] satisfies Configuration[];
