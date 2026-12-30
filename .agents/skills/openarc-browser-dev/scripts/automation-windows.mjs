// macOS opt-in. Send Apple events inside a disposable scriptable Electron so no
// external Automation permission or installed browser is needed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testProcess } from './test-profile.mjs'

const scripts = dirname(fileURLToPath(import.meta.url))
const repo = resolve(scripts, '../../../..')
const dir = mkdtempSync(join(tmpdir(), 'openarc-window-events-'))
const profile = join(dir, 'profile')
const bundle = join(dir, 'WindowTest.app')
const id = 'com.openarc.fixture.windows-' + randomUUID()
const env = { ...process.env, OA_PROFILE: profile, OA_LOOPBACK_ONLY: '1' }
const run = (file, ...args) => execFileSync(file, args, { cwd: repo, env, encoding: 'utf8', timeout: 60000 }).trim()

// Target this disposable bundle by ID. A self-addressed PID event can dispatch on the
// sending thread. Only the main thread can accept the request and Node must be free to resume it.
const sender = `
#import <Cocoa/Cocoa.h>
#include <node_api.h>
#include <string.h>
typedef struct {
  napi_async_work work;
  napi_deferred promise;
  void *event;
  int32_t status;
  char *json;
} ReplyCheck;
static void SendRequest(napi_env env, void *data) {
  @autoreleasepool {
    ReplyCheck *check = data;
    NSAppleEventDescriptor *event = (__bridge NSAppleEventDescriptor *)check->event;
    NSError *error = nil;
    NSAppleEventDescriptor *reply = [event sendEventWithOptions:NSAppleEventSendWaitForReply timeout:5 error:&error];
    check->status = reply ? [reply paramDescriptorForKeyword:keyErrorNumber].int32Value : (error.code ?: -1);
    if (!check->status && event.eventID == kAECreateElement) {
      NSAppleEventDescriptor *created = [reply paramDescriptorForKeyword:keyDirectObject];
      NSString *uid = [created descriptorForKeyword:keyAEKeyData].stringValue;
      if (created.descriptorType == typeObjectSpecifier && uid.length) check->json = strdup(uid.UTF8String);
    } else if (!check->status && (event.eventClass == 'OArc' || event.eventID == 'getd')) {
      NSString *text = [reply paramDescriptorForKeyword:keyDirectObject].stringValue;
      if (text) check->json = strdup(text.UTF8String);
    }
  }
}
static void FinishRequest(napi_env env, napi_status status, void *data) {
  ReplyCheck *check = data;
  napi_value result;
  if (status == napi_ok && check->json) napi_create_string_utf8(env, check->json, NAPI_AUTO_LENGTH, &result);
  else napi_create_int32(env, status == napi_ok ? check->status : -1, &result);
  napi_resolve_deferred(env, check->promise, result);
  napi_delete_async_work(env, check->work);
  CFRelease(check->event);
  free(check->json);
  free(check);
}
static NSArray<NSNumber *> *Codes(AEEventClass group, AEEventID command) {
  return @[@(group), @(command)];
}
static napi_value Request(napi_env env, napi_callback_info info) {
  napi_value arg, value;
  size_t count = 1, length;
  char json[4096];
  napi_get_cb_info(env, info, &count, &arg, NULL, NULL);
  if (!count || napi_get_value_string_utf8(env, arg, json, sizeof(json), &length) != napi_ok || length >= sizeof(json) - 1) return NULL;
  NSString *payload = [NSString stringWithUTF8String:json];
  NSDictionary *request = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:NULL];
  BOOL location = [request[@"action"] isEqual:@"setLocation"];
  BOOL setter = location || [request[@"action"] isEqual:@"setURL"];
  NSString *getter = @{ @"readURL": @"scriptURL", @"readTitle": @"title", @"readLocation": @"scriptLocation", @"readID": @"uniqueID" }[request[@"action"]];
  NSDictionary *commands = @{
    @"goBack": Codes('CrSu', 'Back'), @"goForward": Codes('CrSu', 'Fwd '),
    @"stopTab": Codes('CrSu', 'stop'), @"reloadTab": Codes('CrSu', 'Rlod'),
    @"selectTab": Codes('CrSe', 'lect'), @"focusSpace": Codes('SpaF', 'ocus'),
    @"closeTab": Codes('core', 'clos'), @"makeTab": Codes('core', kAECreateElement)
  };
  NSArray<NSNumber *> *codes = commands[request[@"action"]];
  NSAppleEventDescriptor *event = [NSAppleEventDescriptor appleEventWithEventClass:codes ? codes[0].unsignedIntValue : (setter || getter) ? 'core' : 'OArc'
    eventID:codes ? codes[1].unsignedIntValue : getter ? 'getd' : setter ? 'setd' : 'Rqst'
    targetDescriptor:[NSAppleEventDescriptor descriptorWithBundleIdentifier:NSBundle.mainBundle.bundleIdentifier] returnID:kAutoGenerateReturnID transactionID:kAnyTransactionID];
  if (setter || getter || codes) {
    NSScriptClassDescription *app = (NSScriptClassDescription *)[NSClassDescription classDescriptionForClass:NSApplication.class];
    NSScriptClassDescription *window = [app classDescriptionForKey:@"oaBrowserWindows"];
    NSUniqueIDSpecifier *win = [[NSUniqueIDSpecifier alloc] initWithContainerClassDescription:app containerSpecifier:nil key:@"oaBrowserWindows" uniqueID:request[@"window"]];
    NSScriptObjectSpecifier *owner = win;
    if (request[@"space"]) owner = [[NSUniqueIDSpecifier alloc] initWithContainerClassDescription:window containerSpecifier:win key:@"spaces" uniqueID:request[@"space"]];
    NSScriptClassDescription *container = request[@"space"] ? [window classDescriptionForKey:@"spaces"] : window;
    NSScriptObjectSpecifier *target = owner;
    if (request[@"tab"]) target = [[NSUniqueIDSpecifier alloc] initWithContainerClassDescription:container containerSpecifier:owner key:@"tabs" uniqueID:request[@"tab"]];
    else if (request[@"index"]) target = [[NSIndexSpecifier alloc] initWithContainerClassDescription:container containerSpecifier:owner key:@"tabs" index:[request[@"index"] integerValue]];
    else if (event.eventID == kAECreateElement) target = [[NSPropertySpecifier alloc] initWithContainerClassDescription:container containerSpecifier:owner key:@"tabs"];
    if (event.eventID == kAECreateElement) {
      NSNumber *position = @{ @"before": @(kAEBefore), @"after": @(kAEAfter), @"beginning": @(kAEBeginning), @"end": @(kAEEnd) }[request[@"position"]];
      NSAppleEventDescriptor *where = [NSAppleEventDescriptor recordDescriptor];
      [where setDescriptor:target.descriptor forKeyword:keyAEObject];
      [where setDescriptor:[NSAppleEventDescriptor descriptorWithEnumCode:position.unsignedIntValue] forKeyword:keyAEPosition];
      NSAppleEventDescriptor *properties = [NSAppleEventDescriptor recordDescriptor];
      [properties setDescriptor:[NSAppleEventDescriptor descriptorWithString:request[@"url"]] forKeyword:'URL '];
      if (request[@"location"]) [properties setDescriptor:[NSAppleEventDescriptor descriptorWithString:request[@"location"]] forKeyword:'loca'];
      [event setParamDescriptor:[NSAppleEventDescriptor descriptorWithTypeCode:'tAbB'] forKeyword:keyAEObjectClass];
      [event setParamDescriptor:[where coerceToDescriptorType:typeInsertionLoc] forKeyword:keyAEInsertHere];
      [event setParamDescriptor:properties forKeyword:keyAEPropData];
    } else if (codes) {
      [event setParamDescriptor:target.descriptor forKeyword:keyDirectObject];
    } else {
      NSPropertySpecifier *property = [[NSPropertySpecifier alloc] initWithContainerClassDescription:[window classDescriptionForKey:@"tabs"] containerSpecifier:target key:getter ?: (location ? @"scriptLocation" : @"scriptURL")];
      [event setParamDescriptor:property.descriptor forKeyword:keyDirectObject];
      if (setter) [event setParamDescriptor:[NSAppleEventDescriptor descriptorWithString:request[location ? @"location" : @"url"]] forKeyword:keyAEData];
    }
  } else [event setParamDescriptor:[NSAppleEventDescriptor descriptorWithString:payload] forKeyword:keyDirectObject];
  ReplyCheck *check = calloc(1, sizeof(ReplyCheck));
  check->event = (__bridge_retained void *)event;
  napi_value name;
  napi_create_string_utf8(env, "appleEvent", NAPI_AUTO_LENGTH, &name);
  if (napi_create_promise(env, &check->promise, &value) != napi_ok ||
      napi_create_async_work(env, NULL, name, SendRequest, FinishRequest, check, &check->work) != napi_ok ||
      napi_queue_async_work(env, check->work) != napi_ok) {
    if (check->work) napi_delete_async_work(env, check->work);
    CFRelease(check->event);
    free(check);
    napi_throw_error(env, NULL, "Unable to start test sender");
    return NULL;
  }
  return value;
}
static napi_value Check(napi_env env, napi_value exports) {
  if (![NSBundle.mainBundle.bundleIdentifier isEqual:@"${id}"] ||
      ![NSProcessInfo.processInfo.arguments containsObject:@"--oa-isolated-test"] ||
      ![NSProcessInfo.processInfo.arguments containsObject:@"--use-mock-keychain"]) return exports;
  NSString *path = [NSBundle.mainBundle.bundlePath.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"check.applescript"];
  NSString *source = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL];
  NSDictionary *error = nil;
  NSAppleEventDescriptor *reply = [[[NSAppleScript alloc] initWithSource:source] executeAndReturnError:&error];
  NSString *text = error ? error.description : reply.stringValue;
  napi_value result;
  napi_create_string_utf8(env, (text ?: @"Missing reply").UTF8String, NAPI_AUTO_LENGTH, &result);
  napi_set_named_property(env, exports, "result", result);
  napi_create_function(env, "request", NAPI_AUTO_LENGTH, Request, NULL, &result);
  napi_set_named_property(env, exports, "request", result);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Check)
`
const check = `
tell application id "${id}"
  if (count windows) is not 3 then error "Expected only the three regular windows"
  set oneID to id of window 1
  set twoID to id of window 2
  set w to a reference to window id twoID
  set index of w to 1
  if (id of window 1) is not twoID then error "Window did not move forward"
  set index of w to 2
  if (id of window 1) is not oneID then error "Window did not move back"
  repeat with bad in {0, 4, -1}
    set rejected to false
    try
      set index of w to (contents of bad)
    on error
      set rejected to true
    end try
    if not rejected then error "Invalid index accepted"
  end repeat
  if (id of window 2) is not twoID then error "Invalid index reordered windows"
  set visible of w to false
  if (count windows) is not 3 or visible of w then error "Hide failed"
  set visible of w to true
  if not (visible of w) then error "Show failed"
  if not (zoomable of w and minimizable of w) then error "Expected regular window controls"
  set originalZoom to zoomed of w
  set zoomed of w to (not originalZoom)
  delay 0.6
  if (zoomed of w) is originalZoom then error "Zoom failed"
  set zoomed of w to originalZoom
  delay 0.6
  if (zoomed of w) is not originalZoom then error "Restore zoom failed"
  set minimized of w to true
  delay 0.6
  if not (minimized of w) then error "Minimize failed"
  set minimized of w to false
  delay 0.6
  if minimized of w then error "Restore failed"
  return "passed"
end tell
`

