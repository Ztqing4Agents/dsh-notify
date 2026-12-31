/**
 * dsh-notify macOS menu-bar unread badge helper (JavaScript for Automation).
 *
 * Run by the dsh-notify Host with:
 *   /usr/bin/osascript -l JavaScript assets/menubar-darwin.js <view.json> <hostPid>
 *
 * Copy is NEVER hardcoded here: every label and status text comes from view.json, which
 * the Host rewrites atomically (temp file + rename) from locale/{zh,en}.json. The helper
 * polls the view file's mtime+size every 500 ms, redraws only when it changed, checks
 * that the Host process is still alive, and quits when the Host writes {"quit": true}
 * to the action file or disappears.
 *
 * Menu actions are handed back to the Host by writing `menubar-action.json` next to the
 * view file: the Host polls that file with fs.watchFile and dispatches each new `id`
 * once. A quit marker ({id, quit: true}) is also written just before exit so a stale
 * action never replays after a restart.
 *
 * Bridge notes (verified on macOS 26 / JavaScriptCore on this machine):
 *   - `ObjC.import('AppKit')` and `ObjC.import('objc')` are required before `$.NS…`.
 *   - one-argument initialisers cannot be reached through `.method(...)`; JXA exposes
 *     `NSMenuItem.alloc.initWithTitleActionKeyEquivalent(...)` instead.
 *   - the bridge does not surface void zero-argument selectors (`removeAllItems`), so
 *     the menu is emptied with `removeItemAtIndex(0)` and the run loop is stopped with a
 *     flag + explicit `NSApplication.terminate`.
 *   - menu items get a target through `objc_allocateClassPair` + `class_addMethod` with
 *     `imp_implementationWithBlock`; a selector string created with `.js` is mangled and
 *     the dispatch throws, so selectors are built with `NSSelectorFromString($('…'))`.
 *   - passing `null` to an ObjC reference parameter bridges to NSNull and throws; pass
 *     `$()` instead.
 *   - `$.kill` is not bridged; bind the C function first (`ObjC.bindFunction`).
 *
 * This file is an automation script, not an ES module: no import/export.
 */
/**
 * osascript entry point: JXA calls the top-level `run(args)` function with the script
 * arguments (not the `argv` global, which does not exist in osascript).
 *
 * @param {string[]} args - `[view.json path, hostPid]`.
 * @returns {string} empty string.
 */
