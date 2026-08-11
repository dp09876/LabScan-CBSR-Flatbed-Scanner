import {
    addUrl,
    createAcl,
    createAclFromFallbackAcl,
    createContainerAt,
    createSolidDataset,
    createThing,
    getContainedResourceUrlAll,
    getResourceAcl,
    getSolidDataset,
    getSourceUrl,
    getStringNoLocale,
    getThing,
    getThingAll,
    getUrl,
    getUrlAll,
    hasAccessibleAcl,
    hasFallbackAcl,
    hasResourceAcl,
    overwriteFile,
    saveAclFor,
    saveSolidDatasetAt,
    setAgentDefaultAccess,
    setAgentResourceAccess,
    setThing,
} from '@inrupt/solid-client'
import { getResourceInfoWithAclRetrying, normalizeIssuerUrl } from './solidUi'

export type SolidFetch = typeof fetch

export type TimestampInfo = {
    createdAt: string
    timeZone: string
    timeZoneOffset: string
}

export type ScanResult = {
    plateId?: string
    plateBarcode?: string
    position?: string
    status?: string
    barcode?: string | null
    sampleName?: string | null
    sampleType?: string | null
}

export type ScanUploadInput = {
    containerUrl: string
    baseName: string
    projectName: string
    scannerName: string
    plateFormat: string
    plateBarcode: string
    operatorWebId: string
    results: ScanResult[]
    timestamp: TimestampInfo
    csvContent: string
    jsonContent: string
}

export type UploadedScanFiles = {
    csv: string
    json: string
    manifestJsonLd: string
    aclStatus: AclOutcome
}

export type AclOutcome = 'applied' | 'unsupported-acp' | 'error'

export type PreviousScan = {
    url: string
    name: string
    createdAt?: string
    csv?: string
    json?: string
    plateBarcode?: string
}

const SOLID_OIDC_ISSUER = 'http://www.w3.org/ns/solid/terms#oidcIssuer'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const PIM_STORAGE = 'http://www.w3.org/ns/pim/space#storage'
const SOLID_PUBLIC_TYPE_INDEX = 'http://www.w3.org/ns/solid/terms#publicTypeIndex'
const SOLID_FOR_CLASS = 'http://www.w3.org/ns/solid/terms#forClass'
const SOLID_INSTANCE_CONTAINER = 'http://www.w3.org/ns/solid/terms#instanceContainer'
const SOLID_TYPE_INDEX = 'http://www.w3.org/ns/solid/terms#TypeIndex'
const SOLID_LISTED_DOCUMENT = 'http://www.w3.org/ns/solid/terms#ListedDocument'
const SOLID_TYPE_REGISTRATION = 'http://www.w3.org/ns/solid/terms#TypeRegistration'
const SCHEMA_DATASET = 'https://schema.org/Dataset'

export function normalizeContainerUrl(url: string): string {
    const parsed = new URL(url.trim())
    if (parsed.hash) parsed.hash = ''
    if (parsed.search) parsed.search = ''
    if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
    return parsed.toString()
}

export function defaultLabscanContainer(storageRoot: string): string {
    return new URL('labscan/', normalizeContainerUrl(storageRoot)).toString()
}

/**
 * WebID-first login discovery: dereferences the given WebID (unauthenticated — profile documents
 * are public) and reads its `solid:oidcIssuer` so the caller can start an OIDC login without ever
 * asking the user to know or pick their pod provider's issuer URL. Works against any conformant
 * Solid server, not a hardcoded provider list — that's the whole point of Solid's WebID/pod
 * decoupling: the profile document declares its own issuer.
 */
export async function resolveOidcIssuer(webId: string): Promise<string> {
    const parsed = new URL(webId.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Enter a valid WebID URL, starting with https://.')
    }

    let profile
    try {
        profile = await getSolidDataset(webId)
    } catch {
        throw new Error('Could not read that WebID. Check the URL and that the profile is public.')
    }

    const me = getThing(profile, webId)
    if (!me) {
        throw new Error('Could not find your WebID profile subject.')
    }

    const issuers = unique(getUrlAll(me, SOLID_OIDC_ISSUER))
    if (issuers.length === 0) {
        throw new Error('This WebID does not declare a Solid identity provider (oidc issuer).')
    }

    return normalizeIssuerUrl(issuers[0])
}

