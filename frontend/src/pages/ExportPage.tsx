import { useState } from 'react'
import { getDefaultSession } from '@inrupt/solid-client-authn-browser'
import {
    discoverSolidProfile,
    registerLabscanContainerInPublicTypeIndex,
    uploadScanToSolid,
    type ScanResult,
    type UploadedScanFiles,
} from '../lib/solidLabscan'
import { findExistingPlate, type ExistingPlate } from '../lib/sampleRecords'
import {
    exportBaseFromInput,
    getDefaultExportFileName,
    getLocalTimestampInfo,
    getSolidUploadTarget,
    isHttpUrl,
    makeCsvContent,
    makeJsonContent,
} from '../lib/exportFiles'
import {
    getErrorMessage,
    getSolidStatusColor,
} from '../lib/solidUi'
import type { SetPage } from '../types'

function describeExistingPlate(existing: ExistingPlate): string {
    if (existing.source === 'sample') {
        return `already shared as a Sample record on ${existing.sample.createdAt.toLocaleString()}`
    }
    return `already uploaded via Upload Scan to Solid${existing.scan.createdAt ? ` on ${new Date(existing.scan.createdAt).toLocaleString()}` : ''}`
}

type ExportPageProps = {
    setPage: SetPage
    projectName: string
    scannerName: string
    plateFormat: string
    plateBarcode: string
    scanResults: ScanResult[]
    solidWebId: string | null
    solidWebIdInput: string
    setSolidWebIdInput: (value: string) => void
    solidDisplayName: string
    solidConnectionStatus: string
    setSolidConnectionStatus: (value: string) => void
    solidUploadStatus: string
    setSolidUploadStatus: (value: string) => void
    solidUploadedFiles: UploadedScanFiles | null
    setSolidUploadedFiles: (value: UploadedScanFiles | null) => void
    solidTypeIndexStatus: string
    setSolidTypeIndexStatus: (value: string) => void
    exportFileName: string
    setExportFileName: (value: string) => void
    solidFilePath: string
    setSolidFilePath: (value: string) => void
    saveSolidFilePath: (filePath: string) => void
    plateUploadCount: number
    loginToSolid: () => Promise<void>
    startNewScanFromExport: () => void
    onShareSample: (wells: ScanResult[]) => void
}

