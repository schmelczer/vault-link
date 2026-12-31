# Working on the documentation

From the repository root, start VitePress with Node.js 26.

```sh
cd docs
npm ci
npm run dev
```

Open the local URL printed in the terminal. To run the same formatting, spelling and build checks as CI, run `scripts/build-docs.sh` from the repository root. The static site is written to `docs/.vitepress/dist/`.

On `main`, Forgejo hands the `pages-build-0` artifact to the Pages deployer for [vault-link.schmelczer.dev](https://vault-link.schmelczer.dev/). Pull requests only build and check the site.

## Check the Docker instructions

The docs build checks [Edit the Docker configuration](./config/server.md#edit-the-docker-configuration) against [Start with Docker](./guide/server-setup.md#start-with-docker), the server Dockerfile and the server's configuration argument. Update both examples when the mounts, configuration paths or service name change. To run just this check after installing dependencies, run `node --test docs/docker-config.test.mts` from the repository root.

## Refresh the web app screenshots

After changing the web app, run these commands from the repository root with Node.js 26 and Rust installed.

```sh
npm ci --prefix frontend
scripts/update-web-app-screenshots.sh
```

The script builds the web app and sync server, installs Chromium through Playwright and captures sample notes in a temporary local vault. Review the [web app guide](./guide/web-app.md) and commit the updated images in `docs/guide/screenshots/` with the UI changes.
