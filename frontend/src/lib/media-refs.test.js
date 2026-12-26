import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cleanUrl, linkKind } from './media-refs.js'

describe('media-refs URL validation', () => {
  it('accepts valid single-label, hyphenated, punycode, localhost and IPv6 hosts', () => {
    expect(cleanUrl('https://a.co')).toBe('https://a.co/')
    expect(cleanUrl('https://my-gym.example.com/demo')).toBe('https://my-gym.example.com/demo')
    expect(cleanUrl('https://xn--bcher-kva.example')).toBe('https://xn--bcher-kva.example/')
    expect(cleanUrl('http://localhost:8080/test')).toBe('http://localhost:8080/test')
    expect(cleanUrl('http://[::1]:8080/')).toBe('http://[::1]:8080/')
    expect(linkKind('youtube.com/watch?v=dQw4w9WgXcQ')).toBe('video')
    expect(linkKind('https://my-gym.example.com/form')).toBe('link')
  })

  it('rejects leading/trailing hyphens, overlong labels, whitespace in authority and unsafe schemes', () => {
    expect(cleanUrl('https://-bad.com')).toBeNull()
    expect(cleanUrl('https://bad-.com')).toBeNull()
    expect(cleanUrl(`https://${'a'.repeat(64)}.com`)).toBeNull()
    expect(cleanUrl('https://not a url')).toBeNull()
    expect(cleanUrl('javascript:alert(1)')).toBeNull()
    expect(linkKind('javascript:alert(1)')).toBeNull()
  })

  it('does not use Safari <16.4 incompatible lookbehind regexes in media-refs.js', () => {
    const source = readFileSync(fileURLToPath(new URL('./media-refs.js', import.meta.url)), 'utf8')
    expect(source).not.toMatch(/\(\?<[=!]/)
  })
})
