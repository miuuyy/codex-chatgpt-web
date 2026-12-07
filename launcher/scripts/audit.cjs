// Launcher dependency audit.
//
// The advisories below affect build-time packaging tools only: electron-builder's tar 7
// (app-builder-lib archive targets and .tar.gz downloads) and @electron/asar's glob 7.
// Neither package ships in the app: electron-builder is a devDependency and the packaged
// files are dist/**, electron/** and assets. Our targets are dmg, zip, nsis and AppImage,
// and Electron itself is downloaded as a zip. Fixes exist only in tar 8 and glob 14, which
// electron-builder 26.18.0 (2026-12-06) does not accept yet. Remove these entries once it
// does. Any advisory not listed here still fails the audit.
const { spawnSync } = require("node:child_process");

const BUILD_TOOL_ONLY = [
  // glob 7.2.3 via @electron/asar 3.4.1 and rimraf 2.6.3.
  "GHSA-c6wh-w8c3-cv3g",
  // tar 7.5.x via app-builder-lib and node-gyp.
  "GHSA-25mm-r35j-6hgm", "GHSA-wpwg-r92p-fjjh", "GHSA-rgjp-p5j7-w36x", "GHSA-qv2w-fc3h-pm27",
  "GHSA-p96f-8xj2-g85p", "GHSA-mpg7-vg3p-wc3m", "GHSA-mhqm-9wj8-w7r4", "GHSA-jmj2-9c5q-vw73",
  "GHSA-hqgx-p3r3-2cfg", "GHSA-gvrf-jx37-rjv5", "GHSA-6wwr-g865-f46r", "GHSA-4pf9-5fpx-xmr6",
  "GHSA-3wwj-8j6r-q339", "GHSA-98v3-7xjr-fg83", "GHSA-ffhw-4r4q-5cwv", "GHSA-7c32-79xj-j3jp",
  "GHSA-72fp-85cc-g945", "GHSA-ph3c-p786-j4rp", "GHSA-xm6h-2993-3ch9", "GHSA-9hmx-4f52-v64x",
  "GHSA-9239-v992-p74f",
];

const result = spawnSync(process.execPath, ["audit", ...BUILD_TOOL_ONLY.map(id => `--ignore=${id}`)], {
  cwd: require("node:path").resolve(__dirname, ".."),
  stdio: "inherit",
});
process.exit(result.status ?? 1);
