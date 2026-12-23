import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Window, type HTMLElement as TestElement } from 'happy-dom';
import type { AssistantContext } from '@fast-social/contracts';
import { installAssistantContext } from './x-context.ts';

function fixture(t: TestContext, initial?: { path: string; html: string }) {
  const window = new Window({ url: 'https://x.com' + (initial?.path ?? '/home') });
  window.document.body.innerHTML = `<a data-testid="AppTabBar_Profile_Link" href="/me">Me</a><main>${initial?.html ?? ''}</main>`;
  window.document.cookie = 'twid=u%3D10';
  // happy-dom has no layout engine; retain actual DOM traversal/events and simulate visible boxes.
  window.HTMLElement.prototype.getClientRects = function (this: TestElement) { return this.hidden ? [] : [{}]; } as any;
  let listener: any;
  const globals = {
    window, document: window.document, location: window.location, getComputedStyle: window.getComputedStyle.bind(window),
    HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, InputEvent: window.InputEvent,
    chrome: { runtime: { id: 'test', onMessage: { addListener(fn: any) { listener = fn; } } } },
  };
  const originals = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => { for (const [key, descriptor] of Object.entries(originals)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } window.happyDOM.abort(); });
  installAssistantContext();
  return {
    window, doc: window.document,
    capture(): AssistantContext { let result: any; listener({ type: 'assistant-context' }, { id: 'test' }, (value: any) => { result = value; }); return result.context; },
    fill(context: AssistantContext, text: string) {
      return new Promise<{ ok: boolean; error?: string; composer?: AssistantContext['composer'] }>(respond =>
        listener({ type: 'assistant-fill', skill: 'reply', context, text }, { id: 'test' }, respond));
    },
    render(html: string) { window.document.querySelector('main')!.innerHTML = html; },
  };
}
const post = (id = '123', tag = 'article', href = `/author/status/${id}`, timestamp = true) => `<${tag} data-testid="tweet"><div data-testid="User-Name"><a role="link" href="/author">Author @author</a><a role="link" href="${href}">${timestamp ? '<time>20h</time>' : '20h'}</a></div><div data-testid="tweetText">First paragraph.\n\nSecond paragraph.</div><button data-testid="reply">Reply to ${id}</button></${tag}>`;
const compact = (text = 'First paragraph.\n\nSecond paragraph.') => `<div><div data-testid="User-Name"><a href="/author">Author @author</a><span>20h</span></div><div data-testid="tweetText">${text}</div></div>`;
const editor = (label = '回复') => `<section><div data-testid="tweetTextarea_0" contenteditable="true"></div><button data-testid="tweetButton">${label}</button></section>`;
const modal = (original: string, label = '回复') => `<div role="dialog">${original}${editor(label)}</div>`;
const modernPost = (author: string, id: string, text: string | null, embedded = '') =>
  `<article role="none"><a id="post-${id}-time" href="/${author}/status/${id}">20h</a>
  ${text === null ? '' : `<div lang="en" dir="auto">${text}</div>`}${embedded}
  <span data-engagement-action="reply"><button type="button" aria-label="Reply"><span>2</span></button></span></article>`;
const replyTextarea = '<textarea aria-multiline="true" aria-label="Post your reply"></textarea>';
const modernReplyButton = '<button type="button" data-slot="xds-button">Reply</button>';
const modernModal = (author: string, text: string) =>
  `<div role="dialog" data-composer="v1"><form><div><span dir="ltr">@${author}</span>
  <div lang="en" dir="auto">${text}</div></div>${replyTextarea}${modernReplyButton}</form></div>`;

