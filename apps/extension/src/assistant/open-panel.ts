type AssistantTab = Pick<chrome.tabs.Tab, 'id' | 'url'>;
const validTabId = (id: number | undefined): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

export function isAssistantTab(url?: string): boolean {
  if (!url) return false;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && (hostname === 'x.com' || hostname.endsWith('.x.com'));
  } catch { return false; }
}

export function assistantSourceTabId(search: string): number | undefined {
  const values = new URLSearchParams(search).getAll('tabId');
  if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0])) return undefined;
  const tabId = Number(values[0]);
  return validTabId(tabId) ? tabId : undefined;
}

export async function configureAssistantPanel(tab: AssistantTab): Promise<void> {
  const tabId = tab.id;
  if (!validTabId(tabId)) return;
  await chrome.sidePanel.setOptions(isAssistantTab(tab.url)
    ? { tabId, path: `src/pages/assistant/assistant.html?tabId=${tabId}`, enabled: true }
    : { tabId, enabled: false });
}

export async function openAssistantPanel(tab?: AssistantTab): Promise<void> {
  if (!tab || !validTabId(tab.id) || !isAssistantTab(tab.url)) throw new Error('请先打开 X 页面。');
  // The site-specific panel is configured ahead of the click so open keeps the user gesture.
  try { await chrome.sidePanel.open({ tabId: tab.id }); }
  catch { throw new Error('无法打开聊天侧栏，请刷新 X 页面后重试。'); }
}
