# Real Lexical browser fixture

`lexical-fixture-0.49.0.min.js` is used only by `qa/adapter-editor.test.cjs`.
It bundles the real `lexical@0.49.0` and `@lexical/plain-text@0.49.0` packages,
including their pinned `@lexical/*@0.49.0` dependencies. The packages were
downloaded from the public npm registry. Their MIT license is preserved in
`LEXICAL-LICENSE`; the bundle also retains its license notices.

The fixture binds a real Lexical editor to a contenteditable element and
registers the plain-text handlers used by the Harness composer. Its small
wrapper seeds drafts and reads the one-newline-per-paragraph projection.
The tests execute the actual browser DOM events, model reconciliation, and
adapter. This is not a mock of the insertion behavior.

The bundle is not included in the production extension or offline release
archive. The tests load this local file and require no network access,
server, API key, or system clipboard permission.

To rebuild, from the repository root with Node.js/npm available:

```sh
fixture_build_dir="$(mktemp -d)"
npm install --prefix "$fixture_build_dir" --ignore-scripts --save-exact lexical@0.49.0 @lexical/plain-text@0.49.0 esbuild@0.27.0
cp qa/vendor/lexical-fixture-entry.mjs "$fixture_build_dir/entry.mjs"
"$fixture_build_dir/node_modules/.bin/esbuild" "$fixture_build_dir/entry.mjs" --bundle --format=iife --global-name=LexicalFixture --platform=browser --conditions=production --minify --outfile="$PWD/qa/vendor/lexical-fixture-0.49.0.min.js"
```

The disposable build directory is intentionally left in place. Run the
browser tests with `node --test qa/adapter.test.cjs qa/adapter-editor.test.cjs`.
Set `HARNESS_CHROME_PATH` to select a specific Chromium executable.