export function ExportPage({
    setPage,
    projectName,
    scannerName,
    plateFormat,
    plateBarcode,
    scanResults,
    solidWebId,
    solidWebIdInput,
    setSolidWebIdInput,
    solidDisplayName,
    solidConnectionStatus,
    setSolidConnectionStatus,
    solidUploadStatus,
    setSolidUploadStatus,
    solidUploadedFiles,
    setSolidUploadedFiles,
    solidTypeIndexStatus,
    setSolidTypeIndexStatus,
    exportFileName,
    setExportFileName,
    solidFilePath,
    setSolidFilePath,
    saveSolidFilePath,
    plateUploadCount,
    loginToSolid,
    startNewScanFromExport,
    onShareSample,
}: ExportPageProps) {
        const [duplicateWarning, setDuplicateWarning] = useState<ExistingPlate | null>(null)

        const successResults = scanResults.filter(r => r.status === 'success')
        const errorResults = scanResults.filter(r => r.status === 'error')
        const defaultExportFileName = getDefaultExportFileName(projectName, plateUploadCount)
        const exportBaseName = exportBaseFromInput(exportFileName, defaultExportFileName)
        const solidUploadPreview = (() => {
            try {
                if (!isHttpUrl(solidFilePath)) return ''
                const target = getSolidUploadTarget(solidFilePath, exportBaseName)
                return new URL(`${encodeURIComponent(target.baseName)}.csv`, target.containerUrl).toString()
            } catch {
                return ''
            }
        })()

        const downloadCSV = async () => {
            const blob = new Blob([makeCsvContent(scanResults, plateBarcode)], { type: 'text/csv' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `${exportBaseName}.csv`
            a.click()
            URL.revokeObjectURL(url)
        }

        const downloadJSON = async () => {
            const blob = new Blob([makeJsonContent(scanResults, { projectName, scannerName, plateBarcode })], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `${exportBaseName}.json`
            a.click()
            URL.revokeObjectURL(url)
        }

        const uploadToSolid = async (skipDuplicateCheck = false) => {
            if (!solidWebId) {
                setSolidUploadStatus('Please log in to Solid first.')
                return
            }

            if (!isHttpUrl(solidFilePath)) {
                setSolidUploadStatus('Please paste the full Solid file URL you want LabScan to write into.')
                return
            }

            if (solidFilePath.includes('/profile/card#me')) {
                setSolidUploadStatus(
                    'Do not use your WebID. Use a file URL in your Pod, such as https://example.pod/public/labscan/plate-1.json'
                )
                return
            }

            try {
                setSolidUploadStatus('Preparing Solid Pod upload...')
                setSolidUploadedFiles(null)
                setSolidTypeIndexStatus('')

                const session = getDefaultSession()

                if (!session.info.isLoggedIn) {
                    setSolidUploadStatus('Solid session expired. Please log in again.')
                    return
                }
                const solidFetch = session.fetch as typeof fetch
                const uploadTarget = getSolidUploadTarget(solidFilePath, exportBaseName)

                if (plateBarcode.trim() && !skipDuplicateCheck) {
                    const profile = await discoverSolidProfile(solidWebId, solidFetch)
                    const existing = await findExistingPlate(
                        plateBarcode.trim(),
                        profile.storages[0],
                        solidFetch,
                        [uploadTarget.containerUrl],
                    )
                    if (existing) {
                        setDuplicateWarning(existing)
                        setSolidUploadStatus('')
                        return
                    }
                }
                setDuplicateWarning(null)

                saveSolidFilePath(solidFilePath.trim())

                const timestamp = getLocalTimestampInfo()

                setSolidUploadStatus('Overwriting the exact Solid file URLs...')
                const uploadedFiles = await uploadScanToSolid({
                    containerUrl: uploadTarget.containerUrl,
                    baseName: uploadTarget.baseName,
                    projectName: projectName || 'scan',
                    scannerName,
                    plateFormat,
                    plateBarcode: plateBarcode.trim(),
                    operatorWebId: solidWebId,
                    results: scanResults,
                    timestamp,
                    csvContent: makeCsvContent(scanResults, plateBarcode, timestamp),
                    jsonContent: makeJsonContent(scanResults, { projectName, scannerName, plateBarcode }, timestamp),
                }, solidFetch)

                setSolidUploadedFiles(uploadedFiles)

                const typeIndexResult = await registerLabscanContainerInPublicTypeIndex(
                    solidWebId,
                    uploadTarget.containerUrl,
                    solidFetch,
                )

                setSolidTypeIndexStatus({
                    registered: 'Registered this LabScan folder in your public Type Index.',
                    'already-registered': 'This LabScan folder is already registered in your public Type Index.',
                    skipped: 'Upload succeeded. Type Index registration was skipped because the profile or index was not writable.',
                }[typeIndexResult])

                if (uploadedFiles.aclStatus === 'applied') {
                    setSolidUploadStatus('Scan results uploaded to Solid Pod successfully. This folder is set to private (only you can read it).')
                } else if (uploadedFiles.aclStatus === 'unsupported-acp') {
                    setSolidUploadStatus(
                        'Scan results uploaded to Solid Pod successfully. This Pod manages access with Access Control ' +
                        'Policies rather than WAC — LabScan could not confirm the folder is private. Check its sharing ' +
                        'settings on your Pod provider if this matters to you.'
                    )
                } else {
                    setSolidUploadStatus(
                        'Scan results uploaded to Solid Pod successfully, but LabScan could not confirm the folder is ' +
                        'private. Check its access settings on your Pod before treating this data as private.'
                    )
                }
            } catch (error) {
                setSolidUploadStatus(getErrorMessage(error, 'Could not upload to Solid Pod.'))
            }
        }
        return (
            <div style={{ background: '#ADD8E6', minHeight: '100vh', minWidth: '100vw', padding: '3rem 2rem' }}>
                <div style={{ color: 'white', width: '100%', maxWidth: '800px', margin: '0 auto' }}>

                    <h2 style={{ fontSize: '2rem', marginBottom: '0.25rem', color: 'black' }}>Export Results</h2>
                    <p style={{ color: '#2f3d7a', marginBottom: '2rem' }}>{projectName} · {plateFormat} · {new Date().toLocaleDateString()}</p>

                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1rem 1.25rem', marginBottom: '2rem' }}>
                        <div style={{ color: '#aaa', fontSize: '0.8rem', marginBottom: '0.25rem' }}>Plate side barcode</div>
                        <div style={{ color: 'white', fontWeight: 'bold', overflowWrap: 'anywhere' }}>{plateBarcode || 'Not scanned'}</div>
                    </div>

                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <label style={{ display: 'block', color: 'white', fontWeight: 'bold', marginBottom: '0.35rem' }}>
                            Export file name
                        </label>
                        <p style={{ color: '#aaa', fontSize: '0.85rem', margin: '0 0 0.75rem' }}>
                            This name is used for CSV, JSON, and Solid uploads. Do not include the file extension.
                        </p>
                        <input
                            type="text"
                            value={exportFileName}
                            onChange={e => setExportFileName(e.target.value)}
                            placeholder={defaultExportFileName}
                            style={{
                                width: '100%',
                                padding: '0.85rem',
                                background: '#ffffff',
                                border: '1px solid #333',
                                borderRadius: '8px',
                                color: 'black',
                                fontSize: '1rem',
                                boxSizing: 'border-box'
                            }}
                        />
                    </div>

                    {/* Summary */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '1rem', marginBottom: '2rem' }}>
                        {[
                            { label: 'Total Wells', value: scanResults.length, color: 'white' },
                            { label: 'Decoded', value: successResults.length, color: '#00e5b0' },
                            { label: 'Errors', value: errorResults.length, color: '#ff4d6a' },
                        ].map(stat => (
                            <div key={stat.label} style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', textAlign: 'center' }}>
                                <div style={{ fontSize: '2rem', fontWeight: 'bold', color: stat.color }}>{stat.value}</div>
                                <div style={{ fontSize: '0.8rem', color: '#aaa' }}>{stat.label}</div>
                            </div>
                        ))}
                    </div>

                    {/* Download buttons */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '2rem' }}>
                        <button onClick={downloadCSV}
                            style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.5rem', cursor: 'pointer', textAlign: 'left', color: 'white', transition: 'border-color 0.2s' }}
                            onMouseEnter={e => (e.currentTarget.style.borderColor = '#00e5b0')}
                            onMouseLeave={e => (e.currentTarget.style.borderColor = '#333')}
                        >
                            <div style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>📊</div>
                            <div style={{ fontWeight: 'bold', marginBottom: '0.25rem' }}>Download CSV</div>
                            <div style={{ fontSize: '0.8rem', color: '#aaa' }}>Opens in Excel or Google Sheets</div>
                        </button>

                        <button onClick={downloadJSON}
                            style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.5rem', cursor: 'pointer', textAlign: 'left', color: 'white', transition: 'border-color 0.2s' }}
                            onMouseEnter={e => (e.currentTarget.style.borderColor = '#00e5b0')}
                            onMouseLeave={e => (e.currentTarget.style.borderColor = '#333')}
                        >
                            <div style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>🗂️</div>
                            <div style={{ fontWeight: 'bold', marginBottom: '0.25rem' }}>Download JSON</div>
                            <div style={{ fontSize: '0.8rem', color: '#aaa' }}>Structured data for lab systems</div>
                        </button>
                    </div>
                    {/* Solid Pod upload */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <h3 style={{ color: 'white', marginBottom: '0.5rem' }}>
                            Save to Solid Pod
                        </h3>

                        <p style={{ color: '#aaa', fontSize: '0.85rem', marginBottom: '1rem' }}>
                            Upload the CSV, JSON, and manifest files to exact URLs in the signed-in user's Pod.
                        </p>

                        {!solidWebId && (
                            <>
                                <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.4rem' }}>
                                    Your WebID
                                </label>
                                <input
                                    type="text"
                                    value={solidWebIdInput}
                                    onChange={e => {
                                        setSolidWebIdInput(e.target.value)
                                        setSolidConnectionStatus('')
                                    }}
                                    placeholder="https://you.solidcommunity.net/profile/card#me"
                                    aria-label="Your WebID"
                                    style={{
                                        width: '100%',
                                        padding: '0.85rem',
                                        background: '#ffffff',
                                        border: '1px solid #333',
                                        borderRadius: '8px',
                                        color: 'black',
                                        fontSize: '1rem',
                                        marginBottom: '1rem',
                                        boxSizing: 'border-box'
                                    }}
                                />
                            </>
                        )}

                        {solidWebId ? (
                            <div style={{ marginBottom: '1rem' }}>
                                <p style={{ color: '#00e5b0', fontSize: '0.85rem', overflowWrap: 'anywhere' }}>
                                    Logged in as: {solidDisplayName || solidWebId}
                                </p>
                            </div>
                        ) : (
                            <div style={{ marginBottom: '1rem' }}>
                                <p style={{ color: '#ff4d6a', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                                    Log in before uploading to a Solid Pod.
                                </p>
                                <button
                                    onClick={loginToSolid}
                                    disabled={!solidWebIdInput.trim()}
                                    style={{
                                        background: solidWebIdInput.trim() ? '#00e5b0' : '#333',
                                        color: solidWebIdInput.trim() ? '#000' : '#666',
                                        border: 'none',
                                        padding: '0.75rem 1rem',
                                        borderRadius: '8px',
                                        cursor: solidWebIdInput.trim() ? 'pointer' : 'not-allowed',
                                        fontWeight: 'bold'
                                    }}
                                >
                                    Log in to Solid
                                </button>
                            </div>
                        )}

                        <label style={{ display: 'block', color: '#aaa', fontSize: '0.8rem', marginBottom: '0.4rem' }}>
                            Exact Solid file URL
                        </label>
                        <p style={{ color: '#aaa', fontSize: '0.78rem', margin: '0 0 0.5rem' }}>
                            Paste the file URL LabScan should write into. The folder must be in a Pod you can edit.
                        </p>

                        <input
                            type="text"
                            placeholder={`https://pod.example/path/${exportBaseName}.json`}
                            value={solidFilePath}
                            onChange={e => setSolidFilePath(e.target.value)}
                            onBlur={() => saveSolidFilePath(solidFilePath.trim())}
                            style={{
                                width: '100%',
                                padding: '0.85rem',
                                background: '#ffffff',
                                border: '1px solid #333',
                                borderRadius: '8px',
                                color: 'black',
                                fontSize: '1rem',
                                marginBottom: '0.5rem',
                                boxSizing: 'border-box'
                            }}
                        />

                        <p style={{ color: '#aaa', fontSize: '0.78rem', margin: '0 0 1rem', overflowWrap: 'anywhere' }}>
                            {solidUploadPreview
                                ? `LabScan will overwrite exact files such as: ${solidUploadPreview}`
                                : 'Paste a full Solid file URL. LabScan uses that filename as the prefix for CSV, JSON, and manifest files.'}
                        </p>

                        <button
                            onClick={() => uploadToSolid()}
                            disabled={!solidWebId}
                            style={{
                                background: solidWebId ? '#00e5b0' : '#333',
                                color: solidWebId ? '#000' : '#666',
                                border: 'none',
                                padding: '0.85rem 1.5rem',
                                borderRadius: '8px',
                                cursor: solidWebId ? 'pointer' : 'not-allowed',
                                fontWeight: 'bold',
                                marginBottom: '1rem'
                            }}
                        >
                            Upload to Solid Pod
                        </button>

                        {duplicateWarning && (
                            <div style={{ background: '#3a2a10', border: '1px solid #a86b0e', borderRadius: '8px', padding: '1rem', marginBottom: '1rem' }}>
                                <p style={{ color: '#ffcf7f', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                                    A plate with barcode "{plateBarcode.trim()}" {describeExistingPlate(duplicateWarning)} in this Pod.
                                </p>
                                <button
                                    onClick={() => { setDuplicateWarning(null); uploadToSolid(true) }}
                                    style={{ background: '#ffcf7f', color: '#000', border: 'none', padding: '0.5rem 1rem', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold', marginRight: '0.75rem' }}
                                >
                                    Upload anyway
                                </button>
                                <button
                                    onClick={() => setDuplicateWarning(null)}
                                    style={{ background: 'transparent', color: '#aaa', border: '1px solid #555', padding: '0.5rem 1rem', borderRadius: '6px', cursor: 'pointer' }}
                                >
                                    Cancel
                                </button>
                            </div>
                        )}

                        {solidUploadStatus && (
                            <p style={{ color: solidUploadStatus.includes('successfully') ? '#00e5b0' : '#ff4d6a', fontSize: '0.85rem' }}>
                                {solidUploadStatus}
                            </p>
                        )}

                        {solidConnectionStatus && (
                            <p style={{ color: getSolidStatusColor(solidConnectionStatus), fontSize: '0.85rem' }}>
                                {solidConnectionStatus}
                            </p>
                        )}

                        {solidTypeIndexStatus && (
                            <p style={{ color: '#aaa', fontSize: '0.8rem' }}>
                                {solidTypeIndexStatus}
                            </p>
                        )}

                        {solidUploadedFiles && (
                            <div style={{ marginTop: '1rem', fontSize: '0.8rem', color: '#aaa' }}>
                                <div>
                                    CSV: <a href={solidUploadedFiles.csv} target="_blank" rel="noreferrer" style={{ color: '#00e5b0' }}>{solidUploadedFiles.csv}</a>
                                </div>
                                <div>
                                    JSON: <a href={solidUploadedFiles.json} target="_blank" rel="noreferrer" style={{ color: '#00e5b0' }}>{solidUploadedFiles.json}</a>
                                </div>
                                <div>
                                    Manifest: <a href={solidUploadedFiles.manifestJsonLd} target="_blank" rel="noreferrer" style={{ color: '#00e5b0' }}>{solidUploadedFiles.manifestJsonLd}</a>
                                </div>
                            </div>
                        )}

                    </div>

                    {/* Share whole plate with a researcher/patient */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', padding: '1.25rem', marginBottom: '2rem' }}>
                        <h3 style={{ color: 'white', marginBottom: '0.5rem' }}>
                            Share This Plate
                        </h3>
                        <p style={{ color: '#aaa', fontSize: '0.85rem', marginBottom: '1rem' }}>
                            Mint one sample record for the whole plate (all {scanResults.length} wells) and grant a researcher read access to it.
                        </p>
                        <button
                            onClick={() => onShareSample(scanResults)}
                            disabled={scanResults.length === 0}
                            style={{
                                background: scanResults.length === 0 ? '#333' : '#7fb8ff',
                                color: scanResults.length === 0 ? '#666' : '#000',
                                border: 'none',
                                padding: '0.85rem 1.5rem',
                                borderRadius: '8px',
                                cursor: scanResults.length === 0 ? 'not-allowed' : 'pointer',
                                fontWeight: 'bold',
                            }}
                        >
                            Share This Plate with a Researcher
                        </button>
                    </div>

                    {/* Data table */}
                    <div style={{ background: '#161a21', border: '1px solid #333', borderRadius: '8px', overflow: 'hidden', marginBottom: '2rem' }}>
                        <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid #333', fontSize: '0.8rem', color: '#aaa' }}>
                            DATA PREVIEW — {successResults.length} decoded wells
                        </div>
                        <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: '400px' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                                <thead>
                                    <tr>
                                        {['Plate', 'Plate Side Barcode', 'Well', 'Status', 'Barcode', 'Sample Name', 'Sample Type'].map(col => (
                                            <th key={col} style={{ textAlign: 'left', padding: '0.75rem 1rem', color: '#555', fontWeight: 'normal', fontSize: '0.75rem', borderBottom: '1px solid #222' }}>
                                                {col}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {scanResults.map((well, i) => (
                                        <tr key={`${well.plateId || 'Plate_1'}-${well.position}`} style={{ background: i % 2 === 0 ? 'transparent' : '#0d1117' }}>
                                            <td style={{ padding: '0.6rem 1rem', color: 'white', fontWeight: 'bold' }}>{well.plateId || 'Plate_1'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.plateBarcode || plateBarcode || '—'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: 'white', fontWeight: 'bold' }}>{well.position}</td>
                                            <td style={{ padding: '0.6rem 1rem' }}>
                                                <span style={{
                                                    fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: '4px',
                                                    background: well.status === 'success' ? '#00e5b020' : well.status === 'error' ? '#ff4d6a20' : '#333',
                                                    color: well.status === 'success' ? '#00e5b0' : well.status === 'error' ? '#ff4d6a' : '#aaa'
                                                }}>
                                                    {well.status}
                                                </span>
                                            </td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.barcode || '—'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.sampleName || '—'}</td>
                                            <td style={{ padding: '0.6rem 1rem', color: '#aaa' }}>{well.sampleType || '—'}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <button onClick={startNewScanFromExport}
                            style={{ background: 'transparent', color: '#aaa', border: '1px solid #333', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer' }}>
                            ← New Scan
                        </button>
                        <button onClick={() => setPage('dashboard')}
                            style={{ background: '#00e5b0', color: '#000', border: 'none', padding: '0.75rem 2rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}>
                            Back to Dashboard
                        </button>
                    </div>

                </div>
            </div>
        )
    
}
