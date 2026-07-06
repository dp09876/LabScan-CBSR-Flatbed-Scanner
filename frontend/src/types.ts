import type { Dispatch, SetStateAction } from 'react'
import type { ScanResult } from './lib/solidLabscan'

export type Page = 'landing' | 'setup' | 'scanner' | 'dashboard' | 'plate' | 'preview' | 'scanning' | 'export'

export type SetPage = Dispatch<SetStateAction<Page>>

export type ScanningResult = ScanResult & {
    plateId: string
    plateBarcode: string
    plateIndex: number
    position: string
    row: number
    col: number
    status: string
}
