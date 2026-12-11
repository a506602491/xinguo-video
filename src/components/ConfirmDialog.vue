<script setup lang="ts">
// 整份抄自 xinguo-nuxt/components/confirm-dialog.vue。壳里装了 Vuetify（见 src/vuetify.ts），
// 所以 v-dialog/v-card 这些标签原样能用；唯一差异是那边靠 Nuxt 自动导入拿到 useConfirm，
// 这里改成显式 import。弹窗文案、按钮颜色、确定/取消语义与网页端一字不差。
import { useConfirm } from "../useConfirm";

const { dialog, title, message, confirmText, cancelText, checkLabel, checked, confirm, cancel } = useConfirm();
</script>

<template>
  <v-dialog v-model="dialog" max-width="400">
    <v-card rounded="lg">
      <v-card-title class="text-h6 pa-5 pb-2">{{ title }}</v-card-title>
      <v-card-text class="pa-5 pt-2">
        <p v-if="message" class="text-body-2 text-grey-darken-1">{{ message }}</p>
        <v-checkbox
          v-if="checkLabel"
          v-model="checked"
          :label="checkLabel"
          density="compact"
          hide-details
          class="mt-2 confirm-check"
        ></v-checkbox>
      </v-card-text>
      <v-card-actions class="pa-5 pt-0">
        <v-spacer></v-spacer>
        <v-btn variant="text" @click="cancel">{{ cancelText }}</v-btn>
        <v-btn color="#f41f7c" variant="flat" @click="confirm">{{ confirmText }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
