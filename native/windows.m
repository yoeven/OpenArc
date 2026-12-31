// Native helpers Electron has no API for: window access for the picture-in-picture pop-out, and the language of a text.
//
// Chromium draws a video's picture-in-picture surface in an NSWindow of its own that Electron has no API for. This addon
// lets the main process find that window and place, restyle and stack it, so OpenArc can put its own controls on top.
// Rectangles are in Electron's screen coordinates: points, origin at the top left of the primary display.
// AppKit calls run on the main thread. File metadata work runs on a utility queue.

#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#import <CoreGraphics/CGWindow.h>
#import <CoreLocation/CoreLocation.h>
#import <CoreServices/CoreServices.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <NaturalLanguage/NaturalLanguage.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <QuartzCore/QuartzCore.h>
#import <Security/Security.h>
#import <UserNotifications/UserNotifications.h>
#include <dlfcn.h>
#include <node_api.h>
#include <sys/acl.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <sys/xattr.h>

static NSWindow *WindowWithNumber(NSInteger number) {
  for (NSWindow *w in NSApp.windows) if (w.windowNumber == number) return w;
  return nil;
}

static CGFloat PrimaryHeight(void) {
  return NSScreen.screens.count ? NSScreen.screens[0].frame.size.height : 0;
}

static napi_value Num(napi_env env, double v) { napi_value out; napi_create_double(env, v, &out); return out; }
static napi_value Bool(napi_env env, bool v) { napi_value out; napi_get_boolean(env, v, &out); return out; }
static napi_value Str(napi_env env, NSString *s) { napi_value out; napi_create_string_utf8(env, s.UTF8String ?: "", NAPI_AUTO_LENGTH, &out); return out; }

static bool Args(napi_env env, napi_callback_info info, size_t want, napi_value *argv) {
  size_t argc = want;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  return argc >= want;
}

static double ArgNum(napi_env env, napi_value v) { double d = 0; napi_get_value_double(env, v, &d); return d; }

// Chromium consumes fullscreen Escape before Electron emits before-input-event.
static napi_value HandlingEscape(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  NSEvent *event = NSApp.currentEvent;
  if (!Args(env, info, 1, argv) || event.type != NSEventTypeKeyDown || event.keyCode != kVK_Escape) return Bool(env, false);
  NSWindow *target = event.window ?: NSApp.keyWindow;
  return Bool(env, target && target.windowNumber == (NSInteger)ArgNum(env, argv[0]));
}

static bool Prop(napi_env env, napi_value obj, const char *name, napi_value *out) {
  bool has = false;
  napi_has_named_property(env, obj, name, &has);
  if (!has) return false;
  napi_get_named_property(env, obj, name, out);
  napi_valuetype type;
  napi_typeof(env, *out, &type);
  return type != napi_undefined && type != napi_null;
}

static napi_value FrameObjectWithHeight(napi_env env, NSWindow *w, CGFloat primaryHeight) {
  NSRect f = w.frame;
  napi_value o;
  napi_create_object(env, &o);
  napi_set_named_property(env, o, "x", Num(env, f.origin.x));
  napi_set_named_property(env, o, "y", Num(env, primaryHeight - f.origin.y - f.size.height));
  napi_set_named_property(env, o, "width", Num(env, f.size.width));
  napi_set_named_property(env, o, "height", Num(env, f.size.height));
  return o;
}

static napi_value FrameObject(napi_env env, NSWindow *w) {
  return FrameObjectWithHeight(env, w, PrimaryHeight());
}

// list(): every window of this app.
static napi_value List(napi_env env, napi_callback_info info) {
  napi_value arr;
  napi_create_array(env, &arr);
  CGFloat primaryHeight = PrimaryHeight();
  uint32_t i = 0;
  for (NSWindow *w in NSApp.windows) {
    napi_value o = FrameObjectWithHeight(env, w, primaryHeight);
    napi_set_named_property(env, o, "id", Num(env, w.windowNumber));
    napi_set_named_property(env, o, "className", Str(env, NSStringFromClass(w.class)));
    napi_set_named_property(env, o, "title", Str(env, w.title));
    napi_set_named_property(env, o, "level", Num(env, w.level));
    napi_set_named_property(env, o, "visible", Bool(env, w.isVisible));
    napi_set_named_property(env, o, "key", Bool(env, w.isKeyWindow));
    napi_set_named_property(env, o, "onActiveSpace", Bool(env, w.isOnActiveSpace));
    napi_set_element(env, arr, i++, o);
  }
  return arr;
}

// findPip(excludeId): window number of Chromium's picture-in-picture window without allocating JS objects for every window, or null.
static napi_value FindPip(napi_env env, napi_callback_info info) {
  napi_value argv[1], null;
  napi_get_null(env, &null);
  NSInteger exclude = Args(env, info, 1, argv) ? (NSInteger)ArgNum(env, argv[0]) : -1;
  for (NSWindow *w in NSApp.windows) {
    if (!w.isVisible || w.level != 3 || w.windowNumber == exclude) continue;
    if ([NSStringFromClass(w.class) hasPrefix:@"NativeWidgetMacFrameless"] && [w.title isEqualToString:@"Picture in Picture"]) return Num(env, w.windowNumber);
  }
  return null;
}

// frame(id): the window's rectangle and whether it is on the active Space, or null when it is gone.
static napi_value Frame(napi_env env, napi_callback_info info) {
  napi_value argv[1], null;
  napi_get_null(env, &null);
  if (!Args(env, info, 1, argv)) return null;
  NSWindow *w = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!w || !w.isVisible) return null;
  napi_value o = FrameObject(env, w);
  napi_set_named_property(env, o, "onActiveSpace", Bool(env, w.isOnActiveSpace));
  return o;
}

// setFrame(id, x, y, width, height)
static napi_value SetFrame(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  if (!Args(env, info, 5, argv)) return Bool(env, false);
  NSWindow *w = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!w) return Bool(env, false);
  double x = ArgNum(env, argv[1]), y = ArgNum(env, argv[2]), width = ArgNum(env, argv[3]), height = ArgNum(env, argv[4]);
  [w setFrame:NSMakeRect(x, PrimaryHeight() - y - height, width, height) display:YES animate:NO];
  return Bool(env, true);
}

static BOOL Never(id self, SEL cmd) { return NO; }

static void RemoveTrackingAreas(NSView *view) {
  for (NSTrackingArea *area in [view.trackingAreas copy]) [view removeTrackingArea:area];
  for (NSView *sub in view.subviews) RemoveTrackingAreas(sub);
}

// Chromium shows its own picture-in-picture controls when its window hears the pointer or takes the keyboard. This
// leaves the window deaf to both: no tracking areas, and a subclass made on the spot that refuses to become key.
static void MakeInert(NSWindow *w) {
  w.ignoresMouseEvents = YES;
  RemoveTrackingAreas(w.contentView.superview ?: w.contentView);
  Class base = object_getClass(w);
  NSString *name = NSStringFromClass(base);
  // A class swapped in by someone else (key-value observing) is left alone.
  if ([name hasSuffix:@"_OpenArcInert"] || base != [w class]) return;
  NSString *subName = [name stringByAppendingString:@"_OpenArcInert"];
  Class sub = NSClassFromString(subName);
  if (!sub) {
    sub = objc_allocateClassPair(base, subName.UTF8String, 0);
    if (!sub) return;
    for (NSString *selName in @[@"canBecomeKeyWindow", @"canBecomeMainWindow"]) {
      SEL sel = NSSelectorFromString(selName);
      class_addMethod(sub, sel, (IMP)Never, method_getTypeEncoding(class_getInstanceMethod(base, sel)));
    }
    // Reports the class it replaced, as key-value observing's subclasses do.
    Class shown = base;
    class_addMethod(sub, @selector(class), imp_implementationWithBlock(^Class(id self) { return shown; }), "#@:");
    objc_registerClassPair(sub);
  }
  object_setClass(w, sub);
  if (w.isKeyWindow) [w resignKeyWindow];
}

// Chromium follows the pointer only in a key window, and a window that doesn't activate the app is key only after a
// click. Until then this shows the resize cursors over the window's rim; once it is key the page's own cursors apply.
// The rim is the page's: `side` points along each edge, `corner` points square in each corner, less the part of the
// window another view covers (`hole`: its insets from the left, top, right and bottom; none when negative).
@interface OARimCursors : NSObject
@property CGFloat side;
@property CGFloat corner;
@property NSEdgeInsets hole;
@property BOOL active;
@end

static NSCursor *ResizeCursor(NSString *name, NSCursor *fallback) {
  // The window-edge cursors Chromium uses for the CSS resize cursors; AppKit has no public name for the diagonal ones.
  SEL sel = NSSelectorFromString(name);
  return [NSCursor respondsToSelector:sel] ? ((NSCursor *(*)(id, SEL))objc_msgSend)(NSCursor.class, sel) : fallback;
}

// macOS takes a cursor only from the app in front. This window-server switch lifts that for this app; it is held only
// while the pointer is over the rim's window.
static void SetsCursorInBackground(BOOL on) {
  static int (*connection)(void);
  static int (*setProperty)(int, int, CFStringRef, CFTypeRef);
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    connection = dlsym(RTLD_DEFAULT, "_CGSDefaultConnection");
    setProperty = dlsym(RTLD_DEFAULT, "CGSSetConnectionProperty");
  });
  if (connection && setProperty) setProperty(connection(), connection(), CFSTR("SetsCursorInBackground"), on ? kCFBooleanTrue : kCFBooleanFalse);
}

