import { useEffect, useRef, useState } from 'react'
import {
    login,
    logout,
    handleIncomingRedirect,
    getDefaultSession,
} from '@inrupt/solid-client-authn-browser'
import { ScanningPage } from './pages/ScanningPage'
import { DashboardPage } from './pages/DashboardPage'
import { LandingPage } from './pages/LandingPage'
import { PlatePage } from './pages/PlatePage'
import { PreviewPage } from './pages/PreviewPage'
import { ScannerPage } from './pages/ScannerPage'
import { SetupPage } from './pages/SetupPage'
import { ExportPage } from './pages/ExportPage'
import { ShareSamplePage } from './pages/ShareSamplePage'
import { ReceivedSamplesPage } from './pages/ReceivedSamplesPage'
import { UsageLogPage } from './pages/UsageLogPage'
import { SampleUpdatesPage } from './pages/SampleUpdatesPage'
import {
    discoverSolidProfile,
    resolveOidcIssuer,
    type ScanResult,
    type UploadedScanFiles,
} from './lib/solidLabscan'
import { ensureOwnInbox } from './lib/sampleInbox'
import type { SampleRecord } from './lib/sampleRecords'
import {
    SOLID_FILE_PATH_STORAGE_KEY,
    SOLID_ISSUER_STORAGE_KEY,
    SOLID_WEBID_STORAGE_KEY,
    getErrorMessage,
    getStoredPreference,
} from './lib/solidUi'
import { getDefaultExportFileName } from './lib/exportFiles'
import type { Page } from './types'

