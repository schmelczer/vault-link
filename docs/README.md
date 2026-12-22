# Working on the documentation

From the repository root, start VitePress with Node.js 26.

```sh
cd docs
npm ci
npm run dev
```

Open the local URL printed in the terminal. To run the same formatting, spelling and build checks as CI, run `scripts/build-docs.sh` from the repository root. The static site is written to `docs/.vitepress/dist/`.

On `main`, Forgejo hands the `pages-build-0` artifact to the Pages deployer for [vault-link.schmelczer.dev](https://vault-link.schmelczer.dev/). Pull requests only build and check the site.
