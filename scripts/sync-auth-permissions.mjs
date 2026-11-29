/**
 * @fileoverview Synchronize src/data/auth/domain-permissions.csv into an ES module so Netlify Identity Lambda bundles need no filesystem or import.meta.url lookups.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url))

/**
 * Synchronize or check `src/data/auth/domainPermissionsCsv.mjs` against `domain-permissions.csv`.
 * @param {{root?: string, check?: boolean}} [options] - Repository root and check-only mode.
 * @returns {boolean} True if the generated module changed, false when already up to date.
 */
export function syncAuthPermissionsModule({ root = repositoryRoot, check = false } = {}) {
  const csvPath = path.join(root, 'src', 'data', 'auth', 'domain-permissions.csv')
  const modulePath = path.join(root, 'src', 'data', 'auth', 'domainPermissionsCsv.mjs')
  const csvText = readFileSync(csvPath, 'utf8').replace(/\r\n/g, '\n')
  const expected = `/** @fileoverview Generated from domain-permissions.csv for zero-I/O serverless bundling. */\nexport const domainPermissionsCsv = ${JSON.stringify(csvText)}\n`

  let current = ''
  try {
    current = readFileSync(modulePath, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  if (current === expected) return false
  if (check) {
    throw new Error(
      'src/data/auth/domainPermissionsCsv.mjs is out of sync with domain-permissions.csv. Run node scripts/sync-auth-permissions.mjs.'
    )
  }
  writeFileSync(modulePath, expected)
  return true
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check')
  const changed = syncAuthPermissionsModule({ check })
  if (changed) {
    console.log('Updated src/data/auth/domainPermissionsCsv.mjs')
  }
}
