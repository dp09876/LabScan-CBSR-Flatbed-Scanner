import { normalizeContainerUrl, type ScanResult, type TimestampInfo } from './solidLabscan'

export function safeFilename(name: string) {
    return (name || 'scan')
        .trim()
        .replace(/[^A-Za-z0-9_.-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'scan'
}

function getFilenameTimestamp() {
    const date = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')

    return [
        date.getFullYear(),
        pad(date.getMonth() + 1),
        pad(date.getDate()),
    ].join('-') + `_${[
        pad(date.getHours()),
        pad(date.getMinutes()),
        pad(date.getSeconds()),
    ].join('-')}`
}

export function getDefaultExportFileName(projectName: string, plateUploadCount: number) {
    return `${safeFilename(projectName || 'scan')}_Plate_${String(plateUploadCount).padStart(3, '0')}_${getFilenameTimestamp()}`
}

export function exportBaseFromInput(name: string, defaultFileName: string) {
    return safeFilename((name || defaultFileName).replace(/\.(csv|json)$/i, ''))
}

function removeKnownFileExtension(name: string) {
    return name.replace(/\.(csv|json|jsonld|ttl)$/i, '')
}

export function isHttpUrl(value: string) {
    return /^https?:\/\//i.test(value.trim())
}

function getTargetFromSolidFileUrl(fileUrl: string, fallbackBaseName: string) {
    const parsed = new URL(fileUrl.trim())
    parsed.hash = ''
    parsed.search = ''

    const pathSegments = parsed.pathname.split('/').filter(Boolean)
    const rawFileName = pathSegments.pop() || fallbackBaseName
    const baseName = safeFilename(removeKnownFileExtension(decodeURIComponent(rawFileName)))

    parsed.pathname = pathSegments.length > 0
        ? `/${pathSegments.map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/')}/`
        : '/'

    return {
        containerUrl: normalizeContainerUrl(parsed.toString()),
        baseName,
        filePath: `${parsed.toString()}${encodeURIComponent(baseName)}`,
    }
}

export function getSolidUploadTarget(fileUrl: string, fallbackBaseName: string) {
    return getTargetFromSolidFileUrl(fileUrl, fallbackBaseName)
}

export function getLocalTimestampInfo(): TimestampInfo {
    const date = new Date()
    const pad = (value: number, length = 2) => String(value).padStart(length, '0')
    const offsetMinutes = -date.getTimezoneOffset()
    const offsetSign = offsetMinutes >= 0 ? '+' : '-'
    const absoluteOffset = Math.abs(offsetMinutes)
    const offset = `${offsetSign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`
    const createdAt = [
        date.getFullYear(),
        pad(date.getMonth() + 1),
        pad(date.getDate()),
    ].join('-') + `T${[
        pad(date.getHours()),
        pad(date.getMinutes()),
        pad(date.getSeconds()),
    ].join(':')}.${pad(date.getMilliseconds(), 3)}${offset}`

    return {
        createdAt,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time',
        timeZoneOffset: offset,
    }
}

export function makeCsvContent(results: ScanResult[], plateBarcode: string, timestamp = getLocalTimestampInfo()) {
    const headers = ['Plate', 'Plate Side Barcode', 'Well', 'Status', 'Barcode', 'Sample Name', 'Sample Type', 'Created At', 'Time Zone', 'UTC Offset']

    const rows = results.map(r => [
        r.plateId || 'Plate_1',
        plateBarcode.trim(),
        r.position || '',
        r.status || '',
        r.barcode || '',
        r.sampleName || '',
        r.sampleType || '',
        timestamp.createdAt,
        timestamp.timeZone,
        timestamp.timeZoneOffset,
    ])

    const escapeCsv = (value: unknown) => {
        const text = String(value ?? '')
        return `"${text.replace(/"/g, '""')}"`
    }

    return [headers, ...rows]
        .map(row => row.map(escapeCsv).join(','))
        .join('\n')
}

export function makeJsonContent(
    results: ScanResult[],
    context: { projectName: string; scannerName: string; plateBarcode: string },
    timestamp = getLocalTimestampInfo(),
) {
    const normalizedPlateBarcode = context.plateBarcode.trim()
    const output = {
        project: context.projectName || 'scan',
        scanner: context.scannerName,
        plateBarcode: normalizedPlateBarcode,
        scanDate: timestamp.createdAt,
        timeZone: timestamp.timeZone,
        timeZoneOffset: timestamp.timeZoneOffset,
        summary: {
            total: results.length,
            decoded: results.filter(r => r.status === 'success').length,
            errors: results.filter(r => r.status === 'error').length,
            empty: results.filter(r => r.status === 'empty').length,
        },
        wells: results.map(result => ({
            ...result,
            plateBarcode: result.plateBarcode || normalizedPlateBarcode,
        })),
    }

    return JSON.stringify(output, null, 2)
}
