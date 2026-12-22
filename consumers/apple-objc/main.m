@import Foundation;
@import Tracera;

int main(void) {
  @autoreleasepool {
    NSError *error = nil;
    TRCTracera *client = [TRCTracera startWithServerURL:[NSURL URLWithString:@"https://collector.invalid/api"]
                                              accessKey:@"compile-only-key"
                                                  error:&error];
    [client captureEvent:@"objc_consumer_compiles"];
    [client setUser:@"user-1" name:@"Tester"];
    [client addBreadcrumb:@"navigation" message:@"checkout" level:@"info"];
    [client clearUser];
    [client optOut];
    (void)[client isOptedOut];
    [client optIn];
    [client flush:^{}];
    [client close:^{}];
  }
  return 0;
}
