const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { Compilation, sources, DefinePlugin } = require("webpack");
const Html = require("html-webpack-plugin");
const Copy = require("copy-webpack-plugin");
const Css = require("mini-css-extract-plugin");

class OfflineShell {
    apply(compiler) {
        compiler.hooks.thisCompilation.tap("OfflineShell", (compilation) => {
            compilation.hooks.processAssets.tap(
                {
                    name: "OfflineShell",
                    stage: Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE
                },
                () => {
                    const assets = compilation
                        .getAssets()
                        .filter((a) => !/\.(txt|map)$/i.test(a.name));
                    const hash = crypto.createHash("sha256");
                    for (const asset of assets)
                        hash.update(asset.name).update(asset.source.buffer());
                    const worker = fs
                        .readFileSync(path.join(__dirname, "worker.js"), "utf8")
                        .replace("__BUILD__", hash.digest("hex").slice(0, 16))
                        .replace(
                            "__ASSETS__",
                            JSON.stringify(assets.map((a) => a.name))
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
        // Obsidian pins a different CodeMirror runtime in this npm workspace.
        alias: {
            "sync-client$": path.resolve(
                __dirname,
                "../sync-client/src/index.ts"
            ),
            ws$: false,
            "@codemirror/state$": path.join(
                path.dirname(require.resolve("@codemirror/state")),
                "index.js"
            )
        },
        fallback: { path: require.resolve("path-browserify") },
        extensions: [".ts", ".js", ".svelte"],
        conditionNames: ["svelte", "browser", "..."]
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
        new DefinePlugin({
            __CURRENT_VERSION__: JSON.stringify(
                require("../sync-client/package.json").version
            )
        }),
        new Html({ template: "./index.html" }),
        new Copy({ patterns: [{ from: "public" }] }),
        new Css({ filename: "app.[contenthash:10].css" }),
        ...(argv.mode === "production" ? [new OfflineShell()] : [])
    ],
    devServer: env?.WEBPACK_SERVE ? developmentServer() : undefined,
    performance: { hints: false }
});
