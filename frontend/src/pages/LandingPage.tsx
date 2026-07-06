import { SOLID_PROVIDER_OPTIONS, getSolidStatusColor, normalizeIssuerUrl } from '../lib/solidUi'
import type { SetPage } from '../types'

type LandingPageProps = {
    setPage: SetPage
    solidIssuer: string
    setSolidIssuer: (value: string) => void
    saveSolidIssuer: (issuer: string) => void
    solidConnectionStatus: string
    setSolidConnectionStatus: (value: string) => void
    solidWebId: string | null
    solidDisplayName: string
    loginToSolid: () => Promise<void>
    logoutOfSolid: () => Promise<void>
}

const solidProviderSignupUrl = 'https://solidproject.org/get_a_pod'

export function LandingPage({ setPage, solidIssuer, setSolidIssuer, saveSolidIssuer, solidConnectionStatus, setSolidConnectionStatus, solidWebId, solidDisplayName, loginToSolid, logoutOfSolid }: LandingPageProps) {

        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', display: 'flex', alignItems: 'center', flexDirection: 'column', padding: '2rem', boxSizing: 'border-box' }}>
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

                        <label style={{ display: 'block', color: '#aaa', fontSize: '0.75rem', marginBottom: '0.35rem' }}>
                            Solid server
                        </label>

                        <select
                            value={SOLID_PROVIDER_OPTIONS.some(provider => provider.issuer === solidIssuer) ? solidIssuer : 'custom'}
                            onChange={e => {
                                if (e.target.value !== 'custom') saveSolidIssuer(e.target.value)
                            }}
                            aria-label="Choose a Solid server"
                            style={{
                                width: '100%',
                                padding: '0.65rem',
                                background: '#ffffff',
                                border: '1px solid #333',
                                borderRadius: '8px',
                                color: 'black',
                                fontSize: '0.9rem',
                                marginBottom: '0.5rem',
                                boxSizing: 'border-box'
                            }}
                        >
                            {SOLID_PROVIDER_OPTIONS.map(provider => (
                                <option key={provider.issuer} value={provider.issuer}>{provider.name}</option>
                            ))}
                        </select>

                        <input
                            type="text"
                            value={solidIssuer}
                            onChange={e => setSolidIssuer(e.target.value)}
                            onBlur={() => {
                                try {
                                    saveSolidIssuer(normalizeIssuerUrl(solidIssuer))
                                    setSolidConnectionStatus('')
                                } catch {
                                    setSolidConnectionStatus('Enter a valid Solid server URL.')
                                }
                            }}
                            placeholder="https://solidcommunity.net"
                            aria-label="Solid server URL"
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

                        {solidConnectionStatus && (
                            <p style={{ color: getSolidStatusColor(solidConnectionStatus), fontSize: '0.75rem', margin: '0 0 0.75rem' }}>
                                {solidConnectionStatus}
                            </p>
                        )}

                        {solidWebId ? (
                            <div>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                                    <p style={{ color: '#00e5b0', fontSize: '0.78rem', margin: 0 }}>
                                        Logged in as: {solidDisplayName || solidWebId}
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
