#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>
#include <stdatomic.h>
#include <unistd.h>

// This add-on lives only in one background fixture's main process. The callback
// must run inside AppKit's nested event loop, where JavaScript timers can stall.
typedef NSInteger (*RunPanel)(NSPrintPanel *, SEL, NSPrintInfo *);
static RunPanel original;
static __weak NSWindow *owner;
static __weak NSWindow *observed;
static id monitor;
static atomic_int pending;
static NSInteger calls;
static BOOL sheet, requested, cancelled;

// A blocked native dialog cannot be left open if the JS inspector stops answering.
static void Watch(int number) {
  atomic_store(&pending, number);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    if (atomic_load(&pending) == number) _exit(124);
  });
}

// One panel for the unedited PDF and one for the same PDF with added text.
static NSInteger CancelOnly(NSPrintPanel *panel, SEL selector, NSPrintInfo *info) {
  if (!NSThread.isMainThread || ++calls > 2 || !owner || owner.attachedSheet || NSApp.modalWindow) return NSModalResponseCancel;
  NSWindow *parent = owner;
  observed = nil;
  sheet = requested = cancelled = NO;
  if (calls == 2) Watch(2);
  NSTimer *timer = [NSTimer timerWithTimeInterval:0.05 repeats:YES block:^(NSTimer *tick) {
    NSWindow *window = parent.attachedSheet ?: NSApp.modalWindow;
    if (!window || window == parent || !window.visible || ![NSApp.windows containsObject:window]) return;
    if (window.sheetParent && window.sheetParent != parent) return;
    [tick invalidate];
    observed = window;
    sheet = parent.attachedSheet == window;
    requested = YES;
    // Never synthesize a key, click a default button, or use system-wide input.
    if (sheet) [parent endSheet:window returnCode:NSModalResponseCancel];
    else [NSApp stopModalWithCode:NSModalResponseCancel];
  }];
  [NSRunLoop.mainRunLoop addTimer:timer forMode:NSModalPanelRunLoopMode];
  [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
  @try {
    NSInteger response = original(panel, selector, info);
    cancelled = requested && response == NSModalResponseCancel;
  } @finally {
    [timer invalidate];
  }
  // Even an unexpected response must never authorize Chromium to start a job.
  return NSModalResponseCancel;
}

static napi_value Report(napi_env env, napi_callback_info info) {
  BOOL closed = !NSApp.modalWindow && !owner.attachedSheet && !observed.visible;
  if (calls && closed && NSThread.isMainThread) {
    atomic_store(&pending, 0);
    if (monitor && calls > 1) {
      [NSEvent removeMonitor:monitor];
      monitor = nil;
    }
  }
  NSDictionary *result = @{
    @"calls":@(calls), @"presentation":requested ? (sheet ? @"sheet" : @"modal") : @"none",
    @"cancelled":@(cancelled), @"closed":@(closed)
  };
  NSData *json = [NSJSONSerialization dataWithJSONObject:result options:0 error:NULL];
  napi_value value;
  napi_create_string_utf8(env, json.bytes, json.length, &value);
  return value;
}

static napi_value Arm(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2], report;
  int32_t pid, number;
  NSArray<NSString *> *flags = NSProcessInfo.processInfo.arguments;
  NSString *profile = [flags filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"SELF BEGINSWITH '--user-data-dir='"]].firstObject;
  if (original || !NSThread.isMainThread || !NSApp || NSApp.modalWindow ||
      ![NSProcessInfo.processInfo.environment[@"OA_TEST_WINDOW"] isEqualToString:@"desktop"] ||
      ![profile hasSuffix:@"/native-pdf-cancel/profile"] || ![flags containsObject:@"--oa-isolated-test"] ||
      ![flags containsObject:@"--use-mock-keychain"] || ![flags containsObject:@"--proxy-server=http://127.0.0.1:1"] ||
      napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 2 ||
      napi_get_value_int32(env, args[0], &pid) != napi_ok || pid != getpid() ||
      napi_get_value_int32(env, args[1], &number) != napi_ok || number < 1) {
    napi_throw_error(env, NULL, "Requires this isolated background process");
    return NULL;
  }
  owner = [NSApp windowWithWindowNumber:number];
  Method method = class_getInstanceMethod(NSPrintPanel.class, @selector(runModalWithPrintInfo:));
  if (!owner || owner.attachedSheet || !method) {
    napi_throw_error(env, NULL, "Expected one clean native test window and AppKit print panel");
    return NULL;
  }
  monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown | NSEventMaskKeyUp |
      NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp | NSEventMaskRightMouseDown | NSEventMaskRightMouseUp |
      NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp handler:^NSEvent *(NSEvent *event) { return nil; }];
  if (!monitor) {
    napi_throw_error(env, NULL, "Cannot suppress input in this fixture");
    return NULL;
  }
  original = (RunPanel)method_setImplementation(method, (IMP)CancelOnly);
  Watch(1);
  napi_create_function(env, "report", NAPI_AUTO_LENGTH, Report, NULL, &report);
  return report;
}

NAPI_MODULE_INIT() {
  napi_value arm;
  napi_create_function(env, "arm", NAPI_AUTO_LENGTH, Arm, NULL, &arm);
  return arm;
}
