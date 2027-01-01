/**
 * dsh-notify macOS menu-bar unread badge helper (JavaScript for Automation).
 *
 * Run by the dsh-notify Host with:
 *   /usr/bin/osascript -l JavaScript assets/menubar-darwin.js <view.json> <hostPid> <instanceId>
 *
 * The third argument is this process's instance identity. The view file carries the identity
 * of the helper it addresses: a `quit: true` view is honoured only when it names this
 * instance (or carries no identity at all), and a normal view addressed to a DIFFERENT
 * instance makes this (older) helper remove its icon and exit, so a restart never leaves two
 * status items behind. A `quit: true` view found at startup is a leftover and is ignored.
 *
 * Copy is NEVER hardcoded here: every label and status text comes from view.json, which
 * the Host rewrites atomically (temp file + rename) from locale/{zh,en}.json. A repeating
 * NSTimer (0.5 s, common run-loop modes) checks the view file's mtime+size and redraws
 * only when it changed, and checks that the Host process is still alive.
 *
 * Interaction: the status item button has no persistent menu. A right click (or Control +
 * left click) always pops the menu with `popUpStatusItemMenu`; a plain left click either
 * pops the menu (view.leftClick === 'open-menu') or raises the DSH window
 * (`show-app`, the default). Menu actions are reported back to the Host as one JSON
 * line on stdout: `{"action":"<action>"}\n`.
 *
 * Bridge notes (verified on macOS 26 / JavaScriptCore on this machine):
 *   - `ObjC.import('AppKit')` and `ObjC.import('objc')` are required before `$.NS…`.
 *   - one-argument initialisers cannot be reached through `.method(...)`; JXA exposes
 *     `NSMenuItem.alloc.initWithTitleActionKeyEquivalent(...)` instead.
 *   - the bridge does not surface void zero-argument selectors (`removeAllItems`), so
 *     the menu is emptied with `removeItemAtIndex(0)`.
 *   - menu items get a target through `ObjC.registerSubclass` (`superclass: 'NSObject'`,
 *     `methods: { '<selector>': { types, implementation } }`) or class_addMethod; the
 *     callback signature is `(self, cmd, sender)`.
 *   - selectors are built with `NSSelectorFromString($('…'))`; a `.js` string is mangled
 *     and the dispatch throws.
 *   - passing `null` to an ObjC reference parameter bridges to NSNull and throws; pass
 *     `$()` instead.
 *   - `$.kill` is not bridged; bind the C function first (`ObjC.bindFunction`).
 *
 * This file is an automation script, not an ES module: no import/export.
 */

/**
 * Official DSH whale mark silhouette (the client's `FISH_LOGO_PATH`, native viewBox
 * 23.16 × 17.04), inlined as static numbers: the helper never reads the DSH install or
 * app.asar at runtime.
 */
