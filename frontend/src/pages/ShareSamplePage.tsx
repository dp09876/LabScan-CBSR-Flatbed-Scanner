import { useState } from 'react'
import { getDefaultSession } from '@inrupt/solid-client-authn-browser'
import {
    discoverSolidProfile,
    registerInPublicTypeIndex,
    type ScanResult,
} from '../lib/solidLabscan'
import {
    createSampleRecord,
    defaultSamplesContainer,
    findExistingPlate,
    LABSCAN_SAMPLE,
    wellFromScanResult,
    type ExistingPlate,
    type SampleRecord,
} from '../lib/sampleRecords'
import { getSolidUploadTarget, isHttpUrl, makeCsvContent } from '../lib/exportFiles'
import { grantReadAccess } from '../lib/sampleAccess'
import { buildSampleSharedAnnounce, discoverInbox, announceToInbox } from '../lib/sampleInbox'
import { getErrorMessage, openAuthenticatedResource } from '../lib/solidUi'
import type { SetPage } from '../types'

type ShareSamplePageProps = {
    setPage: SetPage
    solidWebId: string | null
    loginToSolid: () => Promise<void>
    initialWells: ScanResult[] | null
    plateFormat: string
    /** The free-text URL from "Upload to Solid Pod" (Export page), if any was ever set — that
     * feature lets an operator write raw scans to an arbitrary path, so the duplicate check here
     * needs to know about it too, not just the app's canonical labscan/ folder. */
    solidFilePath?: string
}

type GrantResult = { label: string; webId: string; outcome: string; ok: boolean }
type NotifyResult = { label: string; webId: string; outcome: string; ok: boolean }

function describeExistingPlate(existing: ExistingPlate): string {
    if (existing.source === 'sample') {
        return `already shared as a Sample record on ${existing.sample.createdAt.toLocaleString()}`
    }
    return `already uploaded via Upload Scan to Solid${existing.scan.createdAt ? ` on ${new Date(existing.scan.createdAt).toLocaleString()}` : ''}`
}

