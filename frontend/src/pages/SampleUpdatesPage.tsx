import { useEffect, useState } from 'react'
import { getDefaultSession } from '@inrupt/solid-client-authn-browser'
import { discoverSolidProfile } from '../lib/solidLabscan'
import {
    appendUsageSummary,
    defaultSamplesContainer,
    listOwnSamples,
    type SampleRecord,
} from '../lib/sampleRecords'
import { ensureOwnInbox, listInboxNotifications } from '../lib/sampleInbox'
import { getErrorMessage, openAuthenticatedResource } from '../lib/solidUi'
import type { SetPage } from '../types'

type SampleUpdatesPageProps = {
    setPage: SetPage
    solidWebId: string | null
    loginToSolid: () => Promise<void>
}

export function SampleUpdatesPage({ setPage, solidWebId, loginToSolid }: SampleUpdatesPageProps) {
    const [busy, setBusy] = useState(false)
    const [status, setStatus] = useState('')
    const [samples, setSamples] = useState<SampleRecord[]>([])
    const [newUpdates, setNewUpdates] = useState(0)

    const refresh = async () => {
        if (!solidWebId) return

        setBusy(true)
        setStatus('Checking for updates...')
        try {
            const session = getDefaultSession()
            if (!session.info.isLoggedIn) {
                setStatus('Solid session expired. Please log in again.')
                return
            }
            const solidFetch = session.fetch as typeof fetch

            const profile = await discoverSolidProfile(solidWebId, solidFetch)
            const samplesContainer = defaultSamplesContainer(profile.storages[0])

            // 1. Pull "usage logged" notifications out of our own inbox and fold them into the
            //    relevant sample's usageSummary. Notifications with no `context` are "sample
            //    shared" announcements this account itself sent — not for us to aggregate.
            const inboxUrl = await ensureOwnInbox(solidWebId, solidFetch)
            const notifications = await listInboxNotifications(inboxUrl, solidFetch)
            const usageNotifications = notifications.filter((n) => n.context)

            let appended = 0
            for (const notification of usageNotifications) {
                try {
                    const result = await appendUsageSummary(
                        notification.objectIri,
                        {
                            purpose: notification.summary || '(no purpose given)',
                            notes: notification.content,
                            researcherWebId: notification.actorWebId,
                            usageLogIri: notification.context,
                        },
                        solidFetch,
                    )
                    if (result.appended) appended += 1
                } catch {
                    // Not one of our own samples (WAC write denied), or otherwise unreadable —
                    // skip. A forged notification can never actually mutate a sample it doesn't
                    // own, since the ACL only grants this account write access to its own.
                }
            }
            setNewUpdates(appended)

            // 2. Re-list every sample we've minted, now with fresh usage summaries.
            const own = await listOwnSamples(samplesContainer, solidFetch)
            setSamples(own)
            setStatus(own.length === 0 ? 'You have not shared any samples yet.' : '')
        } catch (error) {
            setStatus(getErrorMessage(error, 'Could not check for updates.'))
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
                <h2 style={{ fontSize: '2rem', marginBottom: '0.25rem', color: 'black' }}>Sample Updates</h2>
                <p style={{ color: '#2f3d7a', marginBottom: '2rem' }}>
                    Every sample you've shared, and how researchers have used it so far.
                </p>

                {!solidWebId ? (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#ff4d6a', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                            Log in to Solid to see your samples.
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
                            {busy ? 'Checking…' : 'Check for updates'}
                        </button>

                        {status && (
                            <p style={{ color: '#2f3d7a', fontSize: '0.85rem', marginBottom: '1.25rem' }}>{status}</p>
                        )}

                        {newUpdates > 0 && (
                            <p style={{ color: '#00e5b0', fontSize: '0.8rem', marginBottom: '1.25rem' }}>
                                {newUpdates} new usage update{newUpdates === 1 ? '' : 's'} received.
                            </p>
                        )}

                        {samples.map((sample) => (
                            <div key={sample.iri} style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '1rem' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.5rem' }}>
                                    <div style={{ fontWeight: 'bold' }}>{sample.plateId || 'Plate'}</div>
                                    <div style={{ color: '#aaa', fontSize: '0.78rem' }}>{sample.createdAt.toLocaleString()}</div>
                                </div>
                                <div style={{ color: '#aaa', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                                    {sample.description || `${sample.wells.length} well${sample.wells.length === 1 ? '' : 's'}`}
                                </div>

                                <div style={{ color: '#aaa', fontSize: '0.75rem', marginBottom: '0.4rem' }}>USAGE HISTORY</div>
                                {sample.usageSummary.length === 0 ? (
                                    <p style={{ color: '#666', fontSize: '0.8rem', marginBottom: '0.75rem' }}>No usage reported yet.</p>
                                ) : (
                                    <div style={{ marginBottom: '0.75rem' }}>
                                        {sample.usageSummary.map((entry, i) => (
                                            <div key={i} style={{ fontSize: '0.8rem', color: '#ddd', marginBottom: '0.4rem', paddingLeft: '0.5rem', borderLeft: '2px solid #333' }}>
                                                <div>{entry.purpose}</div>
                                                {entry.notes && (
                                                    <div style={{ color: '#ccc', fontSize: '0.76rem', marginTop: '0.15rem', whiteSpace: 'pre-wrap' }}>{entry.notes}</div>
                                                )}
                                                <div style={{ color: '#aaa', fontSize: '0.72rem', overflowWrap: 'anywhere', marginTop: '0.15rem' }}>
                                                    {entry.researcherWebId} — {entry.createdAt.toLocaleString()}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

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
                                            style={{ background: 'transparent', color: '#00e5b0', border: 'none', padding: 0, cursor: 'pointer', fontSize: '0.78rem', textDecoration: 'underline' }}
                                        >
                                            Download CSV
                                        </button>
                                    )}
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
