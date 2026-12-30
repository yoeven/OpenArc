// Gives one window of an isolated test instance a key the way AppKit does: the focused view, then the menu.
// Electron's sendInputEvent and the debugger carry no NSEvent, so their keys never come back to the menu.
#import <AppKit/AppKit.h>
#include <node_api.h>
#import <objc/runtime.h>

// The page under a point. The shell fills the window, so it is never one. A page still being shown is hidden and has none.
static NSView *PageAt(NSView *view, NSPoint point) {
  if (view.hidden) return nil;
  for (NSView *child in view.subviews.reverseObjectEnumerator) {
    NSView *found = PageAt(child, point);
    if (found) return found;
  }
  return [view.className isEqualToString:@"RenderWidgetHostViewCocoa"] && NSWidth(view.bounds) < NSWidth(view.window.contentView.bounds) && NSPointInRect([view convertPoint:point fromView:nil], view.bounds) ? view : nil;
}

static napi_value Press(napi_env env, napi_callback_info info) {
  napi_value args[6], result;
  size_t count = 6;
  int32_t window = 0, code = 0, flags = 0, x = 0, y = 0;
  bool repeat = false;
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  napi_get_value_int32(env, args[0], &window);
  napi_get_value_int32(env, args[1], &code);
  napi_get_value_int32(env, args[2], &flags);
  napi_get_value_bool(env, args[3], &repeat);
  napi_get_value_int32(env, args[4], &x);
  napi_get_value_int32(env, args[5], &y);
  napi_get_boolean(env, false, &result);
  NSArray *arguments = NSProcessInfo.processInfo.arguments;
  if (!getenv("OA_TEST_WINDOW") || ![arguments containsObject:@"--oa-isolated-test"] || ![arguments containsObject:@"--use-mock-keychain"]) return result;
  NSWindow *target = [NSApp windowWithWindowNumber:window];
  if (!target) return result;
  // The launcher turns focus() off so a test cannot take the keyboard. This only picks the view inside its own window.
  NSView *content = target.contentView;
  NSView *page = PageAt(content, [content convertPoint:NSMakePoint(x, content.flipped ? y : NSHeight(content.bounds) - y) toView:nil]);
  if (!page || (target.firstResponder != page && ![target makeFirstResponder:page])) return result;
  // Chromium takes key equivalents only in the key window, which a test window behind every app never is.
  Method key = class_getInstanceMethod(target.class, @selector(isKeyWindow));
  IMP original = method_setImplementation(key, imp_implementationWithBlock(^BOOL(NSWindow *window) { return window == target; }));
  for (NSNumber *type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
    // Menus tell ⌘S from ⇧⌘S only in an event made from a CGEvent, which is what a keyboard sends. It is never posted.
    CGEventRef source = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)code, type.unsignedIntegerValue == NSEventTypeKeyDown);
    CGEventSetFlags(source, (CGEventFlags)flags);
    CGEventSetIntegerValueField(source, kCGKeyboardEventAutorepeat, type.unsignedIntegerValue == NSEventTypeKeyDown && repeat);
    NSEvent *event = [NSEvent eventWithCGEvent:source];
    CFRelease(source);
    if (event.type == NSEventTypeKeyUp || (![target performKeyEquivalent:event] && ![NSApp.mainMenu performKeyEquivalent:event])) [target sendEvent:event];
  }
  imp_removeBlock(method_setImplementation(key, original));
  napi_get_boolean(env, true, &result);
  return result;
}
static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "press", NAPI_AUTO_LENGTH, Press, NULL, &fn);
  return fn;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
