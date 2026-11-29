/**
 * @fileoverview Domain authorization and permission resolution for Decap CMS editors and Netlify Identity.
 */
import {
  directoryCollectionKind,
  libraryCollectionName,
  validateLibraryCollection
} from './libraryCollections.mjs'

/**
 * Split a single CSV line into cell values, respecting double quotes and commas.
 * @param {string} line - Raw CSV line.
 * @returns {string[]} Array of trimmed cell values.
 */
function parseCsvLine(line) {
  const values = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (char === ',' && !inQuotes) {
      values.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  values.push(current.trim())
  return values
}

/**
 * Parse domain-to-GSS permission mapping records from CSV text.
 * Expects columns: domain, gss_codes, role, notes.
 *
 * @param {string} csvText - Raw CSV content from repository data.
 * @returns {Array<{
 *   domains: string[],
 *   gssCodes: string[],
 *   role: 'admin'|'general-editor'|'service-editor',
 *   notes: string
 * }>} Parsed permission rules.
 */
export function parseDomainPermissions(csvText) {
  if (!csvText || typeof csvText !== 'string') return []

  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))

  if (lines.length < 2) return []

  const header = parseCsvLine(lines[0]).map((col) => col.toLowerCase())
  const domainIndex = header.indexOf('domain')
  const gssIndex = header.indexOf('gss_codes')
  const roleIndex = header.indexOf('role')
  const notesIndex = header.indexOf('notes')

  if (domainIndex === -1) return []

  const rules = []

  for (let i = 1; i < lines.length; i++) {
    const cells = parseCsvLine(lines[i])
    const rawDomains = cells[domainIndex] || ''
    const rawGss = gssIndex !== -1 ? cells[gssIndex] || '' : ''
    const rawRole = roleIndex !== -1 ? cells[roleIndex] || '' : 'service-editor'
    const notes = notesIndex !== -1 ? cells[notesIndex] || '' : ''

    const domains = rawDomains
      .split(/[;,]/)
      .map((d) =>
        d
          .trim()
          .toLowerCase()
          .replace(/^@+|\.+$/g, '')
      )
      .filter(Boolean)

    if (domains.length === 0) continue

    const gssCodes = rawGss
      .split(/[;,]/)
      .map((code) => code.trim().toUpperCase())
      .filter(Boolean)

    const roleText = rawRole.trim().toLowerCase()
    const normalizedRole =
      roleText === 'admin'
        ? 'admin'
        : roleText === 'general-editor'
          ? 'general-editor'
          : 'service-editor'

    rules.push({
      domains,
      gssCodes,
      role: normalizedRole,
      notes
    })
  }

  return rules
}

/**
 * Extract normalized lowercase domain from an email address.
 * @param {string} email - Raw user email address.
 * @returns {string|null} Lowercase domain part, or null if invalid.
 */
export function extractDomainFromEmail(email) {
  if (!email || typeof email !== 'string') return null
  const parts = email.trim().toLowerCase().split('@')
  if (parts.length !== 2 || !parts[1]) return null
  return parts[1]
}

/**
 * Resolve effective permissions and GSS scopes for a user from repository domain permissions.
 * Netlify Identity metadata is a cached assignment; the CSV remains authoritative.
 *
 * @param {object|string} userOrEmail - Netlify Identity user object or plain email string.
 * @param {Array<object>} permissionsList - Parsed domain permission records.
 * @returns {{
 *   allowed: boolean,
 *   email: string,
 *   domain: string|null,
 *   role: 'admin'|'general-editor'|'service-editor'|null,
 *   gssCodes: string[],
 *   isAdmin: boolean,
 *   isGeneralEditor: boolean,
 *   notes: string
 * }} Resolved user authorization profile.
 */
export function resolveUserPermissions(userOrEmail, permissionsList = []) {
  const isObject = typeof userOrEmail === 'object' && userOrEmail !== null
  const email = (isObject ? userOrEmail.email : userOrEmail) || ''
  const domain = extractDomainFromEmail(email)

  // Match domain in repository rules (exact match or subdomain)
  const matchedRules = domain
    ? permissionsList.filter((rule) =>
        rule.domains.some((d) => domain === d || domain.endsWith(`.${d}`))
      )
    : []

  const hasAdminRule = matchedRules.some((rule) => rule.role === 'admin')
  const hasGeneralEditorRule = matchedRules.some((rule) => rule.role === 'general-editor')
  const ruleGssCodes = matchedRules.flatMap((rule) => rule.gssCodes)
  const gssCodes = Array.from(new Set(ruleGssCodes.map((code) => String(code).toUpperCase())))

  // Resolve role exclusively from current domain rules.
  let role = null
  if (hasAdminRule) {
    role = 'admin'
  } else if (hasGeneralEditorRule || gssCodes.includes('*')) {
    role = 'general-editor'
  } else if (matchedRules.length > 0) {
    role = 'service-editor'
  }

  const isAdmin = role === 'admin'
  const isGeneralEditor = isAdmin || role === 'general-editor' || gssCodes.includes('*')
  const allowed = Boolean(role) || isGeneralEditor || gssCodes.length > 0
  const notes = matchedRules
    .map((rule) => rule.notes)
    .filter(Boolean)
    .join('; ')

  return {
    allowed,
    email,
    domain,
    role: role || (allowed ? 'service-editor' : null),
    gssCodes,
    isAdmin,
    isGeneralEditor,
    notes
  }
}

