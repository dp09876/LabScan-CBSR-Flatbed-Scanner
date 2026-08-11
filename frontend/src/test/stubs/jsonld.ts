// Stub for `jsonld` under Vitest: the real package pulls in @digitalbazaar/http-client, which
// uses a legacy require('esm')(module) CJS/ESM shim incompatible with Vite's module loader.
// @inrupt/solid-client only calls `jsonld.toRDF` when actually parsing a JSON-LD resource — a
// path our tests (Turtle containers/resources, plain-JSON manifest fetches) never exercise.
export async function toRDF(): Promise<never> {
    throw new Error('jsonld is stubbed out in tests')
}
