export const SOLID_ISSUER_STORAGE_KEY = 'labscanSolidIssuer'
export const SOLID_FILE_PATH_STORAGE_KEY = 'labscanSolidFilePath'
export const DEFAULT_SOLID_ISSUER = 'https://solidcommunity.net'
export const SOLID_PROVIDER_OPTIONS = [
    { name: 'Solid Community', issuer: 'https://solidcommunity.net' },
    { name: 'Inrupt PodSpaces', issuer: 'https://login.inrupt.com' },
    { name: 'Use custom server', issuer: 'custom' },
]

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
