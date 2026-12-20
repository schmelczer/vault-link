import path from "node:path";
import { fileURLToPath } from "node:url";
import webpack, { type Configuration } from "webpack";
import { merge } from "webpack-merge";
import packageJson from "./package.json" with { type: "json" };

const common = {
    entry: "./src/index.ts",

    module: {
        rules: [
            {
                test: /\.ts$/,
                use: [
                    {
                        loader: "ts-loader",
                        options: {
                            compiler: fileURLToPath(
                                import.meta.resolve("typescript")
                            ),
                            configFile: "tsconfig.build.json",
                            onlyCompileBundledFiles: true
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
        target: "node",
        output: {
            path: path.resolve(import.meta.dirname, "dist"),
            filename: "sync-client.node.js",
            library: { type: "commonjs2" }
        }
    })
];
