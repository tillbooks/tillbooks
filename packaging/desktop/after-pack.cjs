// electron-builder afterPack hook: put the server payload's production dependencies into the app.
//
// electron-builder leaves every `node_modules` folder out of an `extraResources` copy, whatever the
// filter says. The payload (build-payload.mjs) therefore arrived at resources/app without its
// dependencies, and the packaged server could not load better-sqlite3: the red smoke step of the
// desktop release for 1.0.0-beta.11 and 11.1. This hook copies the folder after the app directory is
// laid out and before the installers are made, so AppImage, deb, setup.exe and appx all carry it.
const { cpSync, existsSync } = require('node:fs');
const { join } = require('node:path');

/** Copy `<payloadDir>/node_modules` to `<appOutDir>/resources/app/node_modules`. */
function copyPayloadDependencies(appOutDir, payloadDir = join(__dirname, 'payload')) {
  const from = join(payloadDir, 'node_modules');
  if (!existsSync(from)) throw new Error(`desktop payload has no node_modules at ${from}: run build-payload.mjs first`);
  const to = join(appOutDir, 'resources', 'app', 'node_modules');
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  return to;
}

module.exports = async (context) => {
  copyPayloadDependencies(context.appOutDir);
};
module.exports.copyPayloadDependencies = copyPayloadDependencies;
