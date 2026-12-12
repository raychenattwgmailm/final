const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const source = fs.readFileSync('participant.js', 'utf8');

function createContext() {
    const storage = new Map();
    const context = {
        window: {
            crypto: {
                randomUUID() {
                    return `id-${Math.random().toString(36).slice(2)}`;
                }
            },
            location: {
                replace() {}
            }
        },
        sessionStorage: {
            getItem(key) {
                return storage.has(key) ? storage.get(key) : null;
            },
            setItem(key, value) {
                storage.set(key, value);
            },
            removeItem(key) {
                storage.delete(key);
            }
        },
        localStorage: {
            getItem() {
                return null;
            },
            setItem() {},
            removeItem() {}
        },
        console
    };

    vm.createContext(context);
    vm.runInContext(source, context, { filename: 'participant.js' });
    return context;
}

const firstTab = createContext();
const secondTab = createContext();

const firstHost = firstTab.window.participantStore.save('Host One', 'host');
const secondHost = secondTab.window.participantStore.save('Host Two', 'host');

assert.notStrictEqual(firstHost.id, secondHost.id);
assert.strictEqual(firstTab.window.participantStore.get().id, firstHost.id);
assert.strictEqual(secondTab.window.participantStore.get().id, secondHost.id);
assert.strictEqual(firstTab.window.participantStore.get().displayName, 'Host One');
assert.strictEqual(secondTab.window.participantStore.get().displayName, 'Host Two');

console.log('participant identity test passed');
