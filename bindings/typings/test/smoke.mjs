import assert from 'node:assert/strict';
import { ENUMS, PROPS, enumName, enumValue, isMethodName, isObjectPath, isValuePath, resolvePath } from '../dist/index.js';

assert.deepEqual(resolvePath('massif::TileLayer', 'visible'), { code: 'b' });
assert.equal(resolvePath('massif::TileLayer', 'noSuchProperty'), null);

for (const [name, constants] of Object.entries(ENUMS)) {
    for (const entry of constants.split(',')) {
        const [constant, value] = entry.split('=');
        assert.equal(typeof enumValue(constant), 'number', `${name}.${constant}`);
        assert.equal(enumName(name, Number(value)), constant, `${name}.${constant}`);
    }
}
assert.ok(Object.keys(PROPS).length > 100);

// names known only at run time, narrowed to the typed paths
assert.equal(isValuePath('massif::TerrainOptions', 'switching'), true);
assert.equal(isValuePath('massif::TerrainOptions', 'flattened'), true);
assert.equal(isValuePath('massif::TerrainOptions', 'noSuchProperty'), false);
assert.equal(isValuePath('massif::Options', 'terrainOptions'), false, 'an object is not a value');
assert.equal(isValuePath('massif::Options', 'terrain.flattened'), true, 'an alias reads through');
assert.equal(isObjectPath('massif::Options', 'terrainOptions'), true);
assert.equal(isObjectPath('massif::Options', 'clearColor'), false);
assert.equal(isMethodName('massif::TerrainOptions', 'getElevation'), true);
assert.equal(isMethodName('massif::CompositeVectorTileLayer', 'addExternalDataSource'), true);
assert.equal(isMethodName('massif::CompositeVectorTileLayer', 'noSuchMethod'), false);
assert.equal(isMethodName('massif::Options', 'terrainOptions.getElevation'), true, 'a method through an object path');

console.log('typings smoke test passed');
