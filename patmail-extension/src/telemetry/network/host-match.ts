/**
 * Port-aware hostname exclusion matcher.
 * Normalizes case and trailing dots, enforces subdomain boundaries,
 * and matches any port when the exclusion pattern omits an explicit port.
 */

function parseHostAndPort(raw: string): { hostname: string; port: string } {
  const cleaned = raw.trim().toLowerCase()
  if (!cleaned) return { hostname: '', port: '' }

  // Strip optional scheme if a user enters a full URL origin accidentally
  let authority = cleaned
  const schemeIdx = authority.indexOf('://')
  if (schemeIdx >= 0) {
    authority = authority.slice(schemeIdx + 3)
  }
  const slashIdx = authority.indexOf('/')
  if (slashIdx >= 0) {
    authority = authority.slice(0, slashIdx)
  }

  let hostname = authority
  let port = ''
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']')
    if (closeIdx >= 0) {
      hostname = authority.slice(0, closeIdx + 1)
      if (authority[closeIdx + 1] === ':') {
        port = authority.slice(closeIdx + 2)
      }
    }
  } else {
    const colonIdx = authority.lastIndexOf(':')
    if (colonIdx > 0 && /^\d+$/.test(authority.slice(colonIdx + 1))) {
      hostname = authority.slice(0, colonIdx)
      port = authority.slice(colonIdx + 1)
    }
  }

  hostname = hostname.replace(/\.+$/, '')
  return { hostname, port }
}

export function matchesExcludedHost(rawHost: string, rawPattern: string): boolean {
  const target = parseHostAndPort(rawHost)
  const pattern = parseHostAndPort(rawPattern)
  if (!target.hostname || !pattern.hostname) return false

  // If the pattern specifies an explicit port, require exact port match too.
  if (pattern.port && target.port !== pattern.port) {
    return false
  }

  if (pattern.hostname.startsWith('*.')) {
    const base = pattern.hostname.slice(2).replace(/\.+$/, '')
    if (!base) return false
    return target.hostname === base || target.hostname.endsWith(`.${base}`)
  }

  return target.hostname === pattern.hostname
}