var WHALE_VIEWBOX = { width: 23.16, height: 17.04 };
var WHALE_PATH = 'M22.9168 1.43018C22.6713 1.31018 22.5658 1.53918 22.4223 1.65519C22.3733 1.69269 22.3318 1.74169 22.2903 1.78669C21.9317 2.1697 21.5127 2.42121 20.9657 2.39121C20.1657 2.34621 19.4827 2.59771 18.8787 3.20973C18.7502 2.45521 18.3236 2.0047 17.6746 1.71569C17.3351 1.56568 16.9916 1.41518 16.7536 1.08867C16.5876 0.856163 16.5421 0.597155 16.4591 0.341647C16.4061 0.187643 16.3536 0.0301382 16.1761 0.00363739C15.9836 -0.0263635 15.9081 0.135141 15.8326 0.270145C15.5306 0.822162 15.4136 1.43018 15.4251 2.0462C15.4516 3.43174 16.0366 4.53527 17.1991 5.3203C17.3311 5.4103 17.3651 5.5003 17.3236 5.63181C17.2441 5.90231 17.1501 6.16482 17.0671 6.43533C17.0141 6.60784 16.9351 6.64584 16.7501 6.57033C16.1121 6.30383 15.5611 5.90931 15.074 5.4328C14.2475 4.63328 13.5 3.75075 12.568 3.05973C12.349 2.89822 12.13 2.74822 11.9034 2.60522C10.9524 1.68169 12.028 0.923165 12.277 0.833162C12.5375 0.739159 12.3675 0.41615 11.5259 0.42015C10.6844 0.42365 9.91439 0.705658 8.93286 1.08117C8.78935 1.13767 8.63835 1.17867 8.48384 1.21267C7.59332 1.04367 6.66829 1.00617 5.70226 1.11517C3.88321 1.31768 2.43016 2.1777 1.36213 3.64575C0.0790928 5.4103 -0.222916 7.41536 0.146595 9.50642C0.535106 11.7105 1.66014 13.535 3.38869 14.9616C5.18125 16.4406 7.24581 17.1657 9.60138 17.0266C11.0319 16.9441 12.6245 16.7526 14.421 15.2321C14.874 15.4576 15.3496 15.5476 16.1381 15.6151C16.7456 15.6716 17.3306 15.5851 17.7836 15.4911C18.4931 15.3411 18.4441 14.6841 18.1876 14.5636C16.1081 13.595 16.5646 13.9891 16.1496 13.67C17.2061 12.42 18.8202 10.1979 19.3182 7.17235C19.3672 6.83834 19.4297 6.36783 19.4222 6.09732C19.4182 5.93231 19.4562 5.86831 19.6447 5.84931C20.1657 5.78931 20.6712 5.64681 21.1357 5.3913C22.4833 4.65528 23.0268 3.44624 23.1548 1.9972C23.1738 1.77569 23.1508 1.54668 22.9168 1.43018ZM11.1749 14.4736C9.15936 12.889 8.18184 12.3675 7.77832 12.39C7.40081 12.4125 7.46881 12.8445 7.55182 13.126C7.63882 13.404 7.75182 13.5955 7.91033 13.8396C8.01983 14.0011 8.09533 14.2411 7.80083 14.4216C7.15181 14.8231 6.02327 14.2866 5.97027 14.2601C4.65673 13.4865 3.5587 12.4655 2.78467 11.069C2.03715 9.72493 1.60314 8.28289 1.53164 6.74384C1.51264 6.37233 1.62214 6.24082 1.99215 6.17332C2.47916 6.08332 2.98118 6.06432 3.46769 6.13582C5.52476 6.43633 7.27581 7.35586 8.74385 8.8129C9.58188 9.64243 10.2159 10.634 10.8689 11.6025C11.5634 12.631 12.3105 13.611 13.262 14.4146C13.598 14.6961 13.866 14.9101 14.1225 15.0681C13.349 15.1546 12.058 15.1731 11.1749 14.4746L11.1749 14.4736ZM12.141 8.25988C12.141 8.09488 12.273 7.96338 12.439 7.96338C12.4765 7.96338 12.5105 7.97088 12.541 7.98188C12.5825 7.99688 12.6205 8.01938 12.6505 8.05338C12.7035 8.10588 12.7335 8.18088 12.7335 8.25988C12.7335 8.42489 12.6015 8.55639 12.4355 8.55639C12.2695 8.55639 12.141 8.42489 12.141 8.25988ZM15.1415 9.79893C14.949 9.87793 14.7565 9.94544 14.5715 9.95294C14.2845 9.96794 13.9715 9.85143 13.8015 9.70893C13.5375 9.48742 13.3485 9.36342 13.2695 8.97691C13.2355 8.8119 13.2545 8.55639 13.2845 8.40989C13.3525 8.09438 13.277 7.89187 13.0545 7.70787C12.8735 7.55786 12.643 7.51636 12.39 7.51636C12.2955 7.51636 12.209 7.47486 12.1445 7.44136C12.039 7.38886 11.9519 7.25735 12.035 7.09585C12.0615 7.04335 12.19 6.91584 12.22 6.89334C12.5635 6.69784 12.9595 6.76184 13.326 6.90834C13.6655 7.04735 13.9225 7.30236 14.292 7.66287C14.6695 8.09838 14.7375 8.21838 14.9525 8.54539C15.1225 8.8009 15.277 9.06341 15.3831 9.36392C15.4471 9.55142 15.3641 9.70493 15.1415 9.79893Z';