@implementation OARimCursors
- (void)follow:(NSEvent *)event {
  NSWindow *w = event.window;
  if (!w || w.isKeyWindow) return;
  NSSize s = w.frame.size;
  // Measured from the top, as the page lays the rim out.
  NSPoint p = NSMakePoint(event.locationInWindow.x, s.height - event.locationInWindow.y);
  BOOL left = p.x < self.corner, right = p.x >= s.width - self.corner, top = p.y < self.corner, bottom = p.y >= s.height - self.corner;
  NSEdgeInsets hole = self.hole;
  BOOL covered = hole.left >= 0 && p.x >= hole.left && p.x < s.width - hole.right && p.y >= hole.top && p.y < s.height - hole.bottom;
  NSCursor *cursor = NSCursor.arrowCursor;
  if (covered) return [cursor set];
  if ((left && top) || (right && bottom)) cursor = ResizeCursor(@"_windowResizeNorthWestSouthEastCursor", NSCursor.crosshairCursor);
  else if ((right && top) || (left && bottom)) cursor = ResizeCursor(@"_windowResizeNorthEastSouthWestCursor", NSCursor.crosshairCursor);
  else if (p.x < self.side || p.x >= s.width - self.side) cursor = ResizeCursor(@"_windowResizeEastWestCursor", NSCursor.resizeLeftRightCursor);
  else if (p.y < self.side || p.y >= s.height - self.side) cursor = ResizeCursor(@"_windowResizeNorthSouthCursor", NSCursor.resizeUpDownCursor);
  [cursor set];
}
- (void)mouseEntered:(NSEvent *)event {
  self.active = YES;
  SetsCursorInBackground(YES);
  [self follow:event];
}
- (void)mouseMoved:(NSEvent *)event { [self follow:event]; }
- (void)cursorUpdate:(NSEvent *)event { [self follow:event]; }
- (void)mouseExited:(NSEvent *)event {
  if (!event.window.isKeyWindow) [NSCursor.arrowCursor set];
  self.active = NO;
  SetsCursorInBackground(NO);
}
- (void)dealloc {
  if (self.active) SetsCursorInBackground(NO);
}
@end

static void SetRimCursors(NSWindow *w, CGFloat side, CGFloat corner, NSEdgeInsets hole) {
  static char key;
  NSView *view = w.contentView;
  if (!view) return;
  OARimCursors *rim = objc_getAssociatedObject(view, &key);
  if (!rim) {
    rim = [OARimCursors new];
    objc_setAssociatedObject(view, &key, rim, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    NSTrackingAreaOptions options = NSTrackingMouseEnteredAndExited | NSTrackingMouseMoved | NSTrackingCursorUpdate | NSTrackingActiveAlways | NSTrackingInVisibleRect;
    [view addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect options:options owner:rim userInfo:nil]];
  }
  rim.side = side;
  rim.corner = corner;
  rim.hole = hole;
}

// tune(id, { ignoresMouse, level, alpha, shadow, radius, allSpaces, noActivate, noAnimation, inert, rimCursors: [side, corner, holeLeft?, holeTop?, holeRight?, holeBottom?] })
static napi_value Tune(napi_env env, napi_callback_info info) {
  napi_value argv[2], v;
  if (!Args(env, info, 2, argv)) return Bool(env, false);
  NSWindow *w = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!w) return Bool(env, false);
  bool b;
  if (Prop(env, argv[1], "ignoresMouse", &v)) { napi_get_value_bool(env, v, &b); w.ignoresMouseEvents = b; }
  if (Prop(env, argv[1], "level", &v)) w.level = (NSInteger)ArgNum(env, v);
  if (Prop(env, argv[1], "alpha", &v)) w.alphaValue = ArgNum(env, v);
  if (Prop(env, argv[1], "shadow", &v)) { napi_get_value_bool(env, v, &b); w.hasShadow = b; [w invalidateShadow]; }
  if (Prop(env, argv[1], "allSpaces", &v)) {
    napi_get_value_bool(env, v, &b);
    // CanJoinAllSpaces and MoveToActiveSpace are mutually exclusive in AppKit; clear MoveToActiveSpace first.
    if (b) w.collectionBehavior = (w.collectionBehavior & ~NSWindowCollectionBehaviorMoveToActiveSpace) | NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
  }
  // Without this macOS grows a panel into place as it is shown, which Arc's pop-outs don't do.
  if (Prop(env, argv[1], "noAnimation", &v)) { napi_get_value_bool(env, v, &b); w.animationBehavior = b ? NSWindowAnimationBehaviorNone : NSWindowAnimationBehaviorDefault; }
  if (Prop(env, argv[1], "inert", &v)) { napi_get_value_bool(env, v, &b); if (b) MakeInert(w); }
  if (Prop(env, argv[1], "noActivate", &v)) {
    // Electron's panel type adds the non-activating style after the window exists, which the window server ignores:
    // a click still brought the app to the front. This sets the window server's own flag.
    napi_get_value_bool(env, v, &b);
    SEL sel = NSSelectorFromString(@"_setPreventsActivation:");
    if ([w respondsToSelector:sel]) ((void (*)(id, SEL, BOOL))objc_msgSend)(w, sel, b);
  }
  if (Prop(env, argv[1], "rimCursors", &v)) {
    uint32_t count = 0;
    napi_get_array_length(env, v, &count);
    double n[6] = { 0, 0, -1, -1, -1, -1 };
    for (uint32_t i = 0; i < count && i < 6; i++) {
      napi_value item;
      napi_get_element(env, v, i, &item);
      n[i] = ArgNum(env, item);
    }
    // NSEdgeInsetsMake takes top, left, bottom, right.
    SetRimCursors(w, n[0], n[1], count >= 6 ? NSEdgeInsetsMake(n[3], n[2], n[5], n[4]) : NSEdgeInsetsMake(-1, -1, -1, -1));
  }
  if (Prop(env, argv[1], "radius", &v)) {
    NSView *view = w.contentView;
    if (view) {
      view.wantsLayer = YES;
      view.layer.cornerRadius = ArgNum(env, v);
      view.layer.cornerCurve = kCACornerCurveContinuous;
      view.layer.masksToBounds = YES;
    }
    w.opaque = NO;
    w.backgroundColor = NSColor.clearColor;
    [w invalidateShadow];
  }
  if (Prop(env, argv[1], "below", &v)) {
    NSInteger ref = (NSInteger)ArgNum(env, v);
    if (ref > 0 && WindowWithNumber(ref)) [w orderWindow:NSWindowBelow relativeTo:ref];
    else [w orderFrontRegardless];
  }
  return Bool(env, true);
}

// occluded(id): true when no part of the window is on screen (covered, minimised, hidden or on another desktop).
// The occlusion state alone lags a desktop change, so the window's desktop is asked too.
static napi_value Occluded(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv)) return Bool(env, false);
  NSWindow *w = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!w) return Bool(env, false);
  return Bool(env, !(w.occlusionState & NSWindowOcclusionStateVisible) || !w.isOnActiveSpace);
}

// language(text): the language a text is written in, on this Mac (page translation asks before it offers).
// Returns { language, confidence } with a BCP 47 code ("fr", "zh-Hans"), or null when the text gives no answer.
static napi_value Language(napi_env env, napi_callback_info info) {
  napi_value argv[1], out;
  napi_get_null(env, &out);
  if (!Args(env, info, 1, argv)) return out;
  size_t length = 0;
  napi_get_value_string_utf8(env, argv[0], NULL, 0, &length);
  if (!length) return out;
  char *buffer = malloc(length + 1);
  if (!buffer) return out;
  napi_get_value_string_utf8(env, argv[0], buffer, length + 1, &length);
  NSString *text = [[NSString alloc] initWithBytesNoCopy:buffer length:length encoding:NSUTF8StringEncoding freeWhenDone:YES];
  if (!text) {
    free(buffer);
    return out;
  }
  static NLLanguageRecognizer *recognizer = nil;
  if (!recognizer) recognizer = [[NLLanguageRecognizer alloc] init];
  [recognizer reset];
  [recognizer processString:text];
  NLLanguage best = recognizer.dominantLanguage;
  if (!best) return out;
  NSNumber *confidence = [recognizer languageHypothesesWithMaximum:1][best];
  napi_create_object(env, &out);
  napi_set_named_property(env, out, "language", Str(env, best));
  napi_set_named_property(env, out, "confidence", Num(env, confidence.doubleValue));
  return out;
}

// watchScrollPhase(callback): reports macOS trackpad scroll-gesture lifecycle transitions (`begin`, `end`, `cancel`,
// `momentum-begin`, `momentum-end`) with the target NSWindow number. Fires only on phase boundaries (not every
// scroll tick) so holding two fingers stationary halfway through a history swipe does not time out.
typedef struct {
  NSInteger windowNumber;
  int phase;
} ScrollPhaseEvent;

static id gScrollMonitor = nil;
static napi_threadsafe_function gScrollTsfn = NULL;

static const char *PhaseName(int phase) {
  switch (phase) {
    case 1: return "begin";
    case 2: return "end";
    case 3: return "cancel";
    case 4: return "momentum-begin";
    case 5: return "momentum-end";
    default: return "";
  }
}

