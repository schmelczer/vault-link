import path from "node:path";
import { fileURLToPath } from "node:url";
import webpack, { type Configuration } from "webpack";
import { merge } from "webpack-merge";
import packageJson from "./package.json" with { type: "json" };

const common = {
    module: {
        rules: [
            {
                test: /\.ts$/,
                use: [
                    {
                        loader: "ts-loader",
                        options: {
                            configFile: "tsconfig.build.json"
                        }
                    }
                ]
            },
            {
                test: /\.wasm$/,
                type: "asset/inline"
            }
        ]
    },

    plugins: [
        new webpack.DefinePlugin({
            __CURRENT_VERSION__: JSON.stringify(packageJson.version)
        })
    ],

    optimization: {
        // the consuming project should take care of minification
        minimize: false
    },

    resolve: {
        extensions: [".ts", ".js"],
        alias: {
            root: import.meta.dirname,
            src: path.resolve(import.meta.dirname, "src")
        }
    },

    performance: {
        hints: false // it's a library, no need to warn about its size
    }
} satisfies Configuration;

export default [
    merge<Configuration>(common, {
        target: "web",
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
            fallback: {
                path: fileURLToPath(import.meta.resolve("path-browserify"))
            }
        }
    }),

    merge<Configuration>(common, {
        target: "node26",
        entry: {
            "sync-client.node": "./src/index.ts",
            node: "./node/index.ts"
        },
        // Share error classes and runtime state with the host's client.
        externals: { "sync-client": "commonjs sync-client" },
        output: {
            path: path.resolve(import.meta.dirname, "dist"),
            filename: "[name].js",
            // Both targets emit declarations. One compiler cleans obsolete
            // declarations and leaves the browser bundle in place.
            clean: { keep: /^sync-client\.web\.js$/u },
            library: { type: "commonjs2" }
        }
    })
];