test('captures homepage posts whose author and timestamp anchors have the link role', t => {
  const f = fixture(t); f.render(post() + post('456'));
  const context = f.capture();
  assert.deepEqual(context.posts.map(p => p.id), ['123', '456']);
  assert.equal(context.posts[0].author, '@author');
  assert.equal(context.posts[0].url, 'https://x.com/author/status/123');
  assert.equal(context.posts[0].text, 'First paragraph.\n\nSecond paragraph.');
});
test('captures nested article/tweet wrappers once on the homepage and in a reply dialog', t => {
  const f = fixture(t);
  const wrapped = `<article role="article"><div>${post('123', 'div')}</div></article>`;
  f.render(wrapped);
  assert.deepEqual(f.capture().posts.map(p => p.id), ['123']);
  f.doc.querySelector<TestElement>('[data-testid="tweetText"]')!.click();
  assert.equal(f.capture().target?.id, '123');
  f.render(modal(wrapped));
  const context = f.capture();
  assert.deepEqual(context.posts.map(p => p.id), ['123']);
  assert.equal(context.target?.text, 'First paragraph.\n\nSecond paragraph.');
  assert.equal(context.composer?.targetId, '123');
});
test('recognizes a detail post with an article-only root and a link-role timestamp', t => {
  const f = fixture(t);
  f.window.history.pushState({}, '', '/author/status/123');
  f.render(post().replace('data-testid="tweet"', 'role="article"'));
  assert.equal(f.capture().target?.id, '123');
});
test('excludes unmarked quote cards even when their timestamp anchors also have the link role', t => {
  const f = fixture(t);
  const quote = `<div role="link">${post('456', 'div').replace(' data-testid="tweet"', '').replace('First paragraph.', 'Quoted text.')}</div>`;
  f.render(modal(post().replace('<button data-testid="reply">', `${quote}<button data-testid="reply">`)));
  const context = f.capture();
  assert.deepEqual(context.posts.map(p => p.id), ['123']);
  assert.equal(context.target?.id, '123');
  assert.equal(context.target?.text, 'First paragraph.\n\nSecond paragraph.');
});
test('does not unwrap a nested quote into an article-only original or use its text', t => {
  const f = fixture(t);
  const original = post().replace('data-testid="tweet"', 'role="article"')
    .replace('<div data-testid="tweetText">First paragraph.\n\nSecond paragraph.</div>', '')
    .replace('<button data-testid="reply">', `${post('456', 'div')}<button data-testid="reply">`);
  f.render(modal(original));
  const context = f.capture();
  assert.deepEqual(context.posts.map(p => p.id), ['123']);
  assert.equal(context.target?.id, '123');
  assert.equal(context.target?.text, '');
});

test('recognizes an already-open compact reply modal with an absolute status link and no time element', t => {
  const f = fixture(t); f.render(post('456') + modal(post('123', 'div', 'https://x.com/author/status/123', false)));
  const context = f.capture();
  assert.equal(context.composer?.scene, 'reply'); assert.equal(context.composer?.targetId, '123');
  assert.equal(context.target?.id, '123'); assert.equal(context.target?.text, 'First paragraph.\n\nSecond paragraph.');
});
test('recognizes unmarked compact originals and legacy twitter.com permalinks', t => {
  const f = fixture(t); f.render(modal(post('123', 'div', 'https://twitter.com/author/status/123').replace(' data-testid="tweet"', '')));
  assert.equal(f.capture().target?.id, '123');
});
test('keeps an explicit reply target across compose navigation and feed virtualization', t => {
  const f = fixture(t); f.render(post());
  f.doc.querySelector<TestElement>('[data-testid="reply"]')!.click();
  f.window.history.pushState({}, '', '/compose/post'); f.render(modal(compact()));
  const context = f.capture(); assert.equal(context.target?.id, '123'); assert.equal(context.composer?.targetId, '123');
  assert.ok(context.posts.some(p => p.id === '123'));
  f.doc.querySelector<TestElement>('[contenteditable]')!.focus();
  assert.equal(f.capture().composer?.id, context.composer?.id);
});
test('matches an ID-less original in an already-open modal only when author and text uniquely match', t => {
  const f = fixture(t); f.render(post() + modal(compact()));
  assert.equal(f.capture().target?.id, '123');
  f.render(post() + post('456') + modal(compact()));
  assert.equal(f.capture().target, null);
});
test('ignores quoted posts when choosing the original', t => {
  const f = fixture(t);
  const quoted = post().replace('<button data-testid="reply">', `<div role="link">${post('456')}</div><button data-testid="reply">`);
  f.render(modal(quoted)); assert.equal(f.capture().target?.id, '123');
});
test('ambiguous reply ancestors do not fall back to the last generic feed click', t => {
  const f = fixture(t); f.render(post()); f.doc.querySelector<TestElement>('[data-testid="tweetText"]')!.click();
  f.render(modal(post() + post('456')));
  assert.equal(f.capture().target, null); assert.equal(f.capture().composer?.targetId, null);
});
test('explicit reply intent disambiguates ancestors only in its matching dialog', t => {
  const f = fixture(t); f.render(post()); f.doc.querySelector<TestElement>('[data-testid="reply"]')!.click();
  f.render(modal(post('456') + post())); assert.equal(f.capture().target?.id, '123');
  f.render(modal(compact('A different original.'))); assert.equal(f.capture().target, null);
  f.render(modal(compact())); assert.equal(f.capture().target, null);
});
test('reply intent cannot cross account changes or unrelated navigation', t => {
  const f = fixture(t); f.render(post()); f.doc.querySelector<TestElement>('[data-testid="reply"]')!.click();
  f.doc.cookie = 'twid=u%3D99'; f.render(modal(compact())); assert.equal(f.capture().target, null);
  f.render(post()); f.doc.querySelector<TestElement>('[data-testid="reply"]')!.click();
  f.window.history.pushState({}, '', '/explore'); f.render(modal(compact())); assert.equal(f.capture().target, null);
});
test('a new post composer is not turned into a reply by a feed post or quoted card', t => {
  const f = fixture(t); f.render(post() + modal(post('456'), 'Post'));
  assert.equal(f.capture().composer?.scene, 'post'); assert.equal(f.capture().composer?.targetId, null);
});