static void CallScrollPhaseJs(napi_env env, napi_value js_cb, void *context, void *data) {
  ScrollPhaseEvent *ev = (ScrollPhaseEvent *)data;
  if (env && js_cb && ev) {
    napi_value undefined, args[2];
    napi_get_undefined(env, &undefined);
    napi_create_double(env, (double)ev->windowNumber, &args[0]);
    napi_create_string_utf8(env, PhaseName(ev->phase), NAPI_AUTO_LENGTH, &args[1]);
    napi_call_function(env, undefined, js_cb, 2, args, NULL);
  }
  free(ev);
}

static napi_value WatchScrollPhase(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv)) return Bool(env, false);
  napi_valuetype type;
  napi_typeof(env, argv[0], &type);
  if (type != napi_function) return Bool(env, false);
  if (gScrollMonitor) {
    [NSEvent removeMonitor:gScrollMonitor];
    gScrollMonitor = nil;
  }
  if (gScrollTsfn) {
    napi_release_threadsafe_function(gScrollTsfn, napi_tsfn_abort);
    gScrollTsfn = NULL;
  }
  napi_value name;
  napi_create_string_utf8(env, "openarc-scroll-phase", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, argv[0], NULL, name, 0, 1, NULL, NULL, NULL, CallScrollPhaseJs, &gScrollTsfn) != napi_ok) {
    gScrollTsfn = NULL;
    return Bool(env, false);
  }
  napi_unref_threadsafe_function(env, gScrollTsfn);
  gScrollMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel handler:^NSEvent *(NSEvent *event) {
    NSEventPhase phase = event.phase;
    NSEventPhase momentum = event.momentumPhase;
    int code = 0;
    if (phase == NSEventPhaseMayBegin || phase == NSEventPhaseBegan) code = 1;
    else if (phase == NSEventPhaseEnded) code = 2;
    else if (phase == NSEventPhaseCancelled) code = 3;
    else if (momentum == NSEventPhaseBegan) code = 4;
    else if (momentum == NSEventPhaseEnded || momentum == NSEventPhaseCancelled) code = 5;
    if (code && gScrollTsfn && event.window) {
      ScrollPhaseEvent *ev = (ScrollPhaseEvent *)malloc(sizeof(ScrollPhaseEvent));
      if (ev) {
        ev->windowNumber = event.window.windowNumber;
        ev->phase = code;
        if (napi_call_threadsafe_function(gScrollTsfn, ev, napi_tsfn_nonblocking) != napi_ok) free(ev);
      }
    }
    return event;
  }];
  return Bool(env, gScrollMonitor != nil);
}

static void BooleanResult(napi_env env, napi_value cb, void *context, void *data) {
  if (!env || !cb) return;
  napi_value receiver, result = Bool(env, data != NULL);
  napi_get_undefined(env, &receiver);
  napi_call_function(env, receiver, cb, 1, &result, NULL);
}

// Electron reports that the registration was submitted before macOS has asked the user.
static napi_value RequestDefaultBrowser(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv)) return Bool(env, false);
  napi_threadsafe_function done;
  if (napi_create_threadsafe_function(env, argv[0], NULL, Str(env, @"openarc-default-browser"), 1, 1, NULL, NULL, NULL, BooleanResult, &done) != napi_ok) return Bool(env, false);
  napi_unref_threadsafe_function(env, done);
  NSURL *bundle = NSBundle.mainBundle.bundleURL;
  void (^finish)(NSError *) = ^(NSError *error) {
    if (napi_call_threadsafe_function(done, error ? NULL : (void *)1, napi_tsfn_nonblocking) != napi_closing)
      napi_release_threadsafe_function(done, napi_tsfn_release);
  };
  [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:bundle toOpenURLsWithScheme:@"http" completionHandler:^(NSError *error) {
    // Never follow a declined request with a second prompt. macOS normally changes both schemes together.
    if (error) return finish(error);
    NSURL *handler = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:[NSURL URLWithString:@"https:"]];
    if ([handler isEqual:bundle]) return finish(nil);
    [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:bundle toOpenURLsWithScheme:@"https" completionHandler:finish];
  }];
  return Bool(env, true);
}

static napi_value RequestScreenAccess(napi_env env, napi_callback_info info) {
  return Bool(env, CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess());
}

static void NotificationResult(napi_env env, napi_value cb, void *context, void *data) {
  if (!env || !cb) return;
  napi_value receiver, result;
  napi_get_undefined(env, &receiver);
  napi_create_string_utf8(env, data, NAPI_AUTO_LENGTH, &result);
  napi_call_function(env, receiver, cb, 1, &result, NULL);
}

static napi_value NotificationAccess(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  bool request = false;
  if (!Args(env, info, 2, argv) || napi_get_value_bool(env, argv[0], &request) != napi_ok) return Bool(env, false);
  // UserNotifications can raise an exception when loaded by a standalone Node process.
  NSBundle *bundle = NSBundle.mainBundle;
  if (!bundle.bundleIdentifier.length || ![bundle.bundleURL.pathExtension isEqualToString:@"app"]) return Bool(env, false);
  UNUserNotificationCenter *center;
  @try {
    center = UNUserNotificationCenter.currentNotificationCenter;
  } @catch (NSException *exception) {
    return Bool(env, false);
  }
  if (!center) return Bool(env, false);
  napi_threadsafe_function done;
  if (napi_create_threadsafe_function(env, argv[1], NULL, Str(env, @"openarc-notifications"), 1, 1, NULL, NULL, NULL, NotificationResult, &done) != napi_ok) return Bool(env, false);
  napi_unref_threadsafe_function(env, done);
  void (^finish)(UNNotificationSettings *) = ^(UNNotificationSettings *settings) {
    const char *state = "unavailable";
    if (settings) {
      switch (settings.authorizationStatus) {
        case UNAuthorizationStatusNotDetermined: state = "not-determined"; break;
        case UNAuthorizationStatusDenied: state = "denied"; break;
        case UNAuthorizationStatusAuthorized:
        case UNAuthorizationStatusProvisional: state = "granted"; break;
        default: break;
      }
    }
    if (napi_call_threadsafe_function(done, (void *)state, napi_tsfn_nonblocking) != napi_closing)
      napi_release_threadsafe_function(done, napi_tsfn_release);
  };
  [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
    if (!request || !settings || settings.authorizationStatus != UNAuthorizationStatusNotDetermined) return finish(settings);
    UNAuthorizationOptions options = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
    [center requestAuthorizationWithOptions:options completionHandler:^(BOOL granted, NSError *error) {
      if (error) return finish(nil);
      [center getNotificationSettingsWithCompletionHandler:finish];
    }];
  }];
  return Bool(env, true);
}

// Chromium owns the location stream. Ask macOS for app access after the site prompt.
static CLLocationManager *locationAuthorization;

static napi_value LocationAccess(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  bool request = false;
  if (Args(env, info, 1, argv)) napi_get_value_bool(env, argv[0], &request);
  if (!locationAuthorization) locationAuthorization = [CLLocationManager new];
  switch (locationAuthorization.authorizationStatus) {
    case kCLAuthorizationStatusNotDetermined:
      if (request) {
        if (![CLLocationManager locationServicesEnabled]) return Str(env, @"disabled");
        [locationAuthorization requestWhenInUseAuthorization];
      }
      return Str(env, @"not-determined");
    case kCLAuthorizationStatusAuthorized:
      return Str(env, @"granted");
    case kCLAuthorizationStatusRestricted:
      return Str(env, @"restricted");
    case kCLAuthorizationStatusDenied:
      // Core Location uses the same status for the app switch and the system-wide switch.
      return Str(env, [CLLocationManager locationServicesEnabled] ? @"denied" : @"disabled");
    default:
      return Str(env, @"denied");
  }
}

// Cocoa reads snapshots. Mutations suspend their Apple event until Node's event loop
// handles the request, avoiding re-entry into V8 during a nested AppKit run loop.
static NSString *PromptText(napi_env env, napi_value value);
static char BrowserWindowKey;
static napi_threadsafe_function automation;

@interface OABrowserObject : NSObject
@property (nonatomic, copy) NSString *uniqueID;
@property (nonatomic, copy) NSString *title;
@property (nonatomic, copy) NSString *windowID;
- (id)performBrowserAction:(NSScriptCommand *)command;
@end

@interface OABrowserTab : OABrowserObject
@property (nonatomic, copy) NSString *webAddress;
@property (nonatomic, copy) NSString *location;
@property (nonatomic) BOOL loading;
@end

@interface OABrowserSpace : OABrowserObject
@property (nonatomic, strong) NSMutableArray<OABrowserTab *> *tabs;
@end

@interface OABrowserWindow : OABrowserObject
@property (nonatomic, weak) NSWindow *nativeWindow;
@property (nonatomic, strong) OABrowserTab *activeTab;
@property (nonatomic, strong) OABrowserSpace *activeSpace;
@property (nonatomic, copy) NSArray<OABrowserTab *> *tabs;
@property (nonatomic, copy) NSArray<OABrowserSpace *> *spaces;
@property (nonatomic, copy) NSString *mode;
@property (nonatomic, copy) NSDictionary<NSString *, OABrowserTab *> *tabIndex;
@end