export function ShareSamplePage({ setPage, solidWebId, loginToSolid, initialWells, plateFormat, solidFilePath }: ShareSamplePageProps) {
    const wells = initialWells ?? []
    const decodedCount = wells.filter((w) => w.status === 'success').length
    const plateId = wells[0]?.plateId || 'Plate_1'
    const plateBarcode = wells[0]?.plateBarcode || ''

    const [description, setDescription] = useState(() =>
        wells.length > 0 ? `${plateId} — ${decodedCount}/${wells.length} wells decoded` : '',
    )
    const [researcherWebId, setResearcherWebId] = useState('')
    const [patientWebId, setPatientWebId] = useState('')

    const [busy, setBusy] = useState(false)
    const [status, setStatus] = useState('')
    const [mintedSample, setMintedSample] = useState<SampleRecord | null>(null)
    const [grantResults, setGrantResults] = useState<GrantResult[]>([])
    const [notifyResults, setNotifyResults] = useState<NotifyResult[]>([])
    const [duplicateWarning, setDuplicateWarning] = useState<ExistingPlate | null>(null)

    const prepareForShipment = async (skipDuplicateCheck = false) => {
        if (!solidWebId) {
            setStatus('Please log in to Solid first.')
            return
        }

        if (!researcherWebId.trim()) {
            setStatus('Enter the receiving researcher’s WebID.')
            return
        }

        if (wells.length === 0) {
            setStatus('No scanned wells to share.')
            return
        }

        setBusy(true)
        setStatus('Preparing sample record...')
        setMintedSample(null)
        setGrantResults([])
        setNotifyResults([])

        try {
            const session = getDefaultSession()
            if (!session.info.isLoggedIn) {
                setStatus('Solid session expired. Please log in again.')
                return
            }
            const solidFetch = session.fetch as typeof fetch

            const profile = await discoverSolidProfile(solidWebId, solidFetch)
            const containerUrl = defaultSamplesContainer(profile.storages[0])

            if (plateBarcode.trim() && !skipDuplicateCheck) {
                const additionalScanContainerUrls = solidFilePath && isHttpUrl(solidFilePath)
                    ? [getSolidUploadTarget(solidFilePath, 'scan').containerUrl]
                    : []
                const existing = await findExistingPlate(
                    plateBarcode.trim(),
                    profile.storages[0],
                    solidFetch,
                    additionalScanContainerUrls,
                )
                if (existing) {
                    setDuplicateWarning(existing)
                    setStatus('')
                    return
                }
            }
            setDuplicateWarning(null)

            const sample = await createSampleRecord(
                {
                    containerUrl,
                    attributedToWebId: solidWebId,
                    description: description.trim() || undefined,
                    plateId,
                    plateBarcode: plateBarcode || undefined,
                    plateFormat: plateFormat || undefined,
                    wells: wells.map(wellFromScanResult),
                    csvContent: makeCsvContent(wells, plateBarcode),
                },
                solidFetch,
            )
            setMintedSample(sample)

            await registerInPublicTypeIndex(solidWebId, LABSCAN_SAMPLE, containerUrl, solidFetch)

            const grantees: { label: string; webId: string }[] = [{ label: 'Researcher', webId: researcherWebId.trim() }]
            if (patientWebId.trim()) grantees.push({ label: 'Patient', webId: patientWebId.trim() })

            const targets: { label: string; url: string }[] = [{ label: 'Sample record', url: sample.resourceUrl }]
            if (sample.csvUrl) targets.push({ label: 'CSV', url: sample.csvUrl })

            const results: GrantResult[] = []
            for (const grantee of grantees) {
                for (const target of targets) {
                    const outcome = await grantReadAccess(target.url, solidWebId, grantee.webId, solidFetch)
                    results.push({
                        label: `${grantee.label} — ${target.label}`,
                        webId: grantee.webId,
                        ok: outcome.status === 'granted',
                        outcome: outcome.status === 'granted' ? 'Read access granted.' : outcome.message,
                    })
                }
            }
            setGrantResults(results)

            const notifications: NotifyResult[] = []
            for (const grantee of grantees) {
                try {
                    const inboxUrl = await discoverInbox(grantee.webId, solidFetch)
                    if (!inboxUrl) {
                        notifications.push({
                            label: grantee.label,
                            webId: grantee.webId,
                            ok: false,
                            outcome: 'No inbox found on their Pod — they have not opened LabScan yet (or their Pod has no inbox set up). Share the link above with them directly for now.',
                        })
                        continue
                    }
                    const announce = buildSampleSharedAnnounce(
                        solidWebId,
                        sample.iri,
                        `A biobank sample (${plateId}) has been shared with you.`,
                    )
                    await announceToInbox(inboxUrl, announce, solidFetch)
                    notifications.push({ label: grantee.label, webId: grantee.webId, ok: true, outcome: 'Notified.' })
                } catch (error) {
                    notifications.push({
                        label: grantee.label,
                        webId: grantee.webId,
                        ok: false,
                        outcome: getErrorMessage(error, 'Could not send a notification.'),
                    })
                }
            }
            setNotifyResults(notifications)

            setStatus(
                results.every((r) => r.ok)
                    ? 'Sample prepared and shared successfully.'
                    : 'Sample prepared. Some access grants need attention — see below.',
            )
        } catch (error) {
            setStatus(getErrorMessage(error, 'Could not prepare this sample for shipment.'))
        } finally {
            setBusy(false)
        }
    }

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
            <div style={{ color: 'white', width: '100%', maxWidth: '680px', margin: '0 auto' }}>
                <h2 style={{ fontSize: '2rem', marginBottom: '0.25rem', color: 'black' }}>Share a Sample</h2>
                <p style={{ color: '#2f3d7a', marginBottom: '2rem' }}>
                    Mint one sample record for this whole plate in your own Pod, and grant read access to the researcher receiving it.
                </p>

                {!solidWebId ? (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#ff4d6a', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                            Log in to Solid before preparing a sample for shipment.
                        </p>
                        <button
                            onClick={loginToSolid}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '0.75rem 1rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
                        >
                            Log in to Solid
                        </button>
                    </div>
                ) : wells.length === 0 ? (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <p style={{ color: '#ff4d6a', fontSize: '0.85rem' }}>
                            No scanned wells to share. Go back and scan a plate first.
                        </p>
                    </div>
                ) : (
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <div style={{ marginBottom: '1.25rem' }}>
                            <div style={{ color: '#aaa', fontSize: '0.8rem', marginBottom: '0.25rem' }}>Plate</div>
                            <div style={{ color: 'white', fontWeight: 'bold' }}>
                                {plateId} — {wells.length} well{wells.length === 1 ? '' : 's'} ({decodedCount} decoded)
                            </div>
                            {plateBarcode && <div style={{ color: '#aaa', fontSize: '0.8rem', marginTop: '0.15rem' }}>Side barcode: {plateBarcode}</div>}
                        </div>

                        <div style={{ maxHeight: '180px', overflowY: 'auto', border: '1px solid #222', borderRadius: '6px', marginBottom: '1.25rem' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                                <thead>
                                    <tr>
                                        {['Well', 'Status', 'Barcode', 'Sample Type'].map((col) => (
                                            <th key={col} style={{ textAlign: 'left', padding: '0.5rem 0.75rem', color: '#555', fontWeight: 'normal', borderBottom: '1px solid #222' }}>
                                                {col}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {wells.map((well) => (
                                        <tr key={well.position}>
                                            <td style={{ padding: '0.4rem 0.75rem', color: 'white' }}>{well.position}</td>
                                            <td style={{ padding: '0.4rem 0.75rem', color: well.status === 'success' ? '#00e5b0' : well.status === 'error' ? '#ff4d6a' : '#aaa' }}>{well.status}</td>
                                            <td style={{ padding: '0.4rem 0.75rem', color: '#aaa' }}>{well.barcode || '—'}</td>
                                            <td style={{ padding: '0.4rem 0.75rem', color: '#aaa' }}>{well.sampleType || '—'}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        <div style={{ marginBottom: '1rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.35rem' }}>
                                Description
                            </label>
                            <input
                                type="text"
                                value={description}
                                onChange={(e) => setDescription(e.target.value)}
                                style={{
                                    width: '100%', padding: '0.65rem', background: '#fff', border: '1px solid #333',
                                    borderRadius: '8px', color: 'black', fontSize: '0.9rem', boxSizing: 'border-box',
                                }}
                            />
                        </div>

                        <div style={{ marginBottom: '1rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.35rem' }}>
                                Researcher WebID
                            </label>
                            <input
                                type="text"
                                value={researcherWebId}
                                onChange={(e) => setResearcherWebId(e.target.value)}
                                placeholder="https://researcher.example/profile/card#me"
                                style={{
                                    width: '100%', padding: '0.65rem', background: '#fff', border: '1px solid #333',
                                    borderRadius: '8px', color: 'black', fontSize: '0.9rem', boxSizing: 'border-box',
                                }}
                            />
                        </div>

                        <div style={{ marginBottom: '1.25rem' }}>
                            <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.35rem' }}>
                                Patient WebID (optional)
                            </label>
                            <input
                                type="text"
                                value={patientWebId}
                                onChange={(e) => setPatientWebId(e.target.value)}
                                placeholder="https://patient.example/profile/card#me"
                                style={{
                                    width: '100%', padding: '0.65rem', background: '#fff', border: '1px solid #333',
                                    borderRadius: '8px', color: 'black', fontSize: '0.9rem', boxSizing: 'border-box',
                                }}
                            />
                        </div>

                        <button
                            onClick={() => prepareForShipment()}
                            disabled={busy}
                            style={{
                                background: busy ? '#333' : '#00e5b0',
                                color: busy ? '#666' : '#000',
                                border: 'none', padding: '0.85rem 1.5rem', borderRadius: '8px',
                                cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 'bold', marginBottom: '1rem',
                            }}
                        >
                            {busy ? 'Preparing…' : 'Prepare for shipment'}
                        </button>

                        {duplicateWarning && (
                            <div style={{ background: '#3a2a10', border: '1px solid #a86b0e', borderRadius: '8px', padding: '1rem', marginBottom: '1rem' }}>
                                <p style={{ color: '#ffcf7f', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                                    A plate with barcode "{plateBarcode.trim()}" {describeExistingPlate(duplicateWarning)} in this Pod.
                                </p>
                                <button
                                    onClick={() => { setDuplicateWarning(null); prepareForShipment(true) }}
                                    style={{ background: '#ffcf7f', color: '#000', border: 'none', padding: '0.5rem 1rem', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold', marginRight: '0.75rem' }}
                                >
                                    Add anyway
                                </button>
                                <button
                                    onClick={() => setDuplicateWarning(null)}
                                    style={{ background: 'transparent', color: '#aaa', border: '1px solid #555', padding: '0.5rem 1rem', borderRadius: '6px', cursor: 'pointer' }}
                                >
                                    Cancel
                                </button>
                            </div>
                        )}

                        {status && (
                            <p style={{ color: status.includes('successfully') ? '#00e5b0' : '#ff4d6a', fontSize: '0.85rem' }}>
                                {status}
                            </p>
                        )}

                        {mintedSample && (
                            <div style={{ marginTop: '1rem', fontSize: '0.8rem', color: '#aaa' }}>
                                <div>Sample ID: <span style={{ color: 'white' }}>{mintedSample.identifier}</span></div>
                                <div style={{ overflowWrap: 'anywhere' }}>
                                    Sample URL: {mintedSample.iri}{' '}
                                    <button
                                        onClick={() => openResource(mintedSample.iri)}
                                        style={{ background: 'transparent', color: '#00e5b0', border: 'none', padding: 0, cursor: 'pointer', fontSize: '0.8rem', textDecoration: 'underline' }}
                                    >
                                        (view)
                                    </button>
                                </div>
                                {mintedSample.csvUrl && (
                                    <div style={{ overflowWrap: 'anywhere' }}>
                                        CSV: {mintedSample.csvUrl}{' '}
                                        <button
                                            onClick={() => openResource(mintedSample.csvUrl!, `${mintedSample.identifier}.csv`)}
                                            style={{ background: 'transparent', color: '#00e5b0', border: 'none', padding: 0, cursor: 'pointer', fontSize: '0.8rem', textDecoration: 'underline' }}
                                        >
                                            (download)
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}

                        {grantResults.length > 0 && (
                            <div style={{ marginTop: '1rem' }}>
                                {grantResults.map((r) => (
                                    <div key={`${r.webId}-${r.label}`} style={{ fontSize: '0.8rem', color: r.ok ? '#00e5b0' : '#ff4d6a', marginBottom: '0.35rem' }}>
                                        {r.label} ({r.webId}): {r.outcome}
                                    </div>
                                ))}
                            </div>
                        )}

                        {notifyResults.length > 0 && (
                            <div style={{ marginTop: '1rem' }}>
                                <div style={{ color: '#aaa', fontSize: '0.75rem', marginBottom: '0.35rem' }}>NOTIFICATIONS</div>
                                {notifyResults.map((r) => (
                                    <div key={`notify-${r.webId}`} style={{ fontSize: '0.8rem', color: r.ok ? '#00e5b0' : '#ff4d6a', marginBottom: '0.35rem' }}>
                                        {r.label} ({r.webId}): {r.outcome}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                <button
                    onClick={() => setPage(initialWells ? 'export' : 'dashboard')}
                    style={{ background: 'transparent', color: '#aaa', border: '1px solid #333', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer' }}
                >
                    {initialWells ? '← Back to Export' : '← Back to Dashboard'}
                </button>
            </div>
        </div>
    )
}
