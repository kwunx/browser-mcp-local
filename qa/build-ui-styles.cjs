const fs = require('node:fs');
const path = require('node:path');

const directory = path.resolve(__dirname, '../harness-local/extension');
const sourcePath = path.join(directory, 'popup.css');
const targetPath = path.join(directory, 'view-styles.js');

function buildSource(css) {
  // A stylesheet in ShadowRoot has no :root element. Keep the source styles
  // intact except for moving the extension document's root rules to its host.
  const shadowCSS = css.replace(/:root\b/g, ':host');
  return '// Generated from popup.css by qa/build-ui-styles.cjs. Do not edit.\n' +
    "(() => {\n  'use strict';\n  globalThis.WorkspaceStyles = " + JSON.stringify(shadowCSS) + ';\n})();\n';
}

function run(args = process.argv.slice(2)) {
  if (args.some(argument => argument !== '--write') || args.length > 1) {
    throw new Error('Only --write is supported. Without it, this command only checks view-styles.js.');
  }
  const expected = buildSource(fs.readFileSync(sourcePath, 'utf8'));
  if (args[0] === '--write') {
    // Exactly one explicit generated file is written. No directories/files
    // are removed, and popup.css remains the only manually edited source.
    fs.writeFileSync(targetPath, expected);
    return 'Generated view-styles.js from popup.css.';
  }
  if (!fs.existsSync(targetPath) || fs.readFileSync(targetPath, 'utf8') !== expected) {
    throw new Error('view-styles.js differs from popup.css. Run node qa/build-ui-styles.cjs --write.');
  }
  return 'view-styles.js matches popup.css.';
}

module.exports = {buildSource, run};
if (require.main === module) {
  try { console.log(run()); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
