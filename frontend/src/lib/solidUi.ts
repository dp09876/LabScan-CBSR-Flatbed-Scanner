import { FetchError, getResourceInfoWithAcl } from '@inrupt/solid-client'
import type { WithAcl, WithServerResourceInfo } from '@inrupt/solid-client'

export const SOLID_ISSUER_STORAGE_KEY = 'labscanSolidIssuer'
export const SOLID_WEBID_STORAGE_KEY = 'labscanSolidWebId'
export const SOLID_FILE_PATH_STORAGE_KEY = 'labscanSolidFilePath'

export function getStoredPreference(key: string, fallback = '') {
    return localStorage.getItem(key) || fallback
}

export function getErrorMessage(error: unknown, fallback: string) {
    return error instanceof Error ? error.message : fallback
}

export function normalizeIssuerUrl(url: string): string {
    const parsed = new URL(url.trim())
    if (parsed.hash) parsed.hash = ''
    if (parsed.search) parsed.search = ''
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    return parsed.pathname === '/' ? parsed.origin : parsed.toString()
}

export function getSolidStatusColor(status: string): string {
    return status.includes('Connected') || status.includes('Connecting') ? '#00e5b0' : '#ff4d6a'
}

/**
 * Fetches a Pod resource through the app's OWN authenticated session and hands the browser the
 * bytes directly — never link straight to a Pod URL. A plain `<a href>` to a Pod resource opens a
 * normal, unauthenticated browser tab with no idea about the app's Solid session, so a
 * WAC-protected resource 401s/403s there even though the app itself can read it fine. Pass
 * `downloadAs` to trigger a file download instead of opening the content in a new tab.
 */
export async function openAuthenticatedResource(
    url: string,
    solidFetch: typeof fetch,
    downloadAs?: string,
): Promise<void> {
    const res = await solidFetch(url)
    if (!res.ok) {
        throw new Error(`Could not fetch this resource (${res.status}).`)
    }
    const blob = await res.blob()
    const objectUrl = URL.createObjectURL(blob)

    if (downloadAs) {
        const a = document.createElement('a')
        a.href = objectUrl
        a.download = downloadAs
        a.click()
    } else {
        window.open(objectUrl, '_blank')
    }

    setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000)
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * `getResourceInfoWithAcl` (a plain HEAD) has been observed to fail with a spurious `401` on
 * solidcommunity.net against a resource written moments earlier in the same request sequence —
 * even though the same authenticated fetch succeeded on the previous resource. Retrying
 * (deliberately serial, not parallel, so it doesn't pile more load onto whatever is transiently
 * unhappy) clears it. A genuine, persistent auth failure still fails after the retries.
 */
export async function getResourceInfoWithAclRetrying(
    resourceUrl: string,
    solidFetch: typeof fetch,
    attempts = 3,
): Promise<WithServerResourceInfo & WithAcl> {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return await getResourceInfoWithAcl(resourceUrl, { fetch: solidFetch })
        } catch (error) {
            const isLastAttempt = attempt === attempts
            const isTransientAuthError = error instanceof FetchError && (error.statusCode === 401 || error.statusCode === 403)
            if (isLastAttempt || !isTransientAuthError) throw error
            await sleep(400 * attempt)
        }
    }
    // Unreachable — the loop above always either returns or throws.
    throw new Error('Could not fetch resource info.')
}
