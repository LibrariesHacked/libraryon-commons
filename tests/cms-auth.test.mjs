/**
 * @fileoverview Automated tests for CMS domain authentication, GSS permission scoping, and Netlify Identity hooks.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  parseDomainPermissions,
  extractDomainFromEmail,
  resolveUserPermissions,
  isGssAllowed,
  validateEntrySave,
  filterCollectionsForPermissions,
  computeEditorAuditId,
  formatEditorCommitAuthor,
  obscureIdentityUser,
  isLocalDevelopmentHost
} from '../src/lib/cms/cmsAuthHelpers.mjs'
import { handler as validateHandler } from '../netlify/functions/identity-validate.mjs'
import { handler as signupHandler } from '../netlify/functions/identity-signup.mjs'
import { handler as loginHandler } from '../netlify/functions/identity-login.mjs'

test('domain permissions CSV loads and parses domain, GSS codes, and editorial roles', () => {
  const csvContent = readFileSync('src/data/auth/domain-permissions.csv', 'utf8')
  const rules = parseDomainPermissions(csvContent)

  assert.ok(
    rules.length >= 200,
    'Has comprehensive coverage of UK library services and national bodies'
  )

  // Core admin (Libraries Hacked)
  const adminRule = rules.find((r) => r.domains.includes('librarieshacked.org'))
  assert.ok(adminRule, 'Has rule for librarieshacked.org')
  assert.equal(adminRule.role, 'admin', 'librarieshacked.org must have admin role')
  assert.deepEqual(adminRule.gssCodes, ['*'], 'librarieshacked.org must have wildcard GSS access')

  // National sector organisations & editorial team (ACE, British Library, Libraries Connected, SLIC, etc.)
  const generalEditorDomains = [
    'librarycommons.org.uk',
    'artscouncil.org.uk',
    'bl.uk',
    'librariesconnected.org.uk',
    'librariesconnected.org',
    'scottishlibraries.org'
  ]
  for (const domain of generalEditorDomains) {
    const rule = rules.find((r) => r.domains.includes(domain))
    assert.ok(rule, `Has rule for ${domain}`)
    assert.equal(rule.role, 'general-editor', `${domain} must have general-editor role`)
    assert.deepEqual(rule.gssCodes, ['*'], `${domain} must have wildcard GSS access`)
  }

  // Service editors for local authorities
  const manchesterRule = rules.find((r) => r.domains.includes('manchester.gov.uk'))
  assert.ok(manchesterRule, 'Has manchester.gov.uk rule')
  assert.equal(manchesterRule.role, 'service-editor')
  assert.deepEqual(manchesterRule.gssCodes, ['E08000003'])
})

test('parsing supports semicolon-delimited multiple domains and multiple GSS codes', () => {
  const sampleCsv = `domain,gss_codes,role,notes
council.gov.uk;libraries.council.gov.uk,E08000001;E08000002,service-editor,Joint authority service
admin.org,*,admin,Super admin
national.org,*,general-editor,National body
`
  const rules = parseDomainPermissions(sampleCsv)
  assert.equal(rules.length, 3)
  assert.deepEqual(rules[0].domains, ['council.gov.uk', 'libraries.council.gov.uk'])
  assert.deepEqual(rules[0].gssCodes, ['E08000001', 'E08000002'])
  assert.equal(rules[0].role, 'service-editor')
  assert.equal(rules[1].role, 'admin')
  assert.deepEqual(rules[1].gssCodes, ['*'])
  assert.equal(rules[2].role, 'general-editor')
  assert.deepEqual(rules[2].gssCodes, ['*'])
})

test('extractDomainFromEmail normalises and extracts domain parts', () => {
  assert.equal(extractDomainFromEmail('User@Manchester.Gov.UK'), 'manchester.gov.uk')
  assert.equal(extractDomainFromEmail('editor@librarycommons.org.uk'), 'librarycommons.org.uk')
  assert.equal(extractDomainFromEmail('invalid-email'), null)
  assert.equal(extractDomainFromEmail(''), null)
})

test('resolveUserPermissions assigns service-editor role and GSS codes to matching council domains', () => {
  const rules = [
    {
      domains: ['manchester.gov.uk'],
      gssCodes: ['E08000003'],
      role: 'service-editor',
      notes: 'Manchester'
    },
    {
      domains: ['librarycommons.org.uk'],
      gssCodes: ['*'],
      role: 'general-editor',
      notes: 'Core'
    }
  ]

  const councilUser = resolveUserPermissions('librarian@manchester.gov.uk', rules)
  assert.equal(councilUser.allowed, true)
  assert.equal(councilUser.role, 'service-editor')
  assert.equal(councilUser.isGeneralEditor, false)
  assert.deepEqual(councilUser.gssCodes, ['E08000003'])

  const coreUser = resolveUserPermissions('lead@librarycommons.org.uk', rules)
  assert.equal(coreUser.allowed, true)
  assert.equal(coreUser.role, 'general-editor')
  assert.equal(coreUser.isGeneralEditor, true)
  assert.deepEqual(coreUser.gssCodes, ['*'])

  const unknownUser = resolveUserPermissions('intruder@random.com', rules)
  assert.equal(unknownUser.allowed, false)
  assert.equal(unknownUser.role, null)
  assert.deepEqual(unknownUser.gssCodes, [])
})

test('resolveUserPermissions treats CSV as authoritative over stale app_metadata', () => {
  const permissions = [
    {
      domains: ['manchester.gov.uk'],
      gssCodes: ['E08000003'],
      role: 'service-editor',
      notes: 'Manchester'
    }
  ]
  const staleUser = {
    email: 'librarian@manchester.gov.uk',
    app_metadata: {
      roles: ['general-editor'],
      gss_codes: ['*', 'E08000035']
    }
  }

  const resolved = resolveUserPermissions(staleUser, permissions)
  assert.equal(resolved.allowed, true)
  assert.equal(resolved.role, 'service-editor')
  assert.equal(resolved.isGeneralEditor, false)
  assert.deepEqual(resolved.gssCodes, ['E08000003'])

  const removedUser = resolveUserPermissions(
    { email: 'contractor@external-agency.com', app_metadata: staleUser.app_metadata },
    []
  )
  assert.equal(removedUser.allowed, false)
  assert.equal(removedUser.role, null)
  assert.deepEqual(removedUser.gssCodes, [])
})

test('isGssAllowed enforces exact match unless wildcard is present', () => {
  assert.equal(isGssAllowed(['E08000003'], 'E08000003'), true)
  assert.equal(isGssAllowed(['E08000003'], 'E08000025'), false)
  assert.equal(isGssAllowed(['*'], 'E08000025'), true)
  assert.equal(isGssAllowed(['E08000001', 'E08000002'], 'E08000002'), true)
})

test('validateEntrySave allows matching GSS records and blocks unauthorized cross-service saves', () => {
  const serviceUser = {
    allowed: true,
    email: 'staff@manchester.gov.uk',
    role: 'service-editor',
    isGeneralEditor: false,
    gssCodes: ['E08000003']
  }

  const manchesterLibrary = {
    local_authority: 'Manchester',
    local_authority_code: 'E08000003',
    library_name: 'Central Library'
  }

  const birminghamLibrary = {
    local_authority: 'Birmingham',
    local_authority_code: 'E08000025',
    library_name: 'Library of Birmingham'
  }

  // Allowed: matching GSS code
  assert.doesNotThrow(() => {
    validateEntrySave(manchesterLibrary, 'libraries', serviceUser)
  })

  // Allowed: matching GSS code using schema field name local_authority_code
  const herefordshireUser = {
    allowed: true,
    email: 'user@herefordshire.gov.uk',
    role: 'service-editor',
    isGeneralEditor: false,
    gssCodes: ['E06000019']
  }

  const herefordLibrary = {
    local_authority: 'Herefordshire',
    local_authority_code: 'E06000019',
    library_name: 'Hereford Library'
  }

  const herefordAuthority = {
    local_authority: 'Herefordshire',
    local_authority_code: 'E06000019'
  }

  assert.doesNotThrow(() => {
    validateEntrySave(herefordLibrary, 'libraries', herefordshireUser)
    validateEntrySave(herefordAuthority, 'authorities', herefordshireUser)
  })

  // Denied: wrong GSS code
  assert.throws(() => {
    validateEntrySave(birminghamLibrary, 'libraries', serviceUser)
  }, /Permission denied.*E08000003.*E08000025/)

  // Denied: non-directory collection (e.g. editorial pages)
  assert.throws(() => {
    validateEntrySave({ title: 'New page' }, 'pages', serviceUser)
  }, /Permission denied.*only permitted to edit library directory records/)

  // General editor can save libraries and pages, but NOT Site Settings
  const generalUser = {
    allowed: true,
    email: 'lead@librarycommons.org.uk',
    role: 'general-editor',
    isAdmin: false,
    isGeneralEditor: true,
    gssCodes: ['*']
  }

  assert.doesNotThrow(() => {
    validateEntrySave(birminghamLibrary, 'libraries', generalUser)
    validateEntrySave({ title: 'New page' }, 'pages', generalUser)
  })
  assert.throws(() => {
    validateEntrySave({ site: { title: 'Test' } }, 'settings', generalUser)
  }, /Only administrators can edit Site Settings/)

  // Admin can also save Site Settings
  const adminUser = {
    allowed: true,
    email: 'dave@librarieshacked.org',
    role: 'admin',
    isAdmin: true,
    isGeneralEditor: true,
    gssCodes: ['*']
  }
  assert.doesNotThrow(() => {
    validateEntrySave({ site: { title: 'Test' } }, 'settings', adminUser)
  })
})

test('filterCollectionsForPermissions scopes service editors, general editors, and admins', () => {
  const allCollections = [
    { name: 'settings' },
    { name: 'pages' },
    { name: 'libraries--manchester' },
    { name: 'libraries--unassigned' },
    { name: 'authorities', folder: 'src/content/authorities', fields: [] }
  ]

  const serviceFiltered = filterCollectionsForPermissions(
    allCollections,
    {
      allowed: true,
      role: 'service-editor',
      gssCodes: ['E08000003'],
      isAdmin: false,
      isGeneralEditor: false
    },
    [{ id: 'manchester', name: 'Manchester', code: 'E08000003' }]
  )
  assert.deepEqual(
    serviceFiltered.map((c) => c.name),
    ['libraries--manchester', 'authorities']
  )

  const generalFiltered = filterCollectionsForPermissions(allCollections, {
    allowed: true,
    role: 'general-editor',
    isAdmin: false,
    isGeneralEditor: true
  })
  assert.deepEqual(
    generalFiltered.map((c) => c.name),
    ['pages', 'libraries--manchester', 'libraries--unassigned', 'authorities']
  )

  const adminFiltered = filterCollectionsForPermissions(allCollections, {
    allowed: true,
    role: 'admin',
    isAdmin: true,
    isGeneralEditor: true
  })
  assert.equal(adminFiltered.length, allCollections.length)
})

test('Netlify Identity validate function accepts pre-authorised domain and rejects unknown domains', async () => {
  const validEvent = {
    body: JSON.stringify({ user: { email: 'editor@manchester.gov.uk' } })
  }
  const validResponse = await validateHandler(validEvent)
  assert.equal(validResponse.statusCode, 200)

  const invalidEvent = {
    body: JSON.stringify({ user: { email: 'spammer@randomdomain.xyz' } })
  }
  const invalidResponse = await validateHandler(invalidEvent)
  assert.equal(invalidResponse.statusCode, 400)
  assert.match(invalidResponse.body, /not pre-authorised/)
})

test('Netlify Identity signup function assigns roles and GSS codes in app_metadata', async () => {
  const event = {
    body: JSON.stringify({
      user: {
        email: 'librarian@manchester.gov.uk',
        app_metadata: { roles: ['general-editor'], gss_codes: ['*'] }
      }
    })
  }
  const response = await signupHandler(event)
  assert.equal(response.statusCode, 200)

  const parsed = JSON.parse(response.body)
  assert.deepEqual(parsed.app_metadata.roles, ['service-editor'])
  assert.deepEqual(parsed.app_metadata.gss_codes, ['E08000003'])
})

test('Netlify Identity login function refreshes roles and GSS codes from CSV', async () => {
  const event = {
    body: JSON.stringify({
      user: {
        email: 'staff@birmingham.gov.uk',
        app_metadata: { roles: ['general-editor'], gss_codes: ['*'] }
      }
    })
  }
  const response = await loginHandler(event)
  assert.equal(response.statusCode, 200)

  const parsed = JSON.parse(response.body)
  assert.deepEqual(parsed.app_metadata.roles, ['service-editor'])
  assert.deepEqual(parsed.app_metadata.gss_codes, ['E08000025'])
})

test('Netlify Identity login clears stale permissions when a domain is removed from CSV', async () => {
  const response = await loginHandler({
    body: JSON.stringify({
      user: {
        email: 'former-editor@no-longer-authorised.example',
        app_metadata: { roles: ['general-editor'], gss_codes: ['*'] }
      }
    })
  })

  assert.equal(response.statusCode, 200)
  const parsed = JSON.parse(response.body)
  assert.deepEqual(parsed.app_metadata.roles, [])
  assert.deepEqual(parsed.app_metadata.gss_codes, [])
})

test('admin index gates login reload on unauthenticated init to avoid infinite reload loop', () => {
  const adminHtml = readFileSync('src/pages/admin/index.astro', 'utf8')
  assert.ok(
    adminHtml.includes("netlifyIdentity.on('init'"),
    'Checks netlifyIdentity init event before attaching login handler'
  )
  assert.ok(
    !adminHtml.includes(
      "netlifyIdentity.on('login', () => {\n          document.location.reload()"
    ),
    'Does not reload unconditionally on every login event'
  )
  assert.ok(
    adminHtml.includes("netlifyIdentity.on('logout'"),
    'Registers logout listener on netlifyIdentity'
  )
})

test('every domain in domain-permissions.csv is valid DNS syntax and maps to known authorities', () => {
  const csvContent = readFileSync('src/data/auth/domain-permissions.csv', 'utf8')
  const rules = parseDomainPermissions(csvContent)
  const authorities = JSON.parse(
    readFileSync('src/data/cms-lookups/authorities.json', 'utf8')
  ).items
  const knownCodes = new Set(authorities.map((item) => item.code))

  for (const rule of rules) {
    for (const domain of rule.domains) {
      assert.match(domain, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, `Valid domain syntax: ${domain}`)
    }
    for (const code of rule.gssCodes) {
      assert.ok(code === '*' || knownCodes.has(code), `Known authority GSS code: ${code}`)
    }
  }
  const calderdale = resolveUserPermissions('staff@calderdale.gov.uk', rules)
  assert.equal(calderdale.allowed, true)
  assert.deepEqual(calderdale.gssCodes, ['E08000033'])
})

test('generated permissions module matches domain-permissions.csv and Identity functions avoid fs and import.meta', async () => {
  const { syncAuthPermissionsModule } = await import('../scripts/sync-auth-permissions.mjs')
  assert.equal(syncAuthPermissionsModule({ check: true }), false)
  for (const name of ['validate', 'signup', 'login']) {
    const source = readFileSync(`netlify/functions/identity-${name}.mjs`, 'utf8')
    assert.doesNotMatch(source, /import\.meta|node:fs|process\.cwd/)
    assert.match(source, /domainPermissionsCsv\.mjs/)
  }
})

test('obscureIdentityUser hides personal names and work emails while preserving audit IDs and JWT access', async () => {
  const rawUser = {
    id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
    email: 'jane.smith@manchester.gov.uk',
    user_metadata: {
      full_name: 'Jane Smith',
      avatar_url: 'https://example.com/jane.jpg'
    },
    jwt: async () => 'signed-jwt-token'
  }

  const auditId = computeEditorAuditId(rawUser)
  assert.match(auditId, /^[0-9a-f]{8}$/)

  const author = formatEditorCommitAuthor(rawUser)
  assert.equal(author.name, `LibraryCommons Editor (manchester.gov.uk #${auditId})`)
  assert.equal(author.email, `editor+${auditId}@noreply.librarycommons.org.uk`)
  assert.doesNotMatch(author.name, /jane|smith/i)
  assert.doesNotMatch(author.email, /jane|smith|manchester\.gov\.uk/i)

  const obscured = obscureIdentityUser(rawUser)
  assert.equal(obscured.email, author.email)
  assert.equal(obscured.user_metadata.full_name, author.name)
  assert.equal(obscured.user_metadata.avatar_url, '')
  assert.equal(await obscured.jwt(), 'signed-jwt-token')

  const signupRes = await signupHandler({ body: JSON.stringify({ user: rawUser }) })
  const signupMeta = JSON.parse(signupRes.body).app_metadata
  assert.equal(signupMeta.audit_id, auditId)

  assert.equal(isLocalDevelopmentHost('127.0.0.1'), true)
  assert.equal(isLocalDevelopmentHost('localhost'), true)
  assert.equal(isLocalDevelopmentHost('edit.librarycommons.org.uk'), false)
})
