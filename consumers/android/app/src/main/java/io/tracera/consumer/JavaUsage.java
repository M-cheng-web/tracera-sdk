package io.tracera.consumer;

import android.app.Application;
import io.tracera.sdk.TraceraClient;
import io.tracera.sdk.TraceraOptions;

final class JavaUsage {
  static TraceraClient start(Application application) {
    return TraceraClient.start(
        application,
        new TraceraOptions("https://collector.invalid/api", "compile-only-key"));
  }

  static void capture(TraceraClient client) {
    client.captureEvent("java_consumer_compiles");
    client.screenView("JavaScreen");
  }
}
