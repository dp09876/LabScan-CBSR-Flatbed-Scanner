import { useEffect, useRef, useState } from 'react'
import { apiUrl } from '../lib/api'
import type { ScanningResult } from '../types'

type ScanningPageProps = {
    plateRows: number
    plateCols: number
    plateFormat: string
    scannerName: string
    plateBarcode: string
    setPlateBarcode: (value: string) => void
    onDone: (results: ScanningResult[]) => void
    onBack: () => void
}

export function ScanningPage({ plateRows, plateCols, plateFormat, scannerName, plateBarcode, setPlateBarcode, onDone, onBack }: ScanningPageProps) {
    const [phase, setPhase] = useState('ready')
    const [results, setResults] = useState<ScanningResult[]>([])
    const [progress, setProgress] = useState(0)
    const [scanMessage, setScanMessage] = useState('')
    const [selectedWell, setSelectedWell] = useState<ScanningResult | null>(null)
    const [selectedPlateId, setSelectedPlateId] = useState('Plate_1')
    const plateBarcodeInputRef = useRef<HTMLInputElement | null>(null)
    const rowLabels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'].slice(0, plateRows)
    const totalWells = plateRows * plateCols
    const plateIds = Array.from(new Set(results.map(r => r.plateId || 'Plate_1')))
    const activePlateId = plateIds.includes(selectedPlateId) ? selectedPlateId : plateIds[0] || selectedPlateId
    const displayedResults = results.filter(r => (r.plateId || 'Plate_1') === activePlateId)

    useEffect(() => {
        if (phase === 'ready') {
            plateBarcodeInputRef.current?.focus()
        }
    }, [phase])


    const startScan = async () => {
        if (!plateBarcode.trim()) return

        setPhase('scanning')
        setProgress(0)
        setScanMessage('')
        setResults([])
        setSelectedWell(null)
        setSelectedPlateId('Plate_1')

        const initial = rowLabels.flatMap((row, rowIdx) =>
            Array.from({ length: plateCols }, (_, colIdx) => ({
                plateId: 'Plate_1',
                plateBarcode: plateBarcode.trim(),
                plateIndex: 0,
                position: `${row}${colIdx + 1}`,
                row: rowIdx, col: colIdx,
                status: 'pending', barcode: null
            }))
        )
        setResults(initial)

        // Tell the backend to start scanning
        await fetch(apiUrl('/api/scan/start'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                rows: plateRows,
                cols: plateCols,
                rowLabels: rowLabels,
                scanner: scannerName,
            })
        })

        // Poll the backend for progress every 200ms
        const tick = setInterval(async () => {
            const resp = await fetch(apiUrl('/api/scan/progress'))
            const data = await resp.json()

            setProgress(data.progress || 0)
            setScanMessage(data.message || '')

            if (data.results && data.results.length > 0) {
                setResults(data.results)
            }

            if (data.done) {
                clearInterval(tick)
                setPhase('done')
            }
        }, 200)
    }

    const successCount = results.filter(r => r.status === 'success').length
    const errorCount = results.filter(r => r.status === 'error').length

    return (
        <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ color: 'white', width: '100%', maxWidth: '700px', padding: '2rem' }}>

                <h2 style={{ fontSize: '2rem', marginBottom: '0.5rem', color: 'black' }}>
                    {phase === 'ready' && 'Ready to Scan'}
                    {phase === 'scanning' && 'Scanning...'}
                    {phase === 'done' && 'Scan Complete'}
                </h2>
                <p style={{ color: '#2f3d7a', marginBottom: '1.5rem' }}>{plateFormat} · {totalWells} wells</p>

                {/* Progress bar */}
                {phase === 'scanning' && (
                    <div style={{ marginBottom: '1.5rem' }}>
                        <div style={{ height: '6px', background: '#222', borderRadius: '3px', overflow: 'hidden' }}>
                            <div style={{ height: '100%', width: `${progress}%`, background: '#00e5b0', transition: 'width 0.2s' }} />
                        </div>
                        <p style={{ color: '#00e5b0', fontSize: '0.8rem', marginTop: '0.5rem' }}>{progress}% complete</p>
                        {scanMessage && (
                            <p style={{ color: '#2f3d7a', fontSize: '0.8rem', marginTop: '0.35rem' }}>{scanMessage}</p>
                        )}
                    </div>
                )}

                {phase === 'done' && scanMessage && (
                    <p style={{ color: '#2f3d7a', fontSize: '0.9rem', marginBottom: '1rem' }}>{scanMessage}</p>
                )}

                {/* Stats */}
                {phase !== 'ready' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '1rem', marginBottom: '1.5rem' }}>
                        {[
                            { label: 'Decoded', value: successCount, color: '#00e5b0' },
                            { label: 'Errors', value: errorCount, color: '#ff4d6a' },
                            { label: 'Pending', value: results.filter(r => r.status === 'pending').length, color: '#aaa' },
                        ].map(stat => (
                            <div key={stat.label} style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1rem', textAlign: 'center' }}>
                                <div style={{ fontSize: '1.8rem', fontWeight: 'bold', color: stat.color }}>{stat.value}</div>
                                <div style={{ fontSize: '0.75rem', color: '#aaa' }}>{stat.label}</div>
                            </div>
                        ))}
                    </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: selectedWell ? '1fr 220px' : '1fr', gap: '1.5rem' }}>

                    {/* Well grid */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', overflowX: 'auto' }}>
                        {phase === 'ready' ? (
                            <div style={{ textAlign: 'center', padding: '2rem' }}>
                                <p style={{ color: '#aaa', marginBottom: '1.5rem' }}>Place your plate face-down on the scanner, scan the side barcode, then click Begin Scan.</p>
                                <div style={{ textAlign: 'left', marginBottom: '1.5rem' }}>
                                    <label style={{ display: 'block', color: 'white', fontWeight: 'bold', marginBottom: '0.4rem' }}>
                                        Plate side barcode
                                    </label>
                                    <input
                                        ref={plateBarcodeInputRef}
                                        type="text"
                                        value={plateBarcode}
                                        onChange={e => setPlateBarcode(e.target.value)}
                                        placeholder="Scan plate barcode"
                                        style={{
                                            width: '100%',
                                            padding: '0.85rem',
                                            background: '#ffffff',
                                            border: '1px solid #333',
                                            borderRadius: '8px',
                                            color: 'black',
                                            fontSize: '1rem',
                                            boxSizing: 'border-box'
                                        }}
                                    />
                                </div>
                                <button onClick={startScan}
                                    disabled={!plateBarcode.trim()}
                                    style={{ background: plateBarcode.trim() ? '#00e5b0' : '#333', color: plateBarcode.trim() ? '#000' : '#666', border: 'none', padding: '1rem 2.5rem', borderRadius: '8px', fontSize: '1rem', cursor: plateBarcode.trim() ? 'pointer' : 'not-allowed', fontWeight: 'bold' }}>
                                    Begin Scan
                                </button>
                            </div>
                        ) : (
                            <>
                                {plateIds.length > 1 && (
                                    <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.9rem', flexWrap: 'wrap' }}>
                                        {plateIds.map(plateId => (
                                            <button
                                                key={plateId}
                                                onClick={() => { setSelectedPlateId(plateId); setSelectedWell(null) }}
                                                style={{
                                                    background: activePlateId === plateId ? '#00e5b0' : '#0d1117',
                                                    color: activePlateId === plateId ? '#000' : 'white',
                                                    border: '1px solid #333',
                                                    borderRadius: '6px',
                                                    padding: '0.45rem 0.75rem',
                                                    cursor: 'pointer',
                                                    fontSize: '0.8rem',
                                                    fontWeight: 'bold',
                                                }}
                                            >
                                                {plateId.replace('_', ' ')}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <div style={{ display: 'flex', marginLeft: '20px', marginBottom: '4px' }}>
                                    {Array.from({ length: plateCols }, (_, i) => (
                                        <div key={i} style={{ width: '24px', marginRight: '4px', textAlign: 'center', fontSize: '0.6rem', color: '#555' }}>{i + 1}</div>
                                    ))}
                                </div>
                                {['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'].slice(0, plateRows).map((rowLabel, rowIdx) => (
                                    <div key={rowLabel} style={{ display: 'flex', alignItems: 'center', marginBottom: '4px' }}>
                                        <div style={{ width: '20px', fontSize: '0.6rem', color: '#555' }}>{rowLabel}</div>
                                        {Array.from({ length: plateCols }, (_, colIdx) => {
                                            const well = displayedResults.find(r => r.row === rowIdx && r.col === colIdx)
                                            const bg = !well || well.status === 'pending' ? '#222'
                                                : well.status === 'success' ? '#00e5b030'
                                                    : well.status === 'error' ? '#ff4d6a30'
                                                        : '#333'
                                            const border = !well || well.status === 'pending' ? '#333'
                                                : well.status === 'success' ? '#00e5b0'
                                                    : well.status === 'error' ? '#ff4d6a'
                                                        : '#555'
                                            const isSelected = selectedWell?.position === `${rowLabel}${colIdx + 1}` && (selectedWell?.plateId || 'Plate_1') === activePlateId
                                            return (
                                                <div key={colIdx}
                                                    onClick={() => well && well.status !== 'pending' && setSelectedWell(well)}
                                                    style={{ width: '22px', height: '22px', borderRadius: '50%', background: bg, border: `1px solid ${isSelected ? '#fff' : border}`, marginRight: '4px', cursor: 'pointer', transition: 'all 0.15s' }}
                                                />
                                            )
                                        })}
                                    </div>
                                ))}
                            </>
                        )}
                    </div>

                    {/* Well detail panel */}
                    {selectedWell && (
                        <div style={{ background: '#161a21', border: `1px solid ${selectedWell.status === 'error' ? '#ff4d6a' : '#00e5b0'}`, borderRadius: '8px', padding: '1.25rem' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '1rem' }}>
                                <span style={{ fontSize: '1.4rem', fontWeight: 'bold' }}>{selectedWell.plateId || 'Plate_1'} {selectedWell.position}</span>
                                <button onClick={() => setSelectedWell(null)} style={{ background: 'transparent', border: 'none', color: '#aaa', cursor: 'pointer', fontSize: '1rem' }}>✕</button>
                            </div>
                            {selectedWell.status === 'success' && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                                    {[
                                        { label: 'Barcode', value: selectedWell.barcode },
                                        { label: 'Sample', value: selectedWell.sampleName },
                                        { label: 'Type', value: selectedWell.sampleType },
                                    ].map(f => (
                                        <div key={f.label}>
                                            <div style={{ fontSize: '0.65rem', color: '#555', marginBottom: '0.15rem' }}>{f.label}</div>
                                            <div style={{ fontSize: '0.85rem', color: 'white' }}>{f.value}</div>
                                        </div>
                                    ))}
                                </div>
                            )}
                            {selectedWell.status === 'error' && (
                                <p style={{ color: '#ff4d6a', fontSize: '0.85rem' }}>Could not decode barcode in this well.</p>
                            )}
                            {selectedWell.status === 'empty' && (
                                <p style={{ color: '#aaa', fontSize: '0.85rem' }}>This well appears to be empty.</p>
                            )}
                        </div>
                    )}
                </div>

                {phase === 'done' && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '1.5rem' }}>
                        <button onClick={() => { setPhase('ready'); setResults([]); setProgress(0); setScanMessage('') }}
                            style={{ background: 'transparent', color: '#aaa', border: '1px solid #333', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer' }}>
                            Scan Again
                        </button>
                        <button onClick={() => onDone(results)}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '0.75rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: 'pointer', fontWeight: 'bold' }}>
                            Export Results →
                        </button>
                    </div>
                )}

                <button onClick={onBack}
                    style={{ background: 'transparent', color: '#aaa', border: 'none', cursor: 'pointer', fontSize: '0.9rem', position: 'fixed', bottom: '2rem', left: '2rem' }}>
                    ← Back
                </button>

            </div>
        </div>
    )
}
