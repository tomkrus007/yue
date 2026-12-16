// TMSDK 的 macOS 原生桥运行时修补（不改 TMSDK 二进制）。
//
// 1. 关闭隐藏的 service-worker 预加载 WebView：
//    TMSDK 的 WebPreloadServiceWrapper 会在打开会前界面时创建一个隐藏的 WKWebView，
//    加载 https://meeting.tencent.com/v2/service-worker/webview-startup?... 预加载
//    service worker。在 Tauri/非 Electron 宿主里这条导航会被 TMSDK 自己的
//    WKWebView delegate 判成 Ignore，随后同一个 URL 被死循环重试：
//    WebKit 不停 dispatchDecidePolicyForNavigationAction，主线程 100%+、内存每秒
//    十几 MB 增长（十几分钟可到十几 GB，最后被 Jetsam 杀掉）。
//
// 2. 给 TMSDK 内置 Qt 的 QNSView 补上标准编辑 action：
//    Tauri 默认 macOS 菜单的「编辑 → 粘贴/复制/剪切/全选/撤销/重做」会把
//    Cmd+V 等快捷键以 `paste:` 等 selector 沿响应链发给第一响应者。TMSDK 的
//    Qt 5.15 使用 libqcocoa 的 QNSView，它本身不实现这些 selector（Qt 平时靠
//    keyDown 自己处理快捷键），于是 AppKit 抛 NSInvalidArgumentException
//    `-[QNSView paste:]: unrecognized selector`，异常穿过 Tao 的
//    `TaoApp sendEvent:` Rust 帧后触发 `panic in a function that cannot unwind`
//    并 abort。这里在 QNSView 上补上这些方法，把它们转换成对应的 Cmd 按键事件
//    交给 QNSView 自己的 keyDown 处理，Qt 就能按键路径正常完成粘贴/复制等操作。
#import <AppKit/AppKit.h>
#import <objc/message.h>
#import <objc/runtime.h>

static void yx_skip_service_worker_preload(id self, SEL _cmd, id arg) {
  (void)self;
  (void)_cmd;
  (void)arg;
}

void yx_wemeet_disable_service_worker_preload(void) {
  static int done = 0;
  if (done) return;
  Class cls = objc_getClass("WebPreloadServiceWrapper");
  if (!cls) return;
  SEL sel = sel_registerName("startOrStopServiceWorker:");
  Method method = class_getInstanceMethod(cls, sel);
  if (!method) return;
  method_setImplementation(method, (IMP)yx_skip_service_worker_preload);
  done = 1;
}

static void yx_send_qt_key(id target, NSString* characters,
                           unsigned short key_code,
                           NSEventModifierFlags flags) {
  NSWindow* window = nil;
  if ([target isKindOfClass:[NSView class]]) {
    window = [(NSView*)target window];
  }
  NSEvent* event = [NSEvent
      keyEventWithType:NSEventTypeKeyDown
              location:NSZeroPoint
         modifierFlags:flags
             timestamp:[[NSProcessInfo processInfo] systemUptime]
          windowNumber:window ? [window windowNumber] : 0
               context:nil
            characters:characters
   charactersIgnoringModifiers:characters
             isARepeat:NO
               keyCode:key_code];
  SEL key_down = sel_registerName("keyDown:");
  if ([target respondsToSelector:key_down]) {
    ((void (*)(id, SEL, NSEvent*))objc_msgSend)(target, key_down, event);
  }
}

static void yx_qt_paste(id self, SEL _cmd, id sender) {
  (void)_cmd;
  (void)sender;
  yx_send_qt_key(self, @"v", 9, NSEventModifierFlagCommand);
}

static void yx_qt_copy(id self, SEL _cmd, id sender) {
  (void)_cmd;
  (void)sender;
  yx_send_qt_key(self, @"c", 8, NSEventModifierFlagCommand);
}

static void yx_qt_cut(id self, SEL _cmd, id sender) {
  (void)_cmd;
  (void)sender;
  yx_send_qt_key(self, @"x", 7, NSEventModifierFlagCommand);
}

static void yx_qt_select_all(id self, SEL _cmd, id sender) {
  (void)_cmd;
  (void)sender;
  yx_send_qt_key(self, @"a", 0, NSEventModifierFlagCommand);
}

static void yx_qt_undo(id self, SEL _cmd, id sender) {
  (void)_cmd;
  (void)sender;
  yx_send_qt_key(self, @"z", 6, NSEventModifierFlagCommand);
}

static void yx_qt_redo(id self, SEL _cmd, id sender) {
  (void)_cmd;
  (void)sender;
  yx_send_qt_key(self, @"Z", 6,
                 NSEventModifierFlagCommand | NSEventModifierFlagShift);
}

static void yx_add_qt_action(Class cls, const char* name, IMP imp) {
  SEL sel = sel_registerName(name);
  // 只有 QNSView 自己没实现时才补；若未来 Qt 版本已实现则保持原实现。
  if (!class_getInstanceMethod(cls, sel)) {
    class_addMethod(cls, sel, imp, "v@:@");
  }
}

void yx_wemeet_install_qt_clipboard_hooks(void) {
  static int done = 0;
  if (done) return;
  Class cls = objc_getClass("QNSView");
  if (!cls) return;
  yx_add_qt_action(cls, "paste:", (IMP)yx_qt_paste);
  yx_add_qt_action(cls, "copy:", (IMP)yx_qt_copy);
  yx_add_qt_action(cls, "cut:", (IMP)yx_qt_cut);
  yx_add_qt_action(cls, "selectAll:", (IMP)yx_qt_select_all);
  yx_add_qt_action(cls, "undo:", (IMP)yx_qt_undo);
  yx_add_qt_action(cls, "redo:", (IMP)yx_qt_redo);
  done = 1;
}