export async function discoverSolidProfile(webId: string, solidFetch: SolidFetch): Promise<{
    storages: string[]
    defaultContainerUrl: string
    displayName: string
}> {
    const profile = await getSolidDataset(webId, { fetch: solidFetch })
    const me = getThing(profile, webId)

    if (!me) {
        throw new Error('Could not find your WebID profile subject.')
    }

    const storages = unique(getUrlAll(me, PIM_STORAGE).map(normalizeContainerUrl))

    if (storages.length === 0) {
        throw new Error('Your WebID profile does not advertise a Solid storage location.')
    }

    const displayName =
        getStringNoLocale(me, 'http://xmlns.com/foaf/0.1/name') ||
        getStringNoLocale(me, 'https://schema.org/name') ||
        getStringNoLocale(me, 'http://www.w3.org/2006/vcard/ns#fn') ||
        webId

    return {
        storages,
        defaultContainerUrl: defaultLabscanContainer(storages[0]),
        displayName,
    }
}

export async function ensureContainer(containerUrl: string, solidFetch: SolidFetch): Promise<string> {
    const normalized = normalizeContainerUrl(containerUrl)

    try {
        await getSolidDataset(normalized, { fetch: solidFetch })
        return normalized
    } catch (error) {
        if (!isHttpStatus(error, 404)) {
            throw error
        }
    }

    const parentContainerUrl = getParentContainerUrl(normalized)
    if (parentContainerUrl && parentContainerUrl !== normalized) {
        await ensureContainer(parentContainerUrl, solidFetch)
    }

    await createContainerAt(normalized, { fetch: solidFetch })
    return normalized
}

/**
 * Fail-closed backstop for the labscan container: explicitly grants only the owner Read/Write/
 * Control, on both the container itself (`acl:accessTo`) and its `acl:default`, so scan files
 * written inside inherit owner-only access instead of whatever the server's default would
 * otherwise be. Never touches any other agent's grant — per-resource sharing (`grantReadAccess`
 * in `sampleAccess.ts`) is a separate, explicit step for data the user chooses to share.
 *
 * Runs every upload, not just on first container creation, so pods created by older app versions
 * (before this existed) get locked down retroactively too.
 */
export async function ensureOwnerPrivateAcl(
    containerUrl: string,
    ownerWebId: string,
    solidFetch: SolidFetch,
): Promise<AclOutcome> {
    try {
        const withAcl = await getResourceInfoWithAclRetrying(containerUrl, solidFetch)

        if (!hasAccessibleAcl(withAcl)) {
            // Access Control Policy servers (e.g. Inrupt PodSpaces) don't expose a WAC ACL here —
            // this app cannot write ACP policies yet (see sampleAccess.ts). Their own storage
            // defaults keep a user's own containers private, but we surface this rather than
            // silently claim the container was locked down.
            return 'unsupported-acp'
        }

        let aclDataset = hasResourceAcl(withAcl)
            ? getResourceAcl(withAcl)
            : hasFallbackAcl(withAcl)
                ? createAclFromFallbackAcl(withAcl)
                : createAcl(withAcl)

        const ownerOnly = { read: true, append: true, write: true, control: true }
        aclDataset = setAgentResourceAccess(aclDataset, ownerWebId, ownerOnly)
        aclDataset = setAgentDefaultAccess(aclDataset, ownerWebId, ownerOnly)

        await saveAclFor(withAcl, aclDataset, { fetch: solidFetch })
        return 'applied'
    } catch {
        return 'error'
    }
}

