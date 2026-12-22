<script setup lang="ts">
import { onHide, onLaunch, onShow } from "@dcloudio/uni-app";
import { tracera } from "./tracera";

onLaunch(() => tracera.onAppLaunch("cold"));
onShow(() => tracera.onAppShow());
onHide(() => void tracera.onAppHide());
</script>

<style>
page {
  background: #f5f7fa;
  color: #172033;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
</style>
