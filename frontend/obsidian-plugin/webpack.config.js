const fs = require("node:fs/promises");
const path = require("node:path");
const MiniCssExtractPlugin = require("mini-css-extract-plugin");

module.exports = (env, argv) => ({
    devtool: argv.mode === "development" ? "inline-source-map" : false,
    entry: {
        index: "./src/vault-link-plugin.ts"
    },
    watchOptions: {
        ignored: "**/node_modules"
    },

    externals: {
        "node:assert/strict": "commonjs node:assert/strict",
        "node:fs/promises": "commonjs node:fs/promises",
        "node:fs": "commonjs node:fs",
        "node:path": "commonjs node:path",
        "node:crypto": "commonjs node:crypto",
        "node:timers/promises": "commonjs node:timers/promises",
        obsidian: "commonjs obsidian",
        "@codemirror/state": "commonjs @codemirror/state",
        "@codemirror/view": "commonjs @codemirror/view"
    },

    plugins: [
        new MiniCssExtractPlugin({
            filename: "styles.css"
        }),
        {
            apply: (compiler) => {
                if (argv.mode !== "development") {
                    return;
                }

                const destinations = (
                    process.env.VAULTLINK_OBSIDIAN_PLUGIN_DIRS ?? ""
                )
                    .split(path.delimiter)
                    .map((dir) => dir.trim())
                    .filter(Boolean);

                compiler.hooks.done.tapPromise(
                    "Copy VaultLink",
                    async (stats) => {
                        if (stats.hasErrors()) {
                            return;
                        }

                        for (const destination of destinations) {
                            await fs.cp(compiler.outputPath, destination, {
                                recursive: true
                            });
                            await fs.appendFile(
                                path.join(destination, ".hotreload"),
                                ""
                            );
                        }
                    }
                );
            }
        }
    ],

    module: {
        rules: [
            {
                test: /manifest\.json$/i,
                type: "asset/resource",
                generator: {
                    filename: "[name][ext]"
                }
            },
            {
                test: /\.scss$/i,
                use: [MiniCssExtractPlugin.loader, "css-loader", "sass-loader"]
            },
            {
                test: /\.ts$/,
                use: ["ts-loader"]
            }
        ]
    },

    resolve: {
        conditionNames: ["vault-link-source", "..."],
        fallback: { path: require.resolve("path-browserify") },
        extensions: [".ts", ".js"]
    },

    output: {
        clean: true,
        filename: "main.js",
        library: {
            type: "commonjs" // required for Obsidian
        },
        path: path.resolve(__dirname, "dist"),
        publicPath: ""
    }
});