@implementation NSApplication (OpenArcScripting)
- (NSString *)oaName { return @"OpenArc"; }
- (NSString *)oaVersion { return [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"]; }
- (BOOL)oaFrontmost { return self.isActive; }
- (NSArray<OABrowserWindow *> *)oaBrowserWindows {
  NSMutableArray *result = [NSMutableArray array];
  NSMutableOrderedSet *windows = [NSMutableOrderedSet orderedSetWithArray:self.orderedWindows];
  [windows addObjectsFromArray:self.windows];
  for (NSWindow *window in windows) {
    OABrowserWindow *browser = objc_getAssociatedObject(window, &BrowserWindowKey);
    if (browser) [result addObject:browser];
  }
  return result;
}
@end

static id ScriptFailure(NSScriptCommand *command) {
  command.scriptErrorNumber = -1708;
  command.scriptErrorString = @"OpenArc cannot perform this operation. Check the target, URL and profile.";
  return nil;
}

static void RunAutomation(napi_env env, napi_value callback, void *context, void *data) {
  NSDictionary *envelope = CFBridgingRelease(data);
  if (!env || !callback) return;
  NSScriptCommand *command = envelope[@"command"];
  napi_value receiver, argument = Str(env, envelope[@"request"]), output;
  napi_get_undefined(env, &receiver);
  NSString *reply = nil;
  if (napi_call_function(env, receiver, callback, 1, &argument, &output) == napi_ok) reply = PromptText(env, output);
  id result = envelope[@"json"] ? reply : nil;
  if (!reply.length) ScriptFailure(command);
  else if ([command isKindOfClass:NSCreateCommand.class]) {
    NSDictionary *ids = [NSJSONSerialization JSONObjectWithData:[reply dataUsingEncoding:NSUTF8StringEncoding] options:0 error:NULL];
    BOOL newWindow = [(NSCreateCommand *)command createClassDescription].appleEventCode == 'WiND';
    for (OABrowserWindow *win in NSApp.oaBrowserWindows) {
      if (![win.uniqueID isEqual:ids[@"window"]]) continue;
      OABrowserObject *created = newWindow ? (OABrowserObject *)win : win.tabIndex[ids[@"tab"]];
      result = created.objectSpecifier;
      break;
    }
    if (!result) ScriptFailure(command);
  }
  [command resumeExecutionWithResult:result];
}

static id QueueAutomation(NSScriptCommand *command, id input) {
  if (!command || !automation || !NSThread.isMainThread) return ScriptFailure(command);
  BOOL json = [input isKindOfClass:NSString.class];
  if (!json && ![NSJSONSerialization isValidJSONObject:input]) return ScriptFailure(command);
  NSString *request = json ? input : [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:input options:0 error:NULL] encoding:NSUTF8StringEncoding];
  if (request.length == 0 || request.length > 65536 || [request rangeOfString:@"\0"].location != NSNotFound) return ScriptFailure(command);
  NSMutableDictionary *envelope = [@{ @"command": command, @"request": request } mutableCopy];
  if (json) envelope[@"json"] = @YES;
  void *data = (__bridge_retained void *)envelope;
  if (napi_call_threadsafe_function(automation, data, napi_tsfn_nonblocking) != napi_ok) {
    CFBridgingRelease(data);
    return ScriptFailure(command);
  }
  [command suspendExecution];
  return nil;
}

@interface OABrowserRequest : NSScriptCommand
@end
@implementation OABrowserRequest
- (id)performDefaultImplementation {
  id value = self.directParameter;
  if ([value isKindOfClass:NSScriptObjectSpecifier.class]) value = [value objectsByEvaluatingSpecifier];
  return [value isKindOfClass:NSString.class] ? QueueAutomation(self, value) : ScriptFailure(self);
}
@end

@interface OABrowserCreate : NSCreateCommand
@end
@implementation OABrowserCreate
- (id)performDefaultImplementation {
  id where = self.arguments[@"Location"];
  id owner = [where isKindOfClass:NSPositionalSpecifier.class] ? [where insertionContainer] : self.evaluatedReceivers;
  if ([owner isKindOfClass:NSArray.class] && [owner count] == 1) owner = [owner firstObject];
  if (where && !owner) return ScriptFailure(self);
  NSDictionary *properties = self.resolvedKeyDictionary;
  // Never silently turn a private-window request into a regular window.
  for (NSString *key in properties) {
    if (self.createClassDescription.appleEventCode == 'WiND') {
      if ([key isEqual:@"mode"] && [properties[key] isEqual:@"normal"]) continue;
      if ([key isEqual:@"incognito"] && [properties[key] isEqual:@NO]) continue;
    }
    if (![key isEqual:@"scriptURL"] && ![key isEqual:@"scriptLocation"]) return ScriptFailure(self);
  }
  NSString *url = properties[@"scriptURL"];
  if (url && ![url isKindOfClass:NSString.class]) return ScriptFailure(self);
  NSMutableDictionary *request = [NSMutableDictionary dictionary];
  if (url) request[@"url"] = url;
  if (self.createClassDescription.appleEventCode == 'WiND') {
    request[@"action"] = @"new-window";
  } else if (self.createClassDescription.appleEventCode == 'tAbB') {
    if ([owner isKindOfClass:OABrowserWindow.class] || [owner isKindOfClass:OABrowserSpace.class]) {
      request[@"window"] = [owner windowID];
      request[@"action"] = @"open";
      if ([owner isKindOfClass:OABrowserSpace.class]) request[@"space"] = [(OABrowserSpace *)owner uniqueID];
      if (where) {
        if (![where isKindOfClass:NSPositionalSpecifier.class]) return ScriptFailure(self);
        NSPositionalSpecifier *position = where;
        switch (position.position) {
          case NSPositionBeginning: request[@"position"] = @"beginning"; break;
          case NSPositionEnd: request[@"position"] = @"end"; break;
          case NSPositionBefore:
          case NSPositionAfter: {
            OABrowserTab *anchor = [position.objectSpecifier objectsByEvaluatingSpecifier];
            if (![anchor isKindOfClass:OABrowserTab.class] || ![[anchor windowID] isEqual:request[@"window"]] || !anchor.uniqueID) return ScriptFailure(self);
            request[@"position"] = position.position == NSPositionAfter ? @"after" : @"before";
            request[@"relativeTo"] = anchor.uniqueID;
            break;
          }
          default: return ScriptFailure(self);
        }
      }
    } else if (!owner || owner == NSApp) request[@"action"] = @"little";
    else return ScriptFailure(self);
  } else return ScriptFailure(self);
  if (properties[@"scriptLocation"]) {
    if (![request[@"action"] isEqual:@"open"] || ![properties[@"scriptLocation"] isKindOfClass:NSString.class]) return ScriptFailure(self);
    request[@"location"] = properties[@"scriptLocation"];
  }
  return QueueAutomation(self, request);
}
@end

@implementation OABrowserObject
- (NSScriptObjectSpecifier *)objectSpecifier {
  if (!self.windowID || !self.uniqueID) return nil;
  NSScriptClassDescription *app = (NSScriptClassDescription *)[NSClassDescription classDescriptionForClass:NSApplication.class];
  NSScriptClassDescription *window = [app classDescriptionForKey:@"oaBrowserWindows"];
  NSUniqueIDSpecifier *container = [[NSUniqueIDSpecifier alloc] initWithContainerClassDescription:app containerSpecifier:nil key:@"oaBrowserWindows" uniqueID:self.windowID];
  if ([self isKindOfClass:OABrowserWindow.class]) return container;
  return [[NSUniqueIDSpecifier alloc] initWithContainerClassDescription:window containerSpecifier:container key:[self isKindOfClass:OABrowserSpace.class] ? @"spaces" : @"tabs" uniqueID:self.uniqueID];
}
- (id)performBrowserAction:(NSScriptCommand *)command {
  if (!self.windowID || !self.uniqueID ||
      ([command.evaluatedReceivers isKindOfClass:NSArray.class] && [command.evaluatedReceivers count] != 1)) return ScriptFailure(command);
  BOOL isTab = [self isKindOfClass:OABrowserTab.class];
  NSString *action;
  switch (command.commandDescription.appleEventCode) {
    case 'lect': action = @"select"; break;
    case 'Back': action = @"back"; break;
    case 'Fwd ': action = @"forward"; break;
    case 'Rlod': action = @"reload"; break;
    case 'stop': action = @"stop"; break;
    case 'ocus': action = @"focus"; break;
    case 'clos': action = isTab ? @"close" : @"close-window"; break;
    default: return ScriptFailure(command);
  }
  NSMutableDictionary *request = [@{ @"action": action, @"window": self.windowID } mutableCopy];
  if (isTab) request[@"tab"] = self.uniqueID;
  if ([self isKindOfClass:OABrowserSpace.class]) request[@"space"] = self.uniqueID;
  return QueueAutomation(command, request);
}
@end

@implementation OABrowserWindow
- (NSInteger)index { return [NSApp.oaBrowserWindows indexOfObjectIdenticalTo:self] + 1; }
- (void)setIndex:(NSInteger)value {
  NSArray<OABrowserWindow *> *windows = NSApp.oaBrowserWindows;
  NSUInteger from = [windows indexOfObjectIdenticalTo:self];
  if (from == NSNotFound || value < 1 || value > (NSInteger)windows.count) {
    ScriptFailure(NSScriptCommand.currentCommand);
    return;
  }
  NSUInteger to = value - 1;
  if (from == to) return;
  NSWindow *window = self.nativeWindow, *other = windows[to].nativeWindow;
  if (!window.isVisible || !other.isVisible || !window.isOnActiveSpace || !other.isOnActiveSpace ||
      window.level != other.level || window.attachedSheet || other.attachedSheet ||
      ((window.styleMask | other.styleMask) & NSWindowStyleMaskFullScreen)) {
    ScriptFailure(NSScriptCommand.currentCommand);
    return;
  }
  [window orderWindow:from > to ? NSWindowAbove : NSWindowBelow relativeTo:other.windowNumber];
}
- (BOOL)incognito { return NO; }
- (BOOL)closeable { return (self.nativeWindow.styleMask & NSWindowStyleMaskClosable) != 0; }
- (BOOL)minimizable { return (self.nativeWindow.styleMask & NSWindowStyleMaskMiniaturizable) != 0; }
- (BOOL)resizable { return (self.nativeWindow.styleMask & NSWindowStyleMaskResizable) != 0; }
- (BOOL)visible { return self.nativeWindow.isVisible; }
- (void)setVisible:(BOOL)value {
  NSWindow *window = self.nativeWindow;
  if (!window || window.attachedSheet || (window.styleMask & NSWindowStyleMaskFullScreen)) {
    ScriptFailure(NSScriptCommand.currentCommand);
    return;
  }
  if (value == self.visible) return;
  if (!value) [window orderOut:nil];
  else if (window.isMiniaturized) [window deminiaturize:nil];
  else [window orderFront:nil];
}
- (BOOL)minimized { return self.nativeWindow.isMiniaturized; }
- (BOOL)zoomable { return [self.nativeWindow standardWindowButton:NSWindowZoomButton].enabled && !(self.nativeWindow.styleMask & NSWindowStyleMaskFullScreen); }
- (BOOL)zoomed { return self.nativeWindow.isZoomed; }
- (void)setMinimized:(BOOL)value {
  if (value == self.minimized) return;
  if (!value) [self.nativeWindow deminiaturize:nil];
  else if (self.minimizable) [self.nativeWindow miniaturize:nil];
  else ScriptFailure(NSScriptCommand.currentCommand);
}
- (void)setZoomed:(BOOL)value {
  if (value == self.zoomed) return;
  if (self.zoomable) [self.nativeWindow zoom:nil];
  else ScriptFailure(NSScriptCommand.currentCommand);
}
@end
@implementation OABrowserSpace
@end
@implementation OABrowserTab
- (void)setScriptValue:(NSString *)value key:(NSString *)key action:(NSString *)action {
  NSScriptCommand *command = NSScriptCommand.currentCommand;
  // A suspended Apple event must be resumed exactly once.
  if (![value isKindOfClass:NSString.class] || !self.uniqueID || !self.windowID ||
      ([command.evaluatedReceivers isKindOfClass:NSArray.class] && [command.evaluatedReceivers count] != 1)) {
    ScriptFailure(command);
    return;
  }
  QueueAutomation(command, @{ @"action": action, @"tab": self.uniqueID, @"window": self.windowID, key: value });
}
- (NSString *)scriptURL { return self.webAddress ?: @""; }
- (void)setScriptURL:(NSString *)url { [self setScriptValue:url key:@"url" action:@"navigate"]; }
- (NSString *)scriptLocation { return self.location ?: @""; }
- (void)setScriptLocation:(NSString *)location { [self setScriptValue:location key:@"location" action:@"set-location"]; }
@end

static void AutomationCleanup(void *context) {
  if (automation) napi_release_threadsafe_function(automation, napi_tsfn_abort);
  automation = NULL;
}

static napi_value RegisterAutomation(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv) || automation || !NSThread.isMainThread ||
      ![[NSBundle.mainBundle objectForInfoDictionaryKey:@"NSAppleScriptEnabled"] boolValue]) return Bool(env, false);
  if (napi_create_threadsafe_function(env, argv[0], NULL, Str(env, @"openarc-automation"), 32, 1, NULL, NULL, NULL, RunAutomation, &automation) != napi_ok) return Bool(env, false);
  napi_unref_threadsafe_function(env, automation);
  napi_add_env_cleanup_hook(env, AutomationCleanup, NULL);
  return Bool(env, true);
}

