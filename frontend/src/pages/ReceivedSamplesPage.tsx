import { useEffect, useState } from 'react'
import { getDefaultSession } from '@inrupt/solid-client-authn-browser'
import { readSampleRecord, type SampleRecord } from '../lib/sampleRecords'
import { ensureOwnInbox, listInboxNotifications, type ParsedAnnounce } from '../lib/sampleInbox'
import { getErrorMessage, openAuthenticatedResource } from '../lib/solidUi'
import type { SetPage } from '../types'

type ReceivedSamplesPageProps = {
    setPage: SetPage
    solidWebId: string | null
    loginToSolid: () => Promise<void>
    onLogUsage: (sample: SampleRecord) => void
}

type ReceivedSample = { notification: ParsedAnnounce; sample: SampleRecord }

export function ReceivedSamplesPage({ setPage, solidWebId, loginToSolid, onLogUsage }: ReceivedSamplesPageProps) {
    const [busy, setBusy] = useState(false)
    const [status, setStatus] = useState('')
    const [samples, setSamples] = useState<ReceivedSample[]>([])
    const [unreadable, setUnreadable] = useState(0)

    const refresh = async () => {
        if (!solidWebId) return

        setBusy(true)
        setStatus('Checking your inbox...')
        try {
            const session = getDefaultSession()
            if (!session.info.isLoggedIn) {
                setStatus('Solid session expired. Please log in again.')
                return
            }
            const solidFetch = session.fetch as typeof fetch

            const inboxUrl = await ensureOwnInbox(solidWebId, solidFetch)
            const notifications = await listInboxNotifications(inboxUrl, solidFetch)
            // "Sample shared" notifications never carry a `context` — that field is only set on
            // the researcher-→biobank "usage logged" notifications, which never land here.
            const shared = notifications.filter((n) => !n.context)

            const resolved: ReceivedSample[] = []
            let failed = 0
            for (const notification of shared) {
                try {
                    const sample = await readSampleRecord(notification.objectIri, solidFetch)
                    resolved.push({ notification, sample })
                } catch {
                    failed += 1
                }
            }

            resolved.sort((a, b) => b.sample.createdAt.getTime() - a.sample.createdAt.getTime())
            setSamples(resolved)
            setUnreadable(failed)
            setStatus(resolved.length === 0 ? 'No samples have been shared with you yet.' : '')
        } catch (error) {
            setStatus(getErrorMessage(error, 'Could not check your inbox.'))
        } finally {
            setBusy(false)
        }
    }

    useEffect(() => {
        if (solidWebId) refresh()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [solidWebId])

    const openResource = async (url: string, downloadAs?: string) => {
        try {
            const session = getDefaultSession()
            await openAuthenticatedResource(url, session.fetch as typeof fetch, downloadAs)
        } catch (error) {
            setStatus(getErrorMessage(error, 'Could not open this resource.'))
        }
    }

    return (
        <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', padding: '3rem 2rem' }}>
            <div style={{ color: 'white', width: '100%', maxWidth: '760px', margin: '0 auto' }}>
                <h2 style={{ fontSize: '2rem', marginBottom: '0.25rem', color: 'black' }}>Received Samples</h2>
                <p style={{ color: '#2f3d7a', marginBottom: '2rem' }}>
                    Samples a biobank has shared with you, discovered via your Solid inbox.
                </p>

                {!solidWebId ? (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#ff4d6a', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                            Log in to Solid to see samples shared with you.
                        </p>
                        <button
                            onClick={loginToSolid}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '0.75rem 1rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
                        >
                            Log in to Solid
                        </button>
                    </div>
                ) : (
                    <>
                        <button
                            onClick={refresh}
                            disabled={busy}
                            style={{
                                background: busy ? '#333' : '#00e5b0',
                                color: busy ? '#666' : '#000',
                                border: 'none', padding: '0.65rem 1.25rem', borderRadius: '8px',
                                cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 'bold', marginBottom: '1.25rem',
                            }}
                        >
                            {busy ? 'Checking…' : 'Check for new samples'}
                        </button>

                        {status && (
                            <p style={{ color: '#2f3d7a', fontSize: '0.85rem', marginBottom: '1.25rem' }}>{status}</p>
                        )}

                        {unreadable > 0 && (
                            <p style={{ color: '#ff4d6a', fontSize: '0.8rem', marginBottom: '1.25rem' }}>
                                {unreadable} notification{unreadable === 1 ? '' : 's'} could not be read — access may not have been granted yet, or the record was removed.
                            </p>
                        )}

                        {samples.map(({ notification, sample }) => (
                            <div key={notification.notificationUrl} style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '1rem' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.5rem' }}>
                                    <div style={{ fontWeight: 'bold' }}>{sample.plateId || 'Plate'}</div>
                                    <div style={{ color: '#aaa', fontSize: '0.78rem' }}>{sample.createdAt.toLocaleString()}</div>
                                </div>
                                <div style={{ color: '#aaa', fontSize: '0.85rem', marginBottom: '0.5rem' }}>
                                    {sample.description || `${sample.wells.length} well${sample.wells.length === 1 ? '' : 's'}`}
                                </div>
                                <div style={{ color: '#aaa', fontSize: '0.78rem', marginBottom: '0.5rem' }}>
                                    Shared by: <span style={{ overflowWrap: 'anywhere' }}>{notification.actorWebId}</span>
                                </div>
                                <div style={{ maxHeight: '160px', overflowY: 'auto', border: '1px solid #222', borderRadius: '6px', marginBottom: '0.75rem' }}>
                                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                                        <thead>
                                            <tr>
                                                {['Well', 'Status', 'Barcode', 'Sample Type'].map((col) => (
                                                    <th key={col} style={{ textAlign: 'left', padding: '0.4rem 0.65rem', color: '#555', fontWeight: 'normal', borderBottom: '1px solid #222' }}>
                                                        {col}
                                                    </th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {sample.wells.map((well) => (
                                                <tr key={well.position}>
                                                    <td style={{ padding: '0.35rem 0.65rem', color: 'white' }}>{well.position}</td>
                                                    <td style={{ padding: '0.35rem 0.65rem', color: well.status === 'success' ? '#00e5b0' : well.status === 'error' ? '#ff4d6a' : '#aaa' }}>{well.status}</td>
                                                    <td style={{ padding: '0.35rem 0.65rem', color: '#aaa' }}>{well.barcode || '—'}</td>
                                                    <td style={{ padding: '0.35rem 0.65rem', color: '#aaa' }}>{well.sampleType || '—'}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                                <div style={{ fontSize: '0.78rem' }}>
                                    <button
                                        onClick={() => openResource(sample.iri)}
                                        style={{ background: 'transparent', color: '#00e5b0', border: 'none', padding: 0, marginRight: '1rem', cursor: 'pointer', fontSize: '0.78rem', textDecoration: 'underline' }}
                                    >
                                        View record
                                    </button>
                                    {sample.csvUrl && (
                                        <button
                                            onClick={() => openResource(sample.csvUrl!, `${sample.identifier}.csv`)}
                                            style={{ background: 'transparent', color: '#00e5b0', border: 'none', padding: 0, marginRight: '1rem', cursor: 'pointer', fontSize: '0.78rem', textDecoration: 'underline' }}
                                        >
                                            Download CSV
                                        </button>
                                    )}
                                    <button
                                        onClick={() => onLogUsage(sample)}
                                        style={{ background: 'transparent', color: '#7fb8ff', border: 'none', padding: 0, cursor: 'pointer', fontSize: '0.78rem', textDecoration: 'underline' }}
                                    >
                                        Log usage
                                    </button>
                                </div>
                            </div>
                        ))}
                    </>
                )}

                <button
                    onClick={() => setPage('dashboard')}
                    style={{ background: 'transparent', color: '#aaa', border: '1px solid #333', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer' }}
                >
                    ← Back to Dashboard
                </button>
            </div>
        </div>
    )
}