export default function App() {
    const [page, setPage] = useState<Page>('landing')
    const [projectName, setProjectName] = useState('')
    const [scannerName, setScannerName] = useState('')
    const [plateFormat, setPlateFormat] = useState('')
    const [plateBarcode, setPlateBarcode] = useState('')
    const [plateRows] = useState(8)
    const [plateCols] = useState(12)
    const [scanResults, setScanResults] = useState<ScanResult[]>([])
    const [pendingSampleWells, setPendingSampleWells] = useState<ScanResult[] | null>(null)
    const [pendingUsageLogSample, setPendingUsageLogSample] = useState<SampleRecord | null>(null)
    const [availableScanners, setAvailableScanners] = useState<string[]>([])
    const [showScannerList, setShowScannerList] = useState(false)
    const [solidWebId, setSolidWebId] = useState<string | null>(null)
    const [solidIssuer, setSolidIssuer] = useState(() => getStoredPreference(SOLID_ISSUER_STORAGE_KEY))
    const [solidWebIdInput, setSolidWebIdInput] = useState(() => getStoredPreference(SOLID_WEBID_STORAGE_KEY))
    const [solidDisplayName, setSolidDisplayName] = useState('')
    const [solidConnectionStatus, setSolidConnectionStatus] = useState('')
    const [solidUploadStatus, setSolidUploadStatus] = useState('')
    const [solidUploadedFiles, setSolidUploadedFiles] = useState<UploadedScanFiles | null>(null)
    const [solidTypeIndexStatus, setSolidTypeIndexStatus] = useState('')
    const [exportFileName, setExportFileName] = useState('')
    const [solidFilePath, setSolidFilePath] = useState(() => getStoredPreference(SOLID_FILE_PATH_STORAGE_KEY))
    const [plateUploadCount, setPlateUploadCount] = useState(() => {
        const saved = localStorage.getItem('labscanPlateUploadCount')
        return saved ? Number(saved) : 1
    })
    const getSolidFetch = () => getDefaultSession().fetch as typeof fetch

    const saveSolidIssuer = (issuer: string) => {
        setSolidIssuer(issuer)
        localStorage.setItem(SOLID_ISSUER_STORAGE_KEY, issuer)
    }

    const saveSolidWebIdInput = (webId: string) => {
        setSolidWebIdInput(webId)
        localStorage.setItem(SOLID_WEBID_STORAGE_KEY, webId)
    }

    const saveSolidFilePath = (filePath: string) => {
        setSolidFilePath(filePath)
        localStorage.setItem(SOLID_FILE_PATH_STORAGE_KEY, filePath)
    }

    // Only handle an actual Solid login callback. Restoring a previous session
    // on every normal app load can trigger an immediate silent OIDC redirect.
    const handledIncomingRedirect = useRef(false)

    useEffect(() => {
        if (handledIncomingRedirect.current) return
        const params = new URLSearchParams(window.location.search)
        if (!params.has('code') || !params.has('state')) return

        handledIncomingRedirect.current = true

        async function completeSolidLogin() {
            await handleIncomingRedirect({
                restorePreviousSession: true,
            })

            const session = getDefaultSession()

            if (session.info.isLoggedIn && session.info.webId) {
                setSolidWebId(session.info.webId)
                try {
                    const profile = await discoverSolidProfile(session.info.webId, getSolidFetch())
                    setSolidDisplayName(profile.displayName)
                    setSolidConnectionStatus(`Connected to ${solidIssuer}.`)
                } catch (error) {
                    setSolidUploadStatus(getErrorMessage(error, 'Could not read your Solid profile.'))
                }

                // Best-effort: bootstrap this user's own inbox on login so a sample shared with
                // them later (before they've ever opened Received Samples) has somewhere to
                // land. Failure here is never fatal to login.
                try {
                    await ensureOwnInbox(session.info.webId, getSolidFetch())
                } catch {
                    // ignore — the inbox will simply be bootstrapped on first visit to those pages instead
                }
            }
        }

        completeSolidLogin()
        // Runs once on a Solid callback only; solidIssuer is read at that time.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const loginToSolid = async () => {
        const webId = solidWebIdInput.trim()

        if (!webId) {
            setSolidConnectionStatus('Enter your WebID on the home screen first.')
            setPage('landing')
            return
        }

        setSolidConnectionStatus('Looking up your Solid identity provider...')

        let issuer = ''
        try {
            issuer = await resolveOidcIssuer(webId)
        } catch (error) {
            setSolidConnectionStatus(getErrorMessage(error, 'Could not read your WebID. Check the URL and try again.'))
            return
        }

        saveSolidWebIdInput(webId)
        saveSolidIssuer(issuer)
        setSolidConnectionStatus(`Connecting to ${issuer}...`)

        await login({
            oidcIssuer: issuer,
            redirectUrl: window.location.href,
            clientName: 'LabScan Flatbed Plate Scanner',
        })
    }

    const logoutOfSolid = async () => {
        await logout()
        setSolidWebId(null)
        setSolidDisplayName('')
        setSolidConnectionStatus('')
        setSolidUploadStatus('')
        setSolidUploadedFiles(null)
        setSolidTypeIndexStatus('')
    }

    const startNewScanFromExport = () => {
        setScanResults([])
        setPlateBarcode('')
        setExportFileName('')
        saveSolidFilePath('')
        setSolidUploadStatus('')
        setSolidUploadedFiles(null)
        setSolidTypeIndexStatus('')
        setPendingSampleWells(null)
        setPlateUploadCount(prev => {
            const next = prev + 1
            localStorage.setItem('labscanPlateUploadCount', String(next))
            return next
        })
        setPage('scanning')
    }

    const onShareSample = (wells: ScanResult[]) => {
        setPendingSampleWells(wells)
        setPage('share-sample')
    }

    const onLogUsage = (sample: SampleRecord) => {
        setPendingUsageLogSample(sample)
        setPage('usage-log')
    }

    if (page === 'landing') {
        return <LandingPage
            setPage={setPage}
            solidWebIdInput={solidWebIdInput}
            setSolidWebIdInput={setSolidWebIdInput}
            solidConnectionStatus={solidConnectionStatus}
            setSolidConnectionStatus={setSolidConnectionStatus}
            solidWebId={solidWebId}
            solidDisplayName={solidDisplayName}
            loginToSolid={loginToSolid}
            logoutOfSolid={logoutOfSolid}
        />
    }

    if (page === 'setup') {
        return <SetupPage setPage={setPage} projectName={projectName} setProjectName={setProjectName} />
    }

    if (page === 'scanner') {
        return <ScannerPage
            setPage={setPage}
            scannerName={scannerName}
            setScannerName={setScannerName}
            availableScanners={availableScanners}
            setAvailableScanners={setAvailableScanners}
            showScannerList={showScannerList}
            setShowScannerList={setShowScannerList}
        />
    }

    if (page === 'dashboard') {
        return <DashboardPage setPage={setPage} projectName={projectName} scannerName={scannerName} />
    }
    if (page === 'plate') {
        return <PlatePage setPage={setPage} plateFormat={plateFormat} setPlateFormat={setPlateFormat} />
    }

    if (page === 'preview') {
        return <PreviewPage setPage={setPage} plateRows={plateRows} plateCols={plateCols} plateFormat={plateFormat} />
    }

    if (page === 'scanning') {
        return <ScanningPage
            plateRows={plateRows}
            plateCols={plateCols}
            plateFormat={plateFormat}
            scannerName={scannerName}
            plateBarcode={plateBarcode}
            setPlateBarcode={setPlateBarcode}
            onDone={(results) => {
                const sideBarcode = plateBarcode.trim()
                setScanResults(results.map(result => ({ ...result, plateBarcode: sideBarcode })))
                if (!exportFileName.trim()) {
                    setExportFileName(getDefaultExportFileName(projectName, plateUploadCount))
                }
                setPage('export')
            }}
            onBack={() => setPage('preview')}
        />
    }

    if (page === 'export') {
        return <ExportPage
            setPage={setPage}
            projectName={projectName}
            scannerName={scannerName}
            plateFormat={plateFormat}
            plateBarcode={plateBarcode}
            scanResults={scanResults}
            solidWebId={solidWebId}
            solidWebIdInput={solidWebIdInput}
            setSolidWebIdInput={setSolidWebIdInput}
            solidDisplayName={solidDisplayName}
            solidConnectionStatus={solidConnectionStatus}
            setSolidConnectionStatus={setSolidConnectionStatus}
            solidUploadStatus={solidUploadStatus}
            setSolidUploadStatus={setSolidUploadStatus}
            solidUploadedFiles={solidUploadedFiles}
            setSolidUploadedFiles={setSolidUploadedFiles}
            solidTypeIndexStatus={solidTypeIndexStatus}
            setSolidTypeIndexStatus={setSolidTypeIndexStatus}
            exportFileName={exportFileName}
            setExportFileName={setExportFileName}
            solidFilePath={solidFilePath}
            setSolidFilePath={setSolidFilePath}
            saveSolidFilePath={saveSolidFilePath}
            plateUploadCount={plateUploadCount}
            loginToSolid={loginToSolid}
            startNewScanFromExport={startNewScanFromExport}
            onShareSample={onShareSample}
        />
    }
    if (page === 'share-sample') {
        return <ShareSamplePage
            setPage={setPage}
            solidWebId={solidWebId}
            loginToSolid={loginToSolid}
            initialWells={pendingSampleWells}
            plateFormat={plateFormat}
            solidFilePath={solidFilePath}
        />
    }
    if (page === 'received-samples') {
        return <ReceivedSamplesPage
            setPage={setPage}
            solidWebId={solidWebId}
            loginToSolid={loginToSolid}
            onLogUsage={onLogUsage}
        />
    }
    if (page === 'usage-log') {
        return <UsageLogPage
            setPage={setPage}
            solidWebId={solidWebId}
            loginToSolid={loginToSolid}
            sample={pendingUsageLogSample}
        />
    }
    if (page === 'sample-updates') {
        return <SampleUpdatesPage setPage={setPage} solidWebId={solidWebId} loginToSolid={loginToSolid} />
    }

    return <div style={{ color: 'white', padding: '2rem' }}>Page: {page} — coming soon</div>
}
