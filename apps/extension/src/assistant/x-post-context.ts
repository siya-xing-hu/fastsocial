import type { PagePost } from '@fast-social/contracts';

export const POST = '[data-testid="tweet"], article';
const TEXT = '[data-testid="tweetText"]';
const LANGUAGE_BODY = 'div[lang][dir="auto"]';
const BODY = `${TEXT}, ${LANGUAGE_BODY}`;
const MODERN_QUOTE = '[data-slot="embedded-tweet-frame"], [role="link"][data-href*="/status/"]';
const QUOTE_CARD = `${MODERN_QUOTE}, [role="link"]:not(a[href])`;
const STATUS_LINK = 'a[href*="/status/"]';
const MAX_POST_TEXT = 6000;
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const postText = (el?: HTMLElement) => el?.textContent?.includes('\n') ? el.textContent : el?.innerText ?? el?.textContent ?? '';
export const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

function permalink(link: Element): Omit<PagePost, 'text'> | null {
  try {
    const url = new URL(link.getAttribute('href') ?? '', 'https://x.com');
    if (!/^(www\.|mobile\.)?(x|twitter)\.com$/.test(url.hostname)) return null;
    const match = /^\/([\w]+)\/status\/(\d+)\/?$/.exec(url.pathname);
    return match ? { id: match[2], author: '@' + match[1], url: `https://x.com/${match[1]}/status/${match[2]}` } : null;
  } catch { return null; }
}

function inQuote(root: Element, el: Element): boolean {
  // Quote cards have their own header/time. Ordinary author and timestamp
  // anchors also use role="link" and must remain part of the original post.
  for (let card = el.closest(QUOTE_CARD); card && card !== root && root.contains(card); card = card.parentElement?.closest(QUOTE_CARD) ?? null) {
    if (card.matches(MODERN_QUOTE) || card.querySelector('[data-testid="User-Name"], time')) return true;
  }
  return false;
}

function contentRoot(root: Element): Element {
  if (!root.matches('article:not([data-testid="tweet"])')) return root;
  const nested = [...root.querySelectorAll('[data-testid="tweet"]')].filter(el => el.parentElement?.closest(POST) === root);
  if (nested.length !== 1 || inQuote(root, nested[0])) return root;
  // Only unwrap a layout shell. An original with its own header/text must not
  // become its nested quoted post, including originals with no text.
  const content = [...root.querySelectorAll(`${BODY}, [data-testid="User-Name"], time, ${STATUS_LINK}`)];
  return content.every(el => nested[0].contains(el)) ? nested[0] : root;
}

// Compact originals in X's reply dialog are not always article elements.
export function postElements(root: ParentNode): Element[] {
  const elements = [...root.querySelectorAll(POST)].filter(el => !el.parentElement?.closest(POST));
  for (const text of root.querySelectorAll(TEXT)) {
    if (text.closest(POST)) continue;
    let candidate = text.parentElement;
    while (candidate && candidate !== root && !candidate.matches('[role="dialog"]')) {
      if (candidate.querySelector('[contenteditable="true"]') || candidate.querySelectorAll(TEXT).length !== 1) break;
      if (candidate.querySelector('[data-testid="User-Name"]')) { elements.push(candidate); break; }
      candidate = candidate.parentElement;
    }
  }
  return [...new Set(elements)].filter(visible);
}

function own(root: Element, selector: string): Element[] {
  return [...root.querySelectorAll(selector)].filter(el => {
    const post = el.closest(POST);
    return (!post || post === root) && !inQuote(root, el);
  });
}

export function containingPost(el: Element): Element | null {
  const root = el.closest(POST);
  if (!root || el.closest(MODERN_QUOTE) || inQuote(root, el)) return null;
  const outer = root.parentElement?.closest(POST);
  return outer && inQuote(outer, root) ? null : root;
}

function bodyOf(root: Element): HTMLElement | undefined {
  const legacy = own(root, TEXT)[0] as HTMLElement | undefined;
  if (legacy) return legacy;
  const bodies = own(root, LANGUAGE_BODY).filter(el => !el.closest('form') || root.closest('form') === el.closest('form'));
  return bodies.length === 1 ? bodies[0] as HTMLElement : undefined;
}

export function postFrom(root: Element): PagePost | null {
  if (root.closest(MODERN_QUOTE)) return null;
  root = contentRoot(root);
  const links = own(root, STATUS_LINK).filter(link => !link.closest(BODY) && link.getAttribute('aria-hidden') !== 'true');
  const timestamps = links.filter(link => link.querySelector('time') || link.id.endsWith('-time') || link.getAttribute('aria-current') === 'page');
  const identities = [...new Map((timestamps.length ? timestamps : links).map(permalink).filter((p): p is Omit<PagePost, 'text'> => !!p).map(p => [p.id, p])).values()];
  if (identities.length !== 1) return null;
  return { ...identities[0], text: postText(bodyOf(root)).trim().slice(0, MAX_POST_TEXT) };
}

function previewHandles(root: Element): string[] {
  return own(root, 'span[dir="ltr"]').filter(el => !el.closest(BODY) && visible(el))
    .map(el => el.textContent?.trim() ?? '').filter(text => /^@[\w]{1,15}$/.test(text));
}

// The new composer renders its compact original in a separate part of the form, without a status link.
export function compactReplyPreview(form: HTMLFormElement): Element | null {
  const previews = new Set<Element>();
  for (const body of form.querySelectorAll(LANGUAGE_BODY)) {
    if (body.closest(POST) || inQuote(form, body) || !visible(body)) continue;
    for (let container = body.parentElement; container && container !== form; container = container.parentElement) {
      if (container.querySelector('textarea, [contenteditable="true"]')) break;
      if (bodyOf(container) === body && previewHandles(container).length === 1) { previews.add(container); break; }
    }
  }
  return previews.size === 1 ? [...previews][0] : null;
}

/** Match an ID-less compact original only with both its author and full visible text. */
export function showsPost(root: Element, post: PagePost): boolean {
  root = contentRoot(root);
  const identified = postFrom(root);
  if (identified) return identified.id === post.id;
  const text = postText(bodyOf(root));
  if (!post.text || text.trim().length > MAX_POST_TEXT || normalize(text) !== normalize(post.text)) return false;
  const author = post.author.toLowerCase();
  const handles = previewHandles(root);
  if (handles.length === 1 && handles[0].toLowerCase() === author) return true;
  return own(root, '[data-testid="User-Name"]').some(name => {
    for (const link of name.querySelectorAll('a[href]')) {
      try {
        const url = new URL(link.getAttribute('href')!, 'https://x.com');
        if (/^(www\.|mobile\.)?(x|twitter)\.com$/.test(url.hostname) && url.pathname.replace(/\/$/, '').toLowerCase() === '/' + post.author.slice(1).toLowerCase()) return true;
      } catch { /* Ignore malformed profile links. */ }
    }
    const handles = name.textContent?.match(/@[A-Za-z0-9_]+/g) ?? [];
    return handles.some(handle => handle.toLowerCase() === author);
  });
}
