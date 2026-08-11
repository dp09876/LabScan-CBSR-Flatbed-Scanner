import { describe, expect, it } from 'vitest'
import { findPlateBarcodeMatch, type PreviousScan } from './solidLabscan'

function scan(overrides: Partial<PreviousScan>): PreviousScan {
    return { url: 'https://pod.example/labscan/scan.jsonld', name: 'scan', ...overrides }
}

describe('findPlateBarcodeMatch', () => {
    it('returns the candidate with an exact plateBarcode match', () => {
        const candidates = [scan({ plateBarcode: 'PLATE-001' }), scan({ plateBarcode: 'PLATE-002' })]
        expect(findPlateBarcodeMatch('PLATE-002', candidates)).toBe(candidates[1])
    })

    it('returns null when no candidate matches', () => {
        const candidates = [scan({ plateBarcode: 'PLATE-001' })]
        expect(findPlateBarcodeMatch('PLATE-999', candidates)).toBeNull()
    })

    it('returns null for an empty barcode, even if a candidate has an empty barcode', () => {
        const candidates = [scan({ plateBarcode: '' }), scan({ plateBarcode: undefined })]
        expect(findPlateBarcodeMatch('', candidates)).toBeNull()
        expect(findPlateBarcodeMatch('   ', candidates)).toBeNull()
    })

    it('matches after trimming whitespace on both sides', () => {
        const candidates = [scan({ plateBarcode: '  PLATE-001  ' })]
        expect(findPlateBarcodeMatch('PLATE-001', candidates)).toBe(candidates[0])
        expect(findPlateBarcodeMatch('  PLATE-001  ', candidates)).toBe(candidates[0])
    })

    it('ignores candidates with no plateBarcode', () => {
        const candidates = [scan({ plateBarcode: undefined })]
        expect(findPlateBarcodeMatch('PLATE-001', candidates)).toBeNull()
    })
})
