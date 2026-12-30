#import <AppKit/AppKit.h>
#import <QuartzCore/CALayer.h>
#include <node_api.h>

static void Inspect(NSView *view, NSMutableArray *labels, NSMutableArray *buttons, NSMutableArray *fields) {
  if ([view isKindOfClass:NSTextField.class]) {
    NSTextField *text = (NSTextField *)view;
    if (text.editable) [fields addObject:text];
    else [labels addObject:text.stringValue];
  }
  if ([view isKindOfClass:NSButton.class]) [buttons addObject:view];
  for (NSView *child in view.subviews) Inspect(child, labels, buttons, fields);
}

static napi_value Respond(napi_env env, napi_callback_info info) {
  napi_value result, args[2];
  napi_get_null(env, &result);
  if (!getenv("OA_TEST_WINDOW")) return result;
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  char key[16] = {0}, value[1024] = {0};
  if (count) napi_get_value_string_utf8(env, args[0], key, sizeof(key), NULL);
  if (count > 1) napi_get_value_string_utf8(env, args[1], value, sizeof(value), NULL);
  for (NSWindow *w in NSApp.windows) {
    // Deliver to this fixture's parent window only, including after its sheet closes.
    if (!strcmp(key, "Wheel") && w.windowNumber == atoi(value)) {
      CGEventRef wheel = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 1, -200);
      CGEventSetLocation(wheel, CGPointMake(NSWidth(w.frame) / 2 + 110, NSMaxY(NSScreen.screens.firstObject.frame) - NSHeight(w.frame) / 2 + 179));
      [w sendEvent:[NSEvent eventWithCGEvent:wheel]];
      CFRelease(wheel);
      return result;
    }
    NSWindow *sheet = w.attachedSheet;
    if (!sheet) continue;
    if (!strcmp(key, "CancelSave") || !strcmp(key, "CancelDelete") || !strcmp(key, "ShowSaveFixture")) {
      if (!sheet.visible || ![NSProcessInfo.processInfo.arguments containsObject:@"--oa-isolated-test"] ||
          ![NSProcessInfo.processInfo.arguments containsObject:@"--use-mock-keychain"] ||
          ![NSProcessInfo.processInfo.arguments containsObject:@"--proxy-server=http://127.0.0.1:1"]) continue;
      if (!strcmp(key, "ShowSaveFixture")) {
        if (w.windowNumber != atoi(value) || ![sheet isKindOfClass:NSSavePanel.class] || [sheet isKindOfClass:NSOpenPanel.class]) continue;
        NSSavePanel *panel = (NSSavePanel *)sheet;
        NSString *dir = NSProcessInfo.processInfo.environment[@"OA_PROFILE"].stringByDeletingLastPathComponent;
        if (![dir.lastPathComponent isEqualToString:@"native-image-save"] ||
            ![dir.stringByDeletingLastPathComponent.lastPathComponent hasPrefix:@"openarc-journey-"] ||
            ![NSProcessInfo.processInfo.arguments containsObject:[NSString stringWithFormat:@"--user-data-dir=%@/profile", dir]] ||
            ![panel.directoryURL.path.stringByResolvingSymlinksInPath isEqualToString:dir.stringByResolvingSymlinksInPath] ||
            ![panel.nameFieldStringValue isEqualToString:@"approved.png"] ||
            [NSFileManager.defaultManager fileExistsAtPath:[dir stringByAppendingPathComponent:@"approved.png"]]) continue;
        // Make just the verified test panel available to background Computer Use.
        w.level = NSNormalWindowLevel;
        [w orderBack:nil];
        sheet.level = NSNormalWindowLevel;
        napi_create_int32(env, w.windowNumber, &result);
        return result;
      }
      napi_create_int32(env, w.windowNumber, &result);
      if (!strcmp(key, "CancelDelete")) {
        NSMutableArray *buttons = [NSMutableArray new];
        Inspect(sheet.contentView, nil, buttons, nil);
        for (NSButton *button in buttons) if ([button.title isEqualToString:@"Cancel"]) {
          [button performClick:nil];
          return result;
        }
        napi_get_null(env, &result);
        return result;
      }
      if ([sheet isKindOfClass:NSSavePanel.class]) [(NSSavePanel *)sheet cancel:nil];
      else [w endSheet:sheet returnCode:NSModalResponseCancel];
      return result;
    }
    NSMutableArray *labels = [NSMutableArray new], *buttons = [NSMutableArray new], *fields = [NSMutableArray new];
    Inspect(sheet.contentView, labels, buttons, fields);
    NSTextField *input = fields.firstObject;
    NSSecureTextField *password = nil;
    for (NSTextField *field in fields) {
      if ([field isKindOfClass:NSSecureTextField.class]) password = (NSSecureTextField *)field;
      else input = field;
    }
    NSPopUpButton *picker = nil;
    NSButton *choose = nil;
    for (NSButton *button in buttons) {
      if ([button isKindOfClass:NSPopUpButton.class]) picker = (NSPopUpButton *)button;
      else if ([button.title isEqualToString:@"Choose"]) choose = button;
    }
    if (!strcmp(key, "SheetImage")) {
      // Only the synthetic picker and empty loopback sheets. Never sample a desktop or populated field.
      for (NSTextField *field in fields) if (field.stringValue.length || field.currentEditor.string.length) return result;
      NSString *host = @(value);
      BOOL local = [host hasPrefix:@"127.0.0.1:"] && !picker;
      BOOL prompt = local && fields.count == 1 && [labels containsObject:[host stringByAppendingString:@" says"]];
      BOOL login = local && fields.count == 2 && password && [labels containsObject:[@"Sign in to " stringByAppendingString:host]];
      BOOL identity = picker && !fields.count && [picker.itemTitles containsObject:@"Fixture A"] &&
          [[labels componentsJoinedByString:@" "] containsString:@"client.fixture.invalid:443"];
      BOOL editor = local && fields.count == 2 && password && [labels containsObject:[@"Save password for " stringByAppendingString:host]];
      if (!identity && !prompt && !login && !editor) return result;
      NSView *view = sheet.contentView;
      if (!view.layer) return result;
      CGFloat scale = sheet.backingScaleFactor;
      NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
        pixelsWide:ceil(view.bounds.size.width * scale) pixelsHigh:ceil(view.bounds.size.height * scale)
        bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
      if (!bitmap) return result;
      CGContextRef context = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap].CGContext;
      CGContextScaleCTM(context, scale, scale);
      [view.effectiveAppearance performAsCurrentDrawingAppearance:^{
        CGContextSetFillColorWithColor(context, NSColor.windowBackgroundColor.CGColor);
        CGContextFillRect(context, view.bounds);
        [view.layer renderInContext:context];
      }];
      NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
      if (png.length) napi_create_buffer_copy(env, png.length, png.bytes, NULL, &result);
      return result;
    }
    BOOL applePasswordsDisabled = NO;
    for (NSButton *button in buttons) if ([button.title isEqualToString:@"Open Apple Passwords"]) applePasswordsDisabled = !button.enabled;
    NSMutableDictionary *state = [@{
      @"applePasswordsDisabled":@(applePasswordsDisabled),
      @"id":@(sheet.windowNumber), @"parent":@(w.windowNumber), @"key":@(sheet.isKeyWindow), @"showing":@(sheet.isVisible),
      @"labels":labels, @"buttons":[buttons valueForKey:@"title"], @"text":password ? @"" : input.stringValue ?: @"",
      @"focused":@(input.currentEditor != nil), @"selection":@(password ? 0 : input.currentEditor.selectedRange.length),
      @"width":@(sheet.frame.size.width), @"height":@(sheet.frame.size.height), @"centerY":@(NSMidY(sheet.frame) - NSMidY(w.frame)),
      @"secure":@(password != nil), @"passwordFocused":@(password.currentEditor != nil)
    } mutableCopy];
    if (picker) {
      state[@"picker"] = @{
        @"label":picker.accessibilityLabel ?: @"", @"titles":picker.itemTitles, @"selected":@(picker.indexOfSelectedItem), @"hint":picker.toolTip ?: @"",
        @"canChoose":@(choose.enabled), @"placeholderEnabled":@([picker itemAtIndex:0].enabled),
        @"returnKey":@([choose.keyEquivalent isEqualToString:@"\r"]), @"isDefault":@(sheet.defaultButtonCell == choose.cell)
      };
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:state options:0 error:nil];
    napi_create_string_utf8(env, json.bytes, json.length, &result);
    if (!count) return result;
    if (!strcmp(key, "Pick")) {
      NSInteger index = atoi(value);
      if (picker && index >= 0 && index < picker.numberOfItems && [picker itemAtIndex:index].enabled) {
        [picker selectItemAtIndex:index];
        [picker sendAction:picker.action to:picker.target];
      }
      return result;
    }
    if (password.currentEditor) input = password;
    if (count > 1) {
      if (input.currentEditor) [input.currentEditor insertText:@(value)];
      else input.stringValue = @(value);
    }
    if (!strcmp(key,"Enter") || !strcmp(key,"Escape") || !strcmp(key,"Tab")) {
      BOOL enter = !strcmp(key, "Enter");
      BOOL tab = !strcmp(key, "Tab");
      NSString *s = enter ? @"\r" : tab ? @"\t" : @"\033";
      NSEvent *event = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:sheet.windowNumber context:nil characters:s charactersIgnoringModifiers:s isARepeat:NO keyCode:enter ? 36 : tab ? 48 : 53];
      // Return in a popup button can open AppKit's blocking menu loop.
      if (![sheet performKeyEquivalent:event] && !(picker && enter)) [sheet sendEvent:event];
    } else for (NSButton *button in buttons) if ([button.title isEqualToString:@(key)]) [button performClick:nil];
    break;
  }
  return result;
}
static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "respond", NAPI_AUTO_LENGTH, Respond, NULL, &fn);
  return fn;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
