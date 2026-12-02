import { describe, expect, test } from 'vitest';
import { EmptyFileSystem } from 'langium';
import { parseHelper } from 'langium/test';
import { createClinicalDslServices } from '../src/clinical-dsl-module.js';
import { formatProductReference, readProductReference } from '../src/product-reference.js';
import { readMonographSource } from '../src/monograph-source.js';
import type { Model } from '../src/generated/ast.js';

const services = createClinicalDslServices(EmptyFileSystem).ClinicalDsl;
const parse = parseHelper<Model>(services);
const product = { rxcui: '900001', release: '2099-01-01', din: '00000042', display: 'Synthetic "Test" // [Tablet]' };
const marker = formatProductReference('Morning', product);
const pin = `// @monograph Morning ${product.rxcui} ${product.release} ${product.din} ${'b'.repeat(64)}`;
const med = 'Medication Morning: dose 10 mg route PO frequency BID strength 10 mg';

describe('compact, portable product identity', () => {
    test('restores the exact product using its own declaration across reopen', async () => {
        for (const newline of ['\n', '\r\n']) {
            const source = [marker, '// note 💊', pin, med, 'Medication Other: dose 2 mg route PO frequency BID'].join(newline);
            const doc = await parse(source, { validation: true });
            expect(doc.diagnostics?.filter(d => d.severity === 1)).toEqual([]);
            const [order, other] = doc.parseResult.value.medication;
            expect(readProductReference(order)).toEqual({ status: 'selected', product });
            expect(order).toMatchObject({ rxcui: product.rxcui, productName: product.display, rxnormRelease: product.release });
            expect(order.$cstNode?.text).toBe(med);
            expect(readMonographSource(order).status).toBe('selected');
            expect(other.rxcui).toBeUndefined();
            const reopened = services.parser.LangiumParser.parse<Model>(source).value;
            expect(reopened.medication[0].productName).toBe(product.display);
        }
    });

    test('diagnoses malformed, duplicate, mixed or displaced product references', async () => {
        for (const source of [
            marker.replace('Morning', 'Different') + '\n' + med,
            marker + '\n' + marker + '\n' + med,
            '// @rxnorm broken\n' + med,
            marker.replace('2099-01-01', '2099-02-31') + '\n' + med,
            marker + '\n' + med + ' product "Different" rxcui "900002"',
            marker + '\n' + med + ' rxnormRelease "2099-01-01"'
        ]) {
            const doc = await parse(source, { validation: true });
            expect(readProductReference(doc.parseResult.value.medication[0]).status).toBe('invalid');
            expect(doc.diagnostics?.some(d => d.code === 'rxnorm-reference' && d.severity === 1)).toBe(true);
        }
    });

    test('a detached metadata line cannot silently turn an order into an unbound alias', async () => {
        const doc = await parse([marker, 'Patient Demo: age 42, condition Demo', med].join('\n'), { validation: true });
        const diagnostic = doc.diagnostics?.find(d => d.code === 'rxnorm-reference');
        expect(diagnostic?.severity).toBe(1);
        expect(doc.textDocument.getText(diagnostic!.range)).toBe(marker);
    });

    test('rejects monograph provenance for another DIN even if the RxCUI is the same', async () => {
        const doc = await parse([marker, pin.replace(product.din, '00000043'), med].join('\n'), { validation: true });
        expect(readMonographSource(doc.parseResult.value.medication[0]).status).toBe('invalid');
        expect(doc.diagnostics?.some(d => d.code === 'monograph-source' && d.severity === 1)).toBe(true);
    });

    test('requires a paired dose form when no exact product is bound', async () => {
        const doc = await parse(med, { validation: true });
        expect(doc.diagnostics?.some(d => typeof d.message === 'string' && d.message.includes('strength and doseForm together'))).toBe(true);
    });
});
