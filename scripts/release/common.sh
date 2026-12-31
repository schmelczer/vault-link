#!/usr/bin/env bash

source scripts/release/targets.sh

release_targets=()

while read -r target _; do
    release_targets+=("$target")
done < <(server_targets)

server_version() {
    awk -F '"' '/^version = / {print $2; exit}' sync-server/Cargo.toml
}

# Only workspaces with a package version participate in a tagged release.
version_files() {
    local workspaces workspace

    workspaces=$(node -p '
        require("./frontend/package.json").workspaces
            .filter(name => Object.hasOwn(require("./frontend/" + name + "/package.json"), "version"))
            .join("\n")
    ')

    manifests=(manifest.json)
    workspace_args=()

    while IFS= read -r workspace; do
        workspace_args+=(--workspace "${workspace:?No versioned workspaces}")
        manifests+=("frontend/$workspace/package.json")
    done <<< "$workspaces"
}

# Generate checksums only for the exact set of expected regular files.
# Count hidden entries, directories and links as unexpected artifacts.
release_checksums() (
    cd "$1" || exit 1
    shift
    shopt -s dotglob nullglob

    files=(main.js manifest.json styles.css vault-link.zip vaultlink-web.zip vault-link-cli.tgz)

    for target in "$@"; do
        files+=("$(server_filename "$target")")
    done

    actual=(*)
    if (( ${#actual[@]} != ${#files[@]} + 1 )); then
        echo "Unexpected release contents in $PWD" >&2
        exit 1
    fi

    for file in "${files[@]}" SHA256SUMS; do
        if [[ ! -f $file || -L $file ]]; then
            echo "Missing or invalid release file $file" >&2
            exit 1
        fi
    done

    sha256sum "${files[@]}"
)

verify_release() {
    release_checksums "$1" "${release_targets[@]}" | cmp - "$1/SHA256SUMS"
}
