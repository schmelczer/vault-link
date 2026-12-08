# Working on the documentation

From the repository root, start VitePress with Node.js 25.

```sh
cd docs
npm ci
npm run dev
```

Open the local URL printed in the terminal under `/vault-link/`. To run the same formatting, spelling and build checks as CI, run `./scripts/build-docs.sh` from the repository root. The static site is written to `docs/.vitepress/dist/`.