test('the live reply dialog recovers a bare feed post after navigation and fills the textarea as a draft', async t => {
  const f = fixture(t), original = 'Alice’s original post.';
  const quote = `<div role="link" data-href="/quoted/status/900" data-slot="embedded-tweet-frame">
    ${modernPost('quoted', '900', 'Quoted post text.')}</div>`;
  f.render(modernPost('alice', '100', original, quote));
  const feed = f.capture();
  assert.deepEqual(feed.posts, [{ id: '100', author: '@alice', text: original, url: 'https://x.com/alice/status/100' }]);

  f.doc.querySelector<TestElement>('main > article > [data-engagement-action="reply"] button span')!.click();
  f.window.history.pushState({}, '', '/compose/post');
  f.render(modernPost('bob', '200', 'Unrelated loaded post.') + modernModal('alice', original));
  const context = f.capture();
  assert.equal(context.composer?.scene, 'reply');
  assert.equal(context.composer?.targetId, '100');
  assert.deepEqual(context.target, feed.posts[0]);
  const textarea = f.doc.querySelector('textarea')!;
  const replyButton = f.doc.querySelector<TestElement>('form button')!;
  const inputValues: string[] = [], submitted: string[] = [];
  textarea.addEventListener('input', () => inputValues.push(textarea.value));
  replyButton.addEventListener('click', () => submitted.push(textarea.value));
  const draft = 'A simulated reply draft.';
  const result = await f.fill(context, draft);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.composer?.text, draft);
  assert.equal(textarea.value, draft);
  assert.deepEqual(inputValues, [draft]);
  assert.deepEqual(submitted, []);
  replyButton.click();
  assert.deepEqual(submitted, [draft]);
});

test('a bodyless modern original keeps its own identity and cannot inherit legacy quote text', t => {
  const f = fixture(t);
  const quote = `<div role="link" data-href="/quoted/status/900" data-slot="embedded-tweet-frame">
    ${post('900', 'div', '/quoted/status/900')}</div>`;
  f.render(modernPost('alice', '100', null, quote));
  assert.deepEqual(f.capture().posts, [{ id: '100', author: '@alice', text: '', url: 'https://x.com/alice/status/100' }]);
  f.doc.querySelector<TestElement>('[data-slot="embedded-tweet-frame"] [data-testid="reply"]')!.click();
  assert.equal(f.capture().target, null);
});