/**
 * Parse SVG path data into a command sequence, preserving the original subpaths:
 * `['M', x, y]`, `['L', x, y]`, `['C', c1x, c1y, c2x, c2y, x, y]`, `['Z']`.
 * The official whale mark uses only absolute M/C/L/Z commands (4 subpaths whose
 * nonzero winding carves the belly, eye and cheek cut-outs out of the silhouette).
 * @param {string} data - SVG path data.
 * @returns {Array<Array<number|string>>} command sequence in path order.
 */
function parseWhalePath(data) {
  var tokens = data.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  var commands = [];
  var i = 0;
  function num() {
    return parseFloat(tokens[i++]);
  }
  while (i < tokens.length) {
    if (!/[A-Za-z]/.test(tokens[i])) break;
    var cmd = tokens[i++];
    if (cmd === 'M') {
      commands.push(['M', num(), num()]);
    } else if (cmd === 'L') {
      commands.push(['L', num(), num()]);
    } else if (cmd === 'C') {
      commands.push(['C', num(), num(), num(), num(), num(), num()]);
    } else if (cmd === 'Z' || cmd === 'z') {
      commands.push(['Z']);
    } else {
      break;
    }
  }
  return commands;
}

/**
 * Render the whale mark into one transparent NSBitmapImageRep of `pxW × pxH` pixels with
 * a CoreGraphics bitmap context: `CGContextSetRGBFillColor` + `CGPath` are callable from
 * JXA, while `NSColor.set` / `NSBezierPath.fill` are not surfaced by the bridge.
 * @param {Array<Array<number|string>>} commands - parsed command sequence.
 * @param {number} pxW - bitmap width in pixels.
 * @param {number} pxH - bitmap height in pixels.
 * @returns {object|null} the bitmap image rep, or null when unavailable.
 */
function renderWhaleBitmap(commands, pxW, pxH) {
  var cs = null;
  var ctx = null;
  var path = null;
  var cgimg = null;
  try {
    cs = $.CGColorSpaceCreateDeviceRGB();
    ctx = $.CGBitmapContextCreate(null, pxW, pxH, 8, pxW * 4, cs, $.kCGImageAlphaPremultipliedLast);
    if (!ctx) return null;
    $.CGContextSetRGBFillColor(ctx, 0, 0, 0, 1);
    path = $.CGPathCreateMutable();
    var pad = pxH >= 36 ? 2 : 1;
    var scale = Math.min((pxW - pad * 2) / WHALE_VIEWBOX.width, (pxH - pad * 2) / WHALE_VIEWBOX.height);
    var offsetX = (pxW - WHALE_VIEWBOX.width * scale) / 2;
    var offsetY = (pxH - WHALE_VIEWBOX.height * scale) / 2;
    // CGContext has a bottom-left origin; flip Y so the SVG (top-left) silhouette reads
    // upright in the template image.
    var X = function (v) { return offsetX + v * scale; };
    var Y = function (v) { return pxH - (offsetY + v * scale); };
    for (var i = 0; i < commands.length; i += 1) {
      var c = commands[i];
      if (c[0] === 'M') {
        $.CGPathMoveToPoint(path, null, X(/** @type {number} */ (c[1])), Y(/** @type {number} */ (c[2])));
      } else if (c[0] === 'L') {
        $.CGPathAddLineToPoint(path, null, X(/** @type {number} */ (c[1])), Y(/** @type {number} */ (c[2])));
      } else if (c[0] === 'C') {
        $.CGPathAddCurveToPoint(path, null,
          X(/** @type {number} */ (c[1])), Y(/** @type {number} */ (c[2])),
          X(/** @type {number} */ (c[3])), Y(/** @type {number} */ (c[4])),
          X(/** @type {number} */ (c[5])), Y(/** @type {number} */ (c[6])),
        );
      } else if (c[0] === 'Z') {
        $.CGPathCloseSubpath(path);
      }
    }
    $.CGContextAddPath(ctx, path);
    $.CGContextFillPath(ctx);
    cgimg = $.CGBitmapContextCreateImage(ctx);
    if (!cgimg) return null;
    var rep = $.NSBitmapImageRep.alloc.initWithCGImage(cgimg);
    if (!rep || rep.isNil()) return null;
    return rep;
  } catch (e) {
    return null;
  } finally {
    if (cgimg) $.CGImageRelease(cgimg);
    if (path) $.CGPathRelease(path);
    if (ctx) $.CGContextRelease(ctx);
    if (cs) $.CGColorSpaceRelease(cs);
  }
}

