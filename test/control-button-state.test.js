const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const source = fs.readFileSync('script.js', 'utf8');
const elements = {};

function createElement(id) {
    const classes = new Set();
    return {
        id,
        innerHTML: '',
        title: '',
        attributes: {},
        dataset: {},
        classes,
        classList: {
            toggle(name, enabled) {
                if (enabled) {
                    classes.add(name);
                } else {
                    classes.delete(name);
                }
            },
            add(name) {
                classes.add(name);
            },
            remove(name) {
                classes.delete(name);
            }
        },
        setAttribute(name, value) {
            this.attributes[name] = value;
        }
    };
}

['audioBtn', 'videoBtn', 'screenBtn', 'tabAudioBtn'].forEach(id => {
    elements[id] = createElement(id);
});

const context = {
    console,
    window: {
        addEventListener() {},
        removeEventListener() {}
    },
    document: {
        getElementById(id) {
            return elements[id] || null;
        },
        addEventListener() {}
    },
    navigator: {},
    localStorage: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MediaStream: class {},
    URLSearchParams,
    Blob,
    URL,
    requestAnimationFrame() {},
    cancelAnimationFrame() {}
};

vm.createContext(context);
vm.runInContext(source, context, { filename: 'script.js' });

const cases = [
    ['audioBtn', 'updateAudioControlUI', 'fa-microphone', false, '開啟麥克風'],
    ['videoBtn', 'updateVideoControlUI', 'fa-video', false, '開啟攝影機'],
    ['screenBtn', 'updateScreenControlUI', 'fa-desktop', false, '開始螢幕分享'],
    ['tabAudioBtn', 'updateTabAudioControlUI', 'fa-volume-off', false, '開始背景音樂分享']
];

for (const [id, updater, icon, pressed, label] of cases) {
    context[updater]();
    const element = elements[id];
    assert.ok(element.innerHTML.includes(icon), `${id} should show ${icon}`);
    assert.strictEqual(element.attributes['aria-pressed'], String(pressed), `${id} pressed state`);
    assert.strictEqual(element.attributes['aria-label'], label, `${id} accessible label`);
}

vm.runInContext('isAudioEnabled = true; updateAudioControlUI();', context);
assert.ok(elements.audioBtn.innerHTML.includes('fa-microphone'));
assert.strictEqual(elements.audioBtn.attributes['aria-pressed'], 'true');

vm.runInContext('isVideoEnabled = false; updateVideoControlUI();', context);
assert.ok(elements.videoBtn.innerHTML.includes('fa-video'));
assert.strictEqual(elements.videoBtn.attributes['aria-pressed'], 'false');

vm.runInContext('isScreenSharing = true; updateScreenControlUI();', context);
assert.ok(elements.screenBtn.innerHTML.includes('fa-stop-circle'));
assert.strictEqual(elements.screenBtn.attributes['aria-pressed'], 'true');

vm.runInContext('isTabAudioEnabled = true; updateTabAudioControlUI();', context);
assert.ok(elements.tabAudioBtn.innerHTML.includes('fa-volume-up'));
assert.strictEqual(elements.tabAudioBtn.attributes['aria-pressed'], 'true');

console.log('control button state tests passed');
