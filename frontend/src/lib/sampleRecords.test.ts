import { describe, expect, it } from 'vitest'
import { findExistingPlate } from './sampleRecords'

const STORAGE_ROOT = 'https://pod.example/'
const LABSCAN_CONTAINER = `${STORAGE_ROOT}labscan/`
const SAMPLES_CONTAINER = `${STORAGE_ROOT}labscan/samples/`
const MANIFEST_URL = `${LABSCAN_CONTAINER}scan1_manifest.jsonld`
const SAMPLE_RESOURCE_URL = `${SAMPLES_CONTAINER}abc123.ttl`

function containerTurtle(containerUrl: string, memberUrl: string) {
    return `<${containerUrl}> <http://www.w3.org/ns/ldp#contains> <${memberUrl}> .`
}

function sampleTurtle(resourceUrl: string, plateBarcode: string) {
    return `
        @prefix labscan: <https://biosample.ca/ns/labscan#> .
        @prefix dcterms: <http://purl.org/dc/terms/> .
        @prefix prov: <http://www.w3.org/ns/prov#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        <${resourceUrl}#it> a prov:Entity, labscan:Sample ;
            dcterms:identifier "abc123" ;
            dcterms:created "2026-01-01T00:00:00.000Z"^^xsd:dateTime ;
            prov:wasAttributedTo <https://biobank.example/profile/card#me> ;
            labscan:plateBarcode "${plateBarcode}" .
    `
}

type MockResource = { body: string; contentType: string }

function makeSolidFetch(resources: Record<string, MockResource>): typeof fetch {
    return (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        const resource = resources[url]
        const response = resource
            ? new Response(resource.body, { status: 200, headers: { 'content-type': resource.contentType } })
            : new Response('', { status: 404 })
        // @inrupt/solid-client derives a resource's own IRI from `response.url` (constructed
        // Response objects leave it '' since it's normally set by the real fetch() redirect chain).
        Object.defineProperty(response, 'url', { value: url })
        return response
    }) as typeof fetch
}

const emptyContainers: Record<string, MockResource> = {
    [LABSCAN_CONTAINER]: { body: '', contentType: 'text/turtle' },
    [SAMPLES_CONTAINER]: { body: '', contentType: 'text/turtle' },
}

describe('findExistingPlate', () => {
    it('returns null when the plate is in neither container', async () => {
        const solidFetch = makeSolidFetch(emptyContainers)
        const result = await findExistingPlate('PLATE-001', STORAGE_ROOT, solidFetch)
        expect(result).toBeNull()
    })

    it('finds a match among raw manifest uploads', async () => {
        const solidFetch = makeSolidFetch({
            [LABSCAN_CONTAINER]: { body: containerTurtle(LABSCAN_CONTAINER, MANIFEST_URL), contentType: 'text/turtle' },
            [SAMPLES_CONTAINER]: { body: '', contentType: 'text/turtle' },
            [MANIFEST_URL]: {
                body: JSON.stringify({ name: 'scan1', dateCreated: '2026-01-01T00:00:00.000Z', labscanPlateBarcode: 'PLATE-001', distribution: [] }),
                contentType: 'application/ld+json',
            },
        })

        const result = await findExistingPlate('PLATE-001', STORAGE_ROOT, solidFetch)
        expect(result).toEqual({ source: 'upload', scan: expect.objectContaining({ plateBarcode: 'PLATE-001' }) })
    })

    it('finds a match among structured Sample records', async () => {
        const solidFetch = makeSolidFetch({
            [LABSCAN_CONTAINER]: { body: '', contentType: 'text/turtle' },
            [SAMPLES_CONTAINER]: { body: containerTurtle(SAMPLES_CONTAINER, SAMPLE_RESOURCE_URL), contentType: 'text/turtle' },
            [SAMPLE_RESOURCE_URL]: { body: sampleTurtle(SAMPLE_RESOURCE_URL, 'PLATE-001'), contentType: 'text/turtle' },
        })

        const result = await findExistingPlate('PLATE-001', STORAGE_ROOT, solidFetch)
        expect(result).toEqual({ source: 'sample', sample: expect.objectContaining({ plateBarcode: 'PLATE-001' }) })
    })

    it('prefers the Sample-record match when the barcode exists in both containers', async () => {
        const solidFetch = makeSolidFetch({
            [LABSCAN_CONTAINER]: { body: containerTurtle(LABSCAN_CONTAINER, MANIFEST_URL), contentType: 'text/turtle' },
            [SAMPLES_CONTAINER]: { body: containerTurtle(SAMPLES_CONTAINER, SAMPLE_RESOURCE_URL), contentType: 'text/turtle' },
            [MANIFEST_URL]: {
                body: JSON.stringify({ name: 'scan1', dateCreated: '2026-01-01T00:00:00.000Z', labscanPlateBarcode: 'PLATE-001', distribution: [] }),
                contentType: 'application/ld+json',
            },
            [SAMPLE_RESOURCE_URL]: { body: sampleTurtle(SAMPLE_RESOURCE_URL, 'PLATE-001'), contentType: 'text/turtle' },
        })

        const result = await findExistingPlate('PLATE-001', STORAGE_ROOT, solidFetch)
        expect(result?.source).toBe('sample')
    })
})
