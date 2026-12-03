const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');

const source = readFileSync(join(__dirname, '../js/queue_ip_guard.js'), 'utf8')
    .replace(/^import .*;\r?\n/, '');
const selector = '[data-queue-ip-guard-lock="1"]';
// Structure from the installed 1.35.9 QueueProgressOverlay / JobFiltersBar.
const overlay = `
<div class="pointer-events-auto flex w-[350px] min-w-[310px] max-h-[60vh]">
  <div class="flex w-full flex-col gap-4">
    <div class="flex items-center justify-between gap-2 px-3" id="filters">
      <div class="min-w-0 flex-1 overflow-x-auto">
        <div class="inline-flex items-center gap-1 whitespace-nowrap">
          <button>全部</button><button>已完成</button>
        </div>
      </div>
      <div><button>筛选</button><button>排序</button></div>
    </div>
  </div>
</div>`;

function fixture(t, { html = overlay, allowed = true, enabled = false } = {}) {
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const observers = [];
    const NativeObserver = dom.window.MutationObserver;
    dom.window.MutationObserver = class extends NativeObserver {
        constructor(callback) { super(callback); observers.push(this); }
    };
    t.after(() => {
        observers.forEach((observer) => observer.disconnect());
        dom.window.close();
    });
    const calls = [];
    const events = new Map();
    const api = {
        async fetchApi(route, options) {
            calls.push({ route, options });
            if (route.endsWith('/prompt_lock')) {
                enabled = JSON.parse(options.body).enabled;
                return Response.json({ ok: true, block_prompt_submit: enabled });
            }
            return Response.json({ is_allowed: allowed, block_prompt_submit: enabled });
        },
        addEventListener(name, callback) { events.set(name, callback); },
    };
    dom.window.app = { registerExtension() {}, extensionManager: { toast: { add() {} } } };
    dom.window.eval(source + '\nwindow.makeController = createPromptLockController;');
    return {
        document: dom.window.document, calls, events,
        controller: dom.window.makeController(api),
        setStatus(nextAllowed, nextEnabled) { allowed = nextAllowed; enabled = nextEnabled; },
        async settle() { await new Promise((resolve) => setImmediate(resolve)); },
    };
}

test('1.35.9 overlay mounts once, preserves tabs and controls, and persists toggle', async (t) => {
    const f = fixture(t);
    await f.controller.init();
    const row = f.document.getElementById('filters');
    const button = row.querySelector(selector);
    assert.ok(button);
    assert.equal(button.getAttribute('aria-checked'), 'false');
    assert.equal(button.getAttribute('aria-label'), '锁定提交');
    button.click();
    await f.settle();
    assert.equal(button.getAttribute('aria-checked'), 'true');
    assert.equal(f.calls.at(-1).options.body, '{"enabled":true}');
    assert.equal(row.querySelectorAll('button').length, 5);
    f.document.body.appendChild(f.document.createElement('div'));
    await f.settle();
    assert.equal(f.document.querySelectorAll(selector).length, 1);
});

test('upstream job history sidebar still mounts', async (t) => {
    const f = fixture(t, { html: '<div data-testid="job-history-sidebar"><div><div role="tablist"></div></div></div>' });
    await f.controller.init();
    assert.ok(f.document.querySelector('[data-testid="job-history-sidebar"] ' + selector));
});

test('non-whitelisted users do not receive a switch', async (t) => {
    const f = fixture(t, { allowed: false });
    await f.controller.init();
    assert.equal(f.document.querySelector(selector), null);
});

test('unrelated scroll panels do not receive a switch', async (t) => {
    const f = fixture(t, { html: '<div><div class="overflow-x-auto"><div class="inline-flex whitespace-nowrap"></div></div></div>' });
    await f.controller.init();
    assert.equal(f.document.querySelector(selector), null);
});

test('overlay remount, broadcast, reconnect and revoked whitelist stay in sync', async (t) => {
    const f = fixture(t);
    await f.controller.init();
    f.document.body.innerHTML = '';
    await f.settle();
    f.document.body.innerHTML = overlay;
    await f.settle();
    assert.equal(f.document.querySelectorAll(selector).length, 1);
    f.events.get('queue_ip_guard.state')({ detail: { block_prompt_submit: true } });
    assert.equal(f.document.querySelector(selector).getAttribute('aria-checked'), 'true');
    f.setStatus(true, false);
    f.events.get('reconnected')();
    await f.settle();
    assert.equal(f.document.querySelector(selector).getAttribute('aria-checked'), 'false');
    f.setStatus(false, false);
    f.events.get('reconnected')();
    await f.settle();
    assert.equal(f.document.querySelector(selector), null);
});
