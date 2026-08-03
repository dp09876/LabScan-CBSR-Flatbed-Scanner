import { useState } from 'react'
import { getDefaultSession } from '@inrupt/solid-client-authn-browser'
import { discoverSolidProfile, registerInPublicTypeIndex } from '../lib/solidLabscan'
import {
    createUsageLogRecord,
    defaultUsageLogsContainer,
    LABSCAN_USAGE_LOG,
    type SampleRecord,
    type UsageLogRecord,
} from '../lib/sampleRecords'
import { buildUsageLoggedAnnounce, discoverInbox, announceToInbox } from '../lib/sampleInbox'
import { getErrorMessage, openAuthenticatedResource } from '../lib/solidUi'
import type { SetPage } from '../types'

type UsageLogPageProps = {
    setPage: SetPage
    solidWebId: string | null
    loginToSolid: () => Promise<void>
    sample: SampleRecord | null
}

export function UsageLogPage({ setPage, solidWebId, loginToSolid, sample }: UsageLogPageProps) {
    const [purpose, setPurpose] = useState('')
    const [description, setDescription] = useState('')
    const [busy, setBusy] = useState(false)
    const [status, setStatus] = useState('')
    const [notifyStatus, setNotifyStatus] = useState('')
    const [loggedRecord, setLoggedRecord] = useState<UsageLogRecord | null>(null)

    const logUsage = async () => {
        if (!solidWebId) {
            setStatus('Please log in to Solid first.')
            return
        }
        if (!sample) {
            setStatus('No sample selected.')
            return
        }
        if (!purpose.trim()) {
            setStatus('Describe what this sample was used for.')
            return
        }

        setBusy(true)
        setStatus('Logging usage...')
        setNotifyStatus('')
        setLoggedRecord(null)

        try {
            const session = getDefaultSession()
            if (!session.info.isLoggedIn) {
                setStatus('Solid session expired. Please log in again.')
                return
            }
            const solidFetch = session.fetch as typeof fetch

            const profile = await discoverSolidProfile(solidWebId, solidFetch)
            const containerUrl = defaultUsageLogsContainer(profile.storages[0])

            const log = await createUsageLogRecord(
                {
                    containerUrl,
                    usedSampleIri: sample.iri,
                    associatedWithWebId: solidWebId,
                    purpose: purpose.trim(),
                    description: description.trim() || undefined,
                },
                solidFetch,
            )
            setLoggedRecord(log)

            await registerInPublicTypeIndex(solidWebId, LABSCAN_USAGE_LOG, containerUrl, solidFetch)

            setStatus('Usage logged successfully.')

            try {
                const biobankInbox = await discoverInbox(sample.attributedToWebId, solidFetch)
                if (!biobankInbox) {
                    setNotifyStatus('Could not notify the biobank — their Pod has no inbox set up (they have not opened LabScan yet).')
                } else {
                    const announce = buildUsageLoggedAnnounce(solidWebId, sample.iri, log.iri, purpose.trim(), description.trim() || undefined)
                    await announceToInbox(biobankInbox, announce, solidFetch)
                    setNotifyStatus('Biobank notified.')
                }
            } catch (error) {
                setNotifyStatus(getErrorMessage(error, 'Could not notify the biobank.'))
            }
        } catch (error) {
            setStatus(getErrorMessage(error, 'Could not log usage of this sample.'))
        } finally {
            setBusy(false)
        }
    }

    const openResource = async (url: string) => {
        try {
            const session = getDefaultSession()
            await openAuthenticatedResource(url, session.fetch as typeof fetch)
        } catch (error) {
            setStatus(getErrorMessage(error, 'Could not open this resource.'))
        }
    }

    return (
        <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', padding: '3rem 2rem' }}>
            <div style={{ color: 'white', width: '100%', maxWidth: '640px', margin: '0 auto' }}>
                <h2 style={{ fontSize: '2rem', marginBottom: '0.25rem', color: 'black' }}>Log Sample Usage</h2>
                <p style={{ color: '#2f3d7a', marginBottom: '2rem' }}>
                    Records what you did with this sample in your own Pod, and notifies the biobank.
                </p>

                {!solidWebId ? (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#ff4d6a', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                            Log in to Solid before logging usage.
                        </p>
                        <button
                            onClick={loginToSolid}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '0.75rem 1rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
                        >
                            Log in to Solid
                        </button>
                    </div>
                ) : !sample ? (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#ff4d6a', fontSize: '0.85rem' }}>
                            No sample selected. Go back to Received Samples and choose one to log usage for.
                        </p>
                    </div>
                ) : (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <div style={{ marginBottom: '1.25rem' }}>
                            <div style={{ color: '#aaa', fontSize: '0.8rem', marginBottom: '0.25rem' }}>Sample</div>
                            <div style={{ color: 'white', fontWeight: 'bold' }}>
                                {sample.plateId || 'Plate'} — {sample.wells.length} well{sample.wells.length === 1 ? '' : 's'}
                            </div>
                            {sample.description && <div style={{ color: '#aaa', fontSize: '0.8rem', marginTop: '0.15rem' }}>{sample.description}</div>}
                        </div>

                        <div style={{ marginBottom: '1rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.35rem' }}>
                                What was this sample used for?
                            </label>
                            <input
                                type="text"
                                value={purpose}
                                onChange={(e) => setPurpose(e.target.value)}
                                placeholder="Genomic sequencing pilot"
                                style={{
                                    width: '100%', padding: '0.65rem', background: '#fff', border: '1px solid #333',
                                    borderRadius: '8px', color: 'black', fontSize: '0.9rem', boxSizing: 'border-box',
                                }}
                            />
                        </div>

                        <div style={{ marginBottom: '1.25rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.35rem' }}>
                                Notes (optional)
                            </label>
                            <textarea
                                value={description}
                                onChange={(e) => setDescription(e.target.value)}
                                rows={4}
                                placeholder="Extracted DNA, ran on NovaSeq lane 3"
                                style={{
                                    width: '100%', padding: '0.65rem', background: '#fff', border: '1px solid #333',
                                    borderRadius: '8px', color: 'black', fontSize: '0.9rem', boxSizing: 'border-box',
                                    fontFamily: 'inherit', resize: 'vertical',
                                }}
                            />
                        </div>

                        <button
                            onClick={logUsage}
                            disabled={busy}
                            style={{
                                background: busy ? '#333' : '#00e5b0',
                                color: busy ? '#666' : '#000',
                                border: 'none', padding: '0.85rem 1.5rem', borderRadius: '8px',
                                cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 'bold', marginBottom: '1rem',
                            }}
                        >
                            {busy ? 'Logging…' : 'Log usage'}
                        </button>

                        {status && (
                            <p style={{ color: status.includes('successfully') ? '#00e5b0' : '#ff4d6a', fontSize: '0.85rem' }}>
                                {status}
                            </p>
                        )}

                        {notifyStatus && (
                            <p style={{ color: notifyStatus.includes('notified') ? '#00e5b0' : '#ff4d6a', fontSize: '0.8rem' }}>
                                {notifyStatus}
                            </p>
                        )}

                        {loggedRecord && (
                            <div style={{ marginTop: '1rem', fontSize: '0.8rem', color: '#aaa' }}>
                                <div>Usage log ID: <span style={{ color: 'white' }}>{loggedRecord.identifier}</span></div>
                                <div style={{ overflowWrap: 'anywhere' }}>
                                    {loggedRecord.iri}{' '}
                                    <button
                                        onClick={() => openResource(loggedRecord.iri)}
                                        style={{ background: 'transparent', color: '#00e5b0', border: 'none', padding: 0, cursor: 'pointer', fontSize: '0.8rem', textDecoration: 'underline' }}
                                    >
                                        (view)
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                <button
                    onClick={() => setPage('received-samples')}
                    style={{ background: 'transparent', color: '#aaa', border: '1px solid #333', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer' }}
                >
                    ← Back to Received Samples
                </button>
            </div>
        </div>
    )
}
