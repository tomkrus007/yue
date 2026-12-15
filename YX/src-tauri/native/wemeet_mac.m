// TMSDK 的 WebPreloadServiceWrapper 会在打开会前界面时创建一个隐藏的 WKWebView，
// 加载 https://meeting.tencent.com/v2/service-worker/webview-startup?... 预加载
// service worker。在 Tauri/非 Electron 宿主里这条导航会被 TMSDK 自己的
// WKWebView delegate 判成 Ignore，随后同一个 URL 被死循环重试：
// WebKit 不停 dispatchDecidePolicyForNavigationAction，主线程 100%+、内存每秒
// 十几 MB 增长（十几分钟可到十几 GB，最后被 Jetsam 杀掉）。
//
// 我们不改 TMSDK 二进制，只在运行时把该预加载入口换成空实现；会议本身的
// 音视频/屏幕共享不依赖这个 service-worker 预热 WebView。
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
