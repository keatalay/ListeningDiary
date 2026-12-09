// electron-builder config for builds without Apple signing secrets: the same as
// package.json "build", but ad-hoc signed, not notarized, and without auto-update.
const base = require('../package.json').build;
module.exports = {
  ...base,
  mac: { ...base.mac, identity: '-', hardenedRuntime: false, notarize: false },
  extraMetadata: { ldSigned: false },
};
