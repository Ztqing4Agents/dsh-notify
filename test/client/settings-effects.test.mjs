/**
 * L4 settings-page effects: mount the real `SettingsSection` into a minimal DOM shim
 * (`react-dom/client` + `act`) so the hooks that only run in a browser can be exercised:
 *
 *   - the mount-time `refreshHealth()`;
 *   - the developer-panel listeners: `window` `focus` and `document` `visibilitychange`
 *     (`visible` only) re-read `/health` while the panel is open, and the cleanup removes
 *     both listeners (panel closed and unmount);
 *   - the developer switch and the expanded DeveloperPanel share the same
 *     `data-dsh-notify-card="developer"` card, while "restore defaults" lives in the
 *     `.ntf_footer` after every card.
 *
 * There is no jsdom in this repository: the shim implements exactly the DOM surface React
 * DOM touches for a mount / click / unmount cycle (elements, text nodes, attributes and
 * bubbling listeners). It is installed and removed by this file only.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { loadClientModules, readDictionary, translator } from './ssr-helpers.mjs';
import { defaultSettings } from '../../src/client/shared/validate.ts';

const require = createRequire(import.meta.url);
const zh = translator(await readDictionary('zh'));

/* ------------------------------------------------------------------ minimal DOM shim */

/** A synthetic event object: just enough shape for React's plugin event system. */
function makeEvent(type) {
  return {
    type,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    target: null,
    currentTarget: null,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
    isTrusted: false,
    timeStamp: performance.now(),
    button: 0,
    buttons: 0,
    clientX: 0,
    clientY: 0,
    pageX: 0,
    pageY: 0,
    screenX: 0,
    screenY: 0,
    detail: 1,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    relatedTarget: null,
    pointerId: 1,
    pointerType: 'mouse',
  };
}

/** Install a throwaway DOM on the globals; returns handles plus an uninstall function. */
function installDom() {
  /** @type {Map<string, Function>} */
  const listenersOf = (node) => {
    if (node._listeners === undefined) node._listeners = new Map();
    return node._listeners;
  };

  class DomNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this._listeners = new Map();
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get nextSibling() {
      const parent = this.parentNode;
      if (!parent) return null;
      const index = parent.childNodes.indexOf(this);
      return parent.childNodes[index + 1] ?? null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const index = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child);
      return child;
    }
    removeChild(child) {
      const index = this.childNodes.indexOf(child);
      if (index >= 0) this.childNodes.splice(index, 1);
      child.parentNode = null;
      return child;
    }
    contains(other) {
      let cursor = other;
      while (cursor) {
        if (cursor === this) return true;
        cursor = cursor.parentNode;
      }
      return false;
    }
    addEventListener(type, listener) {
      const map = listenersOf(this);
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(listener);
    }
    removeEventListener(type, listener) {
      listenersOf(this).get(type)?.delete(listener);
    }
    dispatchEvent(event) {
      event.target = this;
      const path = [];
      let cursor = this;
      while (cursor) {
        path.push(cursor);
        cursor = cursor.parentNode;
      }
      for (const node of path) {
        event.currentTarget = node;
        for (const listener of [...(listenersOf(node).get(event.type) ?? [])]) listener.call(node, event);
      }
      return !event.defaultPrevented;
    }
    listenerCount(type) {
      return listenersOf(this).get(type)?.size ?? 0;
    }
  }

  class DomText extends DomNode {
    constructor(data, ownerDocument) {
      super(3, ownerDocument);
      this.data = String(data);
    }
    get nodeValue() { return this.data; }
    set nodeValue(value) { this.data = String(value); }
    get textContent() { return this.data; }
    set textContent(value) { this.data = String(value); }
  }

  class DomElement extends DomNode {
    constructor(tag, ownerDocument) {
      super(1, ownerDocument);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this.attributes = new Map();
      this.style = {};
      this._text = '';
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    hasAttribute(name) { return this.attributes.has(name); }
    get className() { return this.attributes.get('class') ?? ''; }
    set className(value) { this.attributes.set('class', String(value)); }
    get id() { return this.attributes.get('id') ?? ''; }
    set id(value) { this.attributes.set('id', String(value)); }
    get textContent() { return this.childNodes.map((child) => child.textContent ?? '').join('') || this._text; }
    set textContent(value) {
      this.childNodes = [];
      this._text = String(value);
    }
    get children() { return this.childNodes.filter((child) => child.nodeType === 1); }
    focus() {}
    blur() {}
    click() { this.dispatchEvent(makeEvent('click')); }
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }; }
  }

  class DomIFrameElement extends DomElement {}

  class DomDocument extends DomNode {
    constructor() {
      super(9, null);
      this.ownerDocument = this;
      this.documentElement = new DomElement('html', this);
      this.head = new DomElement('head', this);
      this.body = new DomElement('body', this);
      this.appendChild(this.documentElement);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.visibilityState = 'visible';
      this.hidden = false;
      this.activeElement = this.body;
      this.HTMLIFrameElement = DomIFrameElement;
    }
    createElement(tag) { return String(tag).toLowerCase() === 'iframe' ? new DomIFrameElement(tag, this) : new DomElement(tag, this); }
    createElementNS(namespace, tag) {
      const element = this.createElement(tag);
      element.namespaceURI = namespace;
      return element;
    }
    createTextNode(text) { return new DomText(text, this); }
    createComment(text) { return new DomText(text, this); }
  }

  const document = new DomDocument();
  class DomWindow extends DomNode {
    constructor() {
      super(0, null);
      this.document = document;
      this.navigator = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel' };
      this.HTMLIFrameElement = DomIFrameElement;
      this.Element = DomElement;
      this.Node = DomNode;
      this.event = undefined;
    }
    getSelection() { return null; }
  }
  const window = new DomWindow();
  document.defaultView = window;

  const original = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    act: Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  };
  globalThis.document = document;
  globalThis.window = window;
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    document,
    window,
    makeEvent,
    uninstall() {
      for (const [key, descriptor] of Object.entries(original)) {
        const name = key === 'act' ? 'IS_REACT_ACT_ENVIRONMENT' : key;
        if (descriptor === undefined) delete globalThis[name];
        else Object.defineProperty(globalThis, name, descriptor);
      }
    },
  };
}

