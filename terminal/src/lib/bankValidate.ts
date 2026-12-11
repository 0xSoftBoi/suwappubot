// Linear-time input checks for the bank screens. These replace regular expressions with
// adjacent unbounded quantifiers (e.g. /^\d*\.?\d*$/, /^\S+@\S+\.\S+$/), which static
// analysis flags as polynomial on crafted input.

const isDigit = (c: number) => c >= 48 && c <= 57

/** Digits with at most one dot, e.g. "", "12", "12.", ".5", "12.50". */
export function isDecimalInput(v: string): boolean {
  if (v.length > 60) return false
  let dots = 0
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c === 46) {
      if (++dots > 1) return false
    } else if (!isDigit(c)) {
      return false
    }
  }
  return true
}

/**
 * Pasted amount text -> plain digits with at most one ".", or null when it cannot be read without guessing.
 * Both "," and ".": the LAST one is the decimal mark, the other is grouping. A single "," or "." followed by exactly
 * 3 digits ("1,234", "1.234") is ambiguous (thousands or decimals) and is rejected, never guessed. Never changes magnitude.
 */
export function parsePastedAmount(raw: string): string | null {
  let t = raw.trim()
  while (t.length && '$€£ '.includes(t[0])) t = t.slice(1)
  t = t.split(' ').join('').split('\u00a0').join('').split('_').join('')
  if (!t || t.length > 60) return null
  for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); if (!isDigit(c) && c !== 44 && c !== 46) return null }
  const lastDot = t.lastIndexOf('.'), lastComma = t.lastIndexOf(',')
  const count = (ch: string) => t.split(ch).length - 1
  let dec = -1
  if (lastDot >= 0 && lastComma >= 0) {
    dec = Math.max(lastDot, lastComma)
    const group = lastDot > lastComma ? ',' : '.'
    if (count(t[dec]) > 1) return null
    // grouping must come first and every group after the first must be 3 digits
    const head = t.slice(0, dec).split(group)
    if (head.some((g, i) => g.length === 0 || (i > 0 && g.length !== 3) || g.includes(t[dec]))) return null
    return head.join('') + '.' + t.slice(dec + 1)
  }
  const sep = lastDot >= 0 ? '.' : lastComma >= 0 ? ',' : ''
  if (!sep) return t
  const parts = t.split(sep)
  if (parts.length > 2) {
    // repeated single separator is grouping only when every later group is exactly 3 digits
    return parts.slice(1).every((g) => g.length === 3) && parts[0].length > 0 ? parts.join('') : null
  }
  const h = parts[0]
  if (parts[1].length === 3 && h.length >= 1 && h.length <= 3 && h[0] !== '0') return null // "1,234" / "1.234": thousands or decimals? do not guess
  return parts[0] + '.' + parts[1]
}

/** Shape check only: one "@", something before it, a dot inside the domain, no whitespace. */
export function isEmailLike(v: string): boolean {
  const s = v.trim()
  if (s.length < 5 || s.length > 254) return false
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13) return false
  }
  const at = s.indexOf('@')
  if (at <= 0 || at !== s.lastIndexOf('@')) return false
  const domain = s.slice(at + 1)
  const dot = domain.lastIndexOf('.')
  return dot > 0 && dot < domain.length - 1
}

/** Telegram numeric user id: 1-15 digits, no leading zero. */
export function isTelegramId(v: string): boolean {
  if (v.length < 1 || v.length > 15 || v.charCodeAt(0) === 48) return false
  for (let i = 0; i < v.length; i++) if (!isDigit(v.charCodeAt(i))) return false
  return true
}

/** Telegram username (without "@"): 5-32 chars, starts with a letter, then letters, digits or underscore. Single linear pass. */
export function isTelegramUsername(v: string): boolean {
  if (v.length < 5 || v.length > 32) return false
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
    if (i === 0 ? !letter : !(letter || c === 95 || isDigit(c))) return false
  }
  return true
}
