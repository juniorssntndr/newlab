import test from 'node:test';
import assert from 'node:assert/strict';
import { createIdentityLookup, isLocalIdentity, recipientName } from './identityLookup.js';

test('changing or clearing a recipient invalidates pending results', () => {
    const lookup = createIdentityLookup();
    const first = lookup.start();
    const second = lookup.start();
    assert.equal(first.aborted, true);
    assert.equal(second.aborted, false);
    lookup.cancel();
    assert.equal(second.aborted, true);
    assert.equal(lookup.start().aborted, false);
});

test('saved identities are not treated as verified provider results', () => {
    assert.equal(isLocalIdentity({ source: 'local' }), true);
    assert.equal(isLocalIdentity({ notInReniec: true }), true);
    assert.equal(isLocalIdentity({ source: 'apisperu' }), false);
    assert.equal(recipientName('1', { fullName: ' Local Record ' }), 'Local Record');
    assert.equal(recipientName('6', { razonSocial: ' Synthetic Lab ' }), 'Synthetic Lab');
});