const dom = installDom();
const React = require('react');
const { createRoot } = require('react-dom/client');
const { act } = React;
const { SettingsSection } = (await loadClientModules(['section'])).section;
const { SessionMenuMuteItem } = (await loadClientModules(['menuItem'])).menuItem;

/* ------------------------------------------------------------------ helpers */

/** Depth-first walk over the fake DOM (elements and text nodes). */
function walk(node, visit) {
  visit(node);
  for (const child of node.childNodes ?? []) walk(child, visit);
}

/** First element matching `predicate`, or null. */
function findElement(rootNode, predicate) {
  let found = null;
  walk(rootNode, (node) => {
    if (found === null && typeof node.getAttribute === 'function' && predicate(node)) found = node;
  });
  return found;
}

/** All elements matching `predicate`. */
function findAllElements(rootNode, predicate) {
  const found = [];
  walk(rootNode, (node) => {
    if (typeof node.getAttribute === 'function' && predicate(node)) found.push(node);
  });
  return found;
}

/** Whether `node` sits inside an element carrying `data-dsh-notify-card`. */
function insideCard(node) {
  let cursor = node.parentNode;
  while (cursor) {
    if (typeof cursor.getAttribute === 'function' && cursor.hasAttribute('data-dsh-notify-card')) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

/**
 * A runtime view double: counts `refreshHealth()` calls and applies settings patches to
 * its snapshot (notifying subscribers), so a switch click re-renders like the real runtime.
 */
function makeRuntime(state) {
  const listeners = new Set();
  const runtime = {
    state,
    calls: { refreshHealth: 0, updateSettings: [], rememberSessionTitle: [] },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() { return runtime.state; },
    rememberSessionTitle(sessionId, title) {
      runtime.calls.rememberSessionTitle.push({ sessionId, title });
      runtime.state = {
        ...runtime.state,
        mutedSessionTitles: { ...runtime.state.mutedSessionTitles, [sessionId]: title },
      };
      for (const listener of [...listeners]) listener();
    },
    async updateSettings(patch) {
      runtime.calls.updateSettings.push(patch);
      runtime.state = { ...runtime.state, settings: { ...runtime.state.settings, ...patch } };
      if (runtime.state.settings.mutedSessionIds.length === 0) {
        runtime.state = { ...runtime.state, mutedSessionTitles: {} };
      }
      for (const listener of [...listeners]) listener();
      return true;
    },
    async triggerTest() { return null; },
    async refreshHealth() { runtime.calls.refreshHealth += 1; },
    translate: zh,
  };
  return runtime;
}

/** A neutral snapshot: the same shape the settings components read from the runtime. */
function baseState(patch = {}) {
  return {
    ready: true,
    role: 'leader',
    bootId: 'boot',
    seq: 3,
    pendingCount: 0,
    badgeCount: 0,
    activeKeys: [],
    currentSessionKey: 'session-current',
    settings: defaultSettings(),
    lastNotification: null,
    lastSuppressed: null,
    showCount: 0,
    lastEventSeq: 0,
    pollPhase: 'connected',
    permission: 'granted',
    testOutcome: null,
    settingsError: null,
    locale: 'zh',
    hostVersion: '0.4.0-rc.1',
    supportedHosts: ['0.4.0-rc.1'],
    compatHint: null,
    malformedEvents: 0,
    menubar: { supported: true, enabled: true, active: true, unreadCount: 2 },
    mutedSessionTitles: {},
    mutedSessionWorkspaces: {},
    ...patch,
  };
}

/* ------------------------------------------------------------------ tests */

test('settings page: the developer panel re-reads /health on window focus and visible visibilitychange, and the cleanup removes both listeners', async () => {
  const runtime = makeRuntime(baseState());
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    // Mount refreshes /health once (pre-existing behaviour).
    assert.equal(runtime.calls.refreshHealth, 1, 'the page refreshes /health when it mounts');
    assert.equal(dom.window.listenerCount('focus'), 0, 'no focus listener while the developer panel is closed');
    assert.equal(dom.document.listenerCount('visibilitychange'), 0, 'no visibilitychange listener while the developer panel is closed');
    await act(async () => { dom.window.dispatchEvent(dom.makeEvent('focus')); });
    assert.equal(runtime.calls.refreshHealth, 1, 'a focus event is ignored while the panel is closed');

    // Open the developer panel through its switch.
    const switchEl = findElement(container, (node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === '开发者模式');
    assert.ok(switchEl, 'the developer switch is rendered');
    assert.equal(switchEl.getAttribute('aria-checked'), 'false');
    await act(async () => { switchEl.click(); });
    assert.equal(switchEl.getAttribute('aria-checked'), 'true', 'the switch opens the developer panel');
    assert.equal(runtime.calls.refreshHealth, 2, 'opening the panel re-reads /health once');
    assert.equal(dom.window.listenerCount('focus'), 1, 'the focus listener is installed while the panel is open');
    assert.equal(dom.document.listenerCount('visibilitychange'), 1, 'the visibilitychange listener is installed while the panel is open');

    // The panel and the switch share the same developer card; the footer sits outside every card.
    const developerCard = findElement(container, (node) => node.getAttribute('data-dsh-notify-card') === 'developer');
    assert.ok(developerCard, 'the developer card exists');
    assert.ok(developerCard.contains(switchEl), 'the developer switch sits inside the developer card');
    const panel = findElement(container, (node) => node.hasAttribute('data-dsh-notify-developer'));
    assert.ok(panel, 'the expanded developer panel is rendered');
    assert.ok(developerCard.contains(panel), 'the developer panel sits inside the same developer card');
    const resetButton = findElement(container, (node) => node.hasAttribute('data-dsh-notify-reset'));
    assert.ok(resetButton, 'the restore-defaults button is rendered');
    assert.equal(insideCard(resetButton), false, 'restore defaults lives outside every card');
    const footer = findElement(container, (node) => node.getAttribute('class') === 'ntf_footer');
    assert.ok(footer, 'the footer wrapper exists');
    assert.ok(footer.contains(resetButton), 'restore defaults lives in the footer');
    const settingsRoot = findElement(container, (node) => node.hasAttribute('data-dsh-notify-settings'));
    assert.ok(settingsRoot, 'the settings root exists');
    const rootChildren = settingsRoot.children;
    assert.ok(rootChildren.indexOf(footer) > rootChildren.indexOf(developerCard), 'the footer renders after the developer card');
    assert.equal(rootChildren[rootChildren.length - 1], footer, 'the footer is the last child of the settings root');

    // window focus re-reads /health.
    await act(async () => { dom.window.dispatchEvent(dom.makeEvent('focus')); });
    assert.equal(runtime.calls.refreshHealth, 3, 'a window focus re-reads /health while the panel is open');
    // visibilitychange only refreshes when the page becomes visible.
    dom.document.visibilityState = 'hidden';
    await act(async () => { dom.document.dispatchEvent(dom.makeEvent('visibilitychange')); });
    assert.equal(runtime.calls.refreshHealth, 3, 'a hidden visibilitychange does not refresh');
    dom.document.visibilityState = 'visible';
    await act(async () => { dom.document.dispatchEvent(dom.makeEvent('visibilitychange')); });
    assert.equal(runtime.calls.refreshHealth, 4, 'becoming visible refreshes /health');

    // Closing the panel removes both listeners.
    await act(async () => { switchEl.click(); });
    assert.equal(switchEl.getAttribute('aria-checked'), 'false', 'the switch closes the developer panel');
    assert.equal(dom.window.listenerCount('focus'), 0, 'closing the panel removes the focus listener');
    assert.equal(dom.document.listenerCount('visibilitychange'), 0, 'closing the panel removes the visibilitychange listener');
    await act(async () => { dom.window.dispatchEvent(dom.makeEvent('focus')); });
    assert.equal(runtime.calls.refreshHealth, 4, 'a focus event after closing the panel is ignored');

    // Unmounting while open also removes the listeners.
    await act(async () => { switchEl.click(); });
    assert.equal(dom.window.listenerCount('focus'), 1, 'reopening the panel installs the focus listener again');
    await act(async () => { root.unmount(); });
    assert.equal(dom.window.listenerCount('focus'), 0, 'unmounting removes the focus listener');
    assert.equal(dom.document.listenerCount('visibilitychange'), 0, 'unmounting removes the visibilitychange listener');
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings page: the event switches keep the copy button on the left and the switch on the right (DOM order)', async () => {
  const runtime = makeRuntime(baseState());
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    const cells = findAllElements(container, (node) => node.getAttribute('class') === 'ntf_eventCell');
    assert.equal(cells.length, 4, 'four event cells are mounted');
    for (const cell of cells) {
      const children = cell.children;
      assert.equal(children.length, 2, 'each event cell holds exactly the copy button and the switch');
      assert.equal(children[0].getAttribute('class'), 'ntf_eventLabelButton', 'the copy button is the first child (left)');
      assert.equal(children[1].getAttribute('role'), 'switch', 'the switch is the second child (right)');
      assert.equal(children[1].getAttribute('aria-label'), children[0].textContent, 'both controls carry the same localized label');
    }
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings page: flipping the desktop and menu-bar switches collapses and expands their rows in place', async () => {
  const runtime = makeRuntime(baseState());
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    const row = (value) => findElement(container, (node) => node.getAttribute('data-dsh-notify-row') === value);
    const switchNamed = (label) => findElement(container, (node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === label);
    assert.ok(row('idleAwayMinutes'), 'the idle row is rendered while popups are on');
    assert.ok(row('menubarLeftClick'), 'the left-click row is rendered while the badge is on');
    assert.ok(row('menubarShowCount'), 'the show-count row is rendered while the badge is on');

    const enabledSwitch = switchNamed('桌面通知');
    assert.ok(enabledSwitch, 'the desktop switch is mounted');
    await act(async () => { enabledSwitch.click(); });
    assert.equal(enabledSwitch.getAttribute('aria-checked'), 'false', 'the desktop switch flips off');
    assert.equal(row('idleAwayMinutes'), null, 'the idle row collapses when popups are turned off');
    assert.ok(row('enabled'), 'the desktop switch row stays');
    await act(async () => { enabledSwitch.click(); });
    assert.equal(enabledSwitch.getAttribute('aria-checked'), 'true', 'the desktop switch flips back on');
    assert.ok(row('idleAwayMinutes'), 'the idle row comes back when popups are turned on');

    const menubarSwitch = switchNamed('菜单栏');
    assert.ok(menubarSwitch, 'the menu-bar switch is mounted');
    await act(async () => { menubarSwitch.click(); });
    assert.equal(menubarSwitch.getAttribute('aria-checked'), 'false', 'the menu-bar switch flips off');
    assert.equal(row('menubarLeftClick'), null, 'the left-click row collapses when the badge is turned off');
    assert.equal(row('menubarShowCount'), null, 'the show-count row collapses when the badge is turned off');
    assert.ok(row('menubarEnabled'), 'the badge switch row stays');
    await act(async () => { menubarSwitch.click(); });
    assert.equal(menubarSwitch.getAttribute('aria-checked'), 'true', 'the menu-bar switch flips back on');
    assert.ok(row('menubarLeftClick'), 'the left-click row comes back when the badge is turned on');
    assert.ok(row('menubarShowCount'), 'the show-count row comes back when the badge is turned on');

    // The component writes through updateSettings with the plain patches.
    assert.deepEqual(runtime.calls.updateSettings, [{ enabled: false }, { enabled: true }, { menubarEnabled: false }, { menubarEnabled: true }]);
    // No greyed-out row is ever rendered while collapsed.
    assert.equal(findAllElements(container, (node) => node.getAttribute('class') === 'ntf_row ntf_rowDisabled').length, 0);
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings page: the primary rows keep their label tier in the mounted DOM', async () => {
  const runtime = makeRuntime(baseState());
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    const row = (value) => findElement(container, (node) => node.getAttribute('data-dsh-notify-row') === value);
    for (const value of ['enabled', 'menubarEnabled', 'developer']) {
      const rowEl = row(value);
      assert.ok(rowEl, `row ${value} is mounted`);
      assert.equal(rowEl.getAttribute('class'), 'ntf_row ntf_rowPrimary', `row ${value} is a primary row`);
      const label = findElement(rowEl, (node) => node.getAttribute('class') === 'ntf_label ntf_labelPrimary');
      assert.ok(label, `row ${value} label carries the primary tier`);
    }
    for (const value of ['idleAwayMinutes', 'menubarLeftClick', 'menubarShowCount']) {
      const rowEl = row(value);
      assert.ok(rowEl, `sub-row ${value} is mounted`);
      assert.equal(rowEl.getAttribute('class'), 'ntf_row', `sub-row ${value} stays a regular row`);
      assert.equal(
        findElement(rowEl, (node) => (node.getAttribute('class') || '').includes('ntf_labelPrimary')),
        null,
        `sub-row ${value} label is not primary`,
      );
    }
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings mute item: muting with displayTitle shows the full title immediately, unmuting clears the optimistic title', async () => {
  const runtime = makeRuntime(baseState());
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement('div', null,
        React.createElement(SessionMenuMuteItem, {
          runtime,
          sessionId: 'session-long-identifier',
          displayTitle: 'Muted Build Pipeline',
        }),
        React.createElement(SettingsSection, { runtime }),
      ));
    });
    const item = findElement(container, (node) => node.getAttribute('data-dsh-notify-mute-item') === 'session-long-identifier');
    assert.ok(item, 'the session menu mute item is rendered');
    assert.equal(item.getAttribute('data-muted'), 'false');
    const glyph = findElement(item, (node) => node.getAttribute('class') === 'ntf_menuItemGlyph');
    assert.ok(glyph, 'the menu item renders its glyph');
    assert.equal(glyph.getAttribute('aria-hidden'), 'true');
    assert.equal(glyph.getAttribute('stroke-width'), '1.75', 'SVG attributes are preserved');
    await act(async () => { item.click(); });
    assert.deepEqual(runtime.calls.rememberSessionTitle, [
      { sessionId: 'session-long-identifier', title: 'Muted Build Pipeline' },
    ], 'the menu row remembers the display title before updating settings');
    assert.equal(runtime.state.mutedSessionTitles['session-long-identifier'], 'Muted Build Pipeline');
    assert.equal(item.getAttribute('data-muted'), 'true');
    const mutedToggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    assert.ok(mutedToggle, 'the muted summary row exposes a toggle button');
    assert.equal(mutedToggle.getAttribute('aria-expanded'), 'false', 'the muted list is collapsed by default');
    assert.equal(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-list') === ''), null, 'the muted list is not mounted while collapsed');
    await act(async () => { mutedToggle.click(); });
    assert.equal(mutedToggle.getAttribute('aria-expanded'), 'true', 'clicking the toggle expands the muted list');
    assert.ok(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-list') === ''), 'the muted list is mounted when expanded');
    assert.ok(findElement(container, (node) => node.getAttribute('class') === 'ntf_mutedId' && node.textContent === 'Muted Build Pipeline'), 'the settings page shows the full title instead of the truncated id');
    assert.equal(findElement(container, (node) => node.getAttribute('class') === 'ntf_mutedId' && node.textContent === 'session-long-…'), null);
    await act(async () => { item.click(); });
    assert.equal(runtime.state.mutedSessionTitles['session-long-identifier'], undefined, 'the optimistic title is cleared on unmute');
    assert.equal(item.getAttribute('data-muted'), 'false');
    assert.ok(findElement(container, (node) => node.getAttribute('class') === 'ntf_mutedEmpty'), 'the expanded list shows the empty hint after unmuting the last session');
    assert.equal(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-long-identifier'), null, 'the muted row is gone');
    assert.equal(findElement(item, (node) => node.getAttribute('class') === 'ntf_menuItemGlyph')?.getAttribute('aria-hidden'), 'true', 'the glyph stays decorative in both states');
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings mute item: blank or absent displayTitle never remembers a fallback optimistic title', async () => {
  for (const displayTitle of ['', '   ', undefined]) {
    const runtime = makeRuntime(baseState());
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(React.createElement('div', null,
          React.createElement(SessionMenuMuteItem, { runtime, sessionId: 'sess-untitled', displayTitle }),
          ...(displayTitle === undefined ? [React.createElement(SessionMenuMuteItem, { runtime, sessionId: 'sess-absent' })] : []),
        ));
      });
      const id = displayTitle === undefined ? 'sess-absent' : 'sess-untitled';
      const item = findElement(container, (node) => node.getAttribute('data-dsh-notify-mute-item') === id);
      assert.ok(item, `the mute item for ${JSON.stringify(displayTitle)} is rendered`);
      assert.ok((item.getAttribute('aria-label') || '').includes('未命名会话'), 'the accessible label still uses the noTitle fallback');
      await act(async () => { item.click(); });
      assert.deepEqual(runtime.calls.rememberSessionTitle, [], `displayTitle=${JSON.stringify(displayTitle)} must not remember the noTitle fallback`);
      assert.deepEqual(runtime.state.mutedSessionTitles, {});
      assert.deepEqual(runtime.calls.updateSettings.at(-1), { mutedSessionIds: [id] });
    } finally {
      if (container.parentNode) container.parentNode.removeChild(container);
    }
  }
});

test('settings muted list: expand shows titles, truncated ids, single and bulk unmute patches', async () => {
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta', 'short'] },
    mutedSessionTitles: { 'session-alpha': 'Refactor build', 'session-beta': '   ' },
  }));
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    const toggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    assert.ok(toggle, 'the muted summary row exposes a toggle button');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'the muted list is collapsed by default');
    assert.equal(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-list') === ''), null, 'no list is mounted before expanding');
    assert.equal(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-clear') === ''), null, 'bulk unmute stays hidden while collapsed');
    assert.ok(findElement(container, (node) => node.getAttribute('class') === 'ntf_hint' && node.textContent === '已静音 3 个会话'), 'the summary row shows the count');
    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'the toggle expands the muted list');
    assert.ok(findElement(container, (node) => node.textContent === '收起'), 'the button copy switches to collapse');
    assert.ok(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-list') === ''), 'the muted list is mounted when expanded');
    assert.ok(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-clear') === ''), 'bulk unmute appears for >= 2 muted sessions');

    // Resolved title wins with no tooltip; blank/unresolved ids fall back to truncated label + id tooltip.
    const alpha = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-alpha');
    assert.equal(findElement(alpha, (node) => node.getAttribute('class') === 'ntf_mutedId')?.textContent, 'Refactor build');
    assert.equal(findElement(alpha, (node) => node.getAttribute('class') === 'ntf_mutedId')?.getAttribute('title'), null);
    assert.equal(findElement(alpha, (node) => node.getAttribute('aria-label') === '取消静音 Refactor build')?.tagName, 'BUTTON');
    const beta = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-beta');
    assert.equal(findElement(beta, (node) => node.getAttribute('class') === 'ntf_mutedId')?.textContent, 'session-…');
    assert.equal(findElement(beta, (node) => node.getAttribute('class') === 'ntf_mutedId')?.getAttribute('title'), 'session-beta');
    const short = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'short');
    assert.equal(findElement(short, (node) => node.getAttribute('class') === 'ntf_mutedId')?.textContent, 'short');
    assert.equal(findElement(short, (node) => node.getAttribute('class') === 'ntf_mutedId')?.getAttribute('title'), 'short');

    // Single-row unmute removes only that id; bulk unmute clears the rest.
    const removeBeta = findElement(beta, (node) => node.getAttribute('aria-label') === '取消静音 session-beta');
    await act(async () => { removeBeta.click(); });
    assert.deepEqual(runtime.calls.updateSettings.at(-1), { mutedSessionIds: ['session-alpha', 'short'] });
    const clearAll = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-clear') === '');
    await act(async () => { clearAll.click(); });
    assert.deepEqual(runtime.calls.updateSettings.at(-1), { mutedSessionIds: [] });
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings mute switch: turning muting off hides the manage button, collapses the list and keeps the saved count', async () => {
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta'] },
    mutedSessionTitles: { 'session-alpha': 'Refactor build' },
    mutedSessionWorkspaces: { 'session-alpha': 'dsh-notify' },
  }));
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    const toggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    assert.ok(toggle, 'the manage button is shown while muting is on');
    await act(async () => { toggle.click(); });
    assert.ok(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-list') === ''), 'the muted list is expanded');
    const muteSwitch = findElement(container, (node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === '启用会话静音');
    assert.ok(muteSwitch, 'the mute master switch is always rendered');
    assert.equal(muteSwitch.getAttribute('aria-checked'), 'true');
    await act(async () => { muteSwitch.click(); });
    assert.deepEqual(runtime.calls.updateSettings.at(-1), { muteEnabled: false });
    assert.equal(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === ''), null, 'the manage button is hidden while muting is off');
    assert.equal(findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-list') === ''), null, 'turning muting off collapses the list');
    assert.ok(findElement(container, (node) => node.getAttribute('class') === 'ntf_hint' && node.textContent === '已关闭（已保留 2 个会话）'), 'the summary explains the kept list');
    assert.equal(muteSwitch.getAttribute('aria-checked'), 'false');
    await act(async () => { muteSwitch.click(); });
    assert.deepEqual(runtime.calls.updateSettings.at(-1), { muteEnabled: true });
    const toggleAgain = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    assert.ok(toggleAgain, 'the manage button comes back when muting is re-enabled');
    assert.equal(toggleAgain.getAttribute('aria-expanded'), 'false', 're-enabling starts collapsed');
    assert.ok(findElement(container, (node) => node.getAttribute('class') === 'ntf_hint' && node.textContent === '已静音 2 个会话'));
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings muted list: rows are most-recent-first and carry the workspace name', async () => {
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta', 'short'] },
    mutedSessionTitles: { 'session-alpha': 'Refactor build' },
    mutedSessionWorkspaces: { 'session-alpha': 'dsh-notify', short: '   ' },
  }));
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime })); });
    const toggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    assert.ok(toggle, 'the muted summary row exposes a toggle button');
    await act(async () => { toggle.click(); });
    const items = findAllElements(container, (node) => node.hasAttribute('data-dsh-notify-muted-item'));
    assert.deepEqual(
      items.map((node) => node.getAttribute('data-dsh-notify-muted-item')),
      ['short', 'session-beta', 'session-alpha'],
      'most recent mute first',
    );
    const alpha = items.find((node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-alpha');
    assert.equal(findElement(alpha, (node) => node.getAttribute('class') === 'ntf_mutedWorkspace')?.textContent, 'dsh-notify');
    const meta = findElement(alpha, (node) => node.getAttribute('class') === 'ntf_mutedMeta');
    assert.ok(meta, 'the id and workspace sit in the vertical meta block');
    assert.ok(findElement(meta, (node) => node.getAttribute('class') === 'ntf_mutedId'));
    assert.ok(findElement(meta, (node) => node.getAttribute('class') === 'ntf_mutedWorkspace'));
    const beta = items.find((node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-beta');
    assert.equal(findElement(beta, (node) => node.getAttribute('class') === 'ntf_mutedWorkspace'), null, 'no workspace span when none resolved');
    const short = items.find((node) => node.getAttribute('data-dsh-notify-muted-item') === 'short');
    assert.equal(findElement(short, (node) => node.getAttribute('class') === 'ntf_mutedWorkspace'), null, 'a blank workspace name renders no span');
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings muted list: clicking a muted session title closes the view then opens that session', async () => {
  const order = [];
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta'] },
    mutedSessionTitles: { 'session-alpha': 'Refactor build' },
    mutedSessionWorkspaces: { 'session-alpha': 'dsh-notify' },
  }));
  runtime.openSession = (sessionId) => order.push(`open:${sessionId}`);
  const close = () => order.push('close');
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime, close })); });
    const toggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    assert.ok(toggle, 'the muted summary row exposes a toggle button');
    await act(async () => { toggle.click(); });
    const openAlpha = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-open') === 'session-alpha');
    assert.ok(openAlpha, 'a muted row exposes the jump control when the runtime can open sessions');
    assert.equal(openAlpha.tagName, 'BUTTON');
    assert.equal(openAlpha.getAttribute('type'), 'button');
    assert.equal(openAlpha.getAttribute('class'), 'ntf_mutedOpen');
    // The label and workspace sit inside the jump button; the unmute action stays a sibling.
    assert.equal(findElement(openAlpha, (node) => node.getAttribute('class') === 'ntf_mutedId')?.textContent, 'Refactor build');
    assert.equal(findElement(openAlpha, (node) => node.getAttribute('class') === 'ntf_mutedWorkspace')?.textContent, 'dsh-notify');
    const alphaItem = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-alpha');
    const removeAlpha = findElement(alphaItem, (node) => node.getAttribute('aria-label') === '取消静音 Refactor build');
    assert.equal(removeAlpha?.tagName, 'BUTTON');
    assert.equal(openAlpha.contains(removeAlpha), false, 'the unmute button is not nested inside the jump button');
    await act(async () => { openAlpha.click(); });
    assert.deepEqual(order, ['close', 'open:session-alpha'], 'close runs first, then the row session id is opened');
    // Unmuting a row never closes the view or navigates.
    const betaItem = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-beta');
    const removeBeta = findElement(betaItem, (node) => node.getAttribute('aria-label') === '取消静音 session-beta');
    await act(async () => { removeBeta.click(); });
    assert.deepEqual(order, ['close', 'open:session-alpha'], 'the unmute action does not navigate');
    assert.deepEqual(runtime.calls.updateSettings.at(-1), { mutedSessionIds: ['session-alpha'] });
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings muted list: a throwing close action never blocks opening the session', async () => {
  const order = [];
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha'] },
    mutedSessionTitles: { 'session-alpha': 'Refactor build' },
  }));
  runtime.openSession = (sessionId) => order.push(`open:${sessionId}`);
  const close = () => { order.push('close'); throw new Error('view already gone'); };
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime, close })); });
    const toggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    await act(async () => { toggle.click(); });
    const openAlpha = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-open') === 'session-alpha');
    assert.ok(openAlpha);
    await act(async () => { openAlpha.click(); });
    assert.deepEqual(order, ['close', 'open:session-alpha'], 'the navigation still runs after the close error is swallowed');
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test('settings muted list: without runtime.openSession the titles stay plain non-button nodes', async () => {
  const closeCalls = [];
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha'] },
    mutedSessionTitles: { 'session-alpha': 'Refactor build' },
  }));
  assert.equal(runtime.openSession, undefined, 'the default double cannot open sessions');
  const close = () => closeCalls.push('close');
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(SettingsSection, { runtime, close })); });
    const toggle = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-toggle') === '');
    await act(async () => { toggle.click(); });
    assert.equal(findElement(container, (node) => node.hasAttribute('data-dsh-notify-muted-open')), null, 'no jump button is rendered');
    const item = findElement(container, (node) => node.getAttribute('data-dsh-notify-muted-item') === 'session-alpha');
    const meta = findElement(item, (node) => node.getAttribute('class') === 'ntf_mutedMeta');
    assert.equal(meta?.tagName, 'DIV', 'the meta block stays a plain div');
    assert.equal(findElement(meta, (node) => node.getAttribute('class') === 'ntf_mutedId')?.textContent, 'Refactor build');
    const buttons = findAllElements(item, (node) => node.tagName === 'BUTTON');
    assert.deepEqual(buttons.map((node) => node.getAttribute('aria-label')), ['取消静音 Refactor build'], 'only the unmute button remains');
    // Clicking the title text is inert: no close, no navigation.
    await act(async () => { meta.click(); });
    assert.deepEqual(closeCalls, [], 'the plain title never closes the view');
  } finally {
    if (container.parentNode) container.parentNode.removeChild(container);
  }
});

test.after(() => { dom.uninstall(); });
