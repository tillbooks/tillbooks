// electron-builder configuration for the TILL desktop app (Windows and Linux).
//
// The version is the root package.json's (the one `ops/release.mjs bump` edits), injected at build
// time, so packaging/desktop/package.json holds no copy that could drift.
//
// MICROSOFT STORE IDENTITY. The `appx` package must carry the identity Partner Center reserved for
// TILL: Partner Center > Apps and games > TILL > Product management > Product identity. Its values
// are not secret (they are printed in every published package manifest), so they come from the
// environment, which the release workflow fills from repository variables:
//   TILL_APPX_IDENTITY_NAME   "Package/Identity/Name", e.g. 12345NomadikGmbH.TILL
//   TILL_APPX_PUBLISHER       "Package/Identity/Publisher", e.g. CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX
//   TILL_APPX_APPLICATION_ID  optional, the manifest's Application Id (default TILL)
// Without them the placeholders below stay in, and the workflow builds no appx at all. Microsoft
// re-signs a Store submission, so no certificate is needed here; `nsis` is unsigned for now.
const { version } = require('../../package.json');

const identityName = process.env.TILL_APPX_IDENTITY_NAME || 'PLACEHOLDER.TILL-IdentityName-from-Partner-Center';
const publisher = process.env.TILL_APPX_PUBLISHER || 'CN=PLACEHOLDER-Publisher-from-Partner-Center';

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
    displayName: 'TILL',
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
