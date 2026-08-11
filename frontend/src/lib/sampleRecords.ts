// Sample-sharing data layer — mints and reads the biobank's `labscan:Sample` records. A Sample
// record represents one shared PLATE (all its wells together), not one well — sharing well-by-well
// doesn't match how a biobank actually ships a plate. Each well is its own named sub-resource
// (`#well-N`) linked from the plate subject (`#it`) via `labscan:well`, so nothing here relies on
// blank nodes. Built on the same @inrupt/solid-client primitives as solidLabscan.ts
// (createThing/addUrl/addStringNoLocale/setThing/saveSolidDatasetAt). Phase 1: mint + read only —
// usage-log writes (Phase 3) and usage-summary aggregation (Phase 4) land in later phases.
import {
    addDatetime,
    addStringNoLocale,
    addUrl,
    createSolidDataset,
    createThing,
    getContainedResourceUrlAll,
    getDatetime,
    getSolidDataset,
    getSourceUrl,
    getStringNoLocale,
    getThing,
    getUrl,
    getUrlAll,
    overwriteFile,
    saveSolidDatasetAt,
    setThing,
} from '@inrupt/solid-client'
import {
    defaultLabscanContainer,
    ensureContainer,
    findPlateBarcodeMatch,
    listPreviousScans,
    normalizeContainerUrl,
    type PreviousScan,
    type ScanResult,
    type SolidFetch,
} from './solidLabscan'

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const PROV_ENTITY = 'http://www.w3.org/ns/prov#Entity'
const PROV_ACTIVITY = 'http://www.w3.org/ns/prov#Activity'
const PROV_WAS_ATTRIBUTED_TO = 'http://www.w3.org/ns/prov#wasAttributedTo'
const PROV_WAS_ASSOCIATED_WITH = 'http://www.w3.org/ns/prov#wasAssociatedWith'
const PROV_WAS_INFORMED_BY = 'http://www.w3.org/ns/prov#wasInformedBy'
const PROV_USED = 'http://www.w3.org/ns/prov#used'
const PROV_STARTED_AT_TIME = 'http://www.w3.org/ns/prov#startedAtTime'
const DCTERMS_IDENTIFIER = 'http://purl.org/dc/terms/identifier'
const DCTERMS_CREATED = 'http://purl.org/dc/terms/created'
const DCTERMS_DESCRIPTION = 'http://purl.org/dc/terms/description'

export const LABSCAN_NS = 'https://biosample.ca/ns/labscan#'
export const LABSCAN_SAMPLE = `${LABSCAN_NS}Sample`
export const LABSCAN_USAGE_LOG = `${LABSCAN_NS}SampleUsageLog`
const LABSCAN_WELL_TYPE = `${LABSCAN_NS}Well`
const LABSCAN_WELL = `${LABSCAN_NS}well`
const LABSCAN_PLATE_ID = `${LABSCAN_NS}plateId`
const LABSCAN_PLATE_BARCODE = `${LABSCAN_NS}plateBarcode`
const LABSCAN_PLATE_FORMAT = `${LABSCAN_NS}plateFormat`
const LABSCAN_POSITION = `${LABSCAN_NS}position`
const LABSCAN_BARCODE = `${LABSCAN_NS}barcode`
const LABSCAN_SAMPLE_TYPE = `${LABSCAN_NS}sampleType`
const LABSCAN_SAMPLE_NAME = `${LABSCAN_NS}sampleName`
const LABSCAN_STATUS = `${LABSCAN_NS}status`
const LABSCAN_CSV = `${LABSCAN_NS}csv`
const LABSCAN_PURPOSE = `${LABSCAN_NS}purpose`
const LABSCAN_USAGE_SUMMARY = `${LABSCAN_NS}usageSummary`
const LABSCAN_USAGE_SUMMARY_ENTRY_TYPE = `${LABSCAN_NS}UsageSummaryEntry`

export type SampleWell = {
    position?: string
    barcode?: string
    sampleName?: string
    sampleType?: string
    status?: string
}