static OABrowserWindow *ScriptWindow(NSWindow *window) {
  OABrowserWindow *browser = objc_getAssociatedObject(window, &BrowserWindowKey);
  if (!browser) {
    browser = [OABrowserWindow new];
    browser.nativeWindow = window;
    browser.activeTab = [OABrowserTab new];
    objc_setAssociatedObject(window, &BrowserWindowKey, browser, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return browser;
}

static napi_value SetScriptWindow(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!Args(env, info, 2, argv)) return NULL;
  NSWindow *window = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!window) return NULL;
  NSData *data = [PromptText(env, argv[1]) dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *snapshot = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
  if (!snapshot) return NULL;
  OABrowserWindow *browser = ScriptWindow(window);
  browser.windowID = browser.uniqueID = snapshot[@"id"];
  browser.mode = snapshot[@"mode"];
  BOOL incremental = [snapshot[@"incremental"] boolValue];
  NSMutableArray *spaces = [NSMutableArray array], *tabs = [NSMutableArray array];
  NSMutableDictionary *byID = [NSMutableDictionary dictionary], *tabIndex = [NSMutableDictionary dictionary];
  for (NSDictionary *item in snapshot[@"spaces"]) {
    OABrowserSpace *space = [OABrowserSpace new];
    space.windowID = browser.windowID;
    space.uniqueID = item[@"id"];
    space.title = item[@"title"];
    space.tabs = [NSMutableArray array];
    [spaces addObject:space];
    byID[space.uniqueID] = space;
  }
  for (NSDictionary *item in snapshot[@"tabs"]) {
    OABrowserTab *tab = incremental ? browser.tabIndex[item[@"id"]] : [OABrowserTab new];
    tab.uniqueID = item[@"id"];
    tab.windowID = browser.windowID;
    tab.title = item[@"title"];
    tab.webAddress = item[@"url"];
    tab.location = item[@"location"];
    tab.loading = [item[@"loading"] boolValue];
    if (incremental) continue;
    [tabs addObject:tab];
    tabIndex[tab.uniqueID] = tab;
    OABrowserSpace *space = byID[item[@"space"]];
    [space.tabs addObject:tab];
  }
  if (!incremental) {
    browser.spaces = spaces;
    browser.tabs = tabs;
    browser.tabIndex = tabIndex;
  }
  browser.activeSpace = nil;
  for (OABrowserSpace *space in browser.spaces) {
    if ([space.uniqueID isEqual:snapshot[@"activeSpace"]]) browser.activeSpace = space;
  }
  OABrowserTab *active = browser.tabIndex[snapshot[@"activeTab"]];
  browser.activeTab = active ?: [OABrowserTab new];
  browser.title = active.title.length ? active.title : browser.activeSpace.title ?: @"OpenArc";
  return NULL;
}

// NSAlert as a sheet keeps the message, input and buttons together without an app icon.
static NSString *PromptText(napi_env env, napi_value value) {
  size_t length = 0;
  napi_get_value_string_utf16(env, value, NULL, 0, &length);
  NSMutableData *buffer = [NSMutableData dataWithLength:(length + 1) * sizeof(unichar)];
  napi_get_value_string_utf16(env, value, buffer.mutableBytes, length + 1, NULL);
  NSString *text = [NSString stringWithCharacters:buffer.bytes length:length];
  [buffer resetBytesInRange:NSMakeRange(0, buffer.length)];
  return text;
}

static napi_value AuthenticateOwner(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  napi_valuetype type;
  if (!Args(env, info, 2, argv) || napi_typeof(env, argv[1], &type) != napi_ok || type != napi_function) return Bool(env, false);
  NSArray *arguments = NSProcessInfo.processInfo.arguments;
  if (!NSApp || !NSThread.isMainThread || [arguments containsObject:@"--oa-isolated-test"] || [arguments containsObject:@"--use-mock-keychain"]) return Bool(env, false);
  NSString *reason = [PromptText(env, argv[0]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (!reason.length) return Bool(env, false);
  __block LAContext *context = [LAContext new];
  if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:NULL]) return Bool(env, false);
  napi_threadsafe_function done;
  if (napi_create_threadsafe_function(env, argv[1], NULL, Str(env, @"openarc-authenticate-owner"), 1, 1, NULL, NULL, NULL, BooleanResult, &done) != napi_ok) return Bool(env, false);
  napi_unref_threadsafe_function(env, done);
  // Keep the context alive until the system reply or timeout wins on the main queue.
  void (^finish)(BOOL) = ^(BOOL verified) {
    if (!context) return;
    [context invalidate];
    context = nil;
    if (napi_call_threadsafe_function(done, verified ? (void *)1 : NULL, napi_tsfn_nonblocking) != napi_closing)
      napi_release_threadsafe_function(done, napi_tsfn_release);
  };
  @try {
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:reason reply:^(BOOL success, NSError *error) {
      dispatch_async(dispatch_get_main_queue(), ^{ finish(success && !error); });
    }];
  } @catch (NSException *exception) {
    [context invalidate];
    context = nil;
    napi_release_threadsafe_function(done, napi_tsfn_abort);
    return Bool(env, false);
  }
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 45 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ finish(NO); });
  return Bool(env, true);
}

