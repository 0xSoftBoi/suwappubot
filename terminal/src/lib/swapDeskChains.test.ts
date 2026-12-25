import { describe, expect, test } from 'bun:test'
import { swapDeskSlugForChainId } from './swapDeskChains'

describe('swapDeskSlugForChainId', () => {
  test('resolves a known chain id', () => {
    expect(swapDeskSlugForChainId(1)).toBe('ethereum')
    expect(swapDeskSlugForChainId(56)).toBe('bsc')
  })

  test('returns undefined for an unknown chain id', () => {
    expect(swapDeskSlugForChainId(999999)).toBeUndefined()
  })
})
