// electron-builder config for Developer ID signed + notarized builds (auto-update enabled).
// appId stays com.listeningdiary.app after the rename to Fermata: macOS ties
// auto-updates, Local Network permission and Keychain entries to it.
const base = require('../package.json').build;
module.exports = { ...base, extraMetadata: { ldSigned: true } };