// Use the system quarantine API without recording download URLs. Never replace an existing marker.
static BOOL CheckDownloadQuarantine(NSString *path, BOOL install) {
  const char *file = path.fileSystemRepresentation;
  struct stat before, current;
  if (!file || lstat(file, &before) || !S_ISREG(before.st_mode) || before.st_nlink != 1) return NO;
  NSURL *reference = [NSURL fileURLWithPath:path isDirectory:NO].fileReferenceURL;
  const char *target = reference.filePathURL.fileSystemRepresentation;
  if (!target || lstat(target, &current) || current.st_dev != before.st_dev || current.st_ino != before.st_ino) return NO;
  ssize_t size = getxattr(target, "com.apple.quarantine", NULL, 0, 0, XATTR_NOFOLLOW);
  if (size >= 0 || !install || errno != ENOATTR) return size > 0;
  NSDictionary *properties = @{(__bridge NSString *)kLSQuarantineTypeKey: (__bridge NSString *)kLSQuarantineTypeWebDownload};
  if (![reference setResourceValue:properties forKey:NSURLQuarantinePropertiesKey error:NULL]) return NO;
  return getxattr(file, "com.apple.quarantine", NULL, 0, 0, XATTR_NOFOLLOW) > 0;
}

static napi_value DownloadQuarantine(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  bool install = false;
  if (!Args(env, info, 3, argv) || napi_get_value_bool(env, argv[1], &install) != napi_ok) return Bool(env, false);
  NSString *path = PromptText(env, argv[0]);
  if (!path.isAbsolutePath || [path rangeOfString:@"\0"].location != NSNotFound) return Bool(env, false);
  napi_threadsafe_function done;
  if (napi_create_threadsafe_function(env, argv[2], NULL, Str(env, @"openarc-download-quarantine"), 1, 1, NULL, NULL, NULL, BooleanResult, &done) != napi_ok) return Bool(env, false);
  napi_unref_threadsafe_function(env, done);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    @autoreleasepool {
      BOOL marked = NO;
      @try {
        marked = CheckDownloadQuarantine(path, install);
      } @catch (NSException *exception) {}
      if (napi_call_threadsafe_function(done, marked ? (void *)1 : NULL, napi_tsfn_nonblocking) != napi_closing)
        napi_release_threadsafe_function(done, napi_tsfn_release);
    }
  });
  return Bool(env, true);
}

static void PromptResult(napi_env env, napi_value cb, void *context, void *data) {
  NSArray<NSString *> *answers = CFBridgingRelease(data);
  if (!env || !cb) return;
  napi_value receiver, args[2];
  napi_get_undefined(env, &receiver);
  if (!answers) napi_get_null(env, &args[0]);
  for (NSUInteger i = 0; i < answers.count; i++) {
    NSString *answer = answers[i];
    NSMutableData *buffer = [NSMutableData dataWithLength:(answer.length + 1) * sizeof(unichar)];
    [answer getCharacters:buffer.mutableBytes range:NSMakeRange(0, answer.length)];
    napi_create_string_utf16(env, buffer.bytes, answer.length, &args[i]);
    [buffer resetBytesInRange:NSMakeRange(0, buffer.length)];
  }
  napi_call_function(env, receiver, cb, answers ? answers.count : 1, args, NULL);
}

static napi_threadsafe_function PromptCallback(napi_env env, napi_value callback) {
  napi_threadsafe_function done;
  if (napi_create_threadsafe_function(env, callback, NULL, Str(env, @"openarc-prompt"), 1, 1, NULL, NULL, NULL, PromptResult, &done) != napi_ok) return NULL;
  napi_unref_threadsafe_function(env, done);
  return done;
}

static void FinishPrompt(napi_threadsafe_function done, NSArray<NSString *> *answers) {
  void *value = (__bridge_retained void *)answers;
  napi_status status = napi_call_threadsafe_function(done, value, napi_tsfn_nonblocking);
  if (status != napi_ok && value) CFRelease(value);
  if (status != napi_closing) napi_release_threadsafe_function(done, napi_tsfn_release);
}

@interface OAWebPromptField : NSTextField <NSTextFieldDelegate>
@end

@implementation OAWebPromptField
- (BOOL)control:(NSControl *)control textView:(NSTextView *)editor doCommandBySelector:(SEL)command {
  if (command != @selector(insertNewline:) && command != @selector(cancelOperation:)) return NO;
  [self.window.sheetParent endSheet:self.window returnCode:command == @selector(insertNewline:) ? NSAlertFirstButtonReturn : NSAlertSecondButtonReturn];
  return YES;
}
@end

static char PromptKey;
static BOOL IsolatedProcess(void);
static NSString *const ApplePasswordsPath = @"/System/Applications/Passwords.app";

@interface OALoginPanel : NSPanel
@end

@implementation OALoginPanel
- (void)openApplePasswords:(id)sender {
  if (IsolatedProcess()) return;
  // Only launch the system app. The user chooses which login to enter in the sheet.
  NSURL *url = [NSURL fileURLWithPath:ApplePasswordsPath isDirectory:YES];
  [NSWorkspace.sharedWorkspace openApplicationAtURL:url configuration:NSWorkspaceOpenConfiguration.configuration completionHandler:^(NSRunningApplication *app, NSError *error) {
    if (error) dispatch_async(dispatch_get_main_queue(), ^{ NSBeep(); });
  }];
}
- (void)submit:(id)sender { [self.sheetParent endSheet:self returnCode:NSAlertFirstButtonReturn]; }
- (void)cancelOperation:(id)sender { [self.sheetParent endSheet:self returnCode:NSAlertSecondButtonReturn]; }
@end