/**
 * Determine whether a target local authority GSS code is within the user's allowed scopes.
 *
 * @param {string[]} allowedGssCodes - List of GSS codes the user is permitted to edit.
 * @param {string} targetGssCode - Target GSS code of the record being edited.
 * @returns {boolean} True if the code is permitted or user has wildcard access.
 */
export function isGssAllowed(allowedGssCodes = [], targetGssCode = '') {
  if (!targetGssCode) return false
  if (allowedGssCodes.includes('*')) return true
  return allowedGssCodes.includes(targetGssCode.trim().toUpperCase())
}

/**
 * Validate that a proposed CMS entry save complies with the user's assigned role and GSS permissions.
 * Generated lookup collections cannot be saved by any editor.
 * Throws an Error with a user-facing explanation when access is denied.
 *
 * @param {object} entryData - Decap CMS entry data object (e.g. prepared JS object).
 * @param {string} collection - Target Decap CMS collection name.
 * @param {object} userPermissions - Resolved user permissions from resolveUserPermissions.
 * @throws {Error} When the save violates editorial or authority boundaries.
 * @returns {boolean} True if the save is permitted.
 */
export function validateEntrySave(entryData, collection, userPermissions) {
  validateLibraryCollection(entryData, collection)
  if (collection === 'resource_lookups' || collection === 'authority_lookups') {
    throw new Error(
      'Permission denied: CMS lookups are generated automatically. Edit the original resource or authority instead.'
    )
  }
  if (!userPermissions || !userPermissions.allowed) {
    throw new Error(
      'Permission denied: Your account is not authorised to save changes in this CMS.'
    )
  }

  const isAdmin = Boolean(userPermissions.isAdmin || userPermissions.role === 'admin')
  if (collection === 'settings' && !isAdmin) {
    throw new Error('Permission denied: Only administrators can edit Site Settings.')
  }

  if (isAdmin || userPermissions.isGeneralEditor) {
    return true
  }
  if (collection === libraryCollectionName('')) {
    throw new Error('Permission denied: Only general editors can edit unassigned libraries.')
  }

  // Service editors are strictly confined to directory collections
  if (directoryCollectionKind(collection) !== 'libraries' && collection !== 'authorities') {
    throw new Error(
      `Permission denied: Service editors are only permitted to edit library directory records, not "${collection}".`
    )
  }

  // Extract authority GSS code from directory entry structure
  const rawGss =
    entryData?.local_authority_code ??
    (typeof entryData?.get === 'function' ? entryData.get('local_authority_code') : null) ??
    null

  const targetGss = rawGss ? String(rawGss).trim().toUpperCase() : null

  if (!targetGss || !isGssAllowed(userPermissions.gssCodes, targetGss)) {
    const allowedDisplay = userPermissions.gssCodes.length
      ? userPermissions.gssCodes.join(', ')
      : 'none'
    throw new Error(
      `Permission denied: Your account is restricted to authority GSS code(s) [${allowedDisplay}]. You cannot save changes for authority "${targetGss || 'unassigned'}".`
    )
  }

  return true
}

/**
 * Compute a SHA-256 hex digest synchronously in both Node.js and browser environments.
 * @param {string} message - UTF-8 input text.
 * @returns {string} 64-character lowercase hexadecimal SHA-256 digest.
 */
function sha256Hex(message) {
  const bytes = new TextEncoder().encode(message)
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]
  const h = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ]
  const bitLength = bytes.length * 8
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
  view.setUint32(paddedLength - 4, bitLength >>> 0, false)

  const w = new Uint32Array(64)
  const rotr = (value, bits) => (value >>> bits) | (value << (32 - bits))

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + s1 + ch + k[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      hh = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h[0] = (h[0] + a) >>> 0
    h[1] = (h[1] + b) >>> 0
    h[2] = (h[2] + c) >>> 0
    h[3] = (h[3] + d) >>> 0
    h[4] = (h[4] + e) >>> 0
    h[5] = (h[5] + f) >>> 0
    h[6] = (h[6] + g) >>> 0
    h[7] = (h[7] + hh) >>> 0
  }

  return h.map((word) => word.toString(16).padStart(8, '0')).join('')
}

