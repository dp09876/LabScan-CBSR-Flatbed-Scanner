import { useState } from 'react'
import { apiUrl } from '../lib/api'
import type { SetPage } from '../types'

type ScannerPageProps = {
    setPage: SetPage
    scannerName: string
    setScannerName: (value: string) => void
    availableScanners: string[]
    setAvailableScanners: (value: string[]) => void
    showScannerList: boolean
    setShowScannerList: (value: boolean) => void
}

export function ScannerPage({ setPage, scannerName, setScannerName, availableScanners, setAvailableScanners, showScannerList, setShowScannerList }: ScannerPageProps) {
    const [scannerError, setScannerError] = useState('')
    const [calibrating, setCalibrating] = useState(false)
    const [calibrationMessage, setCalibrationMessage] = useState('')
    const [resetting, setResetting] = useState(false)

    const isDemoScanner = (scanner: string) => scanner.toLowerCase().includes('demo scanner')

    // Temporarily disabled — calibration capture is not working correctly yet.
    const CALIBRATE_ENABLED = false

    const calibrateLighting = async () => {
        setCalibrating(true)
        setCalibrationMessage('')
        try {
            const resp = await fetch(apiUrl('/api/calibration/reference'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ scanner: scannerName }),
            })
            const data = await resp.json()
            if (!resp.ok || !data.success) {
                throw new Error(data.error || 'Calibration failed')
            }
            setCalibrationMessage('Lighting calibrated. Re-scans will now correct for the current room light.')
        } catch (error) {
            console.error(error)
            setCalibrationMessage('Could not calibrate — make sure the scanner is connected and try again.')
        } finally {
            setCalibrating(false)
        }
    }

    const resetCalibration = async () => {
        setResetting(true)
        setCalibrationMessage('')
        try {
            const resp = await fetch(
                apiUrl(`/api/calibration/reference?scanner=${encodeURIComponent(scannerName)}`),
                { method: 'DELETE' }
            )
            const data = await resp.json()
            if (!resp.ok || !data.success) {
                throw new Error(data.error || 'Reset failed')
            }
            setCalibrationMessage('Calibration cleared. Scans are back to the original, uncalibrated settings.')
        } catch (error) {
            console.error(error)
            setCalibrationMessage('Could not reset calibration — make sure the scanner is connected and try again.')
        } finally {
            setResetting(false)
        }
    }

    const fetchScanners = async () => {
        const resp = await fetch(apiUrl('/api/scanners'))
        if (!resp.ok) {
            throw new Error('Scanner discovery failed')
        }
        const data = await resp.json()
        return {
            scanners: Array.isArray(data.scanners) ? data.scanners : [],
            warning: typeof data.warning === 'string' ? data.warning : '',
        }
    }

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <div style={{ color: 'white', width: '100%', maxWidth: '480px', padding: '2rem' }}>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.5rem', color: 'black' }}>Connect Your Scanner</h2>
                    <p style={{ color: 'black', marginBottom: '2rem' }}>Make sure your scanner is plugged in</p>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '2rem' }}>
                        <button
                            onClick={async (e) => {
                                e.preventDefault()
                                setScannerError('')
                                try {
                                    const { scanners, warning } = await fetchScanners()
                                    setAvailableScanners(scanners)
                                    setShowScannerList(false)
                                    setScannerName(scanners[0] || '')
                                    if (!scanners.length || isDemoScanner(scanners[0])) {
                                        setScannerError(warning || 'No physical scanner was detected.')
                                    }
                                } catch (error) {
                                    console.error(error)
                                    setScannerName('')
                                    setScannerError('Could not check connected scanners.')
                                }
                            }}
                            style={{ background: scannerName && !isDemoScanner(scannerName) ? '#00e5b0' : '#161a21', color: scannerName && !isDemoScanner(scannerName) ? '#000' : 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.95rem', fontWeight: 'bold' }}
                        >
                            Auto-Detect
                        </button>

                        <button
                            onClick={async () => {
                                setScannerError('')
                                try {
                                    const { scanners, warning } = await fetchScanners()
                                    setAvailableScanners(scanners)
                                    setShowScannerList(true)
                                    if (!scanners.length || isDemoScanner(scanners[0])) {
                                        setScannerError(warning || 'No physical scanner was detected.')
                                    }
                                } catch (error) {
                                    console.error(error)
                                    setAvailableScanners([])
                                    setShowScannerList(false)
                                    setScannerError('Could not check connected scanners.')
                                }
                            }}
                            style={{ background: '#161a21', color: 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.95rem', fontWeight: 'bold' }}
                        >
                            Select Scanner
                        </button>
                    </div>
                    {scannerError && (
                        <p style={{ color: '#7b1f25', marginBottom: '1rem', fontSize: '0.95rem' }}>
                            {scannerError}
                        </p>
                    )}
                    {showScannerList && (
                        <div style={{ marginBottom: '1.5rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.85rem', marginBottom: '0.5rem' }}>
                                Choose a scanner
                            </label>
                            <select
                                onChange={e => {
                                    setScannerName(e.target.value)
                                    setScannerError('')
                                    setShowScannerList(false)
                                }}
                                defaultValue=""
                                style={{ width: '100%', padding: '0.85rem', background: '#161a21', border: '1px solid #333', borderRadius: '8px', color: 'white', fontSize: '1rem', cursor: 'pointer' }}
                            >
                                <option value="" disabled>Select a scanner...</option>
                                {availableScanners.map((s: string) => (
                                    <option key={s} value={s}>{s}</option>
                                ))}
                            </select>
                        </div>
                    )}
                    {scannerName && (
                        <p style={{ color: '#2f3d7a', marginBottom: '2rem', fontSize: '1rem' }}>
                            {isDemoScanner(scannerName) ? `${scannerName} selected` : `${scannerName} connected`}
                        </p>
                    )}

                    {scannerName && !isDemoScanner(scannerName) && (
                        <div style={{ marginBottom: '2rem', padding: '1rem', background: '#161a21', borderRadius: '8px' }}>
                            <p style={{ color: '#ccc', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                                If the room lighting shines directly on the open scanner bed and barcodes are hard
                                to read, remove the plate, leave the bed empty under that same lighting, then
                                calibrate once so scans correct for it automatically.
                            </p>
                            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
                                <button
                                    onClick={calibrateLighting}
                                    disabled={!CALIBRATE_ENABLED || calibrating}
                                    title={!CALIBRATE_ENABLED ? 'Calibration is temporarily disabled while it is being fixed.' : undefined}
                                    style={{ background: !CALIBRATE_ENABLED || calibrating ? '#333' : '#00e5b0', color: !CALIBRATE_ENABLED || calibrating ? '#888' : '#000', border: 'none', padding: '0.75rem 1.25rem', borderRadius: '8px', fontSize: '0.9rem', fontWeight: 'bold', cursor: !CALIBRATE_ENABLED || calibrating ? 'not-allowed' : 'pointer' }}
                                >
                                    {calibrating ? 'Calibrating...' : 'Calibrate Lighting (bed must be empty)'}
                                </button>
                                <button
                                    onClick={resetCalibration}
                                    disabled={resetting}
                                    style={{ background: 'transparent', color: resetting ? '#666' : '#ccc', border: '1px solid #444', padding: '0.75rem 1.25rem', borderRadius: '8px', fontSize: '0.9rem', fontWeight: 'bold', cursor: resetting ? 'not-allowed' : 'pointer' }}
                                >
                                    {resetting ? 'Resetting...' : 'Reset Calibration'}
                                </button>
                            </div>
                            {!CALIBRATE_ENABLED && (
                                <p style={{ color: '#888', fontSize: '0.75rem', marginTop: '0.75rem' }}>
                                    Calibration is temporarily disabled while it's being fixed.
                                </p>
                            )}
                            {calibrationMessage && (
                                <p style={{ color: '#2f3d7a', fontSize: '0.85rem', marginTop: '0.75rem' }}>
                                    {calibrationMessage}
                                </p>
                            )}
                        </div>
                    )}

                    <button
                        onClick={() => setPage('dashboard')}
                        disabled={!scannerName}
                        style={{ background: scannerName ? '#00e5b0' : '#333', color: scannerName ? '#000' : '#666', border: 'none', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: scannerName ? 'pointer' : 'not-allowed', fontWeight: 'bold' }}
                    >
                        Next -- Dashboard
                    </button>

                    <button
                        onClick={() => setPage('setup')}
                        style={{ background: 'transparent', color: '#aaa', border: 'none', cursor: 'pointer', fontSize: '1rem', position: 'fixed', bottom: '2rem', left: '2rem' }}
                    >
                        Back
                    </button>
                </div>
            </div>
        )
    
}
