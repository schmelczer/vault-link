const path = require("path");
const webpack = require("webpack");

module.exports = {
    entry: {
        cli: "./src/cli.ts"
    },
    target: "node26",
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
        clean: true,
        filename: "[name].js",
        path: path.resolve(__dirname, "dist")
    },

    plugins: [
        new webpack.BannerPlugin({ banner: "#!/usr/bin/env node", raw: true })
    ]
};