function run(args) {
  var viewPath = args && args[0] ? String(args[0]) : '';
  var hostPid = parseInt(args && args[1] ? String(args[1]) : '0', 10);
  if (viewPath === '') return '';

  ObjC.import('AppKit');
  ObjC.import('objc');

  var pathLib = $.NSString.stringWithString(viewPath).stringByDeletingLastPathComponent.js;
  var actionPath = pathLib + '/menubar-action.json';
  var POLL_SECONDS = 0.5;
  var MAX_TITLE_CHARS = 60;
  var actionCounter = 0;
  var lastActionSeen = '';
  var lastKey = '';
  var signature = '';
  var quitting = false;
  var menu = null;

  /** Bound C kill(pid, 0): 0 while the Host process exists. */
  var killBound = false;
  function processAlive(pid) {
    if (!(pid > 0)) return true;
    try {
      if (!killBound) {
        ObjC.bindFunction('kill', ['int', ['int', 'int']]);
        killBound = true;
      }
      return $.kill(pid, 0) === 0;
    } catch (e) {
      return true;
    }
  }

  function readText(path) {
    try {
      var s = $.NSString.stringWithContentsOfFileEncodingError($(path), $.NSUTF8StringEncoding, $());
      if (!s || s.isNil()) return null;
      return String(s.js);
    } catch (e) {
      return null;
    }
  }

  function parseJson(text) {
    if (typeof text !== 'string' || text === '') return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function statKey(path) {
    try {
      var info = $.NSFileManager.defaultManager.attributesOfItemAtPathError($(path), $());
      if (!info || info.isNil()) return '';
      var mtime = info.objectForKey($('NSFileModificationDate'));
      var size = info.objectForKey($('NSFileSize'));
      var mt = mtime && !mtime.isNil() ? String(mtime.timeIntervalSince1970.js) : '';
      var sz = size && !size.isNil() ? String(size.js) : '';
      return mt + ':' + sz;
    } catch (e) {
      return '';
    }
  }

  /** Write one JSON payload into the action file atomically (temp + move). */
  function writeActionFile(payload) {
    try {
      var fm = $.NSFileManager.defaultManager;
      var tmp = pathLib + '/.menubar-action.' + String($.NSProcessInfo.processInfo.processIdentifier.js) + '.tmp';
      var text = JSON.stringify(payload);
      var ok = $(text).writeToFileAtomicallyEncodingError($(tmp), false, $.NSUTF8StringEncoding, $());
      if (!ok) return false;
      fm.removeItemAtPathError($(actionPath), $());
      fm.moveItemAtPathToPathError($(tmp), $(actionPath), $());
      return true;
    } catch (e) {
      return false;
    }
  }

  function writeAction(action) {
    actionCounter += 1;
    return writeActionFile({ id: 'a' + Date.now() + '-' + actionCounter, action: action });
  }

  // ---- icon: the DSH Desktop app icon when installed, otherwise the system bell symbol
  function resolveIcon() {
    try {
      var appUrl = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier($('com.deepseek.dsh'));
      if (appUrl && !appUrl.isNil()) {
        var fileIcon = $.NSWorkspace.sharedWorkspace.iconForFile(appUrl.path);
        if (fileIcon && !fileIcon.isNil()) {
          fileIcon.setSize($.NSMakeSize(18, 18));
          fileIcon.setTemplate(false);
          return fileIcon;
        }
      }
    } catch (e) {
      // fall through to the system symbol
    }
    try {
      var symbol = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription($('bell.fill'), $(''));
      if (symbol && !symbol.isNil()) {
        symbol.setSize($.NSMakeSize(18, 18));
        symbol.setTemplate(true);
        return symbol;
      }
    } catch (e2) {
      // no icon at all: the title-only item still works
    }
    return null;
  }

  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
  var button = statusItem.button;
  var icon = resolveIcon();
  if (icon !== null) {
    button.setImage(icon);
    button.setImagePosition($.NSImageLeft);
  }

  /** One dispatch target class shared by every menu item (the item's tag names the action key). */
  var targetClass = null;
  function dispatchTarget() {
    if (targetClass !== null) return targetClass;
    var cls = $.objc_allocateClassPair($.objc_getClass('NSObject'), 'DshNotifyMenuTarget', 0);
    $.class_addMethod(cls, $.NSSelectorFromString($('openAction:')), $.imp_implementationWithBlock(function (self, cmd, sender) {
      try {
        var key = String(sender.tag.js);
        if (key !== '') writeAction(key);
      } catch (e) {
        // ignore
      }
    }), 'v@:@');
    $.objc_registerClassPair(cls);
    targetClass = $.class_createInstance(cls, 0);
    return targetClass;
  }

  var ACTION_TAGS = ['show-app', 'mark-all-read', 'toggle-enabled'];
  var sessionTags = {};

  function clearMenu() {
    if (menu === null) return;
    try {
      while (menu.numberOfItems > 0) menu.removeItemAtIndex(0);
    } catch (e) {
      // ignore
    }
  }

  function addRow(title, actionKey, tag, enabled) {
    var cell = $.NSMenuItem.alloc;
    var item = cell.initWithTitleActionKeyEquivalent($(title), $.NSSelectorFromString($('openAction:')), $(''));
    item.setTarget(dispatchTarget());
    item.setTag(tag);
    item.setEnabled(enabled);
    menu.addItem(item);
    if (actionKey !== '') sessionTags[actionKey] = true;
    return item;
  }

  function applyView(v) {
    if (!v || typeof v !== 'object') return;
    var sig = JSON.stringify(v);
    if (sig === signature) return;
    signature = sig;
    var i18n = v.i18n || {};
    var kinds = i18n.kinds || {};
    var items = Array.isArray(v.items) ? v.items : [];
    var count = typeof v.count === 'number' ? v.count : 0;

    button.setTitle($(typeof v.countText === 'string' ? v.countText : ''));

    if (menu === null) {
      menu = $.NSMenu.alloc.initWithTitle($(''));
      menu.setAutoenablesItems(false);
      button.setMenu(menu);
    }
    clearMenu();

    // 1) top read-only status line
    var headerText = count <= 0 ? (i18n.none || '') : count === 1 ? (i18n.some || '') : (i18n.many || '').replace('{count}', String(count));
    var headerCell = $.NSMenuItem.alloc;
    var header = headerCell.initWithTitleActionKeyEquivalent($(headerText), null, $(''));
    var field = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 0, 260, 24));
    field.setStringValue($(headerText));
    field.setEditable(false);
    field.setSelectable(false);
    field.setBezeled(false);
    field.setDrawsBackground(false);
    field.setTextColor($.NSColor.labelColor);
    field.setLineBreakMode($.NSLineBreakByTruncatingTail);
    header.setView(field);
    menu.addItem(header);

    // 2) unread sessions (at most 8, newest first)
    sessionTags = {};
    for (var i = 0; i < items.length && i < 8; i += 1) {
      var entry = items[i] || {};
      var id = String(entry.sessionId || '');
      if (id === '') continue;
      var title = typeof entry.title === 'string' && entry.title !== '' ? entry.title : (i18n.unknownSession || '');
      if (title.length > MAX_TITLE_CHARS) title = title.slice(0, MAX_TITLE_CHARS - 1) + '\u2026';
      var kindLabel = kinds[entry.kind] || '';
      var label = (i18n.item || '{title}').replace('{title}', title).replace('{kind}', kindLabel);
      sessionTags['open:' + id] = true;
      addRow(label, 'open:' + id, 'open:' + id, true);
    }

    // 3) separator
    menu.addItem($.NSMenuItem.separatorItem);

    // 4) actions
    addRow(i18n.openApp || '', 'show-app', 'show-app', true);
    addRow(i18n.markAll || '', 'mark-all-read', 'mark-all-read', count > 0);
    addRow(v.paused === true ? (i18n.resume || '') : (i18n.pause || ''), 'toggle-enabled', 'toggle-enabled', true);

    // Re-install the menu so the status button shows the rebuilt items.
    button.setMenu(menu);
  }

  /** Hand over any action the menu item tagged with a session key. */
  function pollOnce() {
    if (quitting) return;
    if (!processAlive(hostPid)) {
      quitting = true;
      return;
    }
    var key = statKey(viewPath);
    if (key !== lastKey) {
      lastKey = key;
      var parsed = parseJson(readText(viewPath));
      if (parsed !== null) applyView(parsed);
    }
    var action = parseJson(readText(actionPath));
    if (action !== null) {
      var aid = typeof action.id === 'string' ? action.id : '';
      if (aid !== '' && aid !== lastActionSeen) {
        lastActionSeen = aid;
        if (action.quit === true) quitting = true;
      }
    }
  }

  // First paint: wait for the Host's initial view (it writes it right after spawn), then
  // fall back to an empty bar so the item always appears.
  var initial = parseJson(readText(viewPath));
  if (initial !== null) {
    applyView(initial);
    lastKey = statKey(viewPath);
  } else {
    applyView({ count: 0, items: [], i18n: {}, countText: '' });
  }
  // Wait asynchronously for the first view if it was not there yet.
  var bootDeadline = Date.now() + 10000;
  if (initial === null) {
    for (var w = 0; w < 20 && Date.now() < bootDeadline; w += 1) {
      var early = parseJson(readText(viewPath));
      if (early !== null) {
        applyView(early);
        lastKey = statKey(viewPath);
        break;
      }
      $.NSRunLoop.mainRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));
      var pending = parseJson(readText(actionPath));
      if (pending !== null && pending.quit === true) {
        quitting = true;
        break;
      }
    }
  }

  // The tick is driven by a repeating timer on the main run loop: it only updates the
  // loop (mtime check + liveness), never calls terminate; the loop below owns exiting.
  var timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(POLL_SECONDS, true, function () {
    pollOnce();
  });
  $.NSRunLoop.mainRunLoop.addTimerForMode(timer, $.NSDefaultRunLoopMode);

  while (!quitting) {
    $.NSRunLoop.mainRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(POLL_SECONDS));
  }

  writeActionFile({ id: 'q' + Date.now(), quit: true });
  app.terminate($());
  return '';
}