export type UsageSummaryEntry = {
    createdAt: Date
    purpose: string
    /** The researcher's fuller free-text notes, if they provided any — the only copy of it the biobank ever sees. */
    notes?: string
    researcherWebId: string
    /** The researcher's own usage-log resource, for anyone with deeper access to follow later. */
    usageLogIri?: string
}

export type SampleRecord = {
    iri: string
    resourceUrl: string
    csvUrl?: string
    identifier: string
    createdAt: Date
    description?: string
    plateId?: string
    plateBarcode?: string
    plateFormat?: string
    attributedToWebId: string
    wells: SampleWell[]
    usageSummary: UsageSummaryEntry[]
}

export type CreateSampleInput = {
    containerUrl: string
    attributedToWebId: string
    description?: string
    plateId?: string
    plateBarcode?: string
    plateFormat?: string
    wells: SampleWell[]
    /** Pre-built CSV text (same wells, human-readable) — written alongside the Turtle record. */
    csvContent?: string
}

export type UsageLogRecord = {
    iri: string
    resourceUrl: string
    identifier: string
    startedAtTime: Date
    usedSampleIri: string
    associatedWithWebId: string
    purpose: string
    description?: string
}

export type CreateUsageLogInput = {
    containerUrl: string
    usedSampleIri: string
    associatedWithWebId: string
    purpose: string
    description?: string
}

/** Default location for a biobank's sample records, under their pod's storage root. */
export function defaultSamplesContainer(storageRoot: string): string {
    return new URL('labscan/samples/', normalizeContainerUrl(storageRoot)).toString()
}

/** Default location for a researcher's usage-log records, under their pod's storage root. */
export function defaultUsageLogsContainer(storageRoot: string): string {
    return new URL('labscan/usage-logs/', normalizeContainerUrl(storageRoot)).toString()
}

export function mintSampleId(): string {
    return crypto.randomUUID()
}

export function sampleUrlFor(containerUrl: string, id: string): string {
    return new URL(`${id}.ttl`, normalizeContainerUrl(containerUrl)).toString()
}

/** Converts a raw scanned well result into the shape a Sample record stores. */
export function wellFromScanResult(result: ScanResult): SampleWell {
    return {
        position: result.position,
        barcode: result.barcode ?? undefined,
        sampleName: result.sampleName ?? undefined,
        sampleType: result.sampleType ?? undefined,
        status: result.status,
    }
}

/** Mints a UUID, writes a new labscan:Sample resource (the whole plate + its wells) plus an
 * optional companion CSV, and returns the parsed record. */
export async function createSampleRecord(input: CreateSampleInput, solidFetch: SolidFetch): Promise<SampleRecord> {
    const containerUrl = await ensureContainer(input.containerUrl, solidFetch)
    const id = mintSampleId()
    const resourceUrl = sampleUrlFor(containerUrl, id)
    const subjectUrl = `${resourceUrl}#it`
    const createdAt = new Date()

    let csvUrl: string | undefined
    if (input.csvContent) {
        const csvFile = new File([input.csvContent], `${id}.csv`, { type: 'text/csv' })
        const savedCsv = await overwriteFile(new URL(`${id}.csv`, containerUrl).toString(), csvFile, {
            contentType: 'text/csv',
            fetch: solidFetch,
        })
        csvUrl = getSourceUrl(savedCsv) ?? undefined
    }

    let sample = createThing({ url: subjectUrl })
    sample = addUrl(sample, RDF_TYPE, PROV_ENTITY)
    sample = addUrl(sample, RDF_TYPE, LABSCAN_SAMPLE)
    sample = addStringNoLocale(sample, DCTERMS_IDENTIFIER, id)
    sample = addDatetime(sample, DCTERMS_CREATED, createdAt)
    sample = addUrl(sample, PROV_WAS_ATTRIBUTED_TO, input.attributedToWebId)
    if (input.description) sample = addStringNoLocale(sample, DCTERMS_DESCRIPTION, input.description)
    if (input.plateId) sample = addStringNoLocale(sample, LABSCAN_PLATE_ID, input.plateId)
    if (input.plateBarcode) sample = addStringNoLocale(sample, LABSCAN_PLATE_BARCODE, input.plateBarcode)
    if (input.plateFormat) sample = addStringNoLocale(sample, LABSCAN_PLATE_FORMAT, input.plateFormat)
    if (csvUrl) sample = addUrl(sample, LABSCAN_CSV, csvUrl)

    let dataset = createSolidDataset()

    input.wells.forEach((well, index) => {
        const wellUrl = `${resourceUrl}#well-${index}`
        let wellThing = createThing({ url: wellUrl })
        wellThing = addUrl(wellThing, RDF_TYPE, LABSCAN_WELL_TYPE)
        if (well.position) wellThing = addStringNoLocale(wellThing, LABSCAN_POSITION, well.position)
        if (well.barcode) wellThing = addStringNoLocale(wellThing, LABSCAN_BARCODE, well.barcode)
        if (well.sampleName) wellThing = addStringNoLocale(wellThing, LABSCAN_SAMPLE_NAME, well.sampleName)
        if (well.sampleType) wellThing = addStringNoLocale(wellThing, LABSCAN_SAMPLE_TYPE, well.sampleType)
        if (well.status) wellThing = addStringNoLocale(wellThing, LABSCAN_STATUS, well.status)

        dataset = setThing(dataset, wellThing)
        sample = addUrl(sample, LABSCAN_WELL, wellUrl)
    })

    dataset = setThing(dataset, sample)
    await saveSolidDatasetAt(resourceUrl, dataset, { fetch: solidFetch })

    return {
        iri: subjectUrl,
        resourceUrl,
        csvUrl,
        identifier: id,
        createdAt,
        description: input.description,
        plateId: input.plateId,
        plateBarcode: input.plateBarcode,
        plateFormat: input.plateFormat,
        attributedToWebId: input.attributedToWebId,
        wells: input.wells,
        usageSummary: [],
    }
}

