# Shared by the tag checks, version bump and release packaging scripts.
versioned_workspaces=(sync-client obsidian-plugin local-client-cli)
workspace_args=()
manifests=(manifest.json frontend/obsidian-plugin/manifest.json)

for workspace in "${versioned_workspaces[@]}"; do
    workspace_args+=(--workspace "$workspace")
    manifests+=("frontend/$workspace/package.json")
done

release_targets=(
    x86_64-unknown-linux-gnu x86_64-unknown-linux-musl aarch64-unknown-linux-gnu
    armv7-unknown-linux-gnueabihf x86_64-pc-windows-gnu
)

server_filename() {
    case "$1" in
        x86_64-unknown-linux-gnu) echo sync-server-linux-x86_64 ;;
        x86_64-unknown-linux-musl) echo sync-server-linux-x86_64-musl ;;
        aarch64-unknown-linux-gnu) echo sync-server-linux-aarch64 ;;
        armv7-unknown-linux-gnueabihf) echo sync-server-linux-armv7 ;;
        x86_64-pc-windows-gnu) echo sync-server-windows-x86_64.exe ;;
        *windows*) echo "sync-server-${1//-/_}.exe" ;;
        *) echo "sync-server-${1//-/_}" ;;
    esac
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