export async function uploadScanToSolid(input: ScanUploadInput, solidFetch: SolidFetch): Promise<UploadedScanFiles> {
    const containerUrl = await ensureContainer(input.containerUrl, solidFetch)

    // Lock the container down before writing anything into it, so there is never a window where
    // scan data sits under an unconfirmed access policy.
    const aclStatus = await ensureOwnerPrivateAcl(containerUrl, input.operatorWebId, solidFetch)

    const csvFile = new File([input.csvContent], `${input.baseName}.csv`, { type: 'text/csv' })
    const jsonFile = new File([input.jsonContent], `${input.baseName}.json`, { type: 'application/json' })

    const csvUrl = new URL(encodeURIComponent(csvFile.name), containerUrl).toString()
    const jsonUrl = new URL(encodeURIComponent(jsonFile.name), containerUrl).toString()

    const [savedCsv, savedJson] = await Promise.all([
        overwriteFile(csvUrl, csvFile, { contentType: 'text/csv', fetch: solidFetch }),
        overwriteFile(jsonUrl, jsonFile, { contentType: 'application/json', fetch: solidFetch }),
    ])

    const fileUrls = {
        csv: getSourceUrl(savedCsv),
        json: getSourceUrl(savedJson),
    }
    const manifest = buildManifest(input, fileUrls)
    const manifestJsonLdFile = new File([JSON.stringify(manifest, null, 2)], `${input.baseName}_manifest.jsonld`, {
        type: 'application/ld+json',
    })
    const manifestJsonLdUrl = new URL(encodeURIComponent(manifestJsonLdFile.name), containerUrl).toString()

    const savedManifestJsonLd = await overwriteFile(manifestJsonLdUrl, manifestJsonLdFile, {
        contentType: 'application/ld+json',
        fetch: solidFetch,
    })

    return {
        ...fileUrls,
        manifestJsonLd: getSourceUrl(savedManifestJsonLd),
        aclStatus,
    }
}

export async function registerInPublicTypeIndex(
    webId: string,
    forClassIri: string,
    instanceContainerUrl: string,
    solidFetch: SolidFetch,
): Promise<'registered' | 'already-registered' | 'skipped'> {
    try {
        const profile = await getSolidDataset(webId, { fetch: solidFetch })
        const me = getThing(profile, webId)
        const profileUrl = getSourceUrl(profile)

        if (!me || !profileUrl) return 'skipped'

        let indexUrl = getUrl(me, SOLID_PUBLIC_TYPE_INDEX)

        if (!indexUrl) {
            const storageRoot = getUrlAll(me, PIM_STORAGE)[0]
            if (!storageRoot) return 'skipped'

            const settingsContainer = await ensureContainer(new URL('settings/', normalizeContainerUrl(storageRoot)).toString(), solidFetch)
            indexUrl = new URL('publicTypeIndex.ttl', settingsContainer).toString()

            const indexDoc = createSolidDataset()
            const indexThing = addUrl(addUrl(createThing({ url: indexUrl }), RDF_TYPE, SOLID_TYPE_INDEX), RDF_TYPE, SOLID_LISTED_DOCUMENT)
            await saveSolidDatasetAt(indexUrl, setThing(indexDoc, indexThing), { fetch: solidFetch })

            const updatedProfile = setThing(profile, addUrl(me, SOLID_PUBLIC_TYPE_INDEX, indexUrl))
            await saveSolidDatasetAt(profileUrl, updatedProfile, { fetch: solidFetch })
        }

        const index = await getSolidDataset(indexUrl, { fetch: solidFetch })
        const alreadyRegistered = getThingAll(index).some((thing) => {
            return (
                getUrl(thing, SOLID_FOR_CLASS) === forClassIri &&
                normalizeContainerUrl(getUrl(thing, SOLID_INSTANCE_CONTAINER) || '') === normalizeContainerUrl(instanceContainerUrl)
            )
        })

        if (alreadyRegistered) return 'already-registered'

        const registrationUrl = `${indexUrl}#labscan-${Date.now()}`
        const registration = addUrl(
            addUrl(
                addUrl(createThing({ url: registrationUrl }), RDF_TYPE, SOLID_TYPE_REGISTRATION),
                SOLID_FOR_CLASS,
                forClassIri,
            ),
            SOLID_INSTANCE_CONTAINER,
            normalizeContainerUrl(instanceContainerUrl),
        )

        await saveSolidDatasetAt(indexUrl, setThing(index, registration), { fetch: solidFetch })
        return 'registered'
    } catch {
        return 'skipped'
    }
}

export async function registerLabscanContainerInPublicTypeIndex(
    webId: string,
    containerUrl: string,
    solidFetch: SolidFetch,
): Promise<'registered' | 'already-registered' | 'skipped'> {
    return registerInPublicTypeIndex(webId, SCHEMA_DATASET, containerUrl, solidFetch)
}

