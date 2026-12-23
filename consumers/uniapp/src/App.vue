<script setup lang="ts">
import { onLaunch } from "@dcloudio/uni-app";
import { tracera } from "./tracera";

onLaunch(() => tracera.onAppLaunch("cold"));
// The SDK already listens to uni.onAppShow and uni.onAppHide.
</script>

<style>
page {
  background: #f5f7fa;
  color: #172033;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
</style>
