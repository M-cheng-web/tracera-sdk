import { tracera } from "../../app";

Component({
  methods: {
    onLoad() {
      tracera.addBreadcrumb({ category: "navigation", message: "detail_load" });
    },
    onReady() {
      tracera.track("component_page_ready", { page: "detail" });
    },
    goBack() {
      wx.navigateBack?.({ delta: 1 });
    },
  },
});
