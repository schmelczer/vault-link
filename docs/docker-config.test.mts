import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { parse } from "yaml"

function read(path: string) {
    return readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n")
}

function section(path: string, heading: string) {
    const body = read(path)
        .split(/^## /m)
        .find((part) => part.startsWith(`${heading}\n`))
    assert(body, `Missing "${heading}" in ${path}`)

    const yaml = body.match(/^```yaml\n([\s\S]*?)\n```$/m)?.[1]
    assert(yaml, `Missing Compose example in "${heading}"`)

    return { heading, body, example: parse(yaml) }
}

function checkPath(page: ReturnType<typeof section>, path: string) {
    assert(page.body.includes(`\`${path}\``), `"${page.heading}" must refer to ${path}`)
}

const setup = section("guide/server-setup.md", "Start with Docker")
const edit = section("config/server.md", "Edit the Docker configuration")
const [service] = Object.keys(setup.example.services)
const server = setup.example.services[service]

const runtime = read("../sync-server/Dockerfile")
    .split(/^FROM /im)
    .at(-1)!
const workdir = [...runtime.matchAll(/^WORKDIR\s+(\S+)/gim)].at(-1)?.[1]
const configArg = read("../sync-server/src/main.rs").match(/#\[arg\(([^)]*)\)\]\s*config_path:/)?.[1]

test("the generated configuration is editable through the documented host directory", () => {
    const filename = configArg?.match(/default_value\s*=\s*"([^"]+)"/)?.[1]
    assert(filename, "Expected a default filename for the server's config_path argument")
    assert(workdir, "Expected a working directory in the final Docker image")

    const mount = server.volumes.find((value: string) => value.endsWith(`:${workdir}`))
    assert(mount?.startsWith("./"), `Expected a writable host directory mounted at ${workdir}`)

    const hostFile = `${mount.split(":")[0]}/${filename}`
    checkPath(setup, hostFile)
    checkPath(edit, hostFile)
    checkPath(edit, `${workdir}/${filename}`)
})

test("the existing configuration is mounted read-only without losing the data mount", () => {
    const variable = configArg?.match(/env\s*=\s*"([^"]+)"/)?.[1]
    assert(variable, "Expected an environment variable for the server's config_path argument")

    const path = edit.example.environment[variable]
    assert(path?.startsWith("/"), `Set ${variable} to the mounted configuration path`)
    assert(edit.example.volumes.includes(`./config.yml:${path}:ro`), `Mount ./config.yml read-only at ${path}`)
    checkPath(edit, "./config.yml")
    checkPath(edit, path)

    for (const mount of server.volumes) {
        assert(edit.example.volumes.includes(mount), `Keep the setup mount ${mount} when adding a configuration file`)
    }
})

test("the Docker editing commands target the Compose service from the setup guide", () => {
    assert.equal(edit.body.match(/^docker compose restart (\S+)$/m)?.[1], service)
    assert.equal(edit.body.match(/^docker compose logs (?:--tail \d+ )?(\S+)$/m)?.[1], service)
    assert.equal(edit.body.match(/`docker compose up -d --force-recreate ([^`]+)`/)?.[1], service)
    assert.doesNotMatch(edit.body, /\bdocker\s+(?:cp|exec)\b/)
})
