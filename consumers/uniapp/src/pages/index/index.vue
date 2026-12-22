<script setup lang="ts">
import { onHide, onShow, onUnload } from "@dcloudio/uni-app";
import { ref } from "vue";
import { tracera } from "../../tracera";

const result = ref("等待操作");

onShow(() => {
  tracera.reportPageView({ route: "/pages/index/index" });
});
onHide(() => tracera.onPageHide("pagehide"));
onUnload(() => tracera.onPageHide("navigation"));

function capture() {
  const outcome = tracera.track("uniapp_consumer_tap", { source: "index" });
  tracera.reportMetric("uniapp_consumer_action", 1, { unit: "count" });
  result.value = outcome.status;
}
</script>

<template>
  <view class="page">
    <text class="title">Tracera UniApp Consumer</text>
    <button type="primary" @click="capture">采集测试事件</button>
    <text class="result">{{ result }}</text>
  </view>
</template>

<style scoped>
.page { padding: 48rpx; display: flex; flex-direction: column; gap: 32rpx; }
.title { font-size: 40rpx; font-weight: 600; }
.result { color: #526079; }
</style>