/**
 * Build the 22 × 18 pt template image from one 1x and one 2x bitmap (the whale viewBox is
 * 23.16 × 17.04; ~1 pt padding on each side keeps it optically centred).
 * @returns {object|null} the NSImage, or null when unavailable.
 */
function buildWhaleIcon() {
  try {
    var commands = parseWhalePath(WHALE_PATH);
    var image = $.NSImage.alloc.initWithSize($.NSMakeSize(22, 18));
    var oneX = renderWhaleBitmap(commands, 22, 18);
    var twoX = renderWhaleBitmap(commands, 44, 36);
    if (oneX !== null) {
      oneX.size = $.NSMakeSize(22, 18);
      image.addRepresentation(oneX);
    }
    if (twoX !== null) {
      twoX.size = $.NSMakeSize(22, 18);
      image.addRepresentation(twoX);
    }
    if (image.representations.count === 0) return null;
    image.setTemplate(true);
    return image;
  } catch (e) {
    return null;
  }
}

/**
 * osascript entry point: JXA calls the top-level `run(args)` function with the script
 * arguments (not the `argv` global, which does not exist in osascript).
 *
 * @param {string[]} args - `[view.json path, hostPid, instanceId]`.
 * @returns {string} empty string.
 */
function run(args) {
  var viewPath = args && args[0] ? String(args[0]) : '';
  var hostPid = parseInt(args && args[1] ? String(args[1]) : '0', 10);
  var myInstanceId = args && args[2] ? String(args[2]) : '';
  if (viewPath === '') return '';

  ObjC.import('AppKit');
  ObjC.import('objc');

  var POLL_SECONDS = 0.5;
  var MAX_TITLE_CHARS = 60;
  var lastKey = '';
  var signature = '';
  var menu = null;
  /** Current view facts the click block reads (kept outside applyView). */
  var viewState = { leftClick: 'open-app' };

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
      var inode = info.objectForKey($('NSFileSystemFileNumber'));
      var rawMt = mtime && !mtime.isNil() ? mtime.timeIntervalSince1970 : '';
      var mt = typeof rawMt === 'number' ? String(rawMt) : (rawMt ? String(ObjC.unwrap(rawMt)) : '');
      var sz = size && !size.isNil() ? String(ObjC.unwrap(size)) : '';
      var ino = inode && !inode.isNil() ? String(ObjC.unwrap(inode)) : '';
      return mt + ':' + sz + ':' + ino;
    } catch (e) {
      return '';
    }
  }

  /** Report one action back to the Host as a single JSON line on stdout. */
  function report(action) {
    try {
      var line = JSON.stringify({ action: action }) + '\n';
      var data = $(line).dataUsingEncoding($.NSUTF8StringEncoding);
      $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
    } catch (e) {
      // stdout is best-effort; the Host still owns the child lifetime
    }
  }

  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
  var button = statusItem.button;
  var icon = buildWhaleIcon();
  if (icon !== null) {
    button.setImage(icon);
    button.setImagePosition($.NSImageLeft);
  }

  /**
   * Take our own status item out of the menu bar first (terminating the app alone can leave
   * a ghost icon behind), then terminate the app.
   */
  function shutdown() {
    try {
      $.NSStatusBar.systemStatusBar.removeStatusItem(statusItem);
    } catch (e) {
      // the item may already be gone
    }
    try {
      app.terminate($());
    } catch (e) {
      // ignore
    }
  }

  /** Keep the block objects referenced for the whole run (JSC may otherwise collect them). */
  var retainedBlocks = [];
  /** One shared dispatch target for the status button and every menu item. */
  function createTarget() {
    var targetClass = null;
    return function () {
      if (targetClass !== null) return targetClass;
      var clickBlock = ObjC.block('v@@@', function (self, cmd, sender) {
        try {
          var ev = app.currentEvent;
          if (!ev || ev.isNil()) {
            if (viewState.leftClick === 'open-menu' && menu !== null) {
              statusItem.popUpStatusItemMenu(menu);
              return;
            }
            report('show-app');
            return;
          }
          var right = ev.type === $.NSEventTypeRightMouseUp || (ev.type === $.NSEventTypeLeftMouseUp && ev.modifierFlags & $.NSEventModifierFlagControl);
          if (right) {
            if (menu !== null) statusItem.popUpStatusItemMenu(menu);
            return;
          }
          if (viewState.leftClick === 'open-menu') {
            if (menu !== null) statusItem.popUpStatusItemMenu(menu);
            return;
          }
          report('show-app');
        } catch (e) {
          // ignore
        }
      });
      var menuBlock = ObjC.block('v@@@', function (self, cmd, sender) {
        try {
          var obj = sender.representedObject;
          var key = obj && !obj.isNil() ? String(ObjC.unwrap(obj)) : '';
          if (key !== '') report(key);
        } catch (e) {
          // ignore
        }
      });
      retainedBlocks.push(clickBlock, menuBlock);
      var cls = $.objc_allocateClassPair($.objc_getClass('NSObject'), 'DshNotifyTarget', 0);
      $.class_addMethod(cls, $.NSSelectorFromString($('statusItemClicked:')), $.imp_implementationWithBlock(clickBlock), 'v@:@');
      $.class_addMethod(cls, $.NSSelectorFromString($('menuItemClicked:')), $.imp_implementationWithBlock(menuBlock), 'v@:@');
      $.objc_registerClassPair(cls);
      targetClass = $.class_createInstance(cls, 0);
      return targetClass;
    };
  }

  var target = createTarget()();
  var clickSelector = $.NSSelectorFromString($('statusItemClicked:'));
  var menuSelector = $.NSSelectorFromString($('menuItemClicked:'));
  button.setTarget(target);
  button.setAction(clickSelector);
  button.sendActionOn($.NSEventMaskLeftMouseUp | $.NSEventMaskRightMouseUp);

  function clearMenu() {
    if (menu === null) return;
    try {
      while (menu.numberOfItems > 0) menu.removeItemAtIndex(0);
    } catch (e) {
      // ignore
    }
  }

  function addRow(title, actionKey, enabled) {
    var item = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($(title), menuSelector, $(''));
    item.setTarget(target);
    item.setRepresentedObject($(actionKey));
    item.setEnabled(enabled);
    menu.addItem(item);
    return item;
  }

  function applyView(v) {
    if (!v || typeof v !== 'object') return;
    // Host-initiated graceful quit. The quit view names the instance it is meant for: an
    // older helper that has already been replaced must NOT honour it (it would leave the
    // new helper iconless), so only our own identity (or an identity-less view) quits.
    if (v.quit === true) {
      if (myInstanceId === '' || !v.instanceId || v.instanceId === myInstanceId) {
        shutdown();
        return;
      }
      // A stale quit view addressed to another instance: ignore it without poisoning
      // `signature`, and fall back to the safe empty bar.
      v = { count: 0, items: [], i18n: {}, countText: '', leftClick: 'open-app' };
    }
    if (myInstanceId !== '' && typeof v.instanceId === 'string' && v.instanceId !== '' && v.instanceId !== myInstanceId) {
      // Another instance owns the view now: this process is stale and leaves the menu bar.
      shutdown();
      return;
    }
    var sig = JSON.stringify(v);
    if (sig === signature) return;
    signature = sig;
    viewState = { leftClick: v.leftClick === 'open-menu' ? 'open-menu' : 'open-app' };
    var i18n = v.i18n || {};
    var kinds = i18n.kinds || {};
    var items = Array.isArray(v.items) ? v.items : [];
    var count = typeof v.count === 'number' ? v.count : 0;

    button.setTitle($(typeof v.countText === 'string' ? v.countText : ''));

    if (menu === null) {
      menu = $.NSMenu.alloc.initWithTitle($(''));
      menu.setAutoenablesItems(false);
    }
    clearMenu();

    // 1) top read-only status line: a disabled regular NSMenuItem (attributed title dims
    //    to the system secondary colour on light and dark menu bars alike).
    var headerText = count <= 0 ? (i18n.none || '') : count === 1 ? (i18n.some || '') : (i18n.many || '').replace('{count}', String(count));
    if (v.paused === true && typeof i18n.pausedSuffix === 'string' && i18n.pausedSuffix !== '') {
      headerText = headerText === '' ? i18n.pausedSuffix : headerText + ' \u00b7 ' + i18n.pausedSuffix;
    }
    var header = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($(headerText), $(), $(''));
    header.setEnabled(false);
    try {
      var attrs = $.NSMutableDictionary.alloc.init;
      attrs.setObjectForKey($.NSFont.systemFontOfSize(13), $.NSFontAttributeName);
      header.setAttributedTitle($.NSAttributedString.alloc.initWithStringAttributes($(headerText), attrs));
    } catch (e) {
      // plain title already set
    }
    menu.addItem(header);

    // 2) unread sessions (at most 8, newest first)
    for (var i = 0; i < items.length && i < 8; i += 1) {
      var entry = items[i] || {};
      var id = String(entry.sessionId || '');
      if (id === '') continue;
      var title = typeof entry.title === 'string' && entry.title !== '' ? entry.title : (i18n.unknownSession || '');
      if (title.length > MAX_TITLE_CHARS) title = title.slice(0, MAX_TITLE_CHARS - 1) + '\u2026';
      var kindLabel = kinds[entry.kind] || '';
      var label = (i18n.item || '{title}').replace('{title}', title).replace('{kind}', kindLabel);
      addRow(label, 'open:' + id, true);
    }

    // 3) separator
    menu.addItem($.NSMenuItem.separatorItem);

    // 4) actions
    addRow(i18n.openApp || '', 'show-app', true);
    addRow(i18n.markAll || '', 'mark-all-read', count > 0);
    addRow(v.paused === true ? (i18n.resume || '') : (i18n.pause || ''), 'toggle-enabled', true);
  }

  /** Timer tick: Host liveness + view change. */
  function pollOnce() {
    if (!processAlive(hostPid)) {
      shutdown();
      return;
    }
    var key = statKey(viewPath);
    if (key !== lastKey) {
      lastKey = key;
      var parsed = parseJson(readText(viewPath));
      if (parsed !== null) applyView(parsed);
    }
  }

  // First paint: the Host writes the view right after spawn; fall back to an empty bar
  // so the item always appears (the timer picks the real view up on its first tick).
  var initial = parseJson(readText(viewPath));
  if (initial !== null && initial.quit === true) {
    // A leftover quit view from a previous instance: never honour it at startup.
    applyView({ count: 0, items: [], i18n: {}, countText: '', leftClick: 'open-app' });
    lastKey = statKey(viewPath);
  } else if (initial !== null) {
    applyView(initial);
    lastKey = statKey(viewPath);
  } else {
    applyView({ count: 0, items: [], i18n: {}, countText: '', leftClick: 'open-app' });
  }

  var timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(POLL_SECONDS, true, function () {
    pollOnce();
  });
  $.NSRunLoop.mainRunLoop.addTimerForMode(timer, $.NSRunLoopCommonModes);

  app.run();
  return '';
}
