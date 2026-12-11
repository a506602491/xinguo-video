/**
 * Vuetify 3 —— 服务从 xinguo-nuxt 原样搬进来的那几页（/design 设计器一整套，还有 work/project 的
 * 收藏页和回收站页），它们里面全是 v-btn / v-icon / v-dialog / v-list-item 这类标签。
 *
 * 网页端那份 plugins/vuetify.ts 没配任何颜色、也没开深色主题（`vuetify/styles` + 默认主题），
 * 所以这里同样用默认主题：设计器在壳里保持和网页端一个样，不跟壳自己的 --* 深浅色变量联动，
 * 免得同一块面板在两边显示成两套色。壳原有的手写面板不受影响，vuetify 的类只作用在 .v-* 上。
 */
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { createVuetify } from "vuetify";
import "vuetify/styles";

export const vuetify = createVuetify({ components, directives });