// Arc's centered HTTP sign-in sheet measures 413 x 257 pt. Grow for long authorities
// rather than truncating the end of a hostname or showing a site-controlled realm.
static NSPanel *LoginPanel(NSString *title, NSString *caption, NSTextField *username, NSSecureTextField *password, NSString *button) {
  NSTextField *heading = [NSTextField wrappingLabelWithString:title];
  heading.font = [NSFont systemFontOfSize:18 weight:NSFontWeightSemibold];
  heading.lineBreakMode = NSLineBreakByCharWrapping;
  heading.preferredMaxLayoutWidth = 375;
  CGFloat extra = MAX(0, ceil(heading.fittingSize.height) - 23);
  NSPanel *panel = [[OALoginPanel alloc] initWithContentRect:NSMakeRect(0, 0, 413, 257 + extra) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
  panel.titleVisibility = NSWindowTitleHidden;
  panel.titlebarAppearsTransparent = YES;
  panel.hidesOnDeactivate = NO;
  panel.accessibilityLabel = title;
  heading.frame = NSMakeRect(17, 215, 379, 23 + extra);
  [panel.contentView addSubview:heading];
  NSTextField *detail = [NSTextField labelWithString:caption];
  detail.frame = NSMakeRect(17, 179, 379, 18);
  [panel.contentView addSubview:detail];
  NSArray *fields = @[username, password];
  NSArray *names = @[@"Username", @"Password"];
  for (NSUInteger i = 0; i < fields.count; i++) {
    CGFloat y = 136 - i * 55;
    NSTextField *label = [NSTextField labelWithString:names[i]];
    label.frame = NSMakeRect(17, y, 75, 18);
    [panel.contentView addSubview:label];
    NSTextField *field = fields[i];
    field.frame = NSMakeRect(93, y - 5, 301, 28);
    field.accessibilityLabel = names[i];
    field.usesSingleLineMode = YES;
    field.cell.scrollable = YES;
    [panel.contentView addSubview:field];
  }
  username.nextKeyView = password;
  NSButton *cancel = [NSButton buttonWithTitle:@"Cancel" target:panel action:@selector(cancelOperation:)];
  cancel.frame = NSMakeRect(232, 18, 81, 32);
  cancel.keyEquivalent = @"\033";
  [panel.contentView addSubview:cancel];
  NSButton *submit = [NSButton buttonWithTitle:button target:panel action:@selector(submit:)];
  submit.frame = NSMakeRect(315, 18, 81, 32);
  submit.keyEquivalent = @"\r";
  panel.defaultButtonCell = submit.cell;
  [panel.contentView addSubview:submit];
  return panel;
}

static napi_value ShowPromptFields(napi_env env, napi_callback_info info, BOOL login, BOOL saving) {
  napi_value argv[7];
  size_t argc = saving ? 7 : login ? 4 : 5;
  if (!Args(env, info, argc, argv)) return Bool(env, false);
  NSWindow *parent = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!parent || parent.attachedSheet) return Bool(env, false);
  napi_threadsafe_function done = PromptCallback(env, argv[argc - 1]);
  if (!done) return Bool(env, false);
  NSString *title = PromptText(env, argv[1]);
  NSString *message = PromptText(env, argv[2]);
  OAWebPromptField *input = [[OAWebPromptField alloc] initWithFrame:NSMakeRect(0, 0, 279, 24)];
  input.delegate = input;
  NSSecureTextField *password = nil;
  NSAlert *alert = nil;
  NSWindow *sheet;
  if (login) {
    password = [[NSSecureTextField alloc] initWithFrame:input.frame];
    password.delegate = input;
    if (saving) {
      input.stringValue = PromptText(env, argv[3]);
      password.stringValue = PromptText(env, argv[4]);
    }
    sheet = LoginPanel(title, message, input, password, saving ? PromptText(env, argv[5]) : @"Sign in");
    if (saving && [NSFileManager.defaultManager fileExistsAtPath:ApplePasswordsPath]) {
      NSButton *open = [NSButton buttonWithTitle:@"Open Apple Passwords" target:sheet action:@selector(openApplePasswords:)];
      open.frame = NSMakeRect(10, 18, 190, 32);
      open.enabled = !IsolatedProcess();
      open.toolTip = @"Find a login in Apple Passwords, then return here to enter it.";
      [sheet.contentView addSubview:open];
    }
  } else {
    alert = [NSAlert new];
    alert.messageText = title;
    alert.informativeText = message;
    [alert addButtonWithTitle:@"OK"];
    [alert addButtonWithTitle:@"Cancel"];
    input.stringValue = PromptText(env, argv[3]);
    input.usesSingleLineMode = YES;
    input.cell.scrollable = YES;
    input.accessibilityLabel = message;
    alert.accessoryView = input;
    sheet = alert.window;
  }
  NSTextField *first = saving && input.stringValue.length ? password : input;
  sheet.initialFirstResponder = first;
  objc_setAssociatedObject(sheet, &PromptKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  void (^complete)(NSModalResponse) = ^(NSModalResponse response) {
    NSArray *answers = nil;
    if (response == NSAlertFirstButtonReturn) answers = password ? @[input.stringValue, password.stringValue] : @[input.stringValue];
    password.stringValue = @"";
    FinishPrompt(done, answers);
  };
  if (alert) [alert beginSheetModalForWindow:parent completionHandler:complete];
  else [parent beginSheet:sheet completionHandler:complete];
  [first selectText:nil];
  return Bool(env, true);
}

static napi_value ShowPrompt(napi_env env, napi_callback_info info) {
  return ShowPromptFields(env, info, NO, NO);
}

static napi_value ShowLogin(napi_env env, napi_callback_info info) {
  return ShowPromptFields(env, info, YES, NO);
}

static napi_value ShowPasswordEditor(napi_env env, napi_callback_info info) {
  return ShowPromptFields(env, info, YES, YES);
}

@interface OAClientCertificatePicker : NSPopUpButton
@property (nonatomic, weak) NSButton *choose;
@end

@implementation OAClientCertificatePicker
- (void)selectionChanged:(id)sender {
  self.choose.enabled = self.indexOfSelectedItem > 0;
  self.choose.keyEquivalent = self.choose.enabled ? @"\r" : @"";
  self.toolTip = self.selectedItem.title;
}
@end

static napi_value ShowClientCertificate(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  if (!Args(env, info, 4, argv)) return Bool(env, false);
  NSWindow *parent = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  if (!parent || parent.attachedSheet) return Bool(env, false);
  NSString *host = PromptText(env, argv[1]);
  uint32_t count;
  if (!host.length || napi_get_array_length(env, argv[2], &count) != napi_ok || !count) return Bool(env, false);
  OAClientCertificatePicker *picker = [[OAClientCertificatePicker alloc] initWithFrame:NSMakeRect(0, 0, 379, 28) pullsDown:NO];
  picker.accessibilityLabel = @"Client certificate";
  picker.autoenablesItems = NO;
  picker.cell.lineBreakMode = NSLineBreakByTruncatingMiddle;
  [picker addItemWithTitle:@"Choose a certificate…"];
  for (uint32_t i = 0; i < count; ++i) {
    napi_value item;
    if (napi_get_element(env, argv[2], i, &item) != napi_ok) return Bool(env, false);
    NSString *label = PromptText(env, item);
    if (!label.length) return Bool(env, false);
    // NSPopUpButton's addItemWithTitle: removes duplicates and would shift the identity indices.
    NSMenuItem *entry = [picker.menu addItemWithTitle:label action:NULL keyEquivalent:@""];
    entry.toolTip = label;
  }
  [picker selectItemAtIndex:0];
  picker.selectedItem.enabled = NO;
  picker.target = picker;
  picker.action = @selector(selectionChanged:);
  napi_threadsafe_function done = PromptCallback(env, argv[3]);
  if (!done) return Bool(env, false);
  NSAlert *alert = [NSAlert new];
  alert.messageText = @"Choose a client certificate";
  alert.informativeText = [NSString stringWithFormat:@"%@ is requesting a certificate to identify you.", host];
  picker.choose = [alert addButtonWithTitle:@"Choose"];
  picker.choose.enabled = NO;
  [alert addButtonWithTitle:@"Cancel"];
  alert.accessoryView = picker;
  alert.window.initialFirstResponder = picker;
  objc_setAssociatedObject(alert.window, &PromptKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  [alert beginSheetModalForWindow:parent completionHandler:^(NSModalResponse response) {
    NSInteger index = picker.indexOfSelectedItem - 1;
    BOOL accepted = response == NSAlertFirstButtonReturn && index >= 0 && index < count;
    FinishPrompt(done, accepted ? @[@(index).stringValue] : nil);
  }];
  return Bool(env, true);
}

static napi_value CancelPrompt(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv)) return NULL;
  NSWindow *parent = WindowWithNumber((NSInteger)ArgNum(env, argv[0]));
  NSWindow *sheet = parent.attachedSheet;
  if (sheet && objc_getAssociatedObject(sheet, &PromptKey)) [parent endSheet:sheet returnCode:NSModalResponseCancel];
  return NULL;
}

static BOOL IsolatedProcess(void) {
  NSArray *arguments = NSProcessInfo.processInfo.arguments;
  return [arguments containsObject:@"--oa-isolated-test"] || [arguments containsObject:@"--use-mock-keychain"];
}

static void KeychainResult(napi_env env, napi_value cb, void *context, void *data) {
  NSDictionary *payload = CFBridgingRelease(data);
  if (!env || !cb) return;
  napi_value receiver, out;
  napi_get_undefined(env, &receiver);
  napi_create_object(env, &out);
  NSString *status = payload[@"status"] ?: @"error";
  napi_set_named_property(env, out, "status", Str(env, status));
  NSData *secret = payload[@"secret"];
  if (secret.length) {
    napi_value value;
    napi_create_string_utf8(env, secret.bytes, secret.length, &value);
    napi_set_named_property(env, out, "value", value);
    if ([secret isKindOfClass:NSMutableData.class]) [(NSMutableData *)secret resetBytesInRange:NSMakeRange(0, secret.length)];
  }
  napi_call_function(env, receiver, cb, 1, &out, NULL);
}

// Reads a generic password item from the macOS login Keychain via Security.framework so macOS attributes
// the standard Keychain authorization prompt to OpenArc. Blocked in isolated test launches.
static napi_value ReadKeychainPassword(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  napi_valuetype type;
  if (!Args(env, info, 3, argv) || napi_typeof(env, argv[2], &type) != napi_ok || type != napi_function) return Bool(env, false);
  if (!NSApp || !NSThread.isMainThread || IsolatedProcess()) return Bool(env, false);
  NSString *service = [PromptText(env, argv[0]) copy];
  NSString *account = [PromptText(env, argv[1]) copy];
  if (!service.length || !account.length) return Bool(env, false);
  napi_threadsafe_function done;
  if (napi_create_threadsafe_function(env, argv[2], NULL, Str(env, @"openarc-keychain-read"), 1, 1, NULL, NULL, NULL, KeychainResult, &done) != napi_ok) return Bool(env, false);
  napi_unref_threadsafe_function(env, done);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @autoreleasepool {
      NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: service,
        (__bridge id)kSecAttrAccount: account,
        (__bridge id)kSecReturnData: @YES,
        (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne
      };
      CFTypeRef item = NULL;
      OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &item);
      NSMutableDictionary *result = [NSMutableDictionary new];
      if (status == errSecSuccess && item && CFGetTypeID(item) == CFDataGetTypeID()) {
        NSData *raw = (__bridge_transfer NSData *)item;
        result[@"status"] = @"ok";
        result[@"secret"] = [NSMutableData dataWithData:raw];
      } else {
        if (item) CFRelease(item);
        if (status == errSecItemNotFound) result[@"status"] = @"not-found";
        else if (status == errSecUserCanceled || status == errSecAuthFailed || status == errSecInteractionNotAllowed) result[@"status"] = @"denied";
        else result[@"status"] = @"error";
      }
      void *retained = (__bridge_retained void *)result;
      napi_status sent = napi_call_threadsafe_function(done, retained, napi_tsfn_nonblocking);
      if (sent != napi_ok && retained) CFRelease(retained);
      if (sent != napi_closing) napi_release_threadsafe_function(done, napi_tsfn_release);
    }
  });
  return Bool(env, true);
}

// Read only the sender of this URL event. The frontmost app can already be OpenArc.
static napi_value LinkSourceApp(napi_env env, napi_callback_info info) {
  if (!NSThread.isMainThread) return Str(env, nil);
  NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
  if (event.eventID != kAEGetURL || event.eventClass != kInternetEventClass) return Str(env, nil);
  pid_t pid = [event attributeDescriptorForKeyword:keySenderPIDAttr].int32Value;
  if (pid <= 0 || pid == NSProcessInfo.processInfo.processIdentifier) return Str(env, nil);
  return Str(env, [NSRunningApplication runningApplicationWithProcessIdentifier:pid].bundleIdentifier);
}

// The path comes only from an explicit Settings file picker. Never load the executable.
static napi_value AppBundleId(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv)) return Str(env, nil);
  NSString *path = PromptText(env, argv[0]);
  if (![path.pathExtension.lowercaseString isEqualToString:@"app"]) return Str(env, nil);
  NSBundle *bundle = [NSBundle bundleWithPath:path];
  return Str(env, bundle.executableURL ? bundle.bundleIdentifier : nil);
}

