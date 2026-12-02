import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { RxNormProductSearch } from '../../language/out/rxnorm-product-search.js';

test('the installed extension searches the catalog for every brand and ingredient without choosing a preset product', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const settings = manifest.contributes.configuration.properties;
    const defaultValue = name => settings['clinicalDsl.rxnorm.' + name].default;
    const options = {
        enabled: defaultValue('searchEnabled'), url: defaultValue('searchUrl'), release: defaultValue('release'),
        defaultProducts: defaultValue('defaultProducts')
    };
    assert.deepEqual(options.defaultProducts, {});

    const requests = [];
    const search = new RxNormProductSearch(async (url, init) => {
        const query = url.searchParams.get('q');
        requests.push([init.method, url.pathname, query]);
        return Response.json({ release: options.release, query, status: 'not-found' });
    }, 0);
    for (const prefix of ['tyl', 'aspi', 'ibu']) {
        assert.equal(await search.search(prefix, options), undefined);
    }
    assert.equal(await search.search('', options), undefined);
    assert.deepEqual(requests, ['tyl', 'aspi', 'ibu'].map(prefix => ['GET', '/default-product', prefix]));
});
