import { tracera } from "../../app";

Page({
  onReady() {
    tracera.reportMetric("example_ready", 1, { unit: "count" });
  },
  captureExample() {
    tracera.track("example_tap", { source: "index" });
  },
});
