// Linked Data Notifications (LDN) — lets the biobank tell a researcher/patient "a sample was
// shared with you" without writing into their Pod, and lets a researcher tell the biobank "I
// logged usage" the same way. Each party only ever writes to their OWN inbox (or their own
// profile, to bootstrap it) — never someone else's.
//
// Both the sender and receiver here are this same app (project-authored notifications, fixed
// shape), so this deliberately does NOT do general JSON-LD/RDF parsing — just defensive shape
// validation on a known-flat AS2 Announce object. A full JSON-LD documentLoader (to safely
// resolve arbitrary third-party @context URLs) would be the right call for consuming LDN from
// OTHER apps; it isn't needed for LabScan-to-LabScan notifications.
import {
    addUrl,
    getContainedResourceUrlAll,
    getSolidDataset,
    getSourceUrl,
    getThing,
    getUrl,
    saveFileInContainer,
    saveSolidDatasetAt,
    setThing,
} from '@inrupt/solid-client'
import {
    discoverSolidProfile,
    ensureContainer,
    normalizeContainerUrl,
    type SolidFetch,
} from './solidLabscan'

const LDP_INBOX = 'http://www.w3.org/ns/ldp#inbox'
const AS2_CONTEXT = 'https://www.w3.org/ns/activitystreams'

export type AnnounceActivity = {
    '@context': string[]
    '@type': 'Announce'
    actor: { '@id': string }
    object: { '@id': string; '@type'?: string }
    context?: { '@id': string }
    summary?: string
    /** Longer free text — AS2's `content` term, distinct from the short `summary`. */
    content?: string
    published: string
}

export type ParsedAnnounce = {
    notificationUrl: string
    actorWebId: string
    objectIri: string
    /** The AS2 `context` field — used by the usage-logged notification to point at the researcher's own usage-log resource. */
    context?: string
    summary?: string
    content?: string
    published?: string
}

/** Read-only: looks up `ldp:inbox` on someone's WebID profile. Never writes. */
export async function discoverInbox(webId: string, solidFetch: SolidFetch): Promise<string | null> {
    const profile = await getSolidDataset(webId, { fetch: solidFetch })
    const me = getThing(profile, webId)
    if (!me) return null
    return getUrl(me, LDP_INBOX)
}

/**
 * Bootstraps and returns the CALLER's OWN inbox — creates the container and links it into their
 * own profile if absent. Only ever call this with the currently-authenticated user's WebID.
 */
export async function ensureOwnInbox(webId: string, solidFetch: SolidFetch): Promise<string> {
    const profile = await getSolidDataset(webId, { fetch: solidFetch })
    const me = getThing(profile, webId)
    const profileUrl = getSourceUrl(profile)

    if (!me || !profileUrl) {
        throw new Error('Could not find your WebID profile subject.')
    }

    const existingInbox = getUrl(me, LDP_INBOX)
    if (existingInbox) return existingInbox

    const { storages } = await discoverSolidProfile(webId, solidFetch)
    const inboxContainer = await ensureContainer(new URL('inbox/', normalizeContainerUrl(storages[0])).toString(), solidFetch)

    const updatedProfile = setThing(profile, addUrl(me, LDP_INBOX, inboxContainer))
    await saveSolidDatasetAt(profileUrl, updatedProfile, { fetch: solidFetch })

    return inboxContainer
}

/** POSTs an AS2 Announce into a container (the server mints the notification's URL). */
export async function announceToInbox(inboxUrl: string, activity: AnnounceActivity, solidFetch: SolidFetch): Promise<string> {
    const file = new File([JSON.stringify(activity)], 'notification.jsonld', { type: 'application/ld+json' })
    const saved = await saveFileInContainer(inboxUrl, file, { fetch: solidFetch })
    const url = getSourceUrl(saved)
    if (!url) {
        throw new Error('Could not determine the notification URL after posting.')
    }
    return url
}

/** "A sample was shared with you" — biobank → researcher, and biobank → patient. */
export function buildSampleSharedAnnounce(actorWebId: string, sampleIri: string, summary: string): AnnounceActivity {
    return {
        '@context': [AS2_CONTEXT],
        '@type': 'Announce',
        actor: { '@id': actorWebId },
        object: { '@id': sampleIri },
        summary,
        published: new Date().toISOString(),
    }
}

/**
 * "I logged usage of your sample" — researcher → biobank. `usageLogIri` is the researcher's own
 * record. `notes` (optional) is the researcher's fuller free-text description, carried in AS2
 * `content` alongside the short `summary` (the purpose line) — this is the only copy of the notes
 * the biobank ever sees; the researcher's own usage-log resource stays private to them.
 */
export function buildUsageLoggedAnnounce(
    actorWebId: string,
    sampleIri: string,
    usageLogIri: string,
    summary: string,
    notes?: string,
): AnnounceActivity {
    return {
        '@context': [AS2_CONTEXT],
        '@type': 'Announce',
        actor: { '@id': actorWebId },
        object: { '@id': sampleIri },
        context: { '@id': usageLogIri },
        summary,
        ...(notes ? { content: notes } : {}),
        published: new Date().toISOString(),
    }
}

/** Lists and safely parses every AS2 Announce sitting in an inbox container, most recent last. */
export async function listInboxNotifications(inboxUrl: string, solidFetch: SolidFetch): Promise<ParsedAnnounce[]> {
    const container = await getSolidDataset(inboxUrl, { fetch: solidFetch })
    const urls = getContainedResourceUrlAll(container).slice(-25)

    const results = await Promise.all(
        urls.map(async (url): Promise<ParsedAnnounce | null> => {
            try {
                const res = await solidFetch(url)
                if (!res.ok) return null
                const json: unknown = await res.json()
                return parseAnnounce(json, url)
            } catch {
                return null
            }
        }),
    )

    return results.filter((r): r is ParsedAnnounce => r !== null)
}

function parseAnnounce(json: unknown, notificationUrl: string): ParsedAnnounce | null {
    if (!isRecord(json)) return null

    const type = json['@type']
    const isAnnounce = type === 'Announce' || (Array.isArray(type) && type.includes('Announce'))
    if (!isAnnounce) return null

    const actor = json.actor
    const object = json.object
    const actorWebId = isRecord(actor) && typeof actor['@id'] === 'string' ? actor['@id'] : undefined
    const objectIri = isRecord(object) && typeof object['@id'] === 'string' ? object['@id'] : undefined
    if (!actorWebId || !objectIri || !isHttpUrl(actorWebId) || !isHttpUrl(objectIri)) return null

    const contextField = json.context
    const context = isRecord(contextField) && typeof contextField['@id'] === 'string' ? contextField['@id'] : undefined

    return {
        notificationUrl,
        actorWebId,
        objectIri,
        context,
        summary: typeof json.summary === 'string' ? json.summary : undefined,
        content: typeof json.content === 'string' ? json.content : undefined,
        published: typeof json.published === 'string' ? json.published : undefined,
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

function isHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
        return false
    }
}