test('an ID-less live reply dialog already open before install requires a unique author and body match', t => {
  const text = 'Same body.';
  const f = fixture(t, {
    path: '/compose/post',
    html: modernPost('alice', '100', text) + modernPost('bob', '200', text) + modernModal('alice', text),
  });
  const initial = f.capture();
  assert.equal(initial.composer?.scene, 'reply');
  assert.equal(initial.composer?.targetId, '100');
  assert.equal(initial.target?.id, '100');
  f.doc.querySelector('main')!.insertAdjacentHTML('afterbegin', modernPost('alice', '300', text));
  const ambiguous = f.capture();
  assert.equal(ambiguous.composer?.id, initial.composer?.id);
  assert.equal(ambiguous.composer?.targetId, null);
  assert.equal(ambiguous.target, null);
});

test('a user edit to the native textarea is captured and prevents overwriting that draft', async t => {
  const text = 'Original post.';
  const f = fixture(t, {
    path: '/compose/post',
    html: modernPost('alice', '100', text) + modernModal('alice', text),
  });
  const beforeEdit = f.capture();
  const textarea = f.doc.querySelector('textarea')!;
  textarea.value = 'User typed this draft.';
  textarea.dispatchEvent(new f.window.InputEvent('input', { bubbles: true }));
  assert.equal(f.capture().composer?.text, textarea.value);
  const result = await f.fill(beforeEdit, 'A simulated replacement draft.');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /草稿已被修改/);
  assert.equal(textarea.value, 'User typed this draft.');
});

test('a textarea replacement during fill cannot pass asynchronous draft confirmation', async t => {
  const text = 'Original post.';
  const f = fixture(t, {
    path: '/compose/post',
    html: modernPost('alice', '100', text) + modernModal('alice', text),
  });
  const beforeFill = f.capture();
  const textarea = f.doc.querySelector('textarea')!;
  const draft = 'A simulated reply draft.';
  textarea.addEventListener('input', () => queueMicrotask(() => {
    const replacement = textarea.cloneNode(false) as typeof textarea;
    replacement.value = textarea.value;
    textarea.replaceWith(replacement);
  }), { once: true });
  const result = await f.fill(beforeFill, draft);
  assert.equal(textarea.isConnected, false);
  assert.equal(f.doc.querySelector('textarea')!.value, draft);
  assert.equal(f.capture().composer?.targetId, '100');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /未能确认草稿/);
});

for (const [author, text] of [['mallory', 'Original text.'], ['alice', 'Different text.']]) {
  test(`an ID-less live reply preview with a mismatched ${author === 'alice' ? 'body' : 'author'} cannot use stale intent`, async t => {
    const f = fixture(t), original = 'Original text.';
    f.render(modernPost('alice', '100', original));
    f.doc.querySelector<TestElement>('[data-engagement-action="reply"] button')!.click();
    f.window.history.pushState({}, '', '/compose/post');
    f.render(modernPost('bob', '200', 'Unrelated loaded post.') + modernModal('alice', original));
    const context = f.capture();
    assert.equal(context.target?.id, '100');
    // Keep the dialog and textarea in place while the visible reply preview changes.
    const dialog = f.doc.querySelector('[role="dialog"]')!;
    dialog.querySelector('span[dir="ltr"]')!.textContent = '@' + author;
    dialog.querySelector('div[lang]')!.textContent = text;
    const stale = f.capture();
    assert.equal(stale.composer?.scene, 'reply');
    assert.equal(stale.composer?.targetId, null);
    assert.equal(stale.target, null);
    const result = await f.fill(context, 'A stale simulated draft.');
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /回复对象/);
    assert.equal(f.doc.querySelector('textarea')!.value, '');
  });
}

test('the live inline reply textarea targets the active permalink of its bare detail article', t => {
  const f = fixture(t);
  f.window.history.pushState({}, '', '/alice/status/100');
  f.render(`<article>
    <a href="/alice/status/100" aria-current="page" data-status="active">20h</a>
    <div lang="en" dir="auto">Alice’s detail post.</div>
    <form><div data-composer="v1">${replyTextarea}</div>${modernReplyButton}</form>
  </article>` + modernPost('bob', '200', 'Another loaded post.'));
  const context = f.capture();
  assert.equal(context.composer?.scene, 'reply');
  assert.equal(context.composer?.targetId, '100');
  assert.equal(context.target?.text, 'Alice’s detail post.');
  assert.equal(context.target?.id, '100');
});
