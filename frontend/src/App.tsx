import { useEffect, useState } from 'react'
import {
    login,
    logout,
    handleIncomingRedirect,
    getDefaultSession,
} from '@inrupt/solid-client-authn-browser'
import {
    saveFileInContainer,
} from '@inrupt/solid-client'
// Main App Compotnent

function ScanningPage({ plateRows, plateCols, plateFormat, scannerName, onDone, onBack }: any) {
    const [phase, setPhase] = useState('ready')
    const [results, setResults] = useState<any[]>([])
    const [progress, setProgress] = useState(0)
    const [selectedWell, setSelectedWell] = useState<any>(null)
    const [selectedPlateId, setSelectedPlateId] = useState('Plate_1')
    const rowLabels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'].slice(0, plateRows)
    const totalWells = plateRows * plateCols
    const plateIds = Array.from(new Set(results.map(r => r.plateId || 'Plate_1')))
    const displayedResults = results.filter(r => (r.plateId || 'Plate_1') === selectedPlateId)

    useEffect(() => {
        if (plateIds.length > 0 && !plateIds.includes(selectedPlateId)) {
            setSelectedPlateId(plateIds[0])
            setSelectedWell(null)
        }
    }, [plateIds, selectedPlateId])


    const startScan = async () => {
        setPhase('scanning')
        setProgress(0)
        setResults([])
        setSelectedWell(null)
        setSelectedPlateId('Plate_1')

        const initial = rowLabels.flatMap((row, rowIdx) =>
            Array.from({ length: plateCols }, (_, colIdx) => ({
                plateId: 'Plate_1',
                plateIndex: 0,
                position: `${row}${colIdx + 1}`,
                row: rowIdx, col: colIdx,
                status: 'pending', barcode: null
            }))
        )
        setResults(initial)

        // Tell the backend to start scanning
        await fetch('http://127.0.0.1:5000/api/scan/start', {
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
            const resp = await fetch('http://127.0.0.1:5000/api/scan/progress')
            const data = await resp.json()

            setProgress(data.progress || 0)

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
        <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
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
                    </div>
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
                                <p style={{ color: '#aaa', marginBottom: '1.5rem' }}>Place your plate face-down on the scanner then click Begin Scan.</p>
                                <button onClick={startScan}
                                    style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '1rem 2.5rem', borderRadius: '8px', fontSize: '1rem', cursor: 'pointer', fontWeight: 'bold' }}>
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
                                                    background: selectedPlateId === plateId ? '#00e5b0' : '#0d1117',
                                                    color: selectedPlateId === plateId ? '#000' : 'white',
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
                                        <div key={i} style={{ width: '26px', textAlign: 'center', fontSize: '0.6rem', color: '#555' }}>{i + 1}</div>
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
                                            const isSelected = selectedWell?.position === `${rowLabel}${colIdx + 1}` && (selectedWell?.plateId || 'Plate_1') === selectedPlateId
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
                        <button onClick={() => { setPhase('ready'); setResults([]); setProgress(0) }}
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
export default function App() {
    const [page, setPage] = useState('landing')
    const [projectName, setProjectName] = useState('')
    const [scannerName, setScannerName] = useState('')
    const [plateFormat, setPlateFormat] = useState('')
    const [plateRows] = useState(8)
    const [plateCols] = useState(12)
    const [scanResults, setScanResults] = useState([])
    const [availableScanners, setAvailableScanners] = useState<string[]>([])
    const [showScannerList, setShowScannerList] = useState(false)
    const [solidWebId, setSolidWebId] = useState<string | null>(null)
    const [solidIssuer, setSolidIssuer] = useState('https://solidcommunity.net')
    const [solidContainerUrl, setSolidContainerUrl] = useState('')
    const [solidUploadStatus, setSolidUploadStatus] = useState('')
    const [solidUploadedFiles, setSolidUploadedFiles] = useState<any>(null)
    const [exportFileName, setExportFileName] = useState('')
    const [plateUploadCount, setPlateUploadCount] = useState(() => {
        const saved = localStorage.getItem('labscanPlateUploadCount')
        return saved ? Number(saved) : 1
    })

    useEffect(() => {
        async function completeSolidLogin() {
            await handleIncomingRedirect({
                restorePreviousSession: true,
            })

            const session = getDefaultSession()

            if (session.info.isLoggedIn && session.info.webId) {
                setSolidWebId(session.info.webId)
            }
        }

        completeSolidLogin()
    }, [])

    const loginToSolid = async () => {
        await login({
            oidcIssuer: solidIssuer,
            redirectUrl: window.location.href,
            clientName: 'LabScan Flatbed Plate Scanner',
        })
    }

    const logoutOfSolid = async () => {
        await logout()
        setSolidWebId(null)
        setSolidUploadStatus('')
        setSolidUploadedFiles(null)
    }

    const safeFilename = (name: string) => {
        return (name || 'scan')
            .trim()
            .replace(/[^A-Za-z0-9_.-]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'scan'
    }

    const getDefaultExportFileName = () => {
        return `${safeFilename(projectName || 'scan')}_Plate_${plateUploadCount}`
    }

    const exportBaseFromInput = (name: string) => {
        return safeFilename((name || getDefaultExportFileName()).replace(/\.(csv|json)$/i, ''))
    }

    useEffect(() => {
        if (page === 'export' && !exportFileName.trim()) {
            setExportFileName(getDefaultExportFileName())
        }
    }, [page, projectName, plateUploadCount, exportFileName])

    const getLocalTimestampInfo = () => {
        const date = new Date()
        const pad = (value: number, length = 2) => String(value).padStart(length, '0')
        const offsetMinutes = -date.getTimezoneOffset()
        const offsetSign = offsetMinutes >= 0 ? '+' : '-'
        const absoluteOffset = Math.abs(offsetMinutes)
        const offset = `${offsetSign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`
        const createdAt = [
            date.getFullYear(),
            pad(date.getMonth() + 1),
            pad(date.getDate()),
        ].join('-') + `T${[
            pad(date.getHours()),
            pad(date.getMinutes()),
            pad(date.getSeconds()),
        ].join(':')}.${pad(date.getMilliseconds(), 3)}${offset}`

        return {
            createdAt,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time',
            timeZoneOffset: offset,
        }
    }

    const makeCsvContent = (results: any[], timestamp = getLocalTimestampInfo()) => {
        const headers = ['Plate', 'Well', 'Status', 'Barcode', 'Sample Name', 'Sample Type', 'Created At', 'Time Zone', 'UTC Offset']

        const rows = results.map((r: any) => [
            r.plateId || 'Plate_1',
            r.position || '',
            r.status || '',
            r.barcode || '',
            r.sampleName || '',
            r.sampleType || '',
            timestamp.createdAt,
            timestamp.timeZone,
            timestamp.timeZoneOffset,
        ])

        const escapeCsv = (value: any) => {
            const text = String(value ?? '')
            return `"${text.replace(/"/g, '""')}"`
        }

        return [headers, ...rows]
            .map(row => row.map(escapeCsv).join(','))
            .join('\n')
    }

    const makeJsonContent = (results: any[], timestamp = getLocalTimestampInfo()) => {
        const output = {
            project: projectName || 'scan',
            scanner: scannerName,
            scanDate: timestamp.createdAt,
            timeZone: timestamp.timeZone,
            timeZoneOffset: timestamp.timeZoneOffset,
            summary: {
                total: results.length,
                decoded: results.filter((r: any) => r.status === 'success').length,
                errors: results.filter((r: any) => r.status === 'error').length,
                empty: results.filter((r: any) => r.status === 'empty').length,
            },
            wells: results,
        }

        return JSON.stringify(output, null, 2)
    }

    const solidProviderSignupUrl = 'https://solidproject.org/get_a_pod'


    if (page === 'landing') {
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', alignItems: 'center', flexDirection: 'column', padding: '2rem', boxSizing: 'border-box' }}>
                <div style={{ flex: 1, textAlign: 'center', color: 'white', display: 'flex', justifyContent: 'center', alignItems: 'center', flexDirection: 'column', width: '100%', maxWidth: '820px' }}>
                    <h1 style={{ fontSize: "4rem", marginBottom: '2rem', color: '#000' }}>LabScan</h1>
                    <p style={{ color: '#000000', marginBottom: '3rem' }}>Flatbed Plate Scanner</p>

                    <div style={{ display: 'flex', gap: '1rem', justifyContent: 'center', }}>
                        <button
                            onClick={() => setPage('setup')}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: 'pointer', fontWeight: 'bold' }}
                        >

                            First Time Setup
                        </button>
                        <button
                            onClick={() => setPage('dashboard')}
                            style={{ background: 'transparent', color: 'white', border: '1px solid #444', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: 'pointer' }}
                        >

                            Open Existing Project
                        </button>



                    </div>

                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '0.9rem', margin: '1.5rem auto 0', textAlign: 'left', maxWidth: '520px', width: '100%' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}>
                            <div>
                                <h2 style={{ color: 'white', fontSize: '1rem', margin: '0 0 0.2rem' }}>Solid Pod</h2>
                                <p style={{ color: '#aaa', fontSize: '0.78rem', margin: 0 }}>
                                    Optional login for saving scan exports to a Pod.
                                </p>
                            </div>

                            <a
                                href={solidProviderSignupUrl}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: '#00e5b0', fontSize: '0.78rem', textDecoration: 'none', fontWeight: 'bold' }}
                            >
                                Create a Pod
                            </a>
                        </div>

                        <input
                            type="text"
                            value={solidIssuer}
                            onChange={e => setSolidIssuer(e.target.value)}
                            placeholder="https://solidcommunity.net"
                            aria-label="Solid Identity Provider"
                            style={{
                                width: '100%',
                                padding: '0.65rem',
                                background: '#ffffff',
                                border: '1px solid #333',
                                borderRadius: '8px',
                                color: 'black',
                                fontSize: '0.9rem',
                                marginBottom: '0.75rem',
                                boxSizing: 'border-box'
                            }}
                        />

                        {solidWebId ? (
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                                <p style={{ color: '#00e5b0', fontSize: '0.78rem', margin: 0 }}>
                                    Logged in as: {solidWebId}
                                </p>
                                <button
                                    onClick={logoutOfSolid}
                                    style={{
                                        background: 'transparent',
                                        color: '#aaa',
                                        border: '1px solid #333',
                                        padding: '0.45rem 0.75rem',
                                        borderRadius: '8px',
                                        cursor: 'pointer',
                                        fontSize: '0.78rem'
                                    }}
                                >
                                    Log out
                                </button>
                            </div>
                        ) : (
                            <button
                                onClick={loginToSolid}
                                style={{
                                    background: '#00e5b0',
                                    color: '#000',
                                    border: 'none',
                                    padding: '0.65rem 1rem',
                                    borderRadius: '8px',
                                    cursor: 'pointer',
                                    fontWeight: 'bold',
                                    fontSize: '0.85rem'
                                }}
                            >
                                Log in to Solid
                            </button>
                        )}
                    </div>
                </div>

                <a
                    href="https://biosample.ca/" target="_blank" rel="noreferrer"
                    style={{ background: '#00e5b0', color: 'black', padding: '1rem 2rem', borderRadius: '8px', textDecoration: 'none', fontWeight: 'bold', cursor: 'pointer', marginBottom: '2rem' }}>
                    Canadian BioSample Repository Information
                </a>
            </div>
        )
    }

    if (page === 'setup') {
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <div style={{ color: 'white', width: '100%', maxWidth: '480px', padding: '2rem' }}>

                    <button
                        onClick={() => setPage('landing')}
                        style={{ background: "#000", color: '#ffffff', border: 'none', cursor: 'pointer', fontSize: '1rem', position: 'fixed', bottom: '2rem', left: '2rem' }}
                    >
                        Back
                    </button>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.5rem', color: '#000' }}> Create New Project</h2>
                    <p style={{ color: '#000000', marginBottom: '2rem' }}>Give your project a name to get started</p>

                    <label style={{ color: '#000000', display: 'block', fontSize: '1rem', marginBottom: '0.5rem' }}>
                    </label>
                    <input
                        type="text"
                        placeholder="eg. BioBank"
                        value={projectName}
                        onChange={e => setProjectName(e.target.value)}
                        style={{ width: '100%', padding: '0.85rem', background: '#ffffff', border: '1px solid #333', borderRadius: '8px', color: 'black', fontSize: '1rem', marginBottom: '2rem', boxSizing: 'border-box' }}
                    />
                    <button
                        onClick={() => setPage('scanner')}
                        disabled={!projectName.trim()}
                        style={{ background: projectName.trim() ? '#00e5b0' : '#333', color: projectName.trim() ? '#000' : '#666', border: 'none', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: projectName.trim() ? 'pointer' : 'not-allowed', fontWeight: 'bold' }}
                    >
                        Next -- Connect Scanner
                    </button>

                </div>
            </div>
        )
    }

    if (page === 'scanner') {
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <div style={{ color: 'white', width: '100%', maxWidth: '480px', padding: '2rem' }}>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.5rem', color: 'black' }}>Connect Your Scanner</h2>
                    <p style={{ color: 'black', marginBottom: '2rem' }}>Make sure your scanner is plugged in</p>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '2rem' }}>
                        <button
                            onClick={async (e) => {
                                e.preventDefault()
                                const resp = await fetch('http://127.0.0.1:5000/api/scanners')
                                const data = await resp.json()
                                console.log('Scanners received:', data)
                                console.log('Scanner name being set:', data.scanners[0])
                                if (data.scanners && data.scanners.length > 0) {
                                    setScannerName(data.scanners[0])
                                }
                            }}
                            style={{ background: scannerName === 'Auto-Dectected Scanner' ? '#00e5b0' : '#161a21', color: scannerName === 'Auto-detected Scanner' ? '#000' : 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.95rem', fontWeight: 'bold' }}
                        >
                            Auto-Detect
                        </button>

                        <button
                            onClick={async () => {
                                const resp = await fetch('http://127.0.0.1:5000/api/scanners')
                                const data = await resp.json()
                                if (data.scanners && data.scanners.length > 0) {
                                    setAvailableScanners(data.scanners)
                                    setShowScannerList(true)
                                }
                            }}
                            style={{ background: '#161a21', color: 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.95rem', fontWeight: 'bold' }}
                        >
                            📋 Select Scanner
                        </button>
                    </div>
                    {showScannerList && (
                        <div style={{ marginBottom: '1.5rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.85rem', marginBottom: '0.5rem' }}>
                                Choose a scanner
                            </label>
                            <select
                                onChange={e => {
                                    setScannerName(e.target.value)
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
                            {scannerName} connected
                        </p>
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

    if (page === 'dashboard') {
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>

                <h1 style={{ color: 'black', fontSize: '2rem', marginBottom: '0.5rem' }}>{projectName || 'My Project'}</h1>
                <p style={{ color: '#2f3d7a', marginBottom: '3rem', fontSize: '1rem' }}>{scannerName || 'No scanner connected'}</p>

                <button
                    onClick={() => setPage('plate')}
                    style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '1.5rem 3rem', borderRadius: '8px', fontSize: '1.5rem', cursor: 'pointer', fontWeight: 'bold', marginBottom: '1rem' }}
                >
                    Start Scan
                </button>

                <button
                    onClick={() => setPage('landing')}
                    style={{ background: 'trasnparent', color: '#aaa', border: 'none', cursor: 'pointer', fontSize: '1rem', position: 'fixed', bottom: '2rem', left: '2rem' }}
                >
                    Back
                </button>
            </div>
        )
    }
    if (page === 'plate') {
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                <div style={{ color: 'black', width: '100%', maxWidth: '600px', padding: '2rem' }}>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>Select Plate Format </h2>
                    <p style={{ color: '#2f3d7a', marginBottom: '0.5rem' }}>Choose the well plate that matches your plate size</p>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '1rem' }}>

                        <button
                            onClick={() => setPlateFormat('96-Well Plate')}

                            style={{ background: plateFormat === '96-Well Plate' ? '#00e5b0' : '#161a21', color: plateFormat === '96-Well Plate' ? 'black' : 'white', border: '1px solid #333', padding: '1.0rem', borderRadius: '8px', cursor: 'pointer', textAlign: 'left' }}>

                            <div style={{ fontSize: '1rem', fontWeight: 'bold', marginBottom: '0.25rem' }}>96-Well Plate
                                <div style={{ fontSize: '1rem', opacity: '1.0' }}> 8 rows × 12 columns — Standard
                                </div>
                            </div>
                        </button>

                        <button
                            onClick={() => setPlateFormat('Custom')}

                            style={{ background: plateFormat === 'Custom' ? '#00e5b0' : '#161a21', color: plateFormat === 'Custom' ? '#000' : 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', textAlign: 'left' }}
                        >
                            <div style={{ fontSize: '1rem', fontWeight: 'bold', marginBottom: '0.25rem' }}>Custom Format</div>
                            <div style={{ fontSize: '0.8rem', opacity: 0.7 }}>Define your own layout</div>

                        </button>
                    </div>
                    {plateFormat === 'Custom' && (
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '1rem' }}>
                            <div>
                                <label style={{ display: 'block', color: '#0400ff', fontSize: '1rem', marginBottom: '0.4rem', fontWeight: 'bold' }}>Rows</label>
                                <input type="number" min="1" max="32" placeholder="e.g. 8"
                                    style={{ width: '100%', padding: '0.75rem', background: '#ffffff', border: '1px solid #333', borderRadius: '8px', color: 'black', fontSize: '1rem', boxSizing: 'border-box' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', color: '#0400ff', fontSize: '0.85rem', marginBottom: '0.4rem', fontWeight: 'bold' }}>Columns</label>
                                <input type="number" min="1" max="48" placeholder="e.g. 12"
                                    style={{ width: '100%', padding: '0.75rem', background: '#ffffff', border: '1px solid #333', borderRadius: '8px', color: 'black', fontSize: '1rem', boxSizing: 'border-box' }}
                                />
                            </div>
                        </div>
                    )}

                    <button
                        onClick={() => setPage('preview')}
                        disabled={!plateFormat}
                        style={{ background: plateFormat ? '#00e5b0' : '#333', color: plateFormat ? '#000' : '#666', border: 'none', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: plateFormat ? 'pointer' : 'not-allowed', fontWeight: 'bold' }}
                    >
                        Next — Preview Scan →
                    </button>

                    <button
                        onClick={() => setPage('dashboard')}
                        style={{ background: 'transparent', color: '#aaa', border: 'none', cursor: 'pointer', fontSize: '0.9rem', position: 'fixed', bottom: '2rem', left: '2rem' }}
                    >
                        Back
                    </button>
                </div>
            </div>

        )
    }

    if (page === 'preview') {
        const rowLabels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'].slice(0, plateRows)

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <div style={{ color: 'black', width: '100%', maxWidth: '600px', padding: '2rem' }}>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>Scan Preview</h2>
                    <p style={{ color: '#0400ff', marginBottom: '2rem' }}>This is how your <strong style={{ color: 'blue' }}>{plateFormat}</strong> will be scanned. Place it face-down with well A1 in the top-left corner.</p>

                    {/* Plate grid */}
                    <div style={{ background: '#e0f5f8', border: '1px solid #333', borderRadius: '8px', padding: '1.5rem', marginBottom: '2rem', overflowX: 'auto' }}>

                        {/* Column numbers */}
                        <div style={{ display: 'flex', marginLeft: '22px', marginBottom: '4px' }}>
                            {Array.from({ length: plateCols }, (_, i) => (
                                <div key={i} style={{ width: '30px', textAlign: 'center', fontSize: '0.65rem', color: '#555' }}>
                                    {i + 1}
                                </div>
                            ))}
                        </div>

                        {/* Rows */}
                        {rowLabels.map((rowLabel) => (
                            <div key={rowLabel} style={{ display: 'flex', alignItems: 'center', marginBottom: '4px' }}>
                                <div style={{ width: '24px', fontSize: '0.65rem', color: '#555' }}>{rowLabel}</div>
                                {Array.from({ length: plateCols }, (_, colIdx) => (
                                    <div key={colIdx} style={{ width: '24px', height: '24px', borderRadius: '50%', background: '#00e5b020', border: '1px solid #00e5b0', marginRight: '4px' }} />
                                ))}
                            </div>
                        ))}
                    </div>

                    {/* Placement instructions */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '0.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#aaa', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                            📋 <strong style={{ color: 'white' }}>Placement guide:</strong> Place plate face-down · Align A1 to top-left · Close scanner lid · Barcodes must face the glass
                        </p>
                    </div>

                    <button
                        onClick={() => setPage('scanning')}
                        style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1rem', cursor: 'pointer', fontWeight: 'bold' }}
                    >
                        Start Scanning →
                    </button>

                    <button
                        onClick={() => setPage('plate')}
                        style={{ background: 'transparent', color: '#aaa', border: 'none', cursor: 'pointer', fontSize: '0.9rem', position: 'fixed', bottom: '2rem', left: '2rem' }}
                    >
                        ← Back
                    </button>

                </div>
            </div>
        )
    }

    if (page === 'scanning') {
        return <ScanningPage
            plateRows={plateRows}
            plateCols={plateCols}
            plateFormat={plateFormat}
            scannerName={scannerName}
            onDone={(results: any) => { setScanResults(results); setPage('export') }}
            onBack={() => setPage('preview')}
        />
    }

    if (page === 'export') {
        const successResults = scanResults.filter((r: any) => r.status === 'success')
        const errorResults = scanResults.filter((r: any) => r.status === 'error')
        const exportBaseName = exportBaseFromInput(exportFileName)

        const downloadCSV = async () => {
            const blob = new Blob([makeCsvContent(scanResults)], { type: 'text/csv' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `${exportBaseName}.csv`
            a.click()
            URL.revokeObjectURL(url)
        }

        const downloadJSON = async () => {
            const blob = new Blob([makeJsonContent(scanResults)], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `${exportBaseName}.json`
            a.click()
            URL.revokeObjectURL(url)
        }

        const uploadToSolid = async () => {
            if (!solidWebId) {
                setSolidUploadStatus('Please log in to Solid first.')
                return
            }

            if (!solidContainerUrl.trim()) {
                setSolidUploadStatus('Please enter a Solid Pod container URL first.')
                return
            }

            if (solidContainerUrl.includes('/profile/card#me')) {
                setSolidUploadStatus(
                    'Do not use your WebID. Use a Pod folder URL like https://labscan-test.solidcommunity.net/public/labscan/'
                )
                return
            }

            try {
                setSolidUploadStatus('Uploading scan results to Solid Pod...')
                setSolidUploadedFiles(null)

                const session = getDefaultSession()

                if (!session.info.isLoggedIn) {
                    setSolidUploadStatus('Solid session expired. Please log in again.')
                    return
                }

                const containerUrl = solidContainerUrl.endsWith('/')
                    ? solidContainerUrl
                    : solidContainerUrl + '/'

                const baseName = exportBaseName

                const timestamp = getLocalTimestampInfo()

                const csvFile = new File(
                    [makeCsvContent(scanResults, timestamp)],
                    `${baseName}.csv`,
                    { type: 'text/csv' }
                )

                const jsonFile = new File(
                    [makeJsonContent(scanResults, timestamp)],
                    `${baseName}.json`,
                    { type: 'application/json' }
                )

                const metadata = {
                    project: projectName || 'scan',
                    scanner: scannerName,
                    fileBaseName: baseName,
                    createdAt: timestamp.createdAt,
                    timeZone: timestamp.timeZone,
                    timeZoneOffset: timestamp.timeZoneOffset,
                    operatorWebId: solidWebId,
                    system: 'LabScan Flatbed Plate Scanner',
                    storageLayer: 'Solid Pod',
                }

                const metadataFile = new File(
                    [JSON.stringify(metadata, null, 2)],
                    `${baseName}_metadata.json`,
                    { type: 'application/json' }
                )

                const savedCsv = await saveFileInContainer(
                    containerUrl,
                    csvFile,
                    {
                        slug: csvFile.name,
                        contentType: 'text/csv',
                        fetch: session.fetch,
                    }
                )

                const savedJson = await saveFileInContainer(
                    containerUrl,
                    jsonFile,
                    {
                        slug: jsonFile.name,
                        contentType: 'application/json',
                        fetch: session.fetch,
                    }
                )

                const savedMetadata = await saveFileInContainer(
                    containerUrl,
                    metadataFile,
                    {
                        slug: metadataFile.name,
                        contentType: 'application/json',
                        fetch: session.fetch,
                    }
                )

                setSolidUploadedFiles({
                    csv: savedCsv.internal_resourceInfo.sourceIri,
                    json: savedJson.internal_resourceInfo.sourceIri,
                    metadata: savedMetadata.internal_resourceInfo.sourceIri,
                })

                setSolidUploadStatus('Scan results uploaded to Solid Pod successfully.')
                setPlateUploadCount(prev => {
                    const next = prev + 1
                    localStorage.setItem('labscanPlateUploadCount', String(next))
                    return next
                })
            } catch (error: any) {
                setSolidUploadStatus(error.message || 'Could not upload to Solid Pod.')
            }
        }
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', padding: '3rem 2rem' }}>
                <div style={{ color: 'white', width: '100%', maxWidth: '800px', margin: '0 auto' }}>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.25rem', color: 'black' }}>Export Results</h2>
                    <p style={{ color: '#2f3d7a', marginBottom: '2rem' }}>{projectName} · {plateFormat} · {new Date().toLocaleDateString()}</p>

                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <label style={{ display: 'block', color: 'white', fontWeight: 'bold', marginBottom: '0.35rem' }}>
                            Export file name
                        </label>
                        <p style={{ color: '#aaa', fontSize: '0.85rem', margin: '0 0 0.75rem' }}>
                            This name is used for CSV, JSON, and Solid uploads. Do not include the file extension.
                        </p>
                        <input
                            type="text"
                            value={exportFileName}
                            onChange={e => setExportFileName(e.target.value)}
                            placeholder={getDefaultExportFileName()}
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

                    {/* Summary */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '1rem', marginBottom: '2rem' }}>
                        {[
                            { label: 'Total Wells', value: scanResults.length, color: 'white' },
                            { label: 'Decoded', value: successResults.length, color: '#00e5b0' },
                            { label: 'Errors', value: errorResults.length, color: '#ff4d6a' },
                        ].map(stat => (
                            <div key={stat.label} style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', textAlign: 'center' }}>
                                <div style={{ fontSize: '2rem', fontWeight: 'bold', color: stat.color }}>{stat.value}</div>
                                <div style={{ fontSize: '0.8rem', color: '#aaa' }}>{stat.label}</div>
                            </div>
                        ))}
                    </div>

                    {/* Download buttons */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '2rem' }}>
                        <button onClick={downloadCSV}
                            style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.5rem', cursor: 'pointer', textAlign: 'left', color: 'white', transition: 'border-color 0.2s' }}
                            onMouseEnter={e => (e.currentTarget.style.borderColor = '#00e5b0')}
                            onMouseLeave={e => (e.currentTarget.style.borderColor = '#333')}
                        >
                            <div style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>📊</div>
                            <div style={{ fontWeight: 'bold', marginBottom: '0.25rem' }}>Download CSV</div>
                            <div style={{ fontSize: '0.8rem', color: '#aaa' }}>Opens in Excel or Google Sheets</div>
                        </button>

                        <button onClick={downloadJSON}
                            style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.5rem', cursor: 'pointer', textAlign: 'left', color: 'white', transition: 'border-color 0.2s' }}
                            onMouseEnter={e => (e.currentTarget.style.borderColor = '#00e5b0')}
                            onMouseLeave={e => (e.currentTarget.style.borderColor = '#333')}
                        >
                            <div style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>🗂️</div>
                            <div style={{ fontWeight: 'bold', marginBottom: '0.25rem' }}>Download JSON</div>
                            <div style={{ fontSize: '0.8rem', color: '#aaa' }}>Structured data for lab systems</div>
                        </button>
                    </div>
                    {/* Solid Pod upload */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <h3 style={{ color: 'white', marginBottom: '0.5rem' }}>
                            Save to Solid Pod
                        </h3>

                        <p style={{ color: '#aaa', fontSize: '0.85rem', marginBottom: '1rem' }}>
                            Upload the CSV, JSON, and metadata files to a folder in the signed-in user's Pod.
                        </p>

                        {solidWebId ? (
                            <div style={{ marginBottom: '1rem' }}>
                                <p style={{ color: '#00e5b0', fontSize: '0.85rem' }}>
                                    Logged in as: {solidWebId}
                                </p>
                            </div>
                        ) : (
                            <p style={{ color: '#ff4d6a', fontSize: '0.85rem', marginBottom: '1rem' }}>
                                Go back to the front page to create a Solid Pod or log in before uploading.
                            </p>
                        )}

                        <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.4rem' }}>
                            Solid Container URL
                        </label>

                        <input
                            type="text"
                            placeholder="https://labscan-test.solidcommunity.net/public/labscan/"
                            value={solidContainerUrl}
                            onChange={e => setSolidContainerUrl(e.target.value)}
                            style={{
                                width: '100%',
                                padding: '0.85rem',
                                background: '#ffffff',
                                border: '1px solid #333',
                                borderRadius: '8px',
                                color: 'black',
                                fontSize: '1rem',
                                marginBottom: '1rem',
                                boxSizing: 'border-box'
                            }}
                        />

                        <button
                            onClick={uploadToSolid}
                            disabled={!solidWebId}
                            style={{
                                background: solidWebId ? '#00e5b0' : '#333',
                                color: solidWebId ? '#000' : '#666',
                                border: 'none',
                                padding: '0.85rem 1.5rem',
                                borderRadius: '8px',
                                cursor: solidWebId ? 'pointer' : 'not-allowed',
                                fontWeight: 'bold',
                                marginBottom: '1rem'
                            }}
                        >
                            Upload to Solid Pod
                        </button>

                        {solidUploadStatus && (
                            <p style={{ color: solidUploadStatus.includes('successfully') ? '#00e5b0' : '#ff4d6a', fontSize: '0.85rem' }}>
                                {solidUploadStatus}
                            </p>
                        )}

                        {solidUploadedFiles && (
                            <div style={{ marginTop: '1rem', fontSize: '0.8rem', color: '#aaa' }}>
                                <div>
                                    CSV: <a href={solidUploadedFiles.csv} target="_blank" rel="noreferrer" style={{ color: '#00e5b0' }}>{solidUploadedFiles.csv}</a>
                                </div>
                                <div>
                                    JSON: <a href={solidUploadedFiles.json} target="_blank" rel="noreferrer" style={{ color: '#00e5b0' }}>{solidUploadedFiles.json}</a>
                                </div>
                                <div>
                                    Metadata: <a href={solidUploadedFiles.metadata} target="_blank" rel="noreferrer" style={{ color: '#00e5b0' }}>{solidUploadedFiles.metadata}</a>
                                </div>
                            </div>
                        )}
                    </div>
                    {/* Data table */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', overflow: 'hidden', marginBottom: '2rem' }}>
                        <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid #333', fontSize: '0.8rem', color: '#aaa' }}>
                            DATA PREVIEW — {successResults.length} decoded wells
                        </div>
                        <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: '400px' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                                <thead>
                                    <tr>
                                        {['Plate', 'Well', 'Status', 'Barcode', 'Sample Name', 'Sample Type'].map(col => (
                                            <th key={col} style={{ textAlign: 'left', padding: '0.75rem 1rem', color: '#555', fontWeight: 'normal', fontSize: '0.75rem', borderBottom: '1px solid #222' }}>
                                                {col}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {scanResults.map((well: any, i: number) => (
                                        <tr key={`${well.plateId || 'Plate_1'}-${well.position}`} style={{ background: i % 2 === 0 ? 'transparent' : '#0d1117' }}>
                                            <td style={{ padding: '0.6rem 1rem', color: 'white', fontWeight: 'bold' }}>{well.plateId || 'Plate_1'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: 'white', fontWeight: 'bold' }}>{well.position}</td>
                                            <td style={{ padding: '0.6rem 1rem' }}>
                                                <span style={{
                                                    fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: '4px',
                                                    background: well.status === 'success' ? '#00e5b020' : well.status === 'error' ? '#ff4d6a20' : '#333',
                                                    color: well.status === 'success' ? '#00e5b0' : well.status === 'error' ? '#ff4d6a' : '#aaa'
                                                }}>
                                                    {well.status}
                                                </span>
                                            </td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.barcode || '—'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.sampleName || '—'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.sampleType || '—'}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <button onClick={() => setPage('scanning')}
                            style={{ background: 'transparent', color: '#aaa', border: '1px solid #333', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer' }}>
                            ← New Scan
                        </button>
                        <button onClick={() => setPage('dashboard')}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '0.75rem 2rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}>
                            Back to Dashboard
                        </button>
                    </div>

                </div>
            </div>
        )
    }
    return <div style={{ color: 'white', padding: '2rem' }}>Page: {page} — coming soon</div>
}
