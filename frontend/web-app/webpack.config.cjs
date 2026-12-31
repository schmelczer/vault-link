const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

const { Compilation, sources } = require("webpack");
const Html = require("html-webpack-plugin");
const Copy = require("copy-webpack-plugin");
const Css = require("mini-css-extract-plugin");

module.exports = (env, argv) => ({
    entry: "./src/main.ts",
    output: {
        path: path.join(__dirname, "dist"),
        filename: "app.[contenthash:10].js",
        clean: true,
        publicPath: ""
    },
    devtool:
        argv.mode === "development" ? "eval-cheap-module-source-map" : false,

    resolve: {
        fallback: { path: require.resolve("path-browserify") },
        extensions: [".ts", ".js", ".svelte"],
        conditionNames: ["vault-link-source", "svelte", "browser", "..."]
    },

    module: {
        rules: [
            {
                test: /(?<!\.svelte)\.ts$/,
                exclude: /node_modules/,
                use: { loader: "ts-loader", options: { transpileOnly: true } }
            },
            {
                test: /\.svelte\.ts$/,
                use: [
                    "svelte-loader",
                    {
                        loader: "ts-loader",
                        options: {
                            transpileOnly: true,
                            compilerOptions: { target: "ESNext" }
                        }
                    }
                ]
            },
            {
                test: /\.(svelte|svelte\.js)$/,
                use: {
                    loader: "svelte-loader",
                    options: { emitCss: true, hotReload: false }
                }
            },
            { test: /\.css$/, use: [Css.loader, "css-loader"] },
            {
                test: /\.woff2$/,
                type: "asset/resource",
                generator: { filename: "fonts/[name].[contenthash:8][ext]" }
            }
        ]
    },

    plugins: [
        new Html({ template: "./index.html" }),
        new Copy({ patterns: [{ from: "public" }] }),
        new Css({ filename: "app.[contenthash:10].css" }),
        ...(argv.mode === "production" ? [new OfflineShell()] : [])
    ],

    optimization: {
        splitChunks: {
            cacheGroups: {
                syntax: {
                    chunks: isSyntaxChunk,
                    // Keep a language and its parser together. Batch the
                    // many tiny legacy modes by their first letter.
                    name(module) {
                        const file = module.resource;
                        const language = /(?:lang-|@lezer[\\/])([\w-]+)/u.exec(
                            file
                        )?.[1];

                        return "syntax-" + (language ?? path.basename(file)[0]);
                    },
                    filename: "syntax.[id].[contenthash:10].js",
                    enforce: true,
                    priority: 10
                }
            }
        }
    },

    devServer: env?.WEBPACK_SERVE ? developmentServer() : undefined,
    performance: { hints: false }
});

// Keep shared editor code in the required shell. Only chunks requested
// exclusively by fenced-code highlighters can fail independently.
function isSyntaxChunk(chunk) {
    const groups = [...chunk.groupsIterable];

    return (
        groups.length > 0 &&
        groups.every(
            (group) =>
                group.origins.length > 0 &&
                group.origins.every((origin) =>
                    /[\\/]@codemirror[\\/]language-data[\\/]/u.test(
                        origin.module?.resource
                    )
                )
        )
    );
}

class OfflineShell {
    apply(compiler) {
        compiler.hooks.thisCompilation.tap("OfflineShell", (compilation) => {
            compilation.hooks.processAssets.tap(
                {
                    name: "OfflineShell",
                    // Hash the final filenames and bytes after webpack replaces chunk hashes.
                    stage: Compilation.PROCESS_ASSETS_STAGE_REPORT
                },
                () => {
                    const assets = compilation
                        .getAssets()
                        .filter((a) => !/\.(txt|map)$/i.test(a.name))
                        .sort((a, b) => a.name.localeCompare(b.name, "en"));

                    const template = fs.readFileSync(
                        path.join(__dirname, "worker.js"),
                        "utf8"
                    );
                    const hash = crypto.createHash("sha256").update(template);

                    for (const asset of assets) {
                        hash.update(asset.name).update(asset.source.buffer());
                    }

                    const required = assets.filter(
                        ({ name }) =>
                            /\.(js|css|html)$/u.test(name) &&
                            !name.startsWith("syntax")
                    );
                    const bytes = required.reduce(
                        (sum, asset) => sum + asset.source.size(),
                        0
                    );

                    if (required.length > 16 || bytes > 1.5 * 1024 * 1024) {
                        throw new Error(
                            `Offline shell exceeds 16 requests or 1.5 MiB (${required.length} requests, ${bytes} bytes)`
                        );
                    }

                    const worker = template
                        .replace("__BUILD__", hash.digest("hex").slice(0, 16))
                        .replace(
                            "__REQUIRED__",
                            JSON.stringify(required.map((a) => a.name))
                        )
                        .replace(
                            "__OPTIONAL__",
                            JSON.stringify(
                                assets
                                    .filter((a) => !required.includes(a))
                                    .map((a) => a.name)
                            )
                        );

                    compilation.emitAsset(
                        "sw.js",
                        new sources.RawSource(worker)
                    );
                }
            );
        });
    }
}

function developmentServer() {
    const hostname = os.hostname().toLowerCase();
    const addresses = Object.values(os.networkInterfaces())
        .flat()
        .filter((entry) => entry.family === "IPv4" && !entry.internal)
        .map((entry) => entry.address);

    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "vaultlink-https-")
    );
    const cert = path.join(directory, "cert.pem");
    const key = path.join(directory, "key.pem");

    try {
        execFileSync("mkcert", [
            "-cert-file",
            cert,
            "-key-file",
            key,
            "localhost",
            "127.0.0.1",
            hostname,
            ...addresses
        ]);

        return {
            host: "0.0.0.0",
            allowedHosts: [hostname],
            port: 5173,
            hot: false,
            static: false,
            server: {
                type: "https",
                options: {
                    cert: fs.readFileSync(cert),
                    key: fs.readFileSync(key)
                }
            },
            proxy: [
                {
                    context: ["/vaults/"],
                    target: "http://127.0.0.1:3000",
                    ws: true
                }
            ]
        };
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new Error(
                "Install mkcert to start the HTTPS dev server (on macOS: brew install mkcert).",
                { cause: error }
            );
        }

        throw error;
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