export async function listPreviousScans(containerUrl: string, solidFetch: SolidFetch): Promise<PreviousScan[]> {
    const normalized = normalizeContainerUrl(containerUrl)
    const container = await getSolidDataset(normalized, { fetch: solidFetch })
    const manifestUrls = getContainedResourceUrlAll(container)
        .filter((url) => isSafeContainedResource(normalized, url))
        .filter((url) => url.endsWith('_manifest.jsonld'))
        .slice(0, 25)

    const scans: Array<PreviousScan | null> = await Promise.all(
        manifestUrls.map(async (url): Promise<PreviousScan | null> => {
            try {
                const response = await solidFetch(url)
                if (!response.ok) return null
                const manifest = await response.json()

                return {
                    url,
                    name: String(manifest.name || manifest.project || 'LabScan scan'),
                    createdAt: typeof manifest.dateCreated === 'string' ? manifest.dateCreated : undefined,
                    csv: firstContentUrl(manifest.distribution, 'text/csv'),
                    json: firstContentUrl(manifest.distribution, 'application/json'),
                    plateBarcode: typeof manifest.labscanPlateBarcode === 'string' ? manifest.labscanPlateBarcode : undefined,
                }
            } catch {
                return null
            }
        }),
    )

    return scans.filter((scan): scan is PreviousScan => scan !== null)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

/** Finds the first candidate whose plateBarcode matches the scanned plate's (exact, after trim).
 * Works against any shape carrying a plateBarcode — e.g. PreviousScan[] or SampleRecord[]. */
export function findPlateBarcodeMatch<T extends { plateBarcode?: string }>(
    plateBarcode: string,
    candidates: T[],
): T | null {
    const target = plateBarcode.trim()
    if (!target) return null
    return candidates.find((candidate) => candidate.plateBarcode?.trim() === target) ?? null
}

function buildManifest(input: ScanUploadInput, urls: { csv: string; json: string }) {
    const decoded = input.results.filter((result) => result.status === 'success').length
    const errors = input.results.filter((result) => result.status === 'error').length
    const empty = input.results.filter((result) => result.status === 'empty').length

    return {
        '@context': {
            schema: 'https://schema.org/',
            labscan: 'https://biosample.ca/ns/labscan#',
        },
        '@type': 'schema:Dataset',
        identifier: input.baseName,
        name: input.projectName || input.baseName,
        dateCreated: input.timestamp.createdAt,
        creator: { '@id': input.operatorWebId },
        instrument: input.scannerName,
        labscanPlateFormat: input.plateFormat,
        labscanPlateBarcode: input.plateBarcode,
        variableMeasured: ['plateId', 'plateBarcode', 'well', 'barcode', 'sampleName', 'sampleType', 'status'],
        labscanSummary: {
            total: input.results.length,
            decoded,
            errors,
            empty,
        },
        distribution: [
            { '@type': 'schema:DataDownload', encodingFormat: 'text/csv', contentUrl: urls.csv },
            { '@type': 'schema:DataDownload', encodingFormat: 'application/json', contentUrl: urls.json },
        ],
    }
}

function firstContentUrl(distribution: unknown, encodingFormat: string): string | undefined {
    if (!Array.isArray(distribution)) return undefined

    const match = distribution.find((item) => {
        return isRecord(item) && item.encodingFormat === encodingFormat && typeof item.contentUrl === 'string'
    })

    return isRecord(match) && typeof match.contentUrl === 'string' ? match.contentUrl : undefined
}

function isSafeContainedResource(containerUrl: string, resourceUrl: string): boolean {
    try {
        const container = new URL(normalizeContainerUrl(containerUrl))
        const resource = new URL(resourceUrl)
        return (
            resource.protocol.startsWith('http') &&
            resource.origin === container.origin &&
            resource.pathname.startsWith(container.pathname) &&
            resource.pathname.length > container.pathname.length
        )
    } catch {
        return false
    }
}

function isHttpStatus(error: unknown, status: number): boolean {
    return isRecord(error) && isRecord(error.response) && error.response.status === status
}

function getParentContainerUrl(containerUrl: string): string | null {
    const parsed = new URL(normalizeContainerUrl(containerUrl))
    const pathParts = parsed.pathname.split('/').filter(Boolean)

    if (pathParts.length === 0) return null

    pathParts.pop()
    parsed.pathname = pathParts.length > 0 ? `/${pathParts.join('/')}/` : '/'
    parsed.hash = ''
    parsed.search = ''
    return parsed.toString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

function unique(values: string[]): string[] {
    return [...new Set(values)]
}
