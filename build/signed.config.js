// electron-builder config for Developer ID signed + notarized builds (auto-update enabled).
const base = require('../package.json').build;
module.exports = { ...base, extraMetadata: { ldSigned: true } };
