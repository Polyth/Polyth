'use strict'
// Self-check for the tar 7 call forms the release tree uses.
// Run after `npm run release-tools:install`: node tools/release/tar-compat/test.js
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')
const { Readable } = require('node:stream')
const tar = require('tar') // resolves to this folder through the overrides

;(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-compat-'))
  const src = path.join(tmp, 'src')
  fs.mkdirSync(path.join(src, 'include'), { recursive: true })
  fs.writeFileSync(path.join(src, 'include', 'node.h'), '#pragma once\n')
  fs.writeFileSync(path.join(src, 'skip.txt'), 'no\n')
  const tgz = path.join(tmp, 'a.tgz')

  // app-builder-lib archive.js: create with file, portable, prefix.
  await tar.create({ file: tgz, gzip: true, portable: true, cwd: src, prefix: 'node-v1' }, ['.'])

  // app-builder-lib electronGet / @capacitor/cli: extract a file, with strip.
  const byFile = path.join(tmp, 'file')
  fs.mkdirSync(byFile)
  await tar.extract({ file: tgz, cwd: byFile, strip: 1 })
  assert.equal(fs.readFileSync(path.join(byFile, 'include', 'node.h'), 'utf8'), '#pragma once\n')

  // node-gyp install.js: pipe a download into extract() with no file.
  const byStream = path.join(tmp, 'stream')
  fs.mkdirSync(byStream)
  const warnings = []
  await pipeline(
    fs.createReadStream(tgz, { highWaterMark: 7 }),
    tar.extract({ cwd: byStream, strip: 1, filter: p => !p.endsWith('skip.txt'), onwarn: (code, msg) => warnings.push(code) }),
  )
  assert.ok(fs.existsSync(path.join(byStream, 'include', 'node.h')))
  assert.ok(!fs.existsSync(path.join(byStream, 'skip.txt')))

  // A broken download must fail the pipeline, not hang or pass.
  const broken = fs.readFileSync(tgz).subarray(0, 40)
  await assert.rejects(pipeline(Readable.from([broken]), tar.extract({ cwd: byStream, strict: true })))

  fs.rmSync(tmp, { recursive: true, force: true })
  console.log('tar-compat ok', require('tar8/package.json').version, warnings)
})().catch(err => { console.error(err); process.exit(1) })
