import { createApp } from "vue";
import "@mdi/font/css/materialdesignicons.css";
import { vuetify } from "./vuetify";
import App from "./App.vue";

createApp(App).use(vuetify).mount("#app");
