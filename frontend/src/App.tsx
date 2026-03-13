import { useEffect, useState, type SetStateAction } from 'react'
import './App.css'
import axios from 'axios'

// Seperate Component
function ApiText() {
    const [text, setText] = useState("")

    useEffect(() => {
        const fetchText = async () => {
            const resp = await axios.get("http://127.0.0.1:5000")
            setText(resp.data)
        }

        fetchText()
    }, [])


    return (
        <div>{text}</div>
    )
}
// Main App Compotnent

function ScanningPage({ plateRows, plateCols, plateFormat, onDone, onBack }: any) {
    const [phase, setPhase] = useState('ready')
    const [results, setResults] = useState<any[]>([])
    const [progress, setProgress] = useState(0)
    const [selectedWell, setSelectedWell] = useState<any>(null)
    const rowLabels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'].slice(0, plateRows)
    const totalWells = plateRows * plateCols

    const startScan = () => {
        setPhase('scanning')
        setProgress(0)
        setResults([])
        setSelectedWell(null)

        const initial = rowLabels.flatMap((row, rowIdx) =>
            Array.from({ length: plateCols }, (_, colIdx) => ({
                position: `${row}${colIdx + 1}`,
                row: rowIdx, col: colIdx,
                status: 'pending', barcode: null
            }))
        )
        setResults(initial)

        let wellIdx = 0
        const tick = setInterval(() => {
            if (wellIdx >= totalWells) {
                clearInterval(tick)
                setPhase('done')
                return
            }

            setResults(prev => {
                const updated = [...prev]
                const rand = Math.random()
                updated[wellIdx] = {
                    ...updated[wellIdx],
                    status: rand < 0.05 ? 'empty' : rand < 0.15 ? 'error' : 'success',
                    barcode: rand < 0.15 ? null : `SMP-${String(wellIdx + 1).padStart(4, '0')}`,
                    sampleName: rand < 0.15 ? null : `Sample ${wellIdx + 1}`,
                    sampleType: ['Cell Line', 'Blood Serum', 'Tissue Extract', 'Compound'][wellIdx % 4],
                }
                return updated
            })

            wellIdx++
            setProgress(Math.round((wellIdx / totalWells) * 100))
        }, 60)
    }

}
export default function App() {
    const [page, setPage] = useState('landing')
    const [projectName, setProjectName] = useState('')
    const [scannerName, setScannerName] = useState('')
    const [plateFormat, setPlateFormat] = useState('')
    const [plateRows, setPlateRows] = useState(8)
    const [plateCols, setPlateCols] = useState(12)
    const [scanResults, setScanResults] = useState<any[]>([])


    if (page === 'landing') {
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vh', display: 'flex', alignItems: 'center', flexDirection: 'column' }}>
                <div style={{ flex: 1, textAlign: 'center', color: 'white', justifyContent: 'center', alignItems: 'center' }}>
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
                            onClick={async () => {
                                const resp = await fetch('http://127.0.0.1:5000/api/scanners')
                                const data = await resp.json()
                                if (data.scanners && data.scanners.length > 0) {
                                    setScannerName(data.scanners[0])
                                }
                            }}
                            style={{ background: scannerName === 'Auto-Dectected Scanner' ? '#00e5b0' : '#161a21', color: scannerName === 'Auto-detected Scanner' ? '#000' : 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.95rem', fontWeight: 'bold' }}
                        >
                            Auto-Detect
                        </button>

                        <button
                            onClick={() => setScannerName('Auto-Detected Scanner')}
                            style={{ background: scannerName === 'Manually Selected Scanner' ? '#00e5b0' : '#161a21', color: scannerName === 'Manually Selected Scanner' ? '#000' : 'white', border: '1px solid #333', padding: '1.5rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.95rem', fontWeight: 'bold' }}
                        >
                            Select Scanner
                        </button>
                    </div>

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


    return <div style={{ color: 'white', padding: '2rem' }}>Page: {page} — coming soon</div>
}

