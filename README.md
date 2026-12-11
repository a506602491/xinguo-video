# Tauri + Vue + TypeScript

This template should help get you started developing with Vue 3 and TypeScript in Vite. The template uses Vue 3 `<script setup>` SFCs, check out the [script setup docs](https://v3.vuejs.org/api/sfc-script-setup.html#sfc-script-setup) to learn more.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Vue - Official](https://marketplace.visualstudio.com/items?itemName=Vue.volar) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)

文档：
https://tauri.org.cn/
安装包
https://tauri.org.cn/distribute/windows-installer/
运行：
npm run tauri dev
编译：
npm run tauri build


# 只出 exe，不生成安装包（最快）
npm run tauri build -- --no-bundle
 
# 只出 NSIS 安装包
npm run tauri build -- --bundles nsis
 
# 用 debug 编译试打包流程（快很多，别当正式包发）
npm run tauri build -- --debug