static napi_value IsAppRunning(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv) || IsolatedProcess()) return Bool(env, false);
  NSString *bundleId = PromptText(env, argv[0]);
  if (!bundleId.length) return Bool(env, false);
  NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:bundleId];
  for (NSRunningApplication *app in apps) if (!app.terminated) return Bool(env, true);
  return Bool(env, false);
}

// Requests a normal quit (never forceTerminate) for the exact bundle identifier when the user chooses to close a source browser before importing.
static napi_value QuitApp(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Args(env, info, 1, argv) || IsolatedProcess()) return Bool(env, false);
  NSString *bundleId = PromptText(env, argv[0]);
  if (!bundleId.length) return Bool(env, false);
  NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:bundleId];
  BOOL requested = NO;
  for (NSRunningApplication *app in apps) {
    if (!app.terminated && [app terminate]) requested = YES;
  }
  return Bool(env, requested);
}

// Node's forced clone flag returns ENOSYS on macOS. Compare the clone itself before
// replacing a file, so a concurrent change to the source can never cross profiles.
static uint64_t CloneID(int fd) {
  struct attrlist attrs = { .bitmapcount = ATTR_BIT_MAP_COUNT, .forkattr = ATTR_CMNEXT_CLONEID };
  struct __attribute__((packed)) { uint32_t length; uint64_t id; } result;
  if (fgetattrlist(fd, &attrs, &result, sizeof(result), FSOPT_ATTR_CMN_EXTENDED) || result.length != sizeof(result)) return 0;
  return result.id;
}

static BOOL SameContents(int a, int b, off_t length) {
  char left[32768], right[32768];
  for (off_t offset = 0; offset < length; offset += sizeof(left)) {
    ssize_t n = MIN(length - offset, (off_t)sizeof(left));
    if (pread(a, left, n, offset) != n || pread(b, right, n, offset) != n || memcmp(left, right, n)) return NO;
  }
  return YES;
}

static BOOL SameAttributes(int a, int b) {
  const char attr[] = "com.apple.provenance";
  char left[128], right[128];
  ssize_t n = flistxattr(a, left, sizeof(left), 0);
  if (n < 0 || flistxattr(b, right, sizeof(right), 0) != n) return NO;
  if (!n) return YES;
  if (n != sizeof(attr) || memcmp(left, attr, n) || memcmp(right, attr, n)) return NO;
  n = fgetxattr(a, attr, left, sizeof(left), 0, 0);
  return n >= 0 && fgetxattr(b, attr, right, sizeof(right), 0, 0) == n && !memcmp(left, right, n);
}

static void ShareResource(int source, int parent, const char *name, int target) {
  struct stat a, b, check;
  if (fstat(source, &a) || fstat(target, &b) || !S_ISREG(a.st_mode) || !S_ISREG(b.st_mode) ||
      a.st_dev != b.st_dev || a.st_size != b.st_size || b.st_size < 32768 || a.st_mode != b.st_mode ||
      a.st_uid != getuid() || b.st_uid != getuid() || a.st_gid != b.st_gid || a.st_nlink != 1 || b.st_nlink != 1 ||
      a.st_flags || b.st_flags) return;
  uint64_t existing = CloneID(target);
  if (!existing || existing == CloneID(source)) return;
  acl_t acl = acl_get_fd_np(target, ACL_TYPE_EXTENDED);
  if (acl) {
    acl_free(acl);
    return;
  }
  if (errno != ENOENT || !SameAttributes(source, target) || !SameContents(source, target, b.st_size)) return;
  NSString *temp = [@".openarc-" stringByAppendingString:NSUUID.UUID.UUIDString];
  const char *path = temp.fileSystemRepresentation;
  if (fclonefileat(source, parent, path, 0)) return;
  int copy = openat(parent, path, O_RDONLY | O_NOFOLLOW);
  if (copy >= 0) {
    struct timespec times[] = { b.st_atimespec, b.st_mtimespec };
    if (!fstat(copy, &check) && check.st_size == b.st_size && check.st_mode == b.st_mode &&
        check.st_gid == b.st_gid && SameAttributes(copy, target) && SameContents(copy, target, b.st_size) &&
        !futimens(copy, times) && !fstatat(parent, name, &check, AT_SYMLINK_NOFOLLOW) &&
        check.st_ino == b.st_ino && check.st_size == b.st_size && check.st_ctime == b.st_ctime && check.st_ctimespec.tv_nsec == b.st_ctimespec.tv_nsec) {
      renameat(parent, path, parent, name);
    }
    close(copy);
  }
  unlinkat(parent, path, 0);
}

static napi_value ShareExtensionResources(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!Args(env, info, 2, argv)) return Bool(env, false);
  NSString *source = PromptText(env, argv[0]), *target = PromptText(env, argv[1]);
  if (!source.isAbsolutePath || !target.isAbsolutePath || [source isEqualToString:target]) return Bool(env, false);
  static dispatch_queue_t queue;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    queue = dispatch_queue_create("com.openarc.browser.extension-storage", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0));
  });
  dispatch_async(queue, ^{
    @autoreleasepool {
      int flags = O_RDONLY | O_NOFOLLOW_ANY | O_CLOEXEC | O_NONBLOCK;
      int from = open(source.fileSystemRepresentation, flags | O_DIRECTORY);
      int to = open(target.fileSystemRepresentation, flags | O_DIRECTORY);
      if (from >= 0 && to >= 0) {
        NSDirectoryEnumerator *files = [NSFileManager.defaultManager enumeratorAtPath:target];
        for (NSString *relative in files) {
          if ([relative.lastPathComponent hasPrefix:@"."] || [relative.lastPathComponent isEqualToString:@"_metadata"]) {
            [files skipDescendants];
            continue;
          }
          if (files.fileAttributes.fileSize < 32768 || ![files.fileAttributes.fileType isEqual:NSFileTypeRegular]) continue;
          NSString *directory = relative.stringByDeletingLastPathComponent;
          int parent = openat(to, directory.length ? directory.fileSystemRepresentation : ".", flags | O_DIRECTORY);
          if (parent < 0) continue;
          NSString *name = relative.lastPathComponent;
          int a = openat(from, relative.fileSystemRepresentation, flags);
          int b = openat(parent, name.fileSystemRepresentation, flags);
          if (a >= 0 && b >= 0) ShareResource(a, parent, name.fileSystemRepresentation, b);
          if (a >= 0) close(a);
          if (b >= 0) close(b);
          close(parent);
        }
      }
      if (from >= 0) close(from);
      if (to >= 0) close(to);
    }
  });
  return Bool(env, true);
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    { "authenticateOwner", NULL, AuthenticateOwner, NULL, NULL, NULL, napi_default, NULL },
    { "readKeychainPassword", NULL, ReadKeychainPassword, NULL, NULL, NULL, napi_default, NULL },
    { "linkSourceApp", NULL, LinkSourceApp, NULL, NULL, NULL, napi_default, NULL },
    { "appBundleId", NULL, AppBundleId, NULL, NULL, NULL, napi_default, NULL },
    { "isAppRunning", NULL, IsAppRunning, NULL, NULL, NULL, napi_default, NULL },
    { "quitApp", NULL, QuitApp, NULL, NULL, NULL, napi_default, NULL },
    { "showPrompt", NULL, ShowPrompt, NULL, NULL, NULL, napi_default, NULL },
    { "showPasswordEditor", NULL, ShowPasswordEditor, NULL, NULL, NULL, napi_default, NULL },
    { "showLogin", NULL, ShowLogin, NULL, NULL, NULL, napi_default, NULL },
    { "showClientCertificate", NULL, ShowClientCertificate, NULL, NULL, NULL, napi_default, NULL },
    { "cancelPrompt", NULL, CancelPrompt, NULL, NULL, NULL, napi_default, NULL },
    { "downloadQuarantine", NULL, DownloadQuarantine, NULL, NULL, NULL, napi_default, NULL },
    { "shareExtensionResources", NULL, ShareExtensionResources, NULL, NULL, NULL, napi_default, NULL },
    { "registerAutomation", NULL, RegisterAutomation, NULL, NULL, NULL, napi_default, NULL },
    { "setScriptWindow", NULL, SetScriptWindow, NULL, NULL, NULL, napi_default, NULL },
    { "requestDefaultBrowser", NULL, RequestDefaultBrowser, NULL, NULL, NULL, napi_default, NULL },
    { "requestScreenAccess", NULL, RequestScreenAccess, NULL, NULL, NULL, napi_default, NULL },
    { "notificationAccess", NULL, NotificationAccess, NULL, NULL, NULL, napi_default, NULL },
    { "locationAccess", NULL, LocationAccess, NULL, NULL, NULL, napi_default, NULL },
    { "handlingEscape", NULL, HandlingEscape, NULL, NULL, NULL, napi_default, NULL },
    { "list", NULL, List, NULL, NULL, NULL, napi_default, NULL },
    { "findPip", NULL, FindPip, NULL, NULL, NULL, napi_default, NULL },
    { "frame", NULL, Frame, NULL, NULL, NULL, napi_default, NULL },
    { "setFrame", NULL, SetFrame, NULL, NULL, NULL, napi_default, NULL },
    { "tune", NULL, Tune, NULL, NULL, NULL, napi_default, NULL },
    { "occluded", NULL, Occluded, NULL, NULL, NULL, napi_default, NULL },
    { "language", NULL, Language, NULL, NULL, NULL, napi_default, NULL },
    { "watchScrollPhase", NULL, WatchScrollPhase, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
