// Run with npm run test:integration. Each test owns a disposable vault.
// Suppress watcher and socket events to control the order of sync passes.
import "./recovery/transfers.mjs";
import "./recovery/late-writes.mjs";
import "./recovery/conflicts.mjs";
import "./recovery/restarts.mjs";
import "./recovery/integrity.mjs";
import "./recovery/paths.mjs";
import "./recovery/settings.mjs";
