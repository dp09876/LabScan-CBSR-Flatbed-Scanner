import type { SetPage } from '../types'

type DashboardPageProps = {
    setPage: SetPage
    projectName: string
    scannerName: string
}

export function DashboardPage({ setPage, projectName, scannerName }: DashboardPageProps) {

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>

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