async function probe() {
  const { webContents, app } = require('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !app.commandLine.hasSwitch('disable-background-networking')) throw Error('Expected background test')
  const shells = () => webContents.getAllWebContents().filter(w => w.getURL().includes('view=shell') && !w.isLoading())
  const until = async n => {
    for (let i = 0; i < 200; i++) {
      if (shells().length === n) return shells()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Missing test window')
  }
  const [first] = await until(1)
  const act = (...args) => first.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  await act('settings.update', { onboarded: true, warnBeforeQuit: false })
  for (const incognito of [false, false, true]) await act('app.newWindow', { incognito })
  const ready = await until(4)
  if (ready.filter(w => !w.session.isPersistent()).length !== 1) throw Error('Expected a private window')
  await new Promise(resolve => setTimeout(resolve, 400))
  const mod = { exports: {} }
  process.dlopen(mod, helper)
  if (mod.exports.result !== 'passed' || !testEdits) return mod.exports.result
  const assert = require('node:assert/strict')
  const loads = []
  let holdExtra = false
  let stopped = false
  const server = require('node:http').createServer((req, res) => {
    loads.push(req.url)
    if (holdExtra && req.url === '/extra') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.write('<title>Waiting for Stop</title>')
      res.once('close', () => { stopped = !res.writableEnded })
      return
    }
    res.end('<title>Local test</title><a style="display:block;padding:28px" target="_blank" href="/child">Open child</a>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = 'http://127.0.0.1:' + server.address().port
    const request = async (args, expected = 0) => {
      const reply = await mod.exports.request(JSON.stringify(args))
      if (expected || ['setURL', 'setLocation', 'goBack', 'goForward', 'stopTab', 'reloadTab', 'selectTab', 'focusSpace', 'closeTab'].includes(args.action)) return assert.equal(reply, expected, args.action)
      assert.equal(typeof reply, 'string', args.action + ' returned ' + (typeof reply === 'number' ? reply : 'no JSON'))
      return args.action.startsWith('read') || args.action === 'makeTab' ? reply : JSON.parse(reply)
    }
    // A list request forces a full snapshot and would hide stale Cocoa properties.
    const expectProperty = async (action, window, tab, expected) => {
      let value
      for (let n = 0; n < 50; n++) {
        value = await request({ action, window, tab })
        if (value === expected) return
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert.equal(value, expected, action + ' in window ' + window)
    }
    const window = new URL(first.getURL()).searchParams.get('windowId')
    const sibling = ready.find(w => w !== first && w.session.isPersistent())
    const other = new URL(sibling.getURL()).searchParams.get('windowId')
    await act('overlay.close')
    const tab = await act('tab.new', { url: base + '/original' })
    assert(tab)
    const pages = () => webContents.getAllWebContents().filter(w => w.getURL().startsWith(base + '/') && !w.isLoading())
    const waitForPage = async (path, count = 1) => {
      for (let n = 0; n < 100; n++) {
        const matches = pages().filter(w => w.getURL() === base + path)
        if (matches.length === count) return matches[0]
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert.fail('Missing page ' + path + ' after ' + JSON.stringify(loads))
    }
    const original = await waitForPage('/original')
    const originalSession = original.session
    await sibling.executeJavaScript('window.openarc.invoke("tab.activate", {tabId:' + JSON.stringify(tab) + '})')
    await waitForPage('/original', 2)
    const pane = await act('tab.new', { url: base + '/pane', background: true })
    const split = { action: 'split', window: other, tab, withTab: pane }
    const splitId = async () => (await act('state.get')).tabs[tab].splitId
    const waitForSplit = async present => {
      for (let n = 0; n < 100; n++) {
        if (!!await splitId() === present) return
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert.fail('Did not reach expected split state')
    }
    const editAddress = async () => {
      await act('command.run', { id: 'tab.openLocation' })
      await overlay.executeJavaScript(`(async () => {
        for (let n = 0; n < 80; n++) {
          const input = ${field}
          if (input) {
            input.focus()
            input.select()
            return document.execCommand('insertText', false, 'pending address')
          }
          await new Promise(resolve => setTimeout(resolve, 50))
        }
      })()`)
      assert.equal(await address(), 'pending address')
    }
    const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay&windowId=' + window))
    const field = 'document.querySelector("input[role=combobox]")'
    const address = () => overlay.executeJavaScript(field + '?.value')
    const siblingBar = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay&windowId=' + other))
    const picker = async (shell, bar, path) => {
      const id = path ? 'tab.openLocation' : 'tab.new'
      await shell.executeJavaScript('window.openarc.invoke("command.run", ' + JSON.stringify({ id }) + ')')
      const value = () => bar.executeJavaScript(field + '?.value')
      for (let i = 0; i < 80; i++) {
        const text = await value()
        if (path ? text?.endsWith(path) : text === '') return value
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.fail('Expected picker for ' + (path || 'New Tab') + ', saw ' + await value())
    }
    const dismissed = async (name, value) => {
      for (let i = 0; i < 80; i++) {
        if (await value() === undefined) return
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.fail(name + ' left the Command Bar open')
    }
    await editAddress()
    const navigate = { action: 'navigate', window, tab, url: base + '/blocked' }
    const before = loads.filter(path => path === '/original').length
    await request(navigate, -1708)
    await request({ ...navigate, action: 'setURL', url: base + '/setter' }, -1708)
    await request({ action: 'reload', window, tab }, -1708)
    await request({ action: 'reloadTab', window, tab }, -1708)
    await request({ action: 'stopTab', window, tab }, -1708)
    await request(split, -1708)
    await request({ ...split, tab: pane, withTab: tab }, -1708)
    await request({ ...navigate, window: other, url: base + '/independent' })
    const independent = await waitForPage('/independent')
    await expectProperty('readURL', other, tab, base + '/independent')
    await expectProperty('readURL', window, tab, base + '/original')
    await independent.executeJavaScript("document.title = 'Independent page'")
    await expectProperty('readTitle', other, tab, 'Independent page')
    await expectProperty('readTitle', window, tab, 'Local test')
    assert(!await splitId(), 'Split changed during a shared address edit')
    assert(!loads.includes('/blocked'))
    assert(!loads.includes('/setter'))
    assert.equal(loads.filter(path => path === '/original').length, before)
    assert.equal(original.getURL(), base + '/original')
    assert.equal(await address(), 'pending address')
    if (shot) {
      overlay.debugger.attach()
      try {
        const { data } = await overlay.debugger.sendCommand('Page.captureScreenshot')
        require('node:fs').writeFileSync(shot, Buffer.from(data, 'base64'))
      } finally {
        overlay.debugger.detach()
      }
    }
    await act('overlay.close')
    const current = await picker(first, overlay, '/original')
    const peer = await picker(sibling, siblingBar, '/independent')
    await request(navigate)
    assert.equal(await waitForPage('/blocked'), original)
    await dismissed('navigate', current)
    assert((await peer()).endsWith('/independent'))
    assert.equal(loads.filter(path => path === '/blocked').length, 1)
    assert.equal(independent.getURL(), base + '/independent')
    await request({ ...split, side: 'top' })
    await waitForSplit(true)
    await dismissed('split', peer)
    const pair = (await act('state.get')).splits[await splitId()]
    assert.equal(pair.direction, 'column')
    assert.deepEqual(pair.tabIds, [pane, tab])
    const extra = await act('tab.new', { url: base + '/extra', background: true })
    const empty = await picker(sibling, siblingBar)
    await request({ ...split, withTab: extra, side: 'right' }, -1708)
    assert.equal(await empty(), '')
    assert.deepEqual((await act('state.get')).splits[pair.id].tabIds, [pane, tab])
    await request({ ...split, withTab: extra, side: 'bottom' })
    await dismissed('add pane', empty)
    assert.deepEqual((await act('state.get')).splits[pair.id].tabIds, [pane, tab, extra])
    await picker(sibling, siblingBar)
    await request({ action: 'unsplit', window: other, tab: extra })
    await dismissed('unsplit', empty)
    assert.deepEqual((await act('state.get')).splits[pair.id].tabIds, [pane, tab])
    await editAddress()
    const unsplit = { action: 'unsplit', window: other, tab: pane }
    await request(unsplit, -1708)
    assert(await splitId(), 'Pane removed during a shared address edit')
    assert.equal(await address(), 'pending address')
    await act('overlay.close')
    await request(unsplit)
    await waitForSplit(false)
    await picker(first, overlay, '/blocked')
    await request({ ...navigate, action: 'setURL', url: base + '/setter' })
    assert.equal(await waitForPage('/setter'), original)
    await dismissed('setURL', current)
    assert.equal(loads.filter(path => path === '/setter').length, 1)
    await expectProperty('readURL', window, tab, base + '/setter')
    await expectProperty('readURL', other, tab, base + '/independent')
    assert.equal(independent.getURL(), base + '/independent')
    // The row under edit need not be the selected document in either window.
    if ((await act('state.get')).windows[window].sidebarCollapsed) await act('sidebar.toggle')
    const editing = await act('tab.new', { url: base + '/rename', background: true })
    await waitForPage('/rename')
    await new Promise(resolve => setTimeout(resolve, 240))
    first.send('command', { id: 'rename:' + editing })
    const input = 'document.querySelector(\'[data-tab-row="' + editing + '"] input[aria-label="Rename"]\')'
    for (let i = 0; i < 80 && !await first.executeJavaScript(input + ' === document.activeElement'); i++) await new Promise(resolve => setTimeout(resolve, 30))
    assert(await first.executeJavaScript(input + ' === document.activeElement'))
    await first.executeJavaScript("document.execCommand('insertText', false, 'work in progress')")
    const location = { action: 'setLocation', window: other, tab: editing, location: 'pinned' }
    await request(location, -1708)
    await request({ action: 'close', window: other, tab: editing }, -1708)
    assert.equal((await act('state.get')).tabs[editing]?.location, 'today')
    assert.equal(await first.executeJavaScript(input + '?.value'), 'work in progress')
    await first.executeJavaScript(input + '?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))')
    for (let i = 0; i < 80 && (await act('state.get')).tabs[editing]?.customTitle !== 'work in progress'; i++) await new Promise(resolve => setTimeout(resolve, 30))
    await request(location)
    const renamed = (await act('state.get')).tabs[editing]
    assert.equal(renamed?.customTitle, 'work in progress')
    assert.equal(renamed.location, 'pinned')
    for (const id of [window, other]) {
      await expectProperty('readTitle', id, editing, 'work in progress')
      await expectProperty('readLocation', id, editing, 'pinned')
    }

    // Back can navigate this document or close the shared row to return to a link source.
    const parent = await sibling.executeJavaScript('window.openarc.invoke("tab.new", {url:' + JSON.stringify(base + '/source') + '})')
    const source = await waitForPage('/source')
    source.debugger.attach()
    try {
      await source.debugger.sendCommand('Page.captureScreenshot')
    } finally {
      source.debugger.detach()
    }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) source.sendInputEvent({ type, x: 32, y: 32, clickCount: 1, button: 'left' })
    const child = await waitForPage('/child')
    const childId = (await act('state.get')).windows[other].focusedTabId
    assert.equal((await act('state.get')).tabs[childId]?.url, base + '/child')
    await act('tab.activate', { tabId: childId })
    await waitForPage('/child', 2)
    await editAddress()
    await child.loadURL(base + '/next')
    assert(child.navigationHistory.canGoBack(), 'Expected in-page Back before returning to the opener')
    const back = { action: 'goBack', window: other, tab: childId }
    await picker(sibling, siblingBar, '/next')
    await request(back)
    await waitForPage('/child', 2)
    await dismissed('Back', peer)
    assert.equal(child.getURL(), base + '/child')
    assert.equal(child.navigationHistory.canGoBack(), false)
    assert.equal(await address(), 'pending address')
    await picker(sibling, siblingBar, '/child')
    await request({ ...back, action: 'goForward' })
    assert.equal(await waitForPage('/next'), child)
    await dismissed('Forward', peer)
    await picker(sibling, siblingBar)
    await request(back)
    await waitForPage('/child', 2)
    assert.equal(await empty(), '')
    assert.equal(await address(), 'pending address')
    await request(back, -1708)
    assert.equal(await empty(), '')
    await sibling.executeJavaScript('window.openarc.invoke("overlay.close")')
    assert((await act('state.get')).tabs[childId], 'Scripted Back closed the row under an independent address edit')
    assert.equal(await address(), 'pending address')
    await act('overlay.close')
    await request(back)
    for (let i = 0; i < 100 && (await act('state.get')).tabs[childId]; i++) await new Promise(resolve => setTimeout(resolve, 40))
    const afterBack = await act('state.get')
    assert(!afterBack.tabs[childId], 'Back did not close the child after dismissal')
    assert.equal(afterBack.windows[other].focusedTabId, parent)
    const list = await request({ action: 'list' })
    assert.equal(list.length, 3)
    const owner = list.find(w => w.id === other)
    assert.equal(owner.activeTab, parent)
    const space = owner.activeSpace
    const secondSpace = await sibling.executeJavaScript('window.openarc.invoke("space.new", {name: "Check Focus"})')
    assert.notEqual(secondSpace, space)
    await picker(sibling, siblingBar)
    await request({ action: 'focusSpace', window: other, space })
    await dismissed('focus', empty)
    assert.equal((await act('state.get')).windows[other].activeSpaceId, space)
    await request({ action: 'selectTab', window: other, tab: extra })
    assert.equal((await act('state.get')).windows[other].focusedTabId, extra)
    const prior = loads.filter(path => path === '/extra').length
    holdExtra = true
    await request({ action: 'reloadTab', window: other, tab: extra })
    for (let i = 0; i < 100 && loads.filter(path => path === '/extra').length === prior; i++) await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(loads.filter(path => path === '/extra').length, prior + 1)
    assert.equal(stopped, false)
    await request({ action: 'stopTab', window: other, tab: extra })
    for (let i = 0; i < 100 && !stopped; i++) await new Promise(resolve => setTimeout(resolve, 40))
    assert(stopped, 'Stop should cancel the pending HTTP response')
    await request({ action: 'closeTab', window: other, tab: extra })
    for (let i = 0; i < 100 && (await act('state.get')).tabs[extra]; i++) await new Promise(resolve => setTimeout(resolve, 40))
    assert(!(await act('state.get')).tabs[extra])
    // An explicit Apple event target must win over a rule for the same URL.
    const workProfile = await act('profile.new', { name: 'Routing check' })
    const workSpace = await act('space.new', { name: 'Work', icon: '★', profileId: workProfile })
    await act('space.activate', { spaceId: space })
    await act('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'contains', value: 'q=team report&sort=a+b' }], destination: 'space:' + workSpace }
    ] } })
    const path = '/search?q=team+report&sort=a+b'
    const url = base + path
    const routed = await act('tab.new', { url, route: true })
    const routedSession = (await waitForPage(path)).session
    const explicit = await request({ action: 'open', window: other, space, url })
    assert.equal(explicit.window, other)
    await waitForPage(path, 2)
    const { tabs, windows } = await act('state.get')
    assert.equal(tabs[routed].spaceId, workSpace)
    assert.equal(tabs[explicit.tab].spaceId, space)
    assert.equal(windows[other].focusedTabId, explicit.tab)
    const intended = webContents.fromId(tabs[explicit.tab].webContentsId)
    assert.equal(intended.getURL(), url)
    assert.notEqual(routedSession, intended.session)
    assert.equal(intended.session, originalSession)
    // Exercise Cocoa's make command, including its returned object specifier.
    const after = await request({ action: 'makeTab', window: other, tab: explicit.tab, position: 'after', url: base + '/after' })
    assert.equal((await waitForPage('/after')).session, originalSession)
    await expectProperty('readURL', other, after, base + '/after')
    const placed = await act('state.get')
    assert.equal(placed.windows[other].focusedTabId, after)
    assert.equal(placed.tabs[after].spaceId, space)
    assert.equal(placed.tabs[after].order, placed.tabs[explicit.tab].order + 1)
    await request({ action: 'setLocation', window: other, tab: after, location: 'topApp' })
    const fav = await request({ action: 'makeTab', window: other, tab: after, position: 'before', url: base + '/before' })
    assert.equal((await waitForPage('/before')).session, originalSession)
    await expectProperty('readLocation', other, fav, 'topApp')
    const favorites = await act('state.get')
    assert.equal(favorites.windows[other].focusedTabId, fav)
    assert.equal(favorites.tabs[fav].spaceId, null)
    assert.equal(favorites.tabs[fav].order + 1, favorites.tabs[after].order)
    await request({ action: 'makeTab', window: other, tab: after, position: 'after', location: 'unpinned', url: base + '/conflict' }, -1708)
    assert.deepEqual(Object.keys((await act('state.get')).tabs), Object.keys(favorites.tabs))
    const makePin = position => request({ action: 'makeTab', window: other, space: workSpace, position, location: 'pinned', url: base + '/' + position })
    const lastPin = await makePin('end')
    assert.equal((await waitForPage('/end')).session, routedSession)
    const firstPin = await makePin('beginning')
    const middlePin = await request({ action: 'makeTab', window: other, space: workSpace, tab: lastPin, position: 'before', url: base + '/middle' })
    const checkOrder = async ids => {
      for (const [index, id] of ids.entries()) {
        assert.equal(await request({ action: 'readID', window: other, space: workSpace, index }), id)
      }
    }
    await checkOrder([firstPin, middlePin, lastPin, routed])
    await expectProperty('readLocation', other, middlePin, 'pinned')
    assert.equal((await waitForPage('/middle')).session, routedSession)
    const folder = await act('folder.new', { spaceId: workSpace, name: 'Links', tabIds: [middlePin, lastPin] })
    assert(folder)
    const nested = await request({ action: 'makeTab', window: other, tab: middlePin, position: 'after', url: base + '/nested' })
    assert.equal((await act('state.get')).tabs[nested].folderId, folder)
    await checkOrder([firstPin, middlePin, nested, lastPin, routed])
    assert.equal((await waitForPage('/nested')).session, routedSession)
    assert.equal(loads.includes('/conflict'), false)
    // The second window lists this tab but has never selected it. Both references
    // still name the one document shown in the first window.
    const single = await act('tab.new', { url: base + '/single' })
    const singlePage = await waitForPage('/single')
    await expectProperty('readURL', other, single, base + '/single')
    const siblingAddress = await picker(sibling, siblingBar, '/nested')
    const set = { action: 'setURL', window: other, tab: single, url: base + '/changed' }
    await editAddress()
    await request(set, -1708)
    assert.equal(await address(), 'pending address')
    assert.equal(singlePage.getURL(), base + '/single')
    await act('overlay.close')
    await dismissed('cancel draft', address)
    for (const [action, from, to] of [['setURL', '/single', '/changed'], ['goBack', '/changed', '/single'], ['goForward', '/single', '/changed']]) {
      const idle = await picker(first, overlay, from)
      await request(action === 'setURL' ? set : { action, window: other, tab: single })
      assert.equal(await waitForPage(to), singlePage)
      await dismissed(action + ' through a background tab reference', idle)
      assert((await siblingAddress())?.endsWith('/nested'), 'Unrelated address field was dismissed')
      await expectProperty('readURL', other, single, base + to)
      assert.equal((await act('state.get')).windows[other].focusedTabId, nested)
    }
    return 'passed'
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

// Use the same external executable as the AppleScript tests. This check neither
// sends an event nor prompts for permission to control the disposable app.
function checkExternalAccess() {
  const result = run('/usr/bin/osascript', '-l', 'JavaScript', '-e', `
    ObjC.import('CoreServices')
    // The bridge gives the two equivalent AEAddressDesc pointers different names.
    ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']])
    const target = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier('${id}')
    const code = text => text.split('').reduce((n, c) => n * 256 + c.charCodeAt(0), 0)
    const status = (group, command) => $.AEDeterminePermissionToAutomateTarget(target.aeDesc, code(group), code(command), false)
    JSON.stringify({ count: status('core', 'cnte'), request: status('OArc', 'Rqst'), all: status('****', '****') })
  `)
  const statuses = JSON.parse(result)
  console.log('External Automation preflight', statuses)
  for (const name of ['count', 'request', 'all']) {
    const status = statuses[name]
    if (status === -1744) throw Error('External sender needs macOS Automation consent (-1744). No prompt requested.')
    if (status === -1743) throw Error('macOS denied the external sender Automation access (-1743).')
    assert.equal(status, 0, 'Unexpected Automation preflight result for ' + name)
  }
}

// Mutating a tab suspends the Apple event while Node applies the change.
// Use an external sender addressed only to the new test bundle.
function checkLocations() {
  // Check external delivery separately from commands that suspend for Node.
  // Only the first external event can wait for interactive macOS consent.
  const seconds = process.argv.includes('--external') ? 120 : 30
  const count = execFileSync('/usr/bin/osascript', ['-e', `
    with timeout of ${seconds} seconds
      tell application id "${id}" to count windows
    end timeout
  `], { cwd: repo, env, encoding: 'utf8', timeout: (seconds + 10) * 1000 }).trim()
  assert.equal(count, '3', 'External sender must see exactly three regular windows')
  console.log('Passed external read of regular windows')
  const port = JSON.parse(run(process.execPath, join(scripts, 'main-eval.mjs'), `
    const server = require('node:http').createServer((request, response) => {
      response.setHeader('Content-Type', 'text/html')
      response.end('<title>Fixture ' + request.url + '</title>')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return server.address().port
  `))
  assert(Number.isInteger(port) && port > 0)
  const url = 'http://127.0.0.1:' + port
  const order = run('/usr/bin/osascript', '-e', `
    tell application id "${id}"
      set failures to {}
      try
        set w to make new window with properties {mode:"normal", incognito:false}
        if mode of w is not "normal" then set end of failures to "mode"
      on error
        set end of failures to "normal"
        set w to make new window
      end try
      set n to count windows
      repeat with props in {{mode:"incognito"}, {incognito:true}, {mode:"unknown"}, {mode:"normal", incognito:true}}
        try
          make new window with properties (contents of props)
          set end of failures to "invalid mode"
        end try
      end repeat
      if (count windows) is not n then set end of failures to "extra window"
      set sp to active space of w
      set a to make new tab at end of tabs of sp with properties {URL:"${url}/a"}
      set b to make new tab at end of tabs of sp with properties {URL:"${url}/b"}
      if (id of last tab of sp) is not (id of b) then set end of failures to "end"
      set c to make new tab at beginning of tabs of w with properties {URL:"${url}/c"}
      if (id of first tab of sp) is not (id of c) then set end of failures to "beginning"
      set d to make new tab at after a with properties {URL:"${url}/d"}
      set e to make new tab at before b with properties {URL:"${url}/e"}
      if (id of every tab of sp) is not {id of c, id of a, id of d, id of e, id of b} then set end of failures to "relative"
      set p to make new tab at end of tabs of sp with properties {URL:"${url}/p", location:"pinned"}
      set q to make new tab at beginning of tabs of sp with properties {URL:"${url}/q", location:"pinned"}
      set r to make new tab at before p with properties {URL:"${url}/r"}
      if location of r is not "pinned" or (id of every tab of sp) is not {id of q, id of r, id of p, id of c, id of a, id of d, id of e, id of b} then set end of failures to "pinned"
      set total to count tabs of w
      try
        make new tab at before p with properties {URL:"${url}/bad", location:"unpinned"}
        set end of failures to "conflict"
      end try
      if (count tabs of w) is not total then set end of failures to "extra tab"
      if (count failures) is 0 then return "passed"
      return failures
    end tell
  `)
  assert.equal(order, 'passed')
  console.log('Passed normal window creation, private mode rejection and absolute and relative tab placement')
  const script = `
    tell application id "${id}"
      set w to make new window
      set sp to active space of w
      set t to make new tab at end of tabs of sp with properties {URL:"${url}/one", location:"pinned"}
      set tabID to id of t
      if location of t is not "pinned" then error "Did not create a pin"
      set u to make new tab at end of tabs of w with properties {URL:"${url}/two"}
      if location of u is not "unpinned" then error "Incorrect Today location"
      set location of t to "topApp"
      if location of t is not "topApp" or id of t is not tabID then error "Favorite lost"
      if (id of active tab of w) is not (id of u) then error "Changed active tab"
      if (id of every tab of sp) contains tabID then error "Favorite still stored under Space"
      set location of t to "pinned"
      if (id of every tab of sp) does not contain tabID then error "Pin missing from Space"
      set location of t to "unpinned"
      if location of t is not "unpinned" or id of t is not tabID then error "Today lost"
      set URL of t to "${url}/three"
      repeat 50 times
        if URL of t is "${url}/three" and title of t is "Fixture /three" then exit repeat
        delay 0.1
      end repeat
      if URL of t is not "${url}/three" or title of t is not "Fixture /three" then error "Navigation failed"
      if URL of u is not "${url}/two" then error "Wrong page navigated"
      set rejected to false
      try
        set location of t to "invalid"
      on error
        set rejected to true
      end try
      if not rejected or location of t is not "unpinned" then error "Invalid location accepted"
      set beforeCount to count tabs of w
      set rejected to false
      try
        make new tab at end of tabs of w with properties {URL:"${url}/bad", location:"invalid"}
      on error
        set rejected to true
      end try
      if not rejected or (count tabs of w) is not beforeCount then error "Invalid creation accepted"
      select t
      if id of active tab of w is not tabID then error "Selection failed"
      set location of t to "pinned"
      return id of w
    end tell
  `
  const window = run('/usr/bin/osascript', '-e', script)
  assert.match(window, /^\d+$/)
  console.log('Passed AppleScript creation in a Space, all tab locations, stable references, URL changes and invalid input')
  // Use a disposable copy of the actual CLI. Refuse to run if the installed
  // browser's bundle ID is still present or the test app has exited.
  const cli = join(dir, 'client.mjs')
  const client = readFileSync(join(repo, 'scripts/openarc.mjs'), 'utf8').replace('com.openarc.browser', id)
  assert(client.includes('tell application id "' + id + '"') && !client.includes('com.openarc.browser'))
  assert(testProcess({ profile }))
  writeFileSync(cli, client)
  const call = (...args) => JSON.parse(run(process.execPath, cli, ...args))
  const current = () => call('list').find(w => w.id === window)
  const before = current()
  const { tab } = call('open', url + '/four', '--window', window, '--background', '--location', 'topApp')
  assert.equal(current().activeTab, before.activeTab)
  assert.equal(current().tabs.find(t => t.id === tab).location, 'topApp')
  assert.deepEqual(call('set-location', tab, 'unpinned', '--window', window), { tab })
  assert.equal(current().tabs.find(t => t.id === tab).space, before.activeSpace)
  const input = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'openarc', arguments: { action: 'set-location', tab, window, location: 'topApp' } } }
  const mcp = request => JSON.parse(execFileSync(process.execPath, [cli, 'mcp'], { env, encoding: 'utf8', input: JSON.stringify(request) + '\n', timeout: 40000 }))
  const response = mcp(input)
  assert.deepEqual(JSON.parse(response.result.content[0].text), { tab })
  assert.equal(current().tabs.find(t => t.id === tab).location, 'topApp')
  assert.equal(current().activeTab, before.activeTab)
  console.log('Passed CLI background creation, CLI and MCP location changes and selection preservation')
  const act = (...args) => JSON.parse(run(process.execPath, join(scripts, 'cdp-eval.mjs'), 'view=shell&windowId=' + window,
    'window.openarc.invoke(...' + JSON.stringify(args) + ').then(() => window.openarc.invoke("state.get")).then(s => s.windows[' + window + '])'))
  const open = (path, ...args) => call('open', url + path, '--window', window, '--background', ...args).tab
  const anchor = open('/anchor', '--location', 'pinned', '--position', 'end')
  act('folder.new', { spaceId: before.activeSpace, name: 'Nested links', tabIds: [anchor] })
  const after = open('/after', '--after', anchor)
  const first = open('/first', '--location', 'pinned', '--position', 'beginning')
  input.params.arguments = { action: 'open', url: url + '/before', window, background: true, position: 'before', relativeTo: anchor }
  const prev = JSON.parse(mcp(input).result.content[0].text).tab
  const result = current()
  const pins = result.tabs.filter(t => t.location === 'pinned').map(t => t.id)
  assert.equal(pins[0], first)
  assert.deepEqual(pins.slice(-3), [prev, anchor, after])
  const folders = JSON.parse(run(process.execPath, join(scripts, 'cdp-eval.mjs'), 'view=shell&windowId=' + window,
    'window.openarc.invoke("state.get").then(s => ' + JSON.stringify([prev, anchor, after]) + '.map(id => s.tabs[id].folderId))'))
  assert(folders[0] && folders.every(folder => folder === folders[0]))
  assert.equal(result.activeTab, before.activeTab)
  console.log('Passed CLI and MCP placement in a folder, order and background selection')
  if (process.env.OA_AUTOMATION_SHOT) run(process.execPath, join(scripts, 'cdp-shot.mjs'), 'view=shell&windowId=' + window, process.env.OA_AUTOMATION_SHOT)
  const read = (view, expression) => JSON.parse(run(process.execPath, join(scripts, 'cdp-eval.mjs'), 'view=' + view + '&windowId=' + window, expression))
  const editField = (view, selector, value) => {
    const find = 'document.querySelector(' + JSON.stringify(selector) + ')'
    assert.equal(read(view, `(async () => {
      for (let n = 0; n < 100; n++) {
        const input = ${find}
        if (input) {
          input.focus()
          input.select()
          document.execCommand('insertText', false, ${JSON.stringify(value)})
          return input.value
        }
        await new Promise(r => setTimeout(r, 30))
      }
      return 'no editor'
    })()`), value)
    return () => read(view, find + '?.value ?? ""') === value
  }
  const draft = act('command.run', { id: 'space.new' }).activeSpaceId
  assert.notEqual(draft, before.activeSpace)
  const naming = editField('shell', 'input[placeholder="Space name..."]', 'Pending Space')
  const projection = current()
  const saved = call('open', url + '/background', '--window', window, '--background')
  const during = current()
  input.params.arguments = { action: 'select', tab: saved.tab, window }
  const attempted = mcp(input)
  assert((attempted.result?.isError || attempted.error) && naming(), 'Selecting a tab interrupted Space creation')
  act('space.cancelDraft', { spaceId: draft })
  assert.equal(current().tabs.find(t => t.id === saved.tab)?.space, before.activeSpace)
  act('settings.update', { linkRouting: { routes: [{ mode: 'all', conditions: [{ match: 'contains', value: '/preview' }], destination: 'little' }] } })
  const peek = act('peek.open', { url: url + '/preview' }).peekTabId
  assert(peek)
  const background = call('open', url + '/behind', '--window', window, '--background')
  const behind = current()
  const previewPage = code => JSON.parse(run(process.execPath, join(scripts, 'cdp-eval.mjs'), url + '/preview', code))
  assert.equal(previewPage('window.fixtureDraft = "unsaved"'), 'unsaved')
  const opened = call('open', url + '/visible', '--window', window)
  const foreground = current()
  const checks = {
    draft: projection.activeSpace === '' && !projection.spaces.some(sp => sp.id === draft),
    background: during.tabs.find(t => t.id === saved.tab)?.space === before.activeSpace,
    behind: behind.activeTab === '' && behind.tabs.some(t => t.id === background.tab) && !behind.tabs.some(t => t.id === peek),
    foreground: foreground.activeTab === opened.tab,
    kept: foreground.tabs.some(t => t.id === peek && t.url === url + '/preview')
  }
  assert.deepEqual(Object.keys(checks).filter(k => !checks[k]), [])
  assert.equal(previewPage('window.fixtureDraft'), 'unsaved')
  const selected = act('peek.open', { url: url + '/second' }).peekTabId
  call('select', saved.tab, '--window', window)
  assert.equal(current().activeTab, saved.tab)
  assert(current().tabs.some(t => t.id === selected))
  const focused = act('peek.open', { url: url + '/third' }).peekTabId
  call('focus', before.activeSpace, '--window', window)
  assert.equal(current().activeSpace, before.activeSpace)
  assert(current().tabs.some(t => t.id === focused))
  console.log('Passed draft cancellation, background creation under Peek and live preview retention across open, select and focus')
  const otherProfile = JSON.parse(run(process.execPath, join(scripts, 'cdp-eval.mjs'), 'view=shell&windowId=' + window,
    'window.openarc.invoke("profile.new", { name: "Second profile" })'))
  const work = act('space.new', { name: 'Work', profileId: otherProfile }).activeSpaceId
  assert.notEqual(work, before.activeSpace)
  const anchorTab = call('open', url + '/work', '--window', window).tab
  act('command.run', { id: 'tab.openLocation' })
  const stillEditing = editField('overlay', 'input[role=combobox]', 'unfinished address')
  const quiet = open('/quiet')
  assert(quiet && stillEditing() && current().activeTab === anchorTab)
  for (const request of [
    { action: 'open', url: url + '/interruption' }, { action: 'select', tab: quiet },
    { action: 'focus', space: before.activeSpace }, { action: 'split', tab: anchorTab, withTab: quiet }
  ]) {
    input.params.arguments = { window, ...request }
    const reply = mcp(input)
    assert(reply.result?.isError || reply.error, request.action + ' interrupted the editor')
    assert(stillEditing() && current().activeTab === anchorTab)
  }
  const alternate = call('open', url + '/alternate', '--space', work)
  assert.notEqual(alternate.window, window)
  const destination = call('list').find(w => w.id === alternate.window)
  assert.equal(destination.activeSpace, work)
  assert.equal(destination.activeTab, alternate.tab)
  assert(stillEditing() && current().activeTab === anchorTab)
  if (process.env.OA_AUTOMATION_DRAFT_SHOT) run(process.execPath, join(scripts, 'cdp-shot.mjs'), 'view=overlay&windowId=' + window, process.env.OA_AUTOMATION_DRAFT_SHOT)
  call('close-window', alternate.window)
  act('overlay.close')
  call('select', quiet, '--window', window)
  assert.equal(current().activeTab, quiet)
  call('select', anchorTab, '--window', window)
  console.log('Passed draft protection, background placement, alternate window delivery and retry after editing')
  const front = call('new-window').window
  call('focus', before.activeSpace, '--window', front)
  const frontWindow = () => call('list').find(w => w.id === front)
  const original = call('open', url + '/home', '--window', front).tab
  const pinned = call('open', url + '/work-favorite', '--space', work, '--background', '--location', 'topApp')
  assert.equal(pinned.window, window)
  assert.equal(current().activeTab, anchorTab)
  assert.equal(current().tabs.find(t => t.id === pinned.tab)?.location, 'topApp')
  call('raise', front)
  call('select', anchorTab)
  assert.equal(frontWindow().activeTab, original, 'Selecting Work changed the Home window')
  assert.equal(current().activeTab, anchorTab)
  call('raise', front)
  input.params.arguments = { action: 'select', tab: pinned.tab }
  assert.deepEqual(JSON.parse(mcp(input).result.content[0].text), { tab: pinned.tab })
  assert.equal(current().activeTab, pinned.tab)
  assert.equal(frontWindow().activeTab, original)
  call('select', anchorTab, '--window', window)
  console.log('Passed implicit CLI tab and MCP Favorite selection with another profile in front')
  const splitPeek = act('peek.open', { url: url + '/split-preview' }).peekTabId
  assert(splitPeek)
  call('raise', front)
  for (const args of [{ withTab: original }, { withTab: anchorTab, window: front }, { withTab: pinned.tab, window }]) {
    input.params.arguments = { action: 'split', tab: pinned.tab, ...args }
    const rejected = mcp(input)
    assert(rejected.result?.isError || rejected.error)
    assert.equal(act('state.get').peekTabId, splitPeek)
  }
  assert.deepEqual(call('split', pinned.tab, anchorTab), { tab: pinned.tab })
  const paired = current()
  assert.equal(paired.activeTab, anchorTab)
  const pair = paired.splits.find(s => s.tabIds.includes(pinned.tab))
  assert.deepEqual(pair.tabIds, [pinned.tab, anchorTab])
  assert.equal(pair.direction, 'row')
  assert.deepEqual(pair.sizes, [0.5, 0.5])
  assert(!frontWindow().splits.some(s => s.id === pair.id))
  assert(paired.tabs.some(t => t.id === splitPeek && t.url === url + '/split-preview'))
  assert.equal(frontWindow().activeTab, original)
  const unsplitPeek = act('peek.open', { url: url + '/unsplit-preview' }).peekTabId
  assert(unsplitPeek)
  call('raise', front)
  input.params.arguments = { action: 'unsplit', tab: pinned.tab }
  assert.deepEqual(JSON.parse(mcp(input).result.content[0].text), { tab: pinned.tab })
  const unpaired = current()
  assert(!unpaired.splits.some(s => s.id === pair.id))
  assert.equal(unpaired.activeTab, pinned.tab)
  assert(unpaired.tabs.some(t => t.id === unsplitPeek && t.url === url + '/unsplit-preview'))
  assert.equal(frontWindow().activeTab, original)
  console.log('Passed Split and Unsplit across profiles, preserving Peek and rejecting wrong windows')
  input.params.arguments = { action: 'open', url: url + '/work-adjacent', position: 'after', relativeTo: anchorTab }
  const adjacent = JSON.parse(mcp(input).result.content[0].text)
  assert.equal(adjacent.window, window)
  assert.equal(current().activeTab, adjacent.tab)
  assert.equal(frontWindow().activeTab, original)
  assert.equal(frontWindow().activeSpace, before.activeSpace)
  call('focus', work, '--window', front)
  assert.equal(frontWindow().activeSpace, work)
  console.log('Passed implicit Space and neighbor targeting across profiles and explicit window override')

  const waitForPage = (read, path) => {
    const until = Date.now() + 8000
    while (Date.now() < until) {
      const page = read().tabs.find(t => t.id === adjacent.tab)
      if (page?.url === url + path && !page.loading) return
    }
    assert.fail('Missing window-local page ' + path)
  }
  waitForPage(current, '/work-adjacent')
  call('select', adjacent.tab, '--window', front)
  waitForPage(frontWindow, '/work-adjacent')
  call('navigate', adjacent.tab, url + '/local', '--window', front)
  waitForPage(frontWindow, '/local')
  assert.equal(current().tabs.find(t => t.id === adjacent.tab).url, url + '/work-adjacent')
  call('select', anchorTab, '--window', window)
  assert.equal(frontWindow().activeTab, adjacent.tab)
  input.params.arguments = { action: 'navigate', tab: adjacent.tab, url: url + '/changed-local' }
  assert.deepEqual(JSON.parse(mcp(input).result.content[0].text), { tab: adjacent.tab })
  waitForPage(frontWindow, '/changed-local')
  assert.equal(current().tabs.find(t => t.id === adjacent.tab).url, url + '/work-adjacent')
  call('back', adjacent.tab)
  waitForPage(frontWindow, '/local')
  assert.equal(current().activeTab, anchorTab)
  console.log('Passed implicit navigation and Back for a selected window-local document')

  const spare = act('space.new', { name: 'Spare', profileId: otherProfile }).activeSpaceId
  assert.notEqual(spare, work)
  call('focus', work, '--window', window)
  call('select', adjacent.tab, '--window', window)
  act('command.run', { id: 'tab.openLocation' })
  const pendingAddress = editField('overlay', 'input[role=combobox]', 'pending shared address')
  const setURL = path => run('/usr/bin/osascript', '-e', `
    tell application id "${id}"
      set t to active tab of window id "${window}"
      if id of t is not "${adjacent.tab}" then error "Wrong tab selected"
      try
        set URL of t to "${url}${path}"
      on error reason number code
        -- AppleScript can report a rejected property assignment as -10006.
        if code is -1708 or (code is -10006 and reason contains "OpenArc cannot perform this operation") then return "rejected"
        error reason number code
      end try
      return "accepted"
    end tell
  `)
  assert.equal(setURL('/blocked'), 'rejected')
  assert(pendingAddress())
  call('navigate', adjacent.tab, url + '/independent', '--window', front)
  waitForPage(frontWindow, '/independent')
  call('back', adjacent.tab, '--window', front)
  waitForPage(frontWindow, '/local')
  assert(pendingAddress())
  const backgroundTab = call('open', url + '/background-move', '--window', front, '--background').tab
  call('move', backgroundTab, spare, '--window', front)
  assert.equal(frontWindow().tabs.find(t => t.id === backgroundTab)?.space, spare)
  for (const request of [
    { action: 'navigate', tab: adjacent.tab, window, url: url + '/blocked' },
    ...['back', 'forward', 'reload', 'stop'].map(action => ({ action, tab: adjacent.tab, window })),
    { action: 'move', tab: adjacent.tab, window: front, space: spare },
    { action: 'close', tab: adjacent.tab, window: front },
    { action: 'close-window', window }
  ]) {
    input.params.arguments = request
    const reply = mcp(input)
    assert(reply.result?.isError || reply.error, request.action + ' allowed during a shared address edit')
    assert(pendingAddress())
    assert.equal(current().activeTab, adjacent.tab)
    assert.equal(frontWindow().activeTab, adjacent.tab)
  }
  waitForPage(current, '/work-adjacent')
  waitForPage(frontWindow, '/local')
  act('overlay.close')
  assert.equal(setURL('/after-edit'), 'accepted')
  waitForPage(current, '/after-edit')
  waitForPage(frontWindow, '/local')
  console.log('Passed AppleScript and MCP navigation protection, separate CLI document and retry')
  call('move', adjacent.tab, spare, '--window', front)
  assert.equal(current().tabs.find(t => t.id === adjacent.tab)?.space, spare)
  console.log('Passed cross-window edit protection, independent background move and retry after dismissal')

  const little = call('little', url + '/little')
  const mini = () => call('list').find(w => w.id === little.window)
  assert.equal(mini().activeTab, little.tab)
  const littleAct = (...args) => JSON.parse(run(process.execPath, join(scripts, 'cdp-eval.mjs'), 'view=little&windowId=' + little.window,
    'window.openarc.invoke(...' + JSON.stringify(args) + ').then(() => window.openarc.invoke("state.get")).then(s => s.windows[' + little.window + '])'))
  const temporary = littleAct('peek.open', { url: url + '/little-preview' }).peekTabId
  assert(temporary)
  const duringPeek = mini()
  assert.equal(duringPeek.activeTab, '')
  assert.deepEqual(duringPeek.tabs.map(t => t.id), [little.tab])
  input.params.arguments = { action: 'close', window: little.window, tab: temporary }
  const denied = mcp(input)
  assert(denied.result?.isError || denied.error)
  assert.equal(littleAct('state.get').peekTabId, temporary)
  littleAct('peek.close')
  assert.equal(mini().activeTab, little.tab)
  console.log('Passed Little OpenArc preview exclusion, rejected MCP close and restored parent')
}

const reserved = []
try {
  for (const key of ['OA_PORT', 'OA_INSPECT']) {
    const server = createServer()
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    reserved.push(server)
    env[key] = String(server.address().port)
  }
  const destination = join(dir, '.agents/skills/openarc-browser-dev/scripts')
  mkdirSync(destination, { recursive: true })
  for (const file of ['bg-instance.mjs', 'test-profile.mjs']) copyFileSync(join(scripts, file), join(destination, file))
  // The unmodified launcher expects the development app at a fixed path.
  const dist = join(dir, 'node_modules/electron/dist')
  mkdirSync(dist, { recursive: true })
  symlinkSync(bundle, join(dist, 'Electron.app'))
  symlinkSync(join(repo, 'out'), join(dir, 'out'))
  run('/bin/cp', '-cR', 'node_modules/electron/dist/Electron.app', bundle)
  const plist = join(bundle, 'Contents/Info.plist')
  for (const [key, value] of Object.entries({ CFBundleIdentifier: id, CFBundleName: 'WindowTest', OSAScriptingDefinition: 'OpenArc.sdef' })) {
    run('/usr/bin/plutil', '-replace', key, '-string', value, plist)
  }
  run('/usr/bin/plutil', '-replace', 'NSAppleScriptEnabled', '-bool', 'YES', plist)
  copyFileSync(join(repo, 'resources/OpenArc.sdef'), join(bundle, 'Contents/Resources/OpenArc.sdef'))
  run('/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', bundle)
  run('/usr/bin/codesign', '--verify', '--strict', bundle)
  writeFileSync(join(dir, 'check.applescript'), check)
  const helper = join(dir, 'check.node')
  writeFileSync(join(dir, 'check.m'), sender)
  run('/usr/bin/clang', '-fobjc-arc', '-I' + resolve(dirname(process.execPath), '../include/node'), '-bundle', '-undefined', 'dynamic_lookup', '-framework', 'Cocoa', join(dir, 'check.m'), '-o', helper)
  await Promise.all(reserved.splice(0).map(server => new Promise(resolve => server.close(resolve))))
  const launch = (cmd) => run(process.execPath, join(destination, 'bg-instance.mjs'), cmd, env.OA_PORT, env.OA_INSPECT, profile)
  launch('start')
  const pid = launch('status')
  assert.equal(run('/bin/ps', '-p', pid, '-o', 'comm='), realpathSync(join(bundle, 'Contents/MacOS/Electron')))
  const testEdits = process.argv.includes('--self-request')
  const shot = JSON.stringify(process.env.OA_AUTOMATION_DRAFT_SHOT || '')
  const result = run(process.execPath, join(scripts, 'main-eval.mjs'), 'const helper = ' + JSON.stringify(helper) + ', shot = ' + shot + ', testEdits = ' + testEdits + '; return (' + probe + ')()')
  assert.equal(result, '"passed"')
  console.log('Passed window order, bounds checks, visibility, zoom, minimize, restore and private window exclusion')
  if (testEdits) console.log('Passed Apple event replies, window-local URL and title reads, URL and location setters, shared splits, inline rename, Back, Forward, focus, selection, reload, Stop, close, explicit Space routing, native tab creation and order')
  if (process.argv.includes('--external-if-authorized')) checkExternalAccess()
  if (process.argv.includes('--external') || process.argv.includes('--external-if-authorized')) checkLocations()
} finally {
  for (const server of reserved) server.close()
  if (testProcess({ profile })) run(process.execPath, join(scripts, 'bg-instance.mjs'), 'stop', profile)
  if (!testProcess({ profile })) rmSync(dir, { recursive: true, force: true })
}
