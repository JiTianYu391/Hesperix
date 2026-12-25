import { execFileSync } from 'node:child_process'

/** Builds once before the pty tests so they exercise the bundled program. */
export default function setup() {
  if (!process.env.HESPERIX_SKIP_BUILD) {
    execFileSync(process.execPath, ['scripts/build.mjs', '--dev'], { stdio: 'inherit' })
    execFileSync(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' })
  }
}
