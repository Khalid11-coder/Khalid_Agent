// electron-builder configuration (Windows installer).
//
//   pnpm --filter @khalid-agent/desktop dist        → release/Khalid_Agent-Setup-<version>.exe
//   pnpm --filter @khalid-agent/desktop dist:dir    → release/win-unpacked/ (no installer, for testing)
//
// Auto-update: set KA_UPDATE_URL to a folder served over HTTPS where you upload the release files
// (latest.yml + the installer). Without it, the app is built without an update channel.
const { version } = require('./package.json');

const updateUrl = process.env.KA_UPDATE_URL;

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.khalid.agent',
  productName: 'Khalid_Agent',
  copyright: `Copyright © ${new Date().getFullYear()} Khalid`,
  directories: { output: 'release', buildResources: 'build' },
  // The main process is fully bundled (see electron.vite.config.ts): only the build output is needed.
  files: ['out/**', 'package.json', '!**/*.map'],
  extraResources: [
    { from: 'native', to: 'native', filter: ['*.node'] },
    { from: 'cli-bundle', to: 'cli', filter: ['**/*'] },
    { from: 'build/icon.png', to: 'icon.png' },
  ],
  // Use the Electron binary that is already installed instead of downloading it again.
  electronDist: 'node_modules/electron/dist',
  electronVersion: require('electron/package.json').version,
  npmRebuild: false,
  asar: true,
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'build/icon.png',
    artifactName: 'Khalid_Agent-Setup-${version}.${ext}',
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Khalid_Agent',
    multiLanguageInstaller: true,
    installerLanguages: ['ar_SA', 'en_US'],
    deleteAppDataOnUninstall: false, // chats and keys in ~/.khalid_agent are kept
  },
  publish: updateUrl ? [{ provider: 'generic', url: updateUrl }] : null,
  // electronDist brings Electron's sample app along; it is never used.
  afterPack: async (context) => {
    require('node:fs').rmSync(require('node:path').join(context.appOutDir, 'resources', 'default_app.asar'), { force: true });
  },
  extraMetadata: { version },
};