/**
 * Compute a stable 8-character lowercase hex audit identifier for an editor account.
 * Prefers the random Netlify Identity user UUID so public staff email lists cannot be hashed to match it.
 *
 * @param {object|string|null|undefined} userOrSeed - Netlify Identity user object or identifier string.
 * @returns {string} 8-character hex audit identifier.
 */
export function computeEditorAuditId(userOrSeed) {
  if (typeof userOrSeed === 'object' && userOrSeed !== null) {
    const existing = userOrSeed.app_metadata?.audit_id
    if (typeof existing === 'string' && /^[0-9a-f]{8}$/.test(existing)) {
      return existing
    }
    const seed = String(userOrSeed.id || userOrSeed.sub || userOrSeed.email || '')
      .trim()
      .toLowerCase()
    return sha256Hex(`librarycommons-editor:${seed || 'anonymous'}`).slice(0, 8)
  }
  const seed = String(userOrSeed || '')
    .trim()
    .toLowerCase()
  return sha256Hex(`librarycommons-editor:${seed || 'anonymous'}`).slice(0, 8)
}

/**
 * Build an obscured public Git commit author identity that protects personal names and work email addresses
 * while preserving the verified organisation domain and per-account audit tag.
 *
 * @param {object|null|undefined} user - Netlify Identity user object.
 * @returns {{auditId: string, domain: string|null, name: string, email: string}} Anonymised commit author fields.
 */
export function formatEditorCommitAuthor(user) {
  const domain = extractDomainFromEmail(user?.email || '')
  const auditId = computeEditorAuditId(user)
  const name = domain
    ? `LibraryCommons Editor (${domain} #${auditId})`
    : `LibraryCommons Editor (#${auditId})`
  const email = `editor+${auditId}@noreply.librarycommons.org.uk`
  return { auditId, domain, name, email }
}

/**
 * Return a shallow copy of a Netlify Identity user whose name, email, and avatar are obscured
 * for Decap CMS Git Gateway commits while retaining live JWT and logout methods.
 *
 * @param {object|null|undefined} user - Raw Netlify Identity user object.
 * @returns {object|null|undefined} Privacy-safe user object for Decap CMS.
 */
export function obscureIdentityUser(user) {
  if (!user || typeof user !== 'object') return user
  const author = formatEditorCommitAuthor(user)
  const obscured = Object.assign(Object.create(Object.getPrototypeOf(user)), user, {
    email: author.email,
    user_metadata: {
      ...(user.user_metadata || {}),
      full_name: author.name,
      avatar_url: ''
    }
  })
  if (typeof user.jwt === 'function') {
    obscured.jwt = (...args) => user.jwt(...args)
  }
  if (typeof user.logout === 'function') {
    obscured.logout = (...args) => user.logout(...args)
  }
  return obscured
}

/**
 * Check whether a browser hostname is a local development loopback address.
 * @param {string} [hostname=''] - Window location hostname.
 * @returns {boolean} True only for local development hosts.
 */
export function isLocalDevelopmentHost(hostname = '') {
  const normalized = String(hostname || '')
    .trim()
    .toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '0.0.0.0'
  )
}

/**
 * Filter CMS collections based on user permissions.
 * Service editors only see library directory collections; general editors see all.
 *
 * @param {Array<object>} collections - Full Decap CMS collection configurations.
 * @param {object} userPermissions - Resolved user permissions.
 * @param {Array<object>} [authorities=[]] - Authority records used to scope service-editor collections.
 * @returns {Array<object>} Permitted collections for this user session.
 */
export function filterCollectionsForPermissions(collections, userPermissions, authorities = []) {
  if (!Array.isArray(collections)) return []
  const isAdmin = Boolean(userPermissions?.isAdmin || userPermissions?.role === 'admin')
  if (userPermissions?.allowed && isAdmin) {
    return collections
  }
  if (userPermissions?.allowed && userPermissions.isGeneralEditor) {
    return collections.filter((col) => col.name !== 'settings')
  }

  if (userPermissions?.allowed && userPermissions.role === 'service-editor') {
    const permitted = authorities.filter(({ code }) => isGssAllowed(userPermissions.gssCodes, code))
    const names = new Set(permitted.map(({ id }) => libraryCollectionName(id)))
    return collections.flatMap((col) => {
      if (names.has(col.name) || ['authority_lookups', 'resource_lookups'].includes(col.name)) {
        return [col]
      }
      if (col.name !== 'authorities' || !permitted.length) return []
      const { folder, fields, slug, create, filter, ...metadata } = col
      return [
        {
          ...metadata,
          files: permitted.map(({ id, name }) => ({
            name: id,
            label: name,
            file: `${folder}/${id}.json`,
            fields
          }))
        }
      ]
    })
  }

  return []
}
