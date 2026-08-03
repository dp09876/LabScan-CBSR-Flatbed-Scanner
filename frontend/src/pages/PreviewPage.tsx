import type { SetPage } from '../types'

type PreviewPageProps = {
    setPage: SetPage
    plateRows: number
    plateCols: number
    plateFormat: string
}

export function PreviewPage({ setPage, plateRows, plateCols, plateFormat }: PreviewPageProps) {

        const rowLabels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'].slice(0, plateRows)

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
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
