import { defineConfig } from "vitepress"

const repository = "https://git.schmelczer.dev/andras/vault-link"
const revision = process.env.FORGEJO_SHA || process.env.GITHUB_SHA
const source = revision ? `${repository}/src/commit/${revision}` : repository

export default defineConfig({
    title: "VaultLink",
    description: "Set up a self-hosted VaultLink server and sync your Obsidian vault or a local folder.",
    sitemap: { hostname: "https://vault-link.schmelczer.dev" },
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
                    { text: "Use the web app", link: "/guide/web-app" },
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

    head: [["link", { rel: "icon", type: "image/svg+xml", href: "/logo.svg" }]]
})