/** Reads a labscan:Sample record (the plate + all its wells) by its full IRI (including the #it fragment). */
export async function readSampleRecord(sampleIri: string, solidFetch: SolidFetch): Promise<SampleRecord> {
    const resourceUrl = sampleIri.split('#')[0]
    const dataset = await getSolidDataset(resourceUrl, { fetch: solidFetch })
    const sample = getThing(dataset, sampleIri)

    if (!sample) {
        throw new Error('Sample record not found at this URL.')
    }

    const identifier = getStringNoLocale(sample, DCTERMS_IDENTIFIER)
    const attributedToWebId = getUrl(sample, PROV_WAS_ATTRIBUTED_TO)
    const createdAt = getDatetime(sample, DCTERMS_CREATED)

    if (!identifier || !attributedToWebId || !createdAt) {
        throw new Error('This resource is missing required Sample fields.')
    }

    const wells: SampleWell[] = getUrlAll(sample, LABSCAN_WELL)
        .map((wellUrl) => getThing(dataset, wellUrl))
        .filter((wellThing): wellThing is NonNullable<typeof wellThing> => wellThing !== null)
        .map((wellThing) => ({
            position: getStringNoLocale(wellThing, LABSCAN_POSITION) ?? undefined,
            barcode: getStringNoLocale(wellThing, LABSCAN_BARCODE) ?? undefined,
            sampleName: getStringNoLocale(wellThing, LABSCAN_SAMPLE_NAME) ?? undefined,
            sampleType: getStringNoLocale(wellThing, LABSCAN_SAMPLE_TYPE) ?? undefined,
            status: getStringNoLocale(wellThing, LABSCAN_STATUS) ?? undefined,
        }))

    const usageSummary: UsageSummaryEntry[] = getUrlAll(sample, LABSCAN_USAGE_SUMMARY)
        .map((entryUrl) => getThing(dataset, entryUrl))
        .filter((entryThing): entryThing is NonNullable<typeof entryThing> => entryThing !== null)
        .map((entryThing) => ({
            createdAt: getDatetime(entryThing, DCTERMS_CREATED) ?? new Date(0),
            purpose: getStringNoLocale(entryThing, LABSCAN_PURPOSE) ?? '',
            notes: getStringNoLocale(entryThing, DCTERMS_DESCRIPTION) ?? undefined,
            researcherWebId: getUrl(entryThing, PROV_WAS_ASSOCIATED_WITH) ?? '',
            usageLogIri: getUrl(entryThing, PROV_WAS_INFORMED_BY) ?? undefined,
        }))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

    return {
        iri: sampleIri,
        resourceUrl,
        csvUrl: getUrl(sample, LABSCAN_CSV) ?? undefined,
        identifier,
        createdAt,
        description: getStringNoLocale(sample, DCTERMS_DESCRIPTION) ?? undefined,
        plateId: getStringNoLocale(sample, LABSCAN_PLATE_ID) ?? undefined,
        plateBarcode: getStringNoLocale(sample, LABSCAN_PLATE_BARCODE) ?? undefined,
        plateFormat: getStringNoLocale(sample, LABSCAN_PLATE_FORMAT) ?? undefined,
        attributedToWebId,
        wells,
        usageSummary,
    }
}

