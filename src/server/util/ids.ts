import { randomBytes, createHash } from 'node:crypto'

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

export function randomId(length = 12): string {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] & 31]
  return out
}

export type IdPrefix =
  | 'ap'
  | 'pr'
  | 'th' | 'ws' | 'mb' | 'bd' | 'ls' | 'cd' | 'cl' | 'ci' | 'cm' | 'at' | 'lb' | 'nt' | 'lk' | 'dp' | 'tp' | 'jr' | 'iv' | 'fb' | 'tk' | 'cf' | 'ij' | 'apb' | 'bl' | 'rl' | 'sv' | 'si' | 'ifm' | 'whk' | 'whd' | 'ag' | 'oc' | 'ot' | 'or' | 'of' | 'aw' | 'ct'

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomId(12)}`
}

export function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}
