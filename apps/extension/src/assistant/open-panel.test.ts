import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { assistantSourceTabId, configureAssistantPanel, isAssistantTab, openAssistantPanel } from './open-panel.ts';

function mockChrome(t: TestContext) {
  const calls = { opened: [] as chrome.sidePanel.OpenOptions[], configured: [] as chrome.sidePanel.PanelOptions[] };
  let openError: Error | undefined;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const mock = {
    sidePanel: {
      open: async (options: chrome.sidePanel.OpenOptions) => {
        calls.opened.push(options);
        if (openError) throw openError;
      },
      setOptions: async (options: chrome.sidePanel.PanelOptions) => { calls.configured.push(options); },
    },
    tabs: {
      query: async () => { throw new Error('The source tab must be known before the user gesture'); },
    },
  };
  Object.defineProperty(globalThis, 'chrome', { value: mock, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  return { calls, refuseOpen(error: Error) { openError = error; } };
}

test('opens the native panel for a known X tab in the same user gesture', async t => {
  const { calls } = mockChrome(t);
  const opening = openAssistantPanel({ id: 123, url: 'https://x.com/alice/status/100' });
  assert.deepEqual(calls.opened, [{ tabId: 123 }]);
  assert.deepEqual(calls.configured, []);
  await opening;
});

test('opening the panel rejects missing or invalid X tabs and surfaces a Chrome refusal', async t => {
  const fixture = mockChrome(t);
  for (const tab of [undefined, { url: 'https://x.com/home' }, { id: -1, url: 'https://x.com/home' },
    { id: 123 }, { id: 123, url: 'https://example.com/' }]) {
    await assert.rejects(openAssistantPanel(tab), error => error instanceof Error && !!error.message.trim(),
      `Expected invalid tab to be refused: ${JSON.stringify(tab)}`);
  }
  assert.deepEqual(fixture.calls.opened, []);
  fixture.refuseOpen(new Error('Mock Chrome side panel refusal'));
  await assert.rejects(openAssistantPanel({ id: 123, url: 'https://x.com/home' }),
    error => error instanceof Error && !!error.message.trim());
  assert.deepEqual(fixture.calls.opened, [{ tabId: 123 }]);
  assert.deepEqual(fixture.calls.configured, []);
});

test('configures a source-tab-specific side panel and disables it outside X', async t => {
  const { calls } = mockChrome(t);
  await configureAssistantPanel({ id: 123, url: 'https://x.com/home' });
  await configureAssistantPanel({ id: 42, url: 'https://example.com/' });
  await configureAssistantPanel({ url: 'https://x.com/home' });
  assert.deepEqual(calls.configured, [
    { tabId: 123, path: 'src/pages/assistant/assistant.html?tabId=123', enabled: true },
    { tabId: 42, enabled: false },
  ]);
  assert.deepEqual(calls.opened, []);
});

test('only accepts a single positive safe integer as the source tab ID', () => {
  assert.equal(assistantSourceTabId('?tabId=123'), 123);
  assert.equal(assistantSourceTabId('?other=1&tabId=9007199254740991'), Number.MAX_SAFE_INTEGER);
  for (const search of ['', '?other=123', '?tabId=', '?tabId=0', '?tabId=-1', '?tabId=1.5',
    '?tabId=1e3', '?tabId=abc', '?tabId=9007199254740992', '?tabId=123&tabId=123', '?tabId=1&tabId=2']) {
    assert.equal(assistantSourceTabId(search), undefined, search);
  }
});

test('only enables the assistant on HTTPS X hosts', () => {
  for (const url of ['https://x.com', 'https://x.com/home', 'https://mobile.x.com/home', 'https://a.b.x.com/home']) {
    assert.equal(isAssistantTab(url), true, url);
  }
  for (const url of [undefined, '', 'http://x.com/home', 'https://twitter.com/home', 'https://notx.com/home',
    'https://x.com.example.com/', 'https://x.com@example.com/', 'chrome-extension://x.com/panel', 'not a URL']) {
    assert.equal(isAssistantTab(url), false, url);
  }
});
