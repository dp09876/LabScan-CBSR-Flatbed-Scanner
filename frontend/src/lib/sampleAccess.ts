// Grants a single WebID read-only access to a sample record.
//
// This uses the low-level WAC `acl/*` functions, NOT @inrupt/solid-client's `access` "universal"
// module. The universal module's `setAgentAccess` was tried first and found to throw on a
// resource whose `.acl` doesn't exist yet (the normal case for a freshly-minted resource):
// internally it calls `fetchAcr()` to probe whether the resource is ACP- or WAC-governed, and
// that probe does an UNGUARDED `getResourceInfo()` on the resource's own (not-yet-existing) `.acl`
// URL — a 404 there throws a FetchError instead of being treated as "no ACL yet, WAC applies."
// (Traced in @inrupt/solid-client@1.23.1: access/universal_v1.mjs -> acp/acp.mjs `fetchAcr`.)
// The low-level `acl/*` functions never call that ACP-probe path, so they don't hit this bug —
// this is the documented v1-limitation fallback from the implementation plan, now the primary path.
//
// Also use `getResourceInfoWithAcl`, NOT `getSolidDatasetWithAcl`, as the entry point.
// `getSolidDatasetWithAcl` fetches the resource itself as RDF and tries to PARSE its body as a
// SolidDataset — fine for the Turtle sample record, but a CSV companion file isn't RDF, and
// asking the server to content-negotiate/parse it as one produced a real `501` from
// solidcommunity.net. `getResourceInfoWithAcl` only does a `HEAD` for metadata + ACL discovery
// and never touches the body, so it works uniformly for both the Turtle record and the CSV.
import {
    createAcl,
    createAclFromFallbackAcl,
    getResourceAcl,
    hasAccessibleAcl,
    hasFallbackAcl,
    hasResourceAcl,
    saveAclFor,
    setAgentResourceAccess,
} from '@inrupt/solid-client'
import { getErrorMessage, getResourceInfoWithAclRetrying } from './solidUi'
import type { SolidFetch } from './solidLabscan'

export type ShareOutcome =
    | { status: 'granted' }
    | { status: 'unsupported-acp'; message: string }
    | { status: 'error'; message: string }

/**
 * Adds a Read-only grant for `granteeWebId` on `resourceUrl`, and explicitly (re-)asserts the
 * owner's own Read/Write/Control on the same ACL — the fail-closed pattern: never rely purely on
 * inherited/default permissions, and never risk creating an ACL that locks the owner out. Never
 * touches any other agent's grant.
 */
export async function grantReadAccess(
    resourceUrl: string,
    ownerWebId: string,
    granteeWebId: string,
    solidFetch: SolidFetch,
): Promise<ShareOutcome> {
    try {
        const withAcl = await getResourceInfoWithAclRetrying(resourceUrl, solidFetch)

        if (!hasAccessibleAcl(withAcl)) {
            return {
                status: 'unsupported-acp',
                message:
                    'This Pod does not expose a Web Access Control ACL for this resource — it may use ' +
                    'Access Control Policies (e.g. Inrupt PodSpaces) in a way this app cannot manage yet. ' +
                    'Share access to this sample another way for now.',
            }
        }

        let aclDataset = hasResourceAcl(withAcl)
            ? getResourceAcl(withAcl)
            : hasFallbackAcl(withAcl)
                ? createAclFromFallbackAcl(withAcl)
                : createAcl(withAcl)

        // Fail-closed: assert the owner's full access explicitly rather than trusting inheritance —
        // load-bearing when `createAcl` built a fresh, otherwise-empty ACL (no fallback found).
        aclDataset = setAgentResourceAccess(aclDataset, ownerWebId, { read: true, append: true, write: true, control: true })
        aclDataset = setAgentResourceAccess(aclDataset, granteeWebId, { read: true, append: false, write: false, control: false })

        await saveAclFor(withAcl, aclDataset, { fetch: solidFetch })
        return { status: 'granted' }
    } catch (error) {
        return { status: 'error', message: getErrorMessage(error, 'Could not grant access to this sample.') }
    }
}
