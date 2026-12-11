import { ref } from 'vue'

const dialog = ref(false)
const title = ref('')
const message = ref('')
const confirmText = ref('确定')
const cancelText = ref('取消')
const checkLabel = ref('')
const checked = ref(false)
const resolveRef = ref<((value: boolean) => void) | null>(null)

interface ConfirmOptions {
  title?: string
  message?: string
  confirmText?: string
  cancelText?: string
  /** 传了就多一个勾选框，比如「不再提示」 */
  checkLabel?: string
}

export function useConfirm() {
  const open = (options: ConfirmOptions): Promise<boolean> => {
    title.value = options.title || '提示'
    message.value = options.message || ''
    confirmText.value = options.confirmText || '确定'
    cancelText.value = options.cancelText || '取消'
    checkLabel.value = options.checkLabel || ''
    checked.value = false
    dialog.value = true
    return new Promise((resolve) => {
      resolveRef.value = resolve
    })
  }

  /** 勾选框的值要跟确认结果一起带走时用这个；普通调用方继续用 open */
  const openWithOption = (options: ConfirmOptions): Promise<{ ok: boolean; checked: boolean }> =>
    open(options).then((ok) => ({ ok, checked: checked.value }))

  const confirm = () => {
    dialog.value = false
    resolveRef.value?.(true)
    resolveRef.value = null
  }

  const cancel = () => {
    dialog.value = false
    resolveRef.value?.(false)
    resolveRef.value = null
  }

  return { dialog, title, message, confirmText, cancelText, checkLabel, checked, open, openWithOption, confirm, cancel }
}
