'use strict'
// tar 7 API on top of tar 8. The release tree's users call only `extract`
// and `create`; tar 8 keeps both, except that `extract()` with no `file`
// no longer returns a writable stream. node-gyp pipes the downloaded
// Node/Electron headers into one, so that form is rebuilt here.
const { PassThrough, Writable } = require('node:stream')
const tar = require('tar8')

function extract(opt, files) {
  if (opt.file || opt.input) return tar.extract(opt, files)
  const input = new PassThrough()
  const done = tar.extract({ ...opt, input }, files)
  const sink = new Writable({
    write(chunk, encoding, cb) { input.write(chunk, encoding, cb) },
    final(cb) { input.end(); done.then(() => cb(), cb) },
    destroy(err, cb) { input.destroy(err ?? undefined); cb(err) },
  })
  done.catch(err => sink.destroy(err))
  return sink
}

module.exports = { ...tar, extract, x: extract }
