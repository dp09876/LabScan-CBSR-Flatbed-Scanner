import type { SetPage } from '../types'

type SetupPageProps = {
    setPage: SetPage
    projectName: string
    setProjectName: (value: string) => void
}

export function SetupPage({ setPage, projectName, setProjectName }: SetupPageProps) {

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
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
