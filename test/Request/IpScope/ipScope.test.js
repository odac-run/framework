const {ipScope} = require('../../../src/Request/IpScope.js')

// IP-based limits key on ipScope(): an IPv6 client can pick any address in its /64, so every
// spelling of an address in that network must produce the same key.

describe('ipScope()', () => {
  it('returns IPv4 addresses unchanged', () => {
    expect(ipScope('203.0.113.9')).toBe('203.0.113.9')
  })

  it('reduces an IPv6 address to its /64 by default', () => {
    expect(ipScope('2001:db8:1:2:dead:beef:cafe:1')).toBe('2001:db8:1:2:0:0:0:0/64')
  })

  it('gives every spelling of one /64 the same key', () => {
    const keys = ['2001:db8:1:2::1', '2001:0db8:0001:0002:0:0:0:ffff', '2001:DB8:1:2::abcd:1'].map(ip => ipScope(ip))

    expect(new Set(keys).size).toBe(1)
  })

  it('separates neighbouring networks', () => {
    expect(ipScope('2001:db8:1:2::1')).not.toBe(ipScope('2001:db8:1:3::1'))
  })

  it('masks prefixes that do not end on a group boundary', () => {
    expect(ipScope('2001:db8:1:2ff::1', 56)).toBe('2001:db8:1:200:0:0:0:0/56')
    expect(ipScope('2001:db8:1:2ff::1', 52)).toBe('2001:db8:1:0:0:0:0:0/52')
  })

  it('keeps the full address at /128', () => {
    expect(ipScope('2001:db8::1', 128)).toBe('2001:db8:0:0:0:0:0:1/128')
  })

  it('expands compressed forms at either end', () => {
    expect(ipScope('::1')).toBe('0:0:0:0:0:0:0:0/64')
    expect(ipScope('fe80::')).toBe('fe80:0:0:0:0:0:0:0/64')
  })

  it('reads a trailing dotted IPv4 part', () => {
    expect(ipScope('64:ff9b::192.0.2.33', 128)).toBe('64:ff9b:0:0:0:0:c000:221/128')
  })

  it('returns an IPv4-mapped address as its IPv4 address, in any spelling', () => {
    for (const ip of ['::ffff:203.0.113.1', '::FFFF:203.0.113.1', '0:0:0:0:0:ffff:203.0.113.1', '::ffff:cb00:7101']) {
      expect(ipScope(ip)).toBe('203.0.113.1')
    }
    expect(ipScope('::ffff:203.0.113.1')).not.toBe(ipScope('::ffff:203.0.113.2'))
  })

  it('does not treat neighbours of the mapped range as IPv4', () => {
    expect(ipScope('::fffe:203.0.113.1')).toBe('0:0:0:0:0:0:0:0/64')
    expect(ipScope('1::ffff:203.0.113.1')).toBe('1:0:0:0:0:0:0:0/64')
  })

  it('ignores a zone id', () => {
    expect(ipScope('fe80::1%eth0')).toBe('fe80:0:0:0:0:0:0:0/64')
  })

  it('falls back to /64 for an invalid prefix', () => {
    for (const prefix of [0, 129, 64.5, '48', null]) {
      expect(ipScope('2001:db8:1:2::1', prefix)).toBe('2001:db8:1:2:0:0:0:0/64')
    }
  })

  it('returns input that is not an IP unchanged, and an empty key for none', () => {
    expect(ipScope('unknown')).toBe('unknown')
    expect(ipScope(undefined)).toBe('')
  })
})
