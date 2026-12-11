import { ref } from 'vue'

type MessageType = 'success' | 'error' | 'warning'

const visible = ref(false)
const type = ref<MessageType>('success')
const message = ref('')
let timer: ReturnType<typeof setTimeout> | null = null

export function useAlert() {
  const show = (options: { type?: MessageType; message: string; duration?: number }) => {
    type.value = options.type || 'success'
    message.value = options.message
    visible.value = true

    if (timer) clearTimeout(timer)
    const duration = options.duration || 2500
    timer = setTimeout(() => {
      visible.value = false
      timer = null
    }, duration)
  }

  const success = (msg: string, duration?: number) => show({ type: 'success', message: msg, duration })
  const error = (msg: string, duration?: number) => show({ type: 'error', message: msg, duration })
  const warning = (msg: string, duration?: number) => show({ type: 'warning', message: msg, duration })

  const close = () => {
    visible.value = false
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return { visible, type, message, show, success, error, warning, close }
}
