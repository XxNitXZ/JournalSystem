// Runs MediPortal's tests (node:test) one file at a time: `npm test`.
//
// On Windows the working directory can be "c:\..." or "C:\..." depending on how the terminal was opened. Node caches
// modules by path string, while Vite resolves dependencies to their real path ("C:\..."). With a lowercase drive the
// tests then load React twice, and rendering fails with "Cannot read properties of null (reading 'useContext')".
// Starting the test runner from the real, natively cased path loads every module once.
import { realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const cwd = realpathSync.native(process.cwd())
const patterns = process.argv.slice(2)
const result = spawnSync(process.execPath,
  ['--test', '--test-concurrency=1', ...(patterns.length ? patterns : ['tests/*.test.ts'])],
  { cwd, stdio: 'inherit' })
process.exit(result.status ?? 1)