/** Mints a UUID, writes a new labscan:SampleUsageLog resource in the researcher's own pod. */
export async function createUsageLogRecord(input: CreateUsageLogInput, solidFetch: SolidFetch): Promise<UsageLogRecord> {
    const containerUrl = await ensureContainer(input.containerUrl, solidFetch)
    const id = mintSampleId()
    const resourceUrl = new URL(`${id}.ttl`, normalizeContainerUrl(containerUrl)).toString()
    const subjectUrl = `${resourceUrl}#it`
    const startedAtTime = new Date()

    let log = createThing({ url: subjectUrl })
    log = addUrl(log, RDF_TYPE, PROV_ACTIVITY)
    log = addUrl(log, RDF_TYPE, LABSCAN_USAGE_LOG)
    log = addStringNoLocale(log, DCTERMS_IDENTIFIER, id)
    log = addDatetime(log, PROV_STARTED_AT_TIME, startedAtTime)
    log = addUrl(log, PROV_USED, input.usedSampleIri)
    log = addUrl(log, PROV_WAS_ASSOCIATED_WITH, input.associatedWithWebId)
    log = addStringNoLocale(log, LABSCAN_PURPOSE, input.purpose)
    if (input.description) log = addStringNoLocale(log, DCTERMS_DESCRIPTION, input.description)

    const dataset = setThing(createSolidDataset(), log)
    await saveSolidDatasetAt(resourceUrl, dataset, { fetch: solidFetch })

    return {
        iri: subjectUrl,
        resourceUrl,
        identifier: id,
        startedAtTime,
        usedSampleIri: input.usedSampleIri,
        associatedWithWebId: input.associatedWithWebId,
        purpose: input.purpose,
        description: input.description,
    }
}

/**
 * Read-modify-write: appends one usage-summary entry onto a `labscan:Sample` resource the caller
 * owns. Idempotent — skips (and returns `appended: false`) if an entry for the same
 * (researcher, usage-log) pair already exists, so re-running "check for updates" never duplicates.
 */
