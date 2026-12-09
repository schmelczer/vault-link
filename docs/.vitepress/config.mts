import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { defineConfig } from "vitepress"

const repository = "https://git.schmelczer.dev/andras/vault-link"
const revision = process.env.FORGEJO_SHA || process.env.GITHUB_SHA
const source = revision ? `${repository}/src/commit/${revision}` : repository

// Keep published bookmarks working without indexing duplicate pages.
const redirects = {
    "guide/getting-started": "server-setup.html",
    "guide/what-is-vaultlink": "../",
    "guide/alternatives": "../",
    "guide/limitations": "../architecture/#when-two-devices-edit-the-same-file",
    "config/authentication": "server.html#give-someone-access",
    "config/advanced": "server.html#common-settings",
    "architecture/data-flow": "./#how-a-rename-reaches-another-device",
    "architecture/sync-algorithm": "./#when-two-devices-edit-the-same-file",
    "architecture/sync-client": "./",
    README: "./"
}

export default defineConfig({
    title: "VaultLink",
    description: "Set up a self-hosted VaultLink server and sync your Obsidian vault or a local folder.",
    base: "/vault-link/",
    srcExclude: ["README.md"],
    themeConfig: {
        logo: { src: "/vaultlink-logo.svg", alt: "VaultLink" },
        siteTitle: false,
        nav: [
            { text: "Setup", link: "/guide/server-setup", activeMatch: "^/guide/" },
            { text: "Architecture", link: "/architecture/" },
            { text: "Source", link: source }
        ],
        sidebar: [
            {
                text: "Setup",
                items: [
                    { text: "Run the server", link: "/guide/server-setup" },
                    { text: "Connect Obsidian", link: "/guide/obsidian-plugin" },
                    { text: "Sync a folder with the CLI", link: "/guide/cli-client" }
                ]
            },
            {
                text: "Reference",
                items: [
                    { text: "Server configuration", link: "/config/server" },
                    { text: "Architecture", link: "/architecture/" }
                ]
            }
        ],
        search: { provider: "local" }
    },
    head: [["link", { rel: "icon", type: "image/svg+xml", href: "/vault-link/logo.svg" }]],
    async buildEnd({ outDir }) {
        await Promise.all(
            Object.entries(redirects).map(([from, to]) =>
                writeFile(
                    join(outDir, from + ".html"),
                    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Page moved · VaultLink</title><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=${to}"><a href="${to}">Continue to the VaultLink documentation</a></html>\n`
                )
            )
        )
    }
})
