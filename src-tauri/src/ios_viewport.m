#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

@interface RisuNestPinchZoom : NSObject
@property(nonatomic, weak) WKWebView *webView;
@property(nonatomic) CGFloat initialZoom;
@end

@implementation RisuNestPinchZoom
- (void)pinch:(UIPinchGestureRecognizer *)gesture {
    WKWebView *webView = self.webView;
    if (gesture.state == UIGestureRecognizerStateBegan) {
        self.initialZoom = webView.pageZoom;
    }
    if (gesture.state == UIGestureRecognizerStateChanged) {
        webView.pageZoom = MAX(0.5, MIN(5.0, self.initialZoom * gesture.scale));
    }
}
@end

void risunest_install_pinch_zoom(void *view) {
    static const char attachmentKey = 0;
    WKWebView *webView = (__bridge WKWebView *)view;
    if (objc_getAssociatedObject(webView, &attachmentKey)) return;

    RisuNestPinchZoom *zoom = [RisuNestPinchZoom new];
    zoom.webView = webView;
    UIPinchGestureRecognizer *gesture =
        [[UIPinchGestureRecognizer alloc] initWithTarget:zoom action:@selector(pinch:)];
    [webView.scrollView addGestureRecognizer:gesture];
    objc_setAssociatedObject(webView, &attachmentKey, zoom, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}