export async function appendUsageSummary(
    sampleIri: string,
    entry: { purpose: string; notes?: string; researcherWebId: string; usageLogIri?: string },
    solidFetch: SolidFetch,
): Promise<{ appended: boolean; sample: SampleRecord }> {
    const resourceUrl = sampleIri.split('#')[0]
    const dataset0 = await getSolidDataset(resourceUrl, { fetch: solidFetch })
    const sampleThing0 = getThing(dataset0, sampleIri)

    if (!sampleThing0) {
        throw new Error('Sample record not found at this URL.')
    }

    const alreadyPresent = getUrlAll(sampleThing0, LABSCAN_USAGE_SUMMARY).some((entryUrl) => {
        const existing = getThing(dataset0, entryUrl)
        if (!existing) return false
        const sameResearcher = getUrl(existing, PROV_WAS_ASSOCIATED_WITH) === entry.researcherWebId
        const sameLog = entry.usageLogIri ? getUrl(existing, PROV_WAS_INFORMED_BY) === entry.usageLogIri : true
        return sameResearcher && sameLog
    })

    if (alreadyPresent) {
        return { appended: false, sample: await readSampleRecord(sampleIri, solidFetch) }
    }

    const entryUrl = `${resourceUrl}#usage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let entryThing = createThing({ url: entryUrl })
    entryThing = addUrl(entryThing, RDF_TYPE, LABSCAN_USAGE_SUMMARY_ENTRY_TYPE)
    entryThing = addDatetime(entryThing, DCTERMS_CREATED, new Date())
    entryThing = addStringNoLocale(entryThing, LABSCAN_PURPOSE, entry.purpose)
    if (entry.notes) entryThing = addStringNoLocale(entryThing, DCTERMS_DESCRIPTION, entry.notes)
    entryThing = addUrl(entryThing, PROV_WAS_ASSOCIATED_WITH, entry.researcherWebId)
    if (entry.usageLogIri) entryThing = addUrl(entryThing, PROV_WAS_INFORMED_BY, entry.usageLogIri)

    const sampleThing = addUrl(sampleThing0, LABSCAN_USAGE_SUMMARY, entryUrl)

    let dataset = setThing(dataset0, entryThing)
    dataset = setThing(dataset, sampleThing)
    await saveSolidDatasetAt(resourceUrl, dataset, { fetch: solidFetch })

    return { appended: true, sample: await readSampleRecord(sampleIri, solidFetch) }
}

/** Lists every labscan:Sample this user has minted in their own samples container (best-effort — an absent container is treated as "no samples yet", not an error). Caps how many resources it fetches in parallel (same cap as `listPreviousScans`) so a container that's accumulated many records doesn't fire an unbounded burst of concurrent requests at the pod. */
export async function listOwnSamples(containerUrl: string, solidFetch: SolidFetch): Promise<SampleRecord[]> {
    let container
    try {
        container = await getSolidDataset(containerUrl, { fetch: solidFetch })
    } catch {
        return []
    }

    const urls = getContainedResourceUrlAll(container).filter((url) => url.endsWith('.ttl')).slice(0, 25)
    const records = await Promise.all(
        urls.map(async (url): Promise<SampleRecord | null> => {
            try {
                return await readSampleRecord(`${url}#it`, solidFetch)
            } catch {
                return null
            }
        }),
    )

    return records
        .filter((r): r is SampleRecord => r !== null)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

export type ExistingPlate =
    | { source: 'upload'; scan: PreviousScan }
    | { source: 'sample'; sample: SampleRecord }

/**
 * Checks both places a plate could already live in the CURRENT pod: raw manifest uploads
 * (labscan/, plus any other container the caller is about to write into — "Upload to Solid Pod"
 * lets the operator paste an arbitrary file URL, so the canonical labscan/ folder alone can miss
 * earlier uploads made to a different path) and structured Sample records (labscan/samples/,
 * always canonical — Share a Sample never lets the path vary). Pod-scoped only — doesn't care
 * whether the existing record was added by this same LabScan session, another device, or arrived
 * via some other out-of-band transfer into the pod.
 */
export async function findExistingPlate(
    plateBarcode: string,
    storageRoot: string,
    solidFetch: SolidFetch,
    additionalScanContainerUrls: string[] = [],
): Promise<ExistingPlate | null> {
    const scanContainerUrls = [...new Set(
        [defaultLabscanContainer(storageRoot), ...additionalScanContainerUrls].map(normalizeContainerUrl),
    )]

    // A container that has never been written to yet (e.g. a brand-new pod, or a one-off path
    // pasted into "Upload to Solid Pod" that hasn't been used before) doesn't exist — treat that
    // the same as "no scans there yet" rather than letting the 404 abort the whole check.
    const listScansLeniently = async (containerUrl: string): Promise<PreviousScan[]> => {
        try {
            return await listPreviousScans(containerUrl, solidFetch)
        } catch {
            return []
        }
    }

    const [scanLists, samples] = await Promise.all([
        Promise.all(scanContainerUrls.map(listScansLeniently)),
        listOwnSamples(defaultSamplesContainer(storageRoot), solidFetch),
    ])
    const scans = scanLists.flat()

    const matchedSample = findPlateBarcodeMatch(plateBarcode, samples)
    if (matchedSample) return { source: 'sample', sample: matchedSample }

    const matchedScan = findPlateBarcodeMatch(plateBarcode, scans)
    if (matchedScan) return { source: 'upload', scan: matchedScan }

    return null
}
