// electron-builder configuration for the TILL desktop app (Windows and Linux).
//
// The version is the root package.json's (the one `ops/release.mjs bump` edits), injected at build
// time, so packaging/desktop/package.json holds no copy that could drift.
//
// MICROSOFT STORE IDENTITY. The `appx` package carries the identity Partner Center reserved for TILL
// on 30.12.2026 (Partner Center > Apps and games > TILL Books > Product identity). It is not secret:
// it is printed in every published package manifest. An environment variable of the same meaning
// replaces a value, for whoever publishes their own build:
//   TILL_APPX_IDENTITY_NAME   "Package/Identity/Name"
//   TILL_APPX_PUBLISHER       "Package/Identity/Publisher"
//   TILL_APPX_DISPLAY_NAME    the reserved name; the Store refuses a package under any other name.
//                             "TILL" alone is taken in the Store, so ours is "TILL Books".
//   TILL_APPX_VERSION         the package version, four numbers (default: store-version.cjs)
//   TILL_APPX_APPLICATION_ID  the manifest's Application Id (default TILL)
// Microsoft re-signs a Store submission, so no certificate is needed here; `nsis` is unsigned for now.
const { readFileSync, writeFileSync } = require('node:fs');
const { storeVersion, withStoreVersion } = require('./store-version.cjs');
const { version } = require('../../package.json');

const identityName = process.env.TILL_APPX_IDENTITY_NAME || 'NomadikGmbH.TILLBooks';
const publisher = process.env.TILL_APPX_PUBLISHER || 'CN=55EA33D0-5006-4E93-B47B-976C37220DE4';

module.exports = {
  appId: 'ch.tillbooks.till',
  productName: 'TILL',
  copyright: 'Copyright Nomadik GmbH. MIT licensed.',
  extraMetadata: { version },
  directories: { output: 'out', buildResources: 'build' },
  files: ['main.mjs', 'lib.mjs', 'preload.cjs', 'package.json', 'build/icon.png'],
  // The server payload (build-payload.mjs) beside the app, at resources/app.
  extraResources: [{ from: 'payload', to: 'app', filter: ['**/*'] }],
  // The copy above never takes a `node_modules` folder, so the payload's dependencies follow here.
  afterPack: require('./after-pack.cjs'),
  // electron-builder would write 1.0.0.0 for every beta; store-version.cjs says why that fails.
  appxManifestCreated: (path) => {
    const v = process.env.TILL_APPX_VERSION || storeVersion(version);
    writeFileSync(path, withStoreVersion(readFileSync(path, 'utf8'), v));
  },
  asar: true,
  electronLanguages: ['de', 'en-US', 'en-GB', 'fr', 'it'],
  win: {
    target: ['appx', 'nsis'],
    icon: 'build/icon.ico',
  },
  appx: {
    identityName,
    publisher,
    publisherDisplayName: 'Nomadik GmbH',
    applicationId: process.env.TILL_APPX_APPLICATION_ID || 'TILL',
    displayName: process.env.TILL_APPX_DISPLAY_NAME || 'TILL Books',
    backgroundColor: '#faf8f4',
    languages: ['de-CH', 'en-US'],
    artifactName: 'TILL-windows-x64.appx',
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    artifactName: 'TILL-windows-x64-setup.exe',
    shortcutName: 'TILL',
  },
  linux: {
    target: ['AppImage', 'deb'],
    icon: 'build/icon.png',
    category: 'Office',
    executableName: 'till-desktop',
    maintainer: 'Nomadik GmbH <hello@tillbooks.ch>',
    synopsis: 'TILL, the Swiss open-source ERP',
  },
  appImage: { artifactName: 'TILL-linux-x86_64.AppImage' },
  deb: { artifactName: 'TILL-linux-amd64.deb' },
};
