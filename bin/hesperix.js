#!/usr/bin/env node
// Kept in plain old syntax so that outdated Node versions print advice instead of a SyntaxError.
var major = parseInt(process.versions.node.split('.')[0], 10)
if (major < 22) {
  console.error('Hesperix needs Node.js 22 or newer; you have ' + process.versions.node + '.\nHesperix 需要 Node.js 22 或更高版本，当前是 ' + process.versions.node + '。\nhttps://nodejs.org/')
  process.exit(1)
}
import('../dist/main.js').then(function (m) {
  return m.main()
}).catch(function (e) {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
