/**
 * @fileoverview Netlify Identity signup hook: assigns GSS codes, audit ID, and editorial roles upon user registration.
 */

import {
  parseDomainPermissions,
  resolveUserPermissions,
  computeEditorAuditId
} from '../../src/lib/cms/cmsAuthHelpers.mjs'
import { domainPermissionsCsv } from '../../src/data/auth/domainPermissionsCsv.mjs'

const permissions = parseDomainPermissions(domainPermissionsCsv)

/**
 * Handle Netlify Identity user signup.
 * Stamps app_metadata with editorial roles, assigned local authority GSS codes, and audit ID.
 *
 * @param {{ body?: string }} event - Netlify function invocation event.
 * @returns {Promise<{ statusCode: number, body: string }>} Signed response with updated app_metadata.
 */
export async function handler(event) {
  try {
    const payload = JSON.parse(event.body || '{}')
    const user = payload.user || {}
    if (permissions.length === 0) {
      throw new Error('Domain permissions list could not be loaded.')
    }
    const resolved = resolveUserPermissions(user, permissions)
    const auditId = computeEditorAuditId(user)

    const roles = resolved.role ? [resolved.role] : []

    return {
      statusCode: 200,
      body: JSON.stringify({
        app_metadata: {
          roles,
          gss_codes: resolved.gssCodes,
          audit_id: auditId
        }
      })
    }
  } catch (error) {
    console.error('identity-signup error:', error)
    return {
      statusCode: 500,
      body: JSON.stringify({ message: 'Failed to assign user permissions.' })
    }
  }
}
