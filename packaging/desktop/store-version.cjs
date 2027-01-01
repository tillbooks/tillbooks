// The version of the Microsoft Store package (appx).
//
// The Store takes an update only with a higher number, wants four numbers and keeps the last one for
// itself (it must be 0). electron-builder drops the "-beta.N" of our version, so every beta would be
// 1.0.0.0. The third number therefore counts the betas:
//   1.0.0-beta.12    1.0.1200.0
//   1.0.0-beta.12.1  1.0.1201.0
//   1.0.0            1.0.5000.0
//   1.0.3            1.0.5003.0
const FINAL = 5000;
const MAX = 65535;

function storeVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+)(?:\.(\d+))?)?$/.exec(version);
  if (!m) throw new Error(`No Store version for ${version}: expected 1.2.3, 1.2.0-beta.4 or 1.2.0-beta.4.5`);
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number);
  let third = FINAL + patch;
  if (m[4] !== undefined) {
    const [beta, fix] = [Number(m[4]), Number(m[5] ?? 0)];
    if (patch !== 0 || beta > 49 || fix > 99) throw new Error(`No Store version for ${version}: a beta must be of x.y.0, up to beta.49.99`);
    third = beta * 100 + fix;
  }
  if (major < 1 || major > MAX || minor > MAX || third > MAX) throw new Error(`No Store version for ${version}: a number is out of the Store's range`);
  return `${major}.${minor}.${third}.0`;
}

/** Puts the Store version into the text of an AppxManifest.xml, in its Identity element only. */
function withStoreVersion(manifest, version) {
  const identity = /(<Identity\b[^>]*?\sVersion=)(["'])[^"']*\2/;
  if (!identity.test(manifest)) throw new Error('AppxManifest.xml has no Identity with a Version');
  return manifest.replace(identity, (_, head, quote) => `${head}${quote}${version}${quote}`);
}

module.exports = { storeVersion, withStoreVersion };
