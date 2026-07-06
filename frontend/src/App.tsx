import { useEffect, useState } from 'react'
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
import {
    discoverSolidProfile,
    type ScanResult,
    type UploadedScanFiles,
} from './lib/solidLabscan'
import {
    DEFAULT_SOLID_ISSUER,
    SOLID_FILE_PATH_STORAGE_KEY,
    SOLID_ISSUER_STORAGE_KEY,
    getErrorMessage,
    getStoredPreference,
    normalizeIssuerUrl,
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
    const [availableScanners, setAvailableScanners] = useState<string[]>([])
    const [showScannerList, setShowScannerList] = useState(false)
    const [solidWebId, setSolidWebId] = useState<string | null>(null)
    const [solidIssuer, setSolidIssuer] = useState(() => getStoredPreference(SOLID_ISSUER_STORAGE_KEY, DEFAULT_SOLID_ISSUER))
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

    const saveSolidFilePath = (filePath: string) => {
        setSolidFilePath(filePath)
        localStorage.setItem(SOLID_FILE_PATH_STORAGE_KEY, filePath)
    }

    useEffect(() => {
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
            }
        }

        completeSolidLogin()
    }, [solidIssuer])

    const loginToSolid = async () => {
        let issuer = ''
        try {
            issuer = normalizeIssuerUrl(solidIssuer)
            saveSolidIssuer(issuer)
            setSolidConnectionStatus(`Connecting to ${issuer}...`)
        } catch {
            setSolidConnectionStatus('Enter a valid Solid server URL before logging in.')
            return
        }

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
        setPlateUploadCount(prev => {
            const next = prev + 1
            localStorage.setItem('labscanPlateUploadCount', String(next))
            return next
        })
        setPage('scanning')
    }

    if (page === 'landing') {
        return <LandingPage
            setPage={setPage}
            solidIssuer={solidIssuer}
            setSolidIssuer={setSolidIssuer}
            saveSolidIssuer={saveSolidIssuer}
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
            solidIssuer={solidIssuer}
            setSolidIssuer={setSolidIssuer}
            saveSolidIssuer={saveSolidIssuer}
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
        />
    }
    return <div style={{ color: 'white', padding: '2rem' }}>Page: {page} — coming soon</div>
}
