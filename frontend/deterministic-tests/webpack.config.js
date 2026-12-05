const path = require("path");
const webpack = require("webpack");

module.exports = {
    entry: {
        cli: "./src/cli.ts",
        "crash-worker": "./src/crash-worker.ts",
        "agent-worker": "./src/agent-worker.ts"
    },
    target: "node",
    externals: { "sync-client": "commonjs sync-client" },
    mode: "production",
    optimization: {
        minimize: false
    },
    module: {
        rules: [
            {
                test: /\.ts$/,
                use: "ts-loader"
            }
        ]
    },
    resolve: {
        extensions: [".ts", ".js"]
    },
    output: {
        globalObject: "this",
        filename: "[name].js",
        path: path.resolve(__dirname, "dist")
    },
    plugins: [
        new webpack.BannerPlugin({ banner: "#!/usr/bin/env node", raw: true })
    ]
};
