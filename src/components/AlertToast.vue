<script setup lang="ts">
// 整份抄自 xinguo-nuxt/components/alert-toast.vue（useAlert 的全局提示宿主），位置和样式一字未改；
// 差异只有两行：那边靠 Nuxt 自动导入拿到 useAlert，这里显式 import。
// 设计器里的 AI 生成弹窗（design/ai/AiGenerateDialog.vue）用的是同一套 alertSuccess/alertError 提示。
import { useAlert } from "../useAlert";

const { visible, type, message, close } = useAlert();

const iconMap: Record<string, string> = {
  success: "mdi-check-circle",
  error: "mdi-close-circle",
  warning: "mdi-alert-circle",
};

const colorMap: Record<string, string> = {
  success: "#4caf50",
  error: "#f44336",
  warning: "#ff9800",
};
</script>

<template>
  <Transition name="alert-fade">
    <div v-if="visible" class="alert-toast" :class="'alert-toast--' + type" @click="close">
      <v-icon :icon="iconMap[type]" :color="colorMap[type]" size="22" class="mr-2"></v-icon>
      <span class="alert-toast__text">{{ message }}</span>
    </div>
  </Transition>
</template>

<style scoped>
.alert-toast {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 9999;
  display: flex;
  align-items: center;
  padding: 12px 24px;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
  cursor: pointer;
  min-width: 200px;
  max-width: 480px;
}

.alert-toast__text {
  font-size: 14px;
  color: #333;
  line-height: 1.5;
}

.alert-fade-enter-active {
  animation: slideDown 0.3s ease;
}

.alert-fade-leave-active {
  animation: slideDown 0.25s ease reverse;
}

@keyframes slideDown {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(-20px);
  }
  to {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
}
</style>
