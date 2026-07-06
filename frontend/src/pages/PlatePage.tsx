import type { SetPage } from '../types'

type PlatePageProps = {
    setPage: SetPage
    plateFormat: string
    setPlateFormat: (value: string) => void
}

export function PlatePage({ setPage, plateFormat, setPlateFormat }: PlatePageProps) {

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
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